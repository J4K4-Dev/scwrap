// @effect-diagnostics asyncFunction:off -- The Node socket adapter implements the Promise-based TcpSocket the client consumes.
// @effect-diagnostics nodeBuiltinImport:off -- A raw node:http server plays the forward proxy and reads its absolute-form request line.
import { createServer } from "node:http";
import { connect as tcpConnect } from "node:net";
import { Duplex } from "node:stream";

import { describe, expect, it } from "@effect/vitest";
import { ProxiedHttpClient } from "@scwrap/domain";
import type { ProxyRoute } from "@scwrap/domain";
import {
  ConfigProvider,
  Effect,
  Layer,
  Option,
  Redacted,
  Schema,
} from "effect";
import { HttpClient } from "effect/http";

import { apifyProxy as nodeProxy } from "../src/node.js";
import { apifyProxyVia } from "../src/proxy.js";
import { socketHttpClient } from "../src/socket-http.js";
import type { TcpSocket } from "../src/socket-http.js";

interface ProxiedRequest {
  readonly url: string | undefined;
  readonly credentials: string;
}

const fakeProxy = Effect.acquireRelease(
  Effect.callback<{
    readonly port: number;
    readonly requests: ProxiedRequest[];
    readonly userAgents: string[];
    readonly close: () => void;
  }>((resume) => {
    const requests: ProxiedRequest[] = [];
    const userAgents: string[] = [];

    const server = createServer((request, response) => {
      const header = request.headers["proxy-authorization"] ?? "";

      if (header === "" && request.url?.startsWith("/") !== true) {
        response.writeHead(407, { "Proxy-Authenticate": 'Basic realm="test"' });
        response.end();

        return;
      }

      requests.push({
        credentials: Buffer.from(
          header.replace(/^Basic /u, ""),
          "base64"
        ).toString("utf-8"),
        url: request.url,
      });
      userAgents.push(request.headers["user-agent"] ?? "");
      response.end("proxied");
    });

    server.on("connect", (request, socket) => {
      const header = request.headers["proxy-authorization"] ?? "";

      requests.push({
        credentials: Buffer.from(
          header.replace(/^Basic /u, ""),
          "base64"
        ).toString("utf-8"),
        url: `CONNECT ${request.url ?? ""}`,
      });
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      server.emit("connection", socket);
    });

    server.listen(0, "127.0.0.1", () => {
      const address = Schema.decodeUnknownOption(
        Schema.Struct({ port: Schema.Int })
      )(server.address());

      if (Option.isNone(address)) {
        resume(Effect.die("The fake proxy is not listening on TCP"));

        return;
      }

      const { port } = address.value;

      resume(
        Effect.succeed({
          close: () => {
            server.close();
          },
          port,
          requests,
          userAgents,
        })
      );
    });
  }),
  (proxy) => Effect.sync(proxy.close)
);

const plainTcp = (address: {
  readonly hostname: string;
  readonly port: number;
}): TcpSocket => {
  const socket = tcpConnect(address.port, address.hostname);
  const { readable, writable } = Duplex.toWeb(socket);

  return {
    close: async () => {
      await Promise.resolve(socket.destroy());
    },
    readable,
    startTls: () => plainTcp(address),
    writable,
  };
};

const reusedTcp = (address: {
  readonly hostname: string;
  readonly port: number;
}): TcpSocket => {
  const socket = plainTcp(address);

  return { ...socket, startTls: () => socket };
};

const socketProxy = apifyProxyVia(({ password, server, username }) =>
  Effect.succeed(
    socketHttpClient(reusedTcp, {
      authorization: `Basic ${Buffer.from(`${username}:${Redacted.value(password)}`).toString("base64")}`,
      hostname: new URL(server).hostname,
      port: Number(new URL(server).port),
    })
  )
);

const providers = [
  ["Node", nodeProxy],
  ["Worker sockets", socketProxy],
] as const;

const proxiedGet = (
  route: ProxyRoute,
  settings: Record<string, string>,
  apifyProxy: typeof nodeProxy = nodeProxy,
  url = "http://upstream.test/schedule"
) =>
  Effect.gen(function* getThroughProxy() {
    const proxy = yield* fakeProxy;

    const body = yield* HttpClient.get(url).pipe(
      Effect.flatMap((response) => response.text),
      Effect.provide(
        ProxiedHttpClient.layerHttpClient(route).pipe(
          Layer.provide(apifyProxy),
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                ACTOR_RUN_ID: "run-7.Ab",
                APIFY_PROXY_HOSTNAME: "127.0.0.1",
                APIFY_PROXY_PASSWORD: "p@ss:word",
                APIFY_PROXY_PORT: String(proxy.port),
                ...settings,
              })
            )
          )
        )
      )
    );

    return { body, requests: proxy.requests };
  });

describe("Apify Proxy route", () => {
  it.effect.each(providers)(
    "%s routes through the proxy with the Run's session only",
    ([, provider]) =>
      Effect.gen(function* sessionOnly() {
        const { body, requests } = yield* proxiedGet({}, {}, provider);

        expect(body).toBe("proxied");
        expect(requests).toEqual([
          {
            credentials: "session-run7Ab:p@ss:word",
            url: "http://upstream.test/schedule",
          },
        ]);
      })
  );

  it.effect.each([
    [{}, "session-0f2c9a1e:p@ss:word"],
    [{ session: "run" }, "session-0f2c9a1e:p@ss:word"],
    [{ session: "shared" }, "session-run7Ab:p@ss:word"],
  ] as const)(
    "gives each Run its own session unless the route shares one: %j",
    ([route, credentials]) =>
      Effect.gen(function* runOrShared() {
        const { requests } = yield* proxiedGet(route, {
          SCWRAP_RUN_ID: "0f2c-9a1e",
        });

        expect(requests.map((request) => request.credentials)).toEqual([
          credentials,
        ]);
      })
  );

  it.effect("selects Stack-set groups and the route's country", () =>
    Effect.gen(function* groupsAndCountry() {
      const { requests } = yield* proxiedGet(
        { country: "BR" },
        { SCWRAP_PROXY_COUNTRY: "DE", SCWRAP_PROXY_GROUPS: "RESIDENTIAL" }
      );

      expect(requests.map(({ credentials }) => credentials)).toEqual([
        "groups-RESIDENTIAL,session-run7Ab,country-BR:p@ss:word",
      ]);
    })
  );

  it.effect(
    "Worker sockets tunnel HTTPS through CONNECT with the route's credentials",
    () =>
      Effect.gen(function* tunnel() {
        const { body, requests } = yield* proxiedGet(
          { country: "FR" },
          { SCWRAP_PROXY_GROUPS: "RESIDENTIAL", SCWRAP_RUN_ID: "run-1" },
          socketProxy,
          "https://upstream.test:8443/schedule?week=2"
        );

        expect(body).toBe("proxied");
        expect(requests).toEqual([
          {
            credentials: "groups-RESIDENTIAL,session-run1,country-FR:p@ss:word",
            url: "CONNECT upstream.test:8443",
          },
          { credentials: "", url: "/schedule?week=2" },
        ]);
      })
  );
});
