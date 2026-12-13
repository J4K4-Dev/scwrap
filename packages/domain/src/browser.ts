import { Context, Effect, Layer } from "effect";
import type { Duration, Scope } from "effect";

import { BrowserError } from "./browser-error.js";
import {
  builtProviders,
  candidatesFor,
  fallbackAnnotation,
  warnFallback,
} from "./fallback.js";
import type { ProviderInfo, ProviderOptionsArgument } from "./fallback.js";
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

interface Opening<Country extends Code> extends ProviderInfo {
  readonly open: OpenIn<Country>;
}

const key = "@scwrap/domain/Browser";

const opening = <Country extends Code>() =>
  Context.Service<Browser<Country>, Opening<Country>>(key);

// oxlint-disable-next-line typescript/no-explicit-any -- a constraint only: Browser<never> accepts a provider of any countries, and Layer.Error and Layer.Services read each provider's own types.
type AnyBrowserLayer = Layer.Layer<Browser<never>, any, any>;

type CoveredBy<L> =
  L extends Layer.Layer<Browser<infer Country>, infer _E, infer _R>
    ? Country
    : never;

const openFirst = (
  providers: readonly Opening<Code>[],
  location: Code | undefined,
  options: BrowserOptions
) => {
  const candidates = candidatesFor(providers, location);

  const attempt = (
    index: number,
    failures: readonly string[]
  ): Effect.Effect<Page, BrowserError, Scope.Scope> => {
    const candidate = candidates[index];

    if (candidate === undefined) {
      return Effect.fail(
        new BrowserError({
          operation: "open",
          reason:
            failures.length === 0
              ? `no Browser provider covers ${location ?? "any location"}`
              : failures.join("; "),
        })
      );
    }

    return candidate.provider.open(location, options).pipe(
      Effect.tap(() =>
        Effect.annotateCurrentSpan({
          "browser.provider": candidate.name,
          ...fallbackAnnotation(failures),
        })
      ),
      Effect.catchTag("BrowserError", ({ reason }) =>
        warnFallback(candidates, index, "open a browser", reason).pipe(
          Effect.andThen(
            attempt(index + 1, [...failures, `${candidate.name}: ${reason}`])
          )
        )
      )
    );
  };

  return attempt(0, []).pipe(Effect.withSpan("Browser.firstAvailable"));
};

export class Browser<
  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- Covered is a phantom: it names the countries a requirement needs or a provider opens browsers in.
  out Covered extends Code = Code,
> extends Context.Service<Browser, Opening<Code>>()(key) {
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
    open: OpenIn<Country>,
    ...[options]: ProviderOptionsArgument<Country, readonly []>
  ) =>
    Layer.succeed(opening<Country>(), {
      countries: options?.countries ?? [],
      open,
      provider: options?.provider,
    });

  static readonly firstAvailable = <
    const Providers extends readonly [
      AnyBrowserLayer,
      AnyBrowserLayer,
      ...AnyBrowserLayer[],
    ],
  >(
    ...providers: Providers
  ): Layer.Layer<
    Browser<CoveredBy<Providers[number]>>,
    Layer.Error<Providers[number]>,
    Layer.Services<Providers[number]>
  > =>
    Layer.effect(
      opening<Code>(),
      Effect.map(
        builtProviders<
          Layer.Error<Providers[number]>,
          Layer.Services<Providers[number]>,
          Opening<Code>
        >(providers, opening<Code>()),
        (opened) => ({
          open: (location: Code | undefined, options: BrowserOptions) =>
            openFirst(opened, location, options),
        })
      )
    );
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
