// @effect-diagnostics asyncFunction:off -- The test calls the relay as the front desk does, with fetch.
// @effect-diagnostics globalFetchInEffect:off -- The relay is a plain HTTP server; fetch plays the front desk's Container request.
// @effect-diagnostics nodeBuiltinImport:off -- The relay is a Node server; its test plays the proxy and an SNI-checking HTTPS origin with Node's own servers.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { TLSSocket } from "node:tls";
import { gzipSync } from "node:zlib";

import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";

import { relayServer } from "../src/proxy-relay.js";
import { relayHeader } from "../src/relay-protocol.js";

const fixture = (name: string) =>
  readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf-8");

const cert = fixture("upstream.test.pem");

const key = fixture("upstream.test.key");

const listening = (server: Server) =>
  Effect.acquireRelease(
    Effect.callback<number>((resume) => {
      server.listen(0, "127.0.0.1", () => {
        // SAFETY: a server listening on a TCP host and port reports an AddressInfo.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Node types address() as string | AddressInfo | null for pipe servers too.
        resume(Effect.succeed((server.address() as AddressInfo).port));
      });
    }),
    () =>
      Effect.sync(() => {
        server.close();
        server.closeAllConnections();
      })
  );

interface OriginRequest {
  readonly body: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly method: string | undefined;
  readonly servername: string | false | null;
  readonly url: string | undefined;
}

const stack = Effect.gen(function* stack() {
  const seen: OriginRequest[] = [];
  const tunnels: { authority: string; credentials: string }[] = [];

  const origin = createHttpsServer({ cert, key }, (request, response) => {
    const parts: Buffer[] = [];

    request.on("data", (part: Buffer) => {
      parts.push(part);
    });
    request.on("end", () => {
      seen.push({
        body: Buffer.concat(parts).toString("utf-8"),
        headers: request.headers,
        method: request.method,
        servername:
          request.socket instanceof TLSSocket
            ? request.socket.servername
            : false,
        url: request.url,
      });

      if (request.url === "/denied") {
        response.writeHead(403, { "x-error-description": "Restricted target" });
        response.end("origin refusal");

        return;
      }

      response.writeHead(201, {
        "content-encoding": "gzip",
        "x-origin": "yes",
      });
      response.end(gzipSync("proxied over TLS"));
    });
  });

  const originPort = yield* listening(origin);

  const proxy = createServer((request, response) => {
    if (request.url === "http://upstream.test/lost") {
      response.setHeader(
        "X-Error-Description",
        "Session failed. private details"
      );
      response.writeHead(502);
    } else {
      response.writeHead(429);
    }

    response.end("upstream body");
  });

  const open = new Set<{ destroy: () => void }>();

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const socket of open) {
        socket.destroy();
      }
    })
  );

  proxy.on("connect", (request, socket) => {
    open.add(socket);

    const credentials = Buffer.from(
      (request.headers["proxy-authorization"] ?? "").replace(/^Basic /u, ""),
      "base64"
    ).toString("utf-8");

    tunnels.push({ authority: request.url ?? "", credentials });

    if (credentials.endsWith(":denied")) {
      socket.end(
        "HTTP/1.1 403 Forbidden\r\nX-Error-Description: Restricted target. private details\r\n\r\n"
      );

      return;
    }

    if (credentials !== "groups-RESIDENTIAL,session-run1:p@ss:word") {
      socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");

      return;
    }

    const upstream = connect(originPort, "127.0.0.1", () => {
      open.add(upstream);
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
  });

  const proxyPort = yield* listening(proxy);
  const relayPort = yield* listening(relayServer({ ca: cert }));

  const relay = (
    password: string,
    target = `https://upstream.test:${originPort}/schedule?week=2`,
    provider = "oxylabs-residential"
  ) =>
    Effect.promise(async () => {
      const response = await fetch(`http://127.0.0.1:${relayPort}/`, {
        body: "q=1",
        headers: {
          [`${relayHeader.forwarded}accept`]: "text/plain",
          [`${relayHeader.forwarded}connection`]: "keep-alive",
          [`${relayHeader.forwarded}sec-fetch-mode`]: "navigate",
          [relayHeader.method]: "POST",
          [relayHeader.provider]: provider,
          [relayHeader.proxy]: `http://${encodeURIComponent("groups-RESIDENTIAL,session-run1")}:${encodeURIComponent(password)}@127.0.0.1:${proxyPort}`,
          [relayHeader.url]: target,
        },
        method: "POST",
      });

      return {
        body: await response.text(),
        error: response.headers.get(relayHeader.error),
        headers: response.headers.get(relayHeader.headers),
        proxyReason: response.headers.get(relayHeader.proxyReason),
        proxyStatus: response.headers.get(relayHeader.proxyStatus),
        relayStatus: response.status,
        status: response.headers.get(relayHeader.status),
      };
    });

  return { originPort, relay, seen, tunnels };
});

