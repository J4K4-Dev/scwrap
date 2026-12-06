// @effect-diagnostics asyncFunction:off -- The fake front desk is a Promise-based RPC stub, as on an instance.
import { describe, expect, it } from "@effect/vitest";
import { Browser, InstanceCredentials } from "@scwrap/domain";
import type {
  FrontDeskBrowserProvider,
  InstanceCredentialsService,
} from "@scwrap/domain";
import { ConfigProvider, Effect, Option } from "effect";

import { browserRun } from "../src/browser-run.js";
import { browserUse, browserUseWith } from "../src/browser-use.js";

type BrowserOptions = Parameters<InstanceCredentialsService["browserOpen"]>[1];

const frontDesk = () => {
  const events: string[] = [];

  const opened: {
    options: BrowserOptions;
    provider: FrontDeskBrowserProvider;
  }[] = [];

  const service: InstanceCredentialsService = {
    aiFetch: async () => await Promise.reject(new Error("Unexpected AI call")),
    browserOpen: async (provider, options) => {
      opened.push({ options, provider });

      return await Promise.resolve({
        session: {
          close: async () => {
            events.push("closed");

            await Promise.resolve();
          },
          fetch: async () => {
            events.push("cdp");

            return await Promise.reject(new Error("no CDP endpoint in tests"));
          },
        },
        sessionId: provider === "browser-use" ? "session-1" : null,
      });
    },
    firecrawlFetch: async () =>
      await Promise.reject(new Error("Unexpected Firecrawl call")),
    proxyFetch: async () =>
      await Promise.reject(new Error("Unexpected proxy call")),
  };

  return { events, opened, service };
};

describe("Browser providers inside an instance", () => {
  it.effect(
    "open Browser Use through the front desk with the page's location and timeout, and close the session when the page fails",
    () =>
      Effect.gen(function* throughFrontDesk() {
        const desk = frontDesk();

        const failure = yield* Effect.flip(
          Browser.openIn({ location: "DE" }).pipe(
            Effect.scoped,
            Effect.provide(browserUseWith({ timeoutMinutes: 4 })),
            Effect.provideService(
              InstanceCredentials,
              Option.some(desk.service)
            )
          )
        );

        expect(failure._tag).toBe("BrowserError");
        expect(desk.opened).toEqual([
          {
            options: { country: "DE", timeoutMinutes: 4 },
            provider: "browser-use",
          },
        ]);
        expect(desk.events.at(-1)).toBe("closed");
      })
  );

  it.effect("open Browser Run only through the front desk", () =>
    Effect.gen(function* browserRunThroughFrontDesk() {
      const desk = frontDesk();

      yield* Effect.flip(
        Browser.open().pipe(
          Effect.scoped,
          Effect.provide(browserRun),
          Effect.provideService(InstanceCredentials, Option.some(desk.service))
        )
      );

      const outside = yield* Effect.flip(
        Browser.open().pipe(Effect.scoped, Effect.provide(browserRun))
      );

      expect(desk.opened).toEqual([{ options: {}, provider: "browser-run" }]);
      expect(outside.reason).toContain("front desk");
    })
  );

  it.effect("keep Browser Use's own key outside an instance", () =>
    Effect.gen(function* outsideInstance() {
      const failure = yield* Effect.flip(
        Browser.open().pipe(
          Effect.scoped,
          Effect.provide(browserUse),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({})
          )
        )
      );

      expect(failure.reason).toBe("Browser Use is not configured");
    })
  );
});
