// @effect-diagnostics asyncFunction:off -- The fake front desk is a Promise-based RPC stub, as on an instance.
import { describe, expect, it } from "@effect/vitest";
import { Browser, Connection } from "@scwrap/domain";
import type {
  BrowserOpenOptions,
  FrontDeskBrowserProvider,
  InstanceCredentialsService,
} from "@scwrap/domain";
import { ConfigProvider, Effect, Layer } from "effect";

import { browserRun } from "../src/browser-run.js";
import { browserUse } from "../src/browser-use.js";
import { oxylabsBrowser } from "../src/oxylabs-browser.js";
import { surfsky } from "../src/surfsky.js";

const frontDesk = (refused?: FrontDeskBrowserProvider) => {
  const events: string[] = [];

  const opened: {
    connection: string;
    options: BrowserOpenOptions;
    provider: FrontDeskBrowserProvider;
  }[] = [];

  const service: InstanceCredentialsService = {
    aiFetch: async () => await Promise.reject(new Error("Unexpected AI call")),
    browserOpen: async (provider, connection, options) => {
      opened.push({ connection, options, provider });

      if (provider === refused) {
        return await Promise.reject(new Error(`${provider} quota exhausted`));
      }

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
    managedFetch: async () =>
      await Promise.reject(new Error("Unexpected managed call")),
    proxyFetch: async () =>
      await Promise.reject(new Error("Unexpected proxy call")),
  };

  return { events, layer: Connection.frontDesk(service), opened };
};

describe("Browser providers through a connection", () => {
  it.effect(
    "closes failed remote attempts immediately and skips uncovered locations",
    () =>
      Effect.gen(function* remoteAttempts() {
        const desk = frontDesk("browser-use");

        const providers = Browser.firstAvailable(
          surfsky({ connection: "research" }),
          oxylabsBrowser(),
          browserUse()
        ).pipe(Layer.provide(desk.layer));

        yield* Effect.flip(
          Browser.openIn({ location: "DE" }).pipe(Effect.provide(providers))
        );
        expect(desk.events.filter((event) => event === "closed")).toHaveLength(
          2
        );
        yield* Effect.flip(
          Browser.openIn({ location: "FR" }).pipe(Effect.provide(providers))
        );
        expect(desk.opened.slice(0, 2)).toEqual([
          {
            connection: "research",
            options: { country: "DE" },
            provider: "surfsky",
          },
          {
            connection: "default",
            options: { country: "DE" },
            provider: "oxylabs-browser",
          },
        ]);
        expect(desk.opened.slice(2).map(({ provider }) => provider)).toEqual([
          "browser-use",
          "browser-use",
        ]);
      }).pipe(Effect.scoped)
  );

  it.effect(
    "open Browser Use on the named connection with the page's location and timeout, and close the session when the page fails",
    () =>
      Effect.gen(function* throughFrontDesk() {
        const desk = frontDesk();

        const failure = yield* Effect.flip(
          Browser.openIn({ location: "DE" }).pipe(
            Effect.scoped,
            Effect.provide(
              browserUse({ connection: "research", timeoutMinutes: 4 }).pipe(
                Layer.provide(desk.layer)
              )
            )
          )
        );

        expect(failure._tag).toBe("BrowserError");
        expect(desk.opened).toEqual([
          {
            connection: "research",
            options: { country: "DE", timeoutMinutes: 4 },
            provider: "browser-use",
          },
        ]);
        expect(desk.events.at(-1)).toBe("closed");
      })
  );

  it.effect("open Browser Run on the default connection", () =>
    Effect.gen(function* browserRunThroughFrontDesk() {
      const desk = frontDesk();

      yield* Effect.flip(
        Browser.open().pipe(
          Effect.scoped,
          Effect.provide(browserRun().pipe(Layer.provide(desk.layer)))
        )
      );

      const outside = yield* Effect.flip(
        Browser.open().pipe(
          Effect.scoped,
          Effect.provide(browserRun().pipe(Layer.provide(Connection.local)))
        )
      );

      expect(desk.opened).toEqual([
        { connection: "default", options: {}, provider: "browser-run" },
      ]);
      expect(outside.reason).toContain("only inside a Scwrap instance");
    })
  );

  it.effect(
    "read Browser Use's key from the environment with Connection.local",
    () =>
      Effect.gen(function* outsideInstance() {
        const failure = yield* Effect.flip(
          Browser.open().pipe(
            Effect.scoped,
            Effect.provide(browserUse().pipe(Layer.provide(Connection.local))),
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown({})
            )
          )
        );

        expect(failure.reason).toContain(
          "reads BROWSER_USE_API_KEY from the environment"
        );
      })
  );

  it.effect(
    "fall back from Browser Use to Browser Run only for a page without a location",
    () =>
      Effect.gen(function* fallsBack() {
        const desk = frontDesk("browser-use");

        const providers = Browser.firstAvailable(
          browserUse(),
          browserRun()
        ).pipe(Layer.provide(desk.layer));

        yield* Effect.flip(
          Browser.open().pipe(Effect.scoped, Effect.provide(providers))
        );

        const located = yield* Effect.flip(
          Browser.openIn({ location: "DE" }).pipe(
            Effect.scoped,
            Effect.provide(providers)
          )
        );

        expect(desk.opened.map(({ provider }) => provider)).toEqual([
          "browser-use",
          "browser-run",
          "browser-use",
        ]);
        expect(located.reason).toBe(
          "browser-use/default: browser-use quota exhausted"
        );
      })
  );
});