describe("proxy relay", () => {
  it.effect(
    "refuses an untrusted HTTPS proxy before sending credentials for either target protocol",
    () =>
      Effect.gen(function* untrusted() {
        const gateway = createHttpsServer({ cert, key });
        const port = yield* listening(gateway);
        const relayPort = yield* listening(relayServer());

        for (const scheme of ["http", "https"]) {
          const response = yield* Effect.promise(
            async () =>
              await fetch(`http://127.0.0.1:${relayPort}/`, {
                headers: {
                  [relayHeader.proxy]: `https://test:password@localhost:${port}`,
                  [relayHeader.url]: `${scheme}://upstream.test/`,
                },
                method: "POST",
              })
          );

          expect(response.status).toBe(502);
          expect(
            decodeURIComponent(response.headers.get(relayHeader.error) ?? "")
          ).toMatch(/certificate/iu);
        }
      }).pipe(Effect.scoped)
  );

  it.effect(
    "tunnels HTTPS through the proxy's CONNECT and speaks TLS with the site's own name",
    () =>
      Effect.gen(function* tunnelled() {
        const { originPort, relay, seen, tunnels } = yield* stack;

        const answer = yield* relay("p@ss:word", undefined, "apify-proxy");

        expect(answer).toMatchObject({
          body: "proxied over TLS",
          error: null,
          relayStatus: 200,
          status: "201",
        });
        expect(JSON.parse(answer.headers ?? "[]")).toContainEqual([
          "x-origin",
          "yes",
        ]);
        expect(answer.headers).not.toContain("content-encoding");
        expect(tunnels).toEqual([
          {
            authority: `upstream.test:${originPort}`,
            credentials: "groups-RESIDENTIAL,session-run1:p@ss:word",
          },
        ]);
        expect(seen).toMatchObject([
          {
            body: "q=1",
            headers: {
              accept: "text/plain",
              "accept-encoding": "gzip, deflate",
              connection: "close",
              "sec-fetch-mode": "navigate",
            },
            method: "POST",
            servername: "upstream.test",
            url: "/schedule?week=2",
          },
        ]);
      }).pipe(Effect.scoped)
  );

  it.effect(
    "distinguishes a refused CONNECT from a TLS origin's identical 403",
    () =>
      Effect.gen(function* denied() {
        const { relay, originPort, seen } = yield* stack;
        const refused = yield* relay("denied");

        expect(refused).toMatchObject({
          body: "",
          proxyReason: "Restricted target",
          proxyStatus: "403",
          relayStatus: 502,
          status: null,
        });
        expect(decodeURIComponent(refused.error ?? "")).toBe(
          "Proxy answered HTTP 403: Restricted target"
        );
        expect(seen).toEqual([]);

        const origin = yield* relay(
          "p@ss:word",
          `https://upstream.test:${originPort}/denied`
        );

        expect(origin).toMatchObject({
          body: "origin refusal",
          error: null,
          proxyReason: null,
          proxyStatus: null,
          status: "403",
        });
        expect(seen[0]?.headers["proxy-authorization"]).toBeUndefined();
      }).pipe(Effect.scoped)
  );

  it.effect(
    "recognizes Oxylabs HTTP session loss and preserves unmarked target responses",
    () =>
      Effect.gen(function* lost() {
        const { relay } = yield* stack;
        const failed = yield* relay("test", "http://upstream.test/lost");

        expect(failed).toMatchObject({
          body: "",
          proxyReason: "Session failed",
          proxyStatus: "502",
          status: null,
        });
        expect(failed.error).not.toContain("private");
        expect(
          yield* relay("test", "http://upstream.test/lost", "apify-proxy")
        ).toMatchObject({
          body: "upstream body",
          error: null,
          proxyStatus: null,
          status: "502",
        });
        expect(
          yield* relay("test", "http://upstream.test/limited")
        ).toMatchObject({
          body: "upstream body",
          error: null,
          proxyStatus: null,
          status: "429",
        });
      }).pipe(Effect.scoped)
  );

  it.effect("breaks off only the answer whose connection resets midway", () =>
    Effect.gen(function* resets() {
      const sockets: Socket[] = [];

      const proxy = createServer((request, response) => {
        sockets.push(request.socket);
        response.writeHead(200);
        response.write("partial");
      });

      const proxyPort = yield* listening(proxy);
      const relayPort = yield* listening(relayServer());

      const response = yield* Effect.promise(
        async () =>
          await fetch(`http://127.0.0.1:${relayPort}/`, {
            headers: {
              [relayHeader.proxy]: `http://test:password@127.0.0.1:${proxyPort}`,
              [relayHeader.url]: "http://upstream.test/",
            },
            method: "POST",
          })
      );

      expect(response.headers.get(relayHeader.status)).toBe("200");
      sockets[0]?.resetAndDestroy();

      const body = yield* Effect.exit(
        Effect.tryPromise(async () => await response.text())
      );

      expect(Exit.isFailure(body)).toBe(true);
    }).pipe(Effect.scoped)
  );

  it.effect(
    "answers a refused tunnel with the proxy's status, not a body",
    () =>
      Effect.gen(function* refused() {
        const { relay, seen } = yield* stack;

        const answer = yield* relay("wrong");

        expect(answer.relayStatus).toBe(502);
        expect(decodeURIComponent(answer.error ?? "")).toContain("HTTP 407");
        expect(seen).toEqual([]);
      }).pipe(Effect.scoped)
  );
});
