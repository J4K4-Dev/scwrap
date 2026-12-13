import { Context, Effect, Layer } from "effect";

import type { CountryCode } from "./proxied-http-client.js";

type Code = typeof CountryCode.Type;

export type Coverage = "all" | readonly Code[];

export interface ProviderInfo {
  readonly countries?: Coverage | undefined;
  readonly provider?: string | undefined;
}

type Countries<Country extends Code> = [Country] extends [never]
  ? readonly []
  : Code extends Country
    ? "all"
    : readonly [Country, ...Country[]];

export type ProviderOptions<Country extends Code, Default extends Coverage> = {
  readonly provider?: string;
} & (Countries<Country> extends Default
  ? { readonly countries?: Countries<Country> }
  : { readonly countries: Countries<Country> });

export type ProviderOptionsArgument<
  Country extends Code,
  Default extends Coverage,
> =
  object extends ProviderOptions<Country, Default>
    ? [options?: ProviderOptions<Country, Default>]
    : [options: ProviderOptions<Country, Default>];

const coversCountry = (
  coverage: Coverage | undefined,
  country: Code | undefined
) =>
  country === undefined ||
  coverage === undefined ||
  coverage === "all" ||
  coverage.includes(country);

export const candidatesFor = <P extends ProviderInfo>(
  providers: readonly P[],
  country: Code | undefined
) =>
  providers.flatMap((provider, index) =>
    coversCountry(provider.countries, country)
      ? [{ name: provider.provider ?? `provider ${index + 1}`, provider }]
      : []
  );

export const builtProviders = Effect.fnUntraced(function* builtProviders<
  E,
  R,
  S,
>(
  providers: readonly Layer.Layer<never, E, R>[],
  tag: Context.Key<unknown, S>
) {
  const built: S[] = [];

  for (const provider of providers) {
    const context = yield* Layer.build(provider);

    built.push(Context.getUnsafe(context, tag));
  }

  return built;
});

export const fallbackAnnotation = (failures: readonly string[]) =>
  failures.length === 0 ? {} : { "provider.fallback": failures.join("; ") };

export const warnFallback = (
  candidates: readonly { readonly name: string }[],
  index: number,
  task: string,
  reason: string
) => {
  const failed = candidates[index]?.name ?? `provider ${index + 1}`;
  const next = candidates[index + 1];

  return next === undefined
    ? Effect.void
    : Effect.logWarning(
        `${failed} could not ${task}; falling back to ${next.name}`
      ).pipe(
        Effect.annotateLogs({
          "provider.failed": failed,
          "provider.reason": reason,
        })
      );
};
