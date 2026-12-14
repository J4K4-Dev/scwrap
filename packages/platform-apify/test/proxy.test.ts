// @effect-diagnostics asyncFunction:off -- The fake front desk is a Promise-based RPC stub, as on an instance.
// @effect-diagnostics nodeBuiltinImport:off -- A raw node:http server plays the forward proxy and reads its absolute-form request line.
import { once } from "node:events";
import { createServer } from "node:http";

import { describe, expect, it } from "@effect/vitest";
import { Connection, ProxiedHttpClient } from "@scwrap/domain";
import type { InstanceCredentialsService, ProxyRoute } from "@scwrap/domain";
import {
  ConfigProvider,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Schema,
} from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import { apifyProxy as nodeProxy } from "../src/node.js";
import { apifyProxy as workerProxy } from "../src/worker.js";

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

const proxiedGet = (
  route: ProxyRoute,
  settings: Record<string, string>,
  url = "http://upstream.test/schedule"
) =>
  Effect.gen(function* getThroughProxy() {
    const proxy = yield* fakeProxy;

    const body = yield* HttpClient.get(url).pipe(
      Effect.flatMap((response) => response.text),
      Effect.provide(
        ProxiedHttpClient.layerHttpClient(route).pipe(
          Layer.provide(nodeProxy),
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
  it.effect("routes through the proxy with the Run's session only", () =>
    Effect.gen(function* sessionOnly() {
      const { body, requests } = yield* proxiedGet({}, {});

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
});

interface FrontDeskCall {
  readonly connection: string;
  readonly body: string;
  readonly method: string;
  readonly route: ProxyRoute;
  readonly url: string;
}

const unexpected = async () =>
  await Promise.reject(new Error("Unexpected front desk call"));

const frontDesk = (calls: FrontDeskCall[]): InstanceCredentialsService => ({
  aiFetch: unexpected,
  browserOpen: unexpected,
  firecrawlFetch: unexpected,
  managedFetch: unexpected,
  proxyFetch: async (connection, request, route) => {
    calls.push({
      body: await request.text(),
      connection,
      method: request.method,
      route,
      url: request.url,
    });

    return new Response("relayed", { status: 203 });
  },
});

const workerPost = HttpClient.execute(
  HttpClientRequest.post("https://upstream.test/search?q=1").pipe(
    HttpClientRequest.bodyText("term=open")
  )
).pipe(
  Effect.flatMap((response) =>
    response.text.pipe(
      Effect.map((text) => ({ status: response.status, text }))
    )
  ),
  Effect.provide(
    ProxiedHttpClient.layerHttpClient({ country: "BR" }).pipe(
      Layer.provide(workerProxy({ connection: "brazil" }))
    )
  )
);

describe("apifyProxy for Workers", () => {
  it.effect(
    "sends every request, HTTPS included, through the named apify-proxy connection with its route",
    () =>
      Effect.gen(function* throughFrontDesk() {
        const calls: FrontDeskCall[] = [];

        const response = yield* workerPost.pipe(
          Effect.provide(Connection.frontDesk(frontDesk(calls)))
        );

        expect(response).toEqual({ status: 203, text: "relayed" });
        expect(calls).toEqual([
          {
            body: "term=open",
            connection: "brazil",
            method: "POST",
            route: { country: "BR" },
            url: "https://upstream.test/search?q=1",
          },
        ]);
      })
  );

  it.effect(
    "hands the front desk a request without the caller's abort signal, which Workers RPC cannot carry",
    () =>
      Effect.gen(function* interruptedCaller() {
        const received = yield* Deferred.make<Request>();

        const fiber = yield* workerPost.pipe(
          Effect.provide(
            Connection.frontDesk({
              aiFetch: unexpected,
              browserOpen: unexpected,
              firecrawlFetch: unexpected,
              managedFetch: unexpected,
              proxyFetch: async (_connection, request) => {
                Deferred.doneUnsafe(received, Effect.succeed(request));
                await once(new EventTarget(), "never");

                return new Response();
              },
            })
          ),
          Effect.forkChild
        );

        const request = yield* Deferred.await(received);
        yield* Fiber.interrupt(fiber);

        expect(request.signal.aborted).toBe(false);
      })
  );

  it.effect("fails every request with Connection.local", () =>
    Effect.gen(function* outsideInstance() {
      const error = yield* Effect.flip(
        workerPost.pipe(Effect.provide(Connection.local))
      );

      expect(error.message).toContain("platform-apify/node");
    })
  );
});
