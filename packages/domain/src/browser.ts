import { Context, Effect, Layer } from "effect";
import type { Duration, Scope } from "effect";

import type { BrowserError } from "./browser-error.js";
import { httpStatusFailure } from "./http-failure.js";
import type { CountryCode } from "./proxied-http-client.js";

type Code = typeof CountryCode.Type;

export interface NavigationOptions {
  readonly waitUntil?: "commit" | "domcontentloaded" | "load" | "networkidle";
}

export interface Page {
  readonly goto: (
    url: string,
    options?: NavigationOptions
  ) => Effect.Effect<number, BrowserError>;
  readonly evaluate: <A, Arg = undefined>(
    script: (arg: Arg) => A,
    arg?: Arg
  ) => Effect.Effect<Awaited<A>, BrowserError>;
  readonly click: (selector: string) => Effect.Effect<void, BrowserError>;
  readonly waitFor: <Arg = undefined>(
    predicate: string | ((arg: Arg) => boolean),
    arg?: Arg
  ) => Effect.Effect<void, BrowserError>;
}

export interface BrowserOptions {
  readonly timeout?: Duration.Input;
  readonly timezoneId?: string;
  readonly userAgent?: string;
}

type OpenIn<Country extends Code> = (
  location: Country | undefined,
  options: BrowserOptions
) => Effect.Effect<Page, BrowserError, Scope.Scope>;

const key = "@scwrap/domain/Browser";

const opening = <Country extends Code>() =>
  Context.Service<Browser<Country>, { readonly open: OpenIn<Country> }>(key);

export class Browser<
  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- Covered is a phantom: it names the countries a requirement needs or a provider opens browsers in.
  out Covered extends Code = Code,
> extends Context.Service<Browser, { readonly open: OpenIn<Code> }>()(key) {
  declare readonly countries: Covered;

  static readonly open = (options: BrowserOptions = {}) =>
    opening<never>().use((browser) => browser.open(undefined, options));

  static readonly openIn = <Country extends Code>(
    options: BrowserOptions & { readonly location: Country }
  ) =>
    opening<Country>().use((browser) =>
      browser.open(options.location, options)
    );

  static readonly layer = <Country extends Code = never>(
    open: OpenIn<Country>
  ) => Layer.succeed(opening<Country>(), { open });
}

export const navigate = Effect.fn("Browser.navigate")(function* navigate(
  page: Page,
  url: string,
  source: string,
  options?: NavigationOptions
) {
  const status = yield* page.goto(url, options);

  return status >= 200 && status < 300
    ? status
    : yield* httpStatusFailure(status, `${source} answered ${status}`);
});

export const clickUntilChanged = Effect.fn("Browser.clickUntilChanged")(
  function* clickUntilChanged<E>(
    page: Page,
    selector: string,
    signature: () => string,
    onStall: () => E
  ) {
    const before = yield* page.evaluate(signature);

    yield* page.click(selector);

    yield* page
      .waitFor(`(${String(signature)})() !== ${JSON.stringify(before)}`)
      .pipe(Effect.mapError(onStall));
  }
);
