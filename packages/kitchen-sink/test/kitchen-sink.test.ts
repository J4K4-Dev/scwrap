import { describe, expect, it } from "@effect/vitest";
import { Browser, BrowserError, ProxiedHttpClient } from "@scwrap/domain";
import { FakeSite, ScraperTest } from "@scwrap/domain/testing";
import { Firecrawl } from "@scwrap/firecrawl";
import { ConfigProvider, Effect, Layer } from "effect";
import { DecisionModel } from "effect/ai";
import { HttpClient, HttpClientResponse } from "effect/http";

import { KitchenSink, KitchenSinkLive } from "../src/index.js";

const ipEcho = "https://api.ipify.org/?format=json";

const echo = (ip: string) =>
  FakeSite.layer({ [ipEcho]: JSON.stringify({ ip }) });

const browserDown = Browser.layer(() =>
  Effect.fail(new BrowserError({ operation: "open", reason: "no browser" }))
);

const modelDown = Layer.effect(
  DecisionModel.DecisionModel,
  Effect.fail(new BrowserError({ operation: "open", reason: "no model" }))
);

const kitchenSink = (proxiedIp: string) =>
  KitchenSinkLive({
    browserRun: browserDown,
    browserUse: browserDown,
    decisionModel: modelDown,
    firecrawl: Layer.succeed(Firecrawl, {
      map: () => Effect.die("Unexpected Firecrawl map"),
      scrape: () => Effect.die("Unexpected Firecrawl scrape"),
    }),
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        echo("192.0.2.1"),
        ProxiedHttpClient.layer(() =>
          Effect.succeed(
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({ ip: proxiedIp })
                )
              )
            )
          )
        )
      )
    )
  );

const settings = ConfigProvider.fromUnknown({
  CLOUDFLARE_ACCOUNT_ID: "0123abcd",
  SCWRAP_CAPTCHA_GATEWAY_ID: "scwrap-captcha",
  SCWRAP_RUN_ID: "run-1",
});

const statuses = (items: readonly { check: string; status: string }[]) =>
  Object.fromEntries(items.map(({ check, status }) => [check, status]));

describe("KitchenSink", () => {
  it.effect(
    "reports every check as an item and keeps running past failed Capabilities",
    () =>
      Effect.gen(function* reports() {
        const { failure, items } = yield* ScraperTest.run(KitchenSink, {}).pipe(
          Effect.provide(kitchenSink("203.0.113.7")),
          Effect.provideService(ConfigProvider.ConfigProvider, settings)
        );

        expect(failure).toBeNull();
        expect(statuses(items)).toEqual({
          "browser-run": "failed",
          "browser-use": "skipped",
          "captcha-templates": "passed",
          firecrawl: "skipped",
          http: "passed",
          proxy: "passed",
          settings: "passed",
          "workers-ai": "failed",
        });
        expect(items.find(({ check }) => check === "browser-run")?.detail).toBe(
          "BrowserError: no browser"
        );
      })
  );

  it.effect(
    "fails the proxy check when the proxy leaves from the direct address",
    () =>
      Effect.gen(function* sameAddress() {
        const { items } = yield* ScraperTest.run(KitchenSink, {
          checks: ["proxy", "settings"],
        }).pipe(
          Effect.provide(kitchenSink("192.0.2.1")),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({})
          )
        );

        expect(statuses(items)).toMatchObject({
          http: "skipped",
          proxy: "failed",
          settings: "failed",
        });
      })
  );
});
