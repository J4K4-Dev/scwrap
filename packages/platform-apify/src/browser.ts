import { Browser } from "@scwrap/browser";
import type { BrowserOptions } from "@scwrap/browser";
import { Effect, Layer, Redacted } from "effect";
import type * as Playwright from "playwright";

import { proxyConfiguration } from "./proxy.js";

const importEffectPlaywright = Effect.promise(
  // oxlint-disable-next-line typescript/promise-function-async -- A dynamic import keeps Playwright out of Actors that never open a Browser.
  () => import("effect-playwright")
);

export const scopedBrowserLayer = (
  connect: (chromium: typeof Playwright.chromium) => Promise<{
    readonly close: () => Promise<void>;
    readonly newContext: (
      options?: Playwright.BrowserContextOptions
    ) => Promise<Playwright.BrowserContext>;
  }>
) =>
  Layer.succeed(Browser, {
    open: Effect.fnUntraced(function* openBrowser(
      contextOptions?: BrowserOptions
    ) {
      const { Playwright: EffectPlaywright } = yield* importEffectPlaywright;

      const failure = (cause: unknown) =>
        new EffectPlaywright.PlaywrightError({ cause, reason: "Unknown" });

      const { proxyRoute: route, ...rest } = contextOptions ?? {};
      const options: Playwright.BrowserContextOptions = rest;

      const configuration =
        route === undefined
          ? undefined
          : yield* proxyConfiguration(route).pipe(Effect.mapError(failure));

      if (configuration !== undefined) {
        options.proxy = {
          password: Redacted.value(configuration.password),
          server: configuration.server,
          username: configuration.username,
        };
        yield* Effect.annotateCurrentSpan(configuration.egress);
      }

      const { chromium } = yield* Effect.tryPromise({
        catch: failure,
        // oxlint-disable-next-line typescript/promise-function-async -- A dynamic import keeps Playwright out of Actors that never open a Browser.
        try: () => import("playwright"),
      });

      const browser = yield* Effect.acquireRelease(
        Effect.tryPromise({
          catch: failure,
          // oxlint-disable-next-line typescript/promise-function-async -- Playwright exposes a Promise API; Effect owns execution.
          try: () => connect(chromium),
        }),
        (connection) =>
          Effect.tryPromise(connection.close.bind(connection)).pipe(
            Effect.ignore
          )
      );

      const context = yield* Effect.acquireRelease(
        Effect.tryPromise({
          catch: failure,
          try: browser.newContext.bind(browser, options),
        }),
        (opened) =>
          Effect.tryPromise(opened.close.bind(opened)).pipe(Effect.ignore)
      );

      return EffectPlaywright.makeBrowserContext(context);
    }),
  });

export const cdpBrowserLayer = (session: {
  readonly endpoint: string;
  readonly headers?: Readonly<Record<string, string>>;
}) =>
  // oxlint-disable-next-line typescript/promise-function-async -- Playwright exposes a Promise API; the Browser Layer owns execution and cleanup.
  scopedBrowserLayer((chromium) =>
    chromium.connectOverCDP(session.endpoint, {
      ...(session.headers === undefined
        ? undefined
        : { headers: { ...session.headers } }),
      timeout: 20_000,
    })
  );
