import { Browser, BrowserError } from "@scwrap/domain";
import type {
  BrowserOptions,
  CountryCode,
  Page,
  ProviderOptions,
} from "@scwrap/domain";
import { Duration, Effect } from "effect";
import type { Scope } from "effect";
// @effect-diagnostics asyncFunction:off -- This module is the boundary that wraps Playwright's Promise API in Effect.
import type * as Playwright from "playwright-core";

type Code = typeof CountryCode.Type;

type Operation = (typeof BrowserError.fields.operation)["Type"];

interface ContextOptions {
  timezoneId?: string;
  userAgent?: string;
}

const failure = (operation: Operation) => (cause: unknown) =>
  new BrowserError({
    operation,
    reason: cause instanceof Error ? cause.message : String(cause),
  });

const pageOf = (raw: Playwright.Page): Page => ({
  click: (selector) =>
    Effect.tryPromise({
      catch: failure("click"),
      try: raw.locator(selector).click.bind(raw.locator(selector), {}),
    }),
  evaluate: <A, Arg>(script: (arg: Arg) => A, arg?: Arg) =>
    Effect.tryPromise({
      catch: failure("evaluate"),
      // oxlint-disable-next-line typescript/promise-function-async -- evaluate's Promise is the boundary this Effect wraps.
      try: () =>
        // SAFETY: Playwright serializes the script and its argument into the page and resolves with the script's awaited result.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Playwright's Unboxed argument type cannot be named for a generic Arg.
        raw.evaluate<Awaited<A>, never>(script as never, arg as never),
    }),
  goto: (url, options) =>
    Effect.tryPromise({
      catch: failure("goto"),
      try: raw.goto.bind(raw, url, {
        waitUntil: options?.waitUntil ?? "load",
      }),
    }).pipe(Effect.map((response) => response?.status() ?? 0)),
  waitFor: (predicate, arg) =>
    Effect.tryPromise({
      catch: failure("waitFor"),
      try: async () => {
        // SAFETY: as for evaluate, Playwright serializes the predicate and its argument into the page.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Playwright's Unboxed argument type cannot be named for a generic Arg.
        await raw.waitForFunction(predicate as never, arg as never);
      },
    }),
});

const contextOptions = (options: BrowserOptions) => {
  const context: ContextOptions = {};

  if (options.timezoneId !== undefined) {
    context.timezoneId = options.timezoneId;
  }

  if (options.userAgent !== undefined) {
    context.userAgent = options.userAgent;
  }

  return context;
};

export const openPlaywrightPage = Effect.fnUntraced(function* openPage(
  connect: () => Promise<Playwright.Browser>,
  options: BrowserOptions,
  prepare: (
    context: Playwright.BrowserContext
  ) => Effect.Effect<void, BrowserError, Scope.Scope>
) {
  const browser = yield* Effect.acquireRelease(
    Effect.tryPromise({ catch: failure("open"), try: connect }),
    (opened) =>
      Effect.tryPromise(opened.close.bind(opened, {})).pipe(Effect.ignore)
  );

  const context = yield* Effect.acquireRelease(
    Effect.tryPromise({
      catch: failure("open"),
      try: browser.newContext.bind(browser, contextOptions(options)),
    }),
    (opened) =>
      Effect.tryPromise(opened.close.bind(opened, {})).pipe(Effect.ignore)
  );

  yield* prepare(context);

  const raw = yield* Effect.tryPromise({
    catch: failure("open"),
    try: context.newPage.bind(context),
  });

  raw.setDefaultTimeout(Duration.toMillis(options.timeout ?? "10 seconds"));

  return pageOf(raw);
});

export const playwrightBrowser = <Country extends Code = never>(
  options: {
    readonly connect: (
      location: Country | undefined
    ) => Promise<Playwright.Browser>;
    readonly prepare?: (
      context: Playwright.BrowserContext
    ) => Effect.Effect<void, BrowserError, Scope.Scope>;
  } & ProviderOptions<Country, readonly []>
) =>
  Browser.layer<Country>(
    (location, browserOptions) =>
      openPlaywrightPage(
        options.connect.bind(undefined, location),
        browserOptions,
        options.prepare ?? (() => Effect.void)
      ),
    // SAFETY: options is ProviderOptions<Country>, which is what Browser.layer takes for Country; TypeScript cannot resolve the condition for a generic Country.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the same conditional type on both sides.
    ...([options] as never)
  );
