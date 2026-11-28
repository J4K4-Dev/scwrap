// @effect-diagnostics nodeBuiltinImport:off -- A raw node:http server plays the forward proxy and reads its absolute-form request line.
import { createServer } from "node:http";

import { describe, expect, it } from "@effect/vitest";
import { Browser } from "@scwrap/browser";
import { ProxiedHttpClient } from "@scwrap/domain";
import type { ProxyRoute } from "@scwrap/domain";
import { ConfigProvider, Effect, Layer, Option, Schema } from "effect";
import { HttpClient } from "effect/http";

import { scopedBrowserLayer } from "../src/browser.js";
import { apifyProxy } from "../src/proxy.js";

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

      if (header === "") {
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

const proxiedGet = (route: ProxyRoute, settings: Record<string, string>) =>
  Effect.gen(function* getThroughProxy() {
    const proxy = yield* fakeProxy;

    const body = yield* HttpClient.get("http://upstream.test/schedule").pipe(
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
  it.effect(
    "routes Browser navigation through the authenticated country and Run session",
    () =>
      Effect.gen(function* browserProxy() {
        const proxy = yield* fakeProxy;

        // oxlint-disable-next-line typescript/promise-function-async -- Playwright exposes a native Promise launch boundary.
        const host = scopedBrowserLayer((chromium) =>
          chromium.launch({
            args: ["--no-sandbox"],
            channel: "chrome",
            headless: true,
          })
        );

        const result = yield* Effect.gen(function* navigate() {
          const browser = yield* Browser;

          const context = yield* browser.open({
            proxyRoute: { country: "FR" },
            userAgent: "Scwrap-browser-test",
          });

          const page = yield* context.newPage;

          const response = yield* page.use(
            // oxlint-disable-next-line typescript/promise-function-async -- effect-playwright's goto drops the response this test reads.
            (raw) =>
              raw.goto("http://upstream.test/schedule", { timeout: 10_000 })
          );

          return response?.status();
        }).pipe(
          Effect.scoped,
          Effect.provide([
            host,
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                ACTOR_RUN_ID: "browser-7.Ab",
                APIFY_PROXY_HOSTNAME: "127.0.0.1",
                APIFY_PROXY_PASSWORD: "p@ss:word",
                APIFY_PROXY_PORT: String(proxy.port),
                SCWRAP_PROXY_GROUPS: "RESIDENTIAL",
              })
            ),
          ])
        );

        expect(result).toBe(200);
        expect(proxy.userAgents).toContain("Scwrap-browser-test");
        expect(
          proxy.requests.filter(
            (request) => request.url === "http://upstream.test/schedule"
          )
        ).toEqual([
          {
            credentials:
              "groups-RESIDENTIAL,session-browser7Ab,country-FR:p@ss:word",
            url: "http://upstream.test/schedule",
          },
        ]);
      })
  );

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
