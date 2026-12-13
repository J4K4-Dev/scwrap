import { Context, Effect, Layer, Predicate, Ref, Schema } from "effect";
import type { Scope } from "effect";
import { HttpClient } from "effect/http";
import type {
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import {
  builtProviders,
  candidatesFor,
  fallbackAnnotation,
  warnFallback,
} from "./fallback.js";
import type { ProviderInfo, ProviderOptionsArgument } from "./fallback.js";

export const CountryCode = Schema.Literals([
  "AD",
  "AE",
  "AF",
  "AG",
  "AI",
  "AL",
  "AM",
  "AO",
  "AQ",
  "AR",
  "AS",
  "AT",
  "AU",
  "AW",
  "AX",
  "AZ",
  "BA",
  "BB",
  "BD",
  "BE",
  "BF",
  "BG",
  "BH",
  "BI",
  "BJ",
  "BL",
  "BM",
  "BN",
  "BO",
  "BQ",
  "BR",
  "BS",
  "BT",
  "BV",
  "BW",
  "BY",
  "BZ",
  "CA",
  "CC",
  "CD",
  "CF",
  "CG",
  "CH",
  "CI",
  "CK",
  "CL",
  "CM",
  "CN",
  "CO",
  "CR",
  "CU",
  "CV",
  "CW",
  "CX",
  "CY",
  "CZ",
  "DE",
  "DJ",
  "DK",
  "DM",
  "DO",
  "DZ",
  "EC",
  "EE",
  "EG",
  "EH",
  "ER",
  "ES",
  "ET",
  "FI",
  "FJ",
  "FK",
  "FM",
  "FO",
  "FR",
  "GA",
  "GB",
  "GD",
  "GE",
  "GF",
  "GG",
  "GH",
  "GI",
  "GL",
  "GM",
  "GN",
  "GP",
  "GQ",
  "GR",
  "GS",
  "GT",
  "GU",
  "GW",
  "GY",
  "HK",
  "HM",
  "HN",
  "HR",
  "HT",
  "HU",
  "ID",
  "IE",
  "IL",
  "IM",
  "IN",
  "IO",
  "IQ",
  "IR",
  "IS",
  "IT",
  "JE",
  "JM",
  "JO",
  "JP",
  "KE",
  "KG",
  "KH",
  "KI",
  "KM",
  "KN",
  "KP",
  "KR",
  "KW",
  "KY",
  "KZ",
  "LA",
  "LB",
  "LC",
  "LI",
  "LK",
  "LR",
  "LS",
  "LT",
  "LU",
  "LV",
  "LY",
  "MA",
  "MC",
  "MD",
  "ME",
  "MF",
  "MG",
  "MH",
  "MK",
  "ML",
  "MM",
  "MN",
  "MO",
  "MP",
  "MQ",
  "MR",
  "MS",
  "MT",
  "MU",
  "MV",
  "MW",
  "MX",
  "MY",
  "MZ",
  "NA",
  "NC",
  "NE",
  "NF",
  "NG",
  "NI",
  "NL",
  "NO",
  "NP",
  "NR",
  "NU",
  "NZ",
  "OM",
  "PA",
  "PE",
  "PF",
  "PG",
  "PH",
  "PK",
  "PL",
  "PM",
  "PN",
  "PR",
  "PS",
  "PT",
  "PW",
  "PY",
  "QA",
  "RE",
  "RO",
  "RS",
  "RU",
  "RW",
  "SA",
  "SB",
  "SC",
  "SD",
  "SE",
  "SG",
  "SH",
  "SI",
  "SJ",
  "SK",
  "SL",
  "SM",
  "SN",
  "SO",
  "SR",
  "SS",
  "ST",
  "SV",
  "SX",
  "SY",
  "SZ",
  "TC",
  "TD",
  "TF",
  "TG",
  "TH",
  "TJ",
  "TK",
  "TL",
  "TM",
  "TN",
  "TO",
  "TR",
  "TT",
  "TV",
  "TW",
  "TZ",
  "UA",
  "UG",
  "UM",
  "US",
  "UY",
  "UZ",
  "VA",
  "VC",
  "VE",
  "VG",
  "VI",
  "VN",
  "VU",
  "WF",
  "WS",
  "YE",
  "YT",
  "ZA",
  "ZM",
  "ZW",
]);

type Code = typeof CountryCode.Type;

export interface ProxyRoute<Country extends Code = Code> {
  readonly country?: Country;
  readonly session?: "run" | "shared";
}

type RouteTo<Country extends Code> = (
  route: ProxyRoute<Country>
) => Effect.Effect<HttpClient.HttpClient, never, Scope.Scope>;

interface Routing<Country extends Code> extends ProviderInfo {
  readonly route: RouteTo<Country>;
}

const key = "@scwrap/domain/ProxiedHttpClient";

const routing = <Country extends Code>() =>
  Context.Service<ProxiedHttpClient<Country>, Routing<Country>>(key);

// oxlint-disable-next-line typescript/no-explicit-any -- a constraint only: ProxiedHttpClient<never> accepts a provider of any countries, and Layer.Error and Layer.Services read each provider's own types.
type AnyProxyLayer = Layer.Layer<ProxiedHttpClient<never>, any, any>;

type CoveredBy<L> =
  L extends Layer.Layer<ProxiedHttpClient<infer Country>, infer _E, infer _R>
    ? Country
    : never;

const routeFirst = Effect.fnUntraced(function* routeFirst(
  providers: readonly Routing<Code>[],
  route: ProxyRoute
) {
  const routed: {
    readonly name: string;
    readonly client: HttpClient.HttpClient;
  }[] = [];

  for (const { name, provider } of candidatesFor(providers, route.country)) {
    routed.push({ client: yield* provider.route(route), name });
  }

  const current = yield* Ref.make(0);

  const send = (
    request: HttpClientRequest.HttpClientRequest,
    index: number,
    failures: readonly string[]
  ): Effect.Effect<
    HttpClientResponse.HttpClientResponse,
    HttpClientError.HttpClientError
  > => {
    const target = routed[index];

    if (target === undefined) {
      return Effect.die(
        `no ProxiedHttpClient provider covers ${route.country ?? "any country"}`
      );
    }

    return target.client.execute(request).pipe(
      Effect.tap(() =>
        Effect.andThen(
          Ref.set(current, index),
          Effect.annotateCurrentSpan(fallbackAnnotation(failures))
        )
      ),
      Effect.catchReason(
        "HttpClientError",
        "TransportError",
        (reason, error) =>
          index + 1 >= routed.length ||
          Predicate.isTagged(request.body, "Stream")
            ? Effect.fail(error)
            : warnFallback(
                routed,
                index,
                "carry the request",
                reason.message
              ).pipe(
                Effect.andThen(
                  send(request, index + 1, [
                    ...failures,
                    `${target.name}: ${reason.message}`,
                  ])
                )
              )
      )
    );
  };

  return HttpClient.makeWith<
    HttpClientError.HttpClientError,
    never,
    HttpClientError.HttpClientError,
    never
  >(
    Effect.flatMap((request) =>
      Effect.flatMap(Ref.get(current), (index) => send(request, index, []))
    ),
    Effect.succeed
  );
});

export class ProxiedHttpClient<
  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- Covered is a phantom: it names the countries a requirement needs or a provider routes to.
  out Covered extends Code = Code,
> extends Context.Service<ProxiedHttpClient, Routing<Code>>()(key) {
  declare readonly countries: Covered;

  static readonly route = <Country extends Code = never>(
    route: ProxyRoute<Country>
  ) => routing<Country>().use((proxied) => proxied.route(route));

  static readonly layer = <Country extends Code = Code>(
    route: RouteTo<Country>,
    ...[options]: ProviderOptionsArgument<Country, "all">
  ) =>
    Layer.succeed(routing<Country>(), {
      countries: options?.countries ?? "all",
      provider: options?.provider,
      route,
    });

  static readonly firstAvailable = <
    const Providers extends readonly [
      AnyProxyLayer,
      AnyProxyLayer,
      ...AnyProxyLayer[],
    ],
  >(
    ...providers: Providers
  ): Layer.Layer<
    ProxiedHttpClient<CoveredBy<Providers[number]>>,
    Layer.Error<Providers[number]>,
    Layer.Services<Providers[number]>
  > =>
    Layer.effect(
      routing<Code>(),
      Effect.map(
        builtProviders<
          Layer.Error<Providers[number]>,
          Layer.Services<Providers[number]>,
          Routing<Code>
        >(providers, routing<Code>()),
        (routings) => ({
          route: (route: ProxyRoute) => routeFirst(routings, route),
        })
      )
    );

  static readonly layerHttpClient = <Country extends Code = never>(
    route: ProxyRoute<Country>
  ) => Layer.effect(HttpClient.HttpClient, ProxiedHttpClient.route(route));
}
