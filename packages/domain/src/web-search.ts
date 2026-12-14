import { Context, Effect, Layer, Schema } from "effect";
import { HttpClientRequest } from "effect/http";

import { Connection } from "./connection.js";
import { InvalidInput } from "./invalid-input.js";
import type { CountryCode } from "./proxied-http-client.js";
import { webRequest, webUrl } from "./web-search-request.js";
import type { WebRequestError } from "./web-search-request.js";

export interface WebSearchOptions {
  readonly query: string;
  readonly locale?: typeof CountryCode.Type;
  readonly limit?: number;
}

export interface WebSearchHit {
  readonly position: number;
  readonly title: string;
  readonly url: string;
  readonly snippet: string | undefined;
}

export class WebSearch extends Context.Service<
  WebSearch,
  {
    readonly search: (
      options: WebSearchOptions
    ) => Effect.Effect<readonly WebSearchHit[], WebRequestError>;
  }
>()("@scwrap/domain/WebSearch") {
  static readonly search = (options: WebSearchOptions) =>
    WebSearch.use((service) => service.search(options));
}

const position = Schema.Int.check(Schema.isGreaterThan(0));

const link = Schema.String.check(Schema.makeFilter(webUrl));

const oxylabsResults = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      metadata: Schema.Struct({ position }),
      outline: Schema.optional(Schema.Array(Schema.String)),
      title: Schema.String,
      url: link,
    })
  ),
  state: Schema.Literal("done"),
});

const googleResults = Schema.Struct({
  organic_results: Schema.Array(
    Schema.Struct({
      link,
      position,
      snippet: Schema.optional(Schema.String),
      title: Schema.String,
    })
  ),
});

const searchLayer = (search: WebSearch["Service"]["search"]) =>
  Layer.succeed(
    WebSearch,
    WebSearch.of({
      search: Effect.fn("WebSearch.search")(function* ranked(options) {
        const { query, limit = 10 } = options;

        if (
          !query.trim() ||
          query.length > 2048 ||
          !Number.isInteger(limit) ||
          limit < 1 ||
          limit > 20
        ) {
          return yield* new InvalidInput({
            reason:
              "Web search requires a nonblank query of at most 2048 characters and a limit of 1–20",
          });
        }

        const hits = yield* search(options);

        return hits.slice(0, limit);
      }),
    })
  );

export const oxylabsWebSearch = <const Name extends string = "default">(
  options: { readonly connection?: Name } = {}
) =>
  Connection.layer("oxylabs-web", options.connection, (connection) => {
    const send = webRequest("oxylabs-web", connection, options.connection);

    return searchLayer(
      Effect.fnUntraced(function* search({ query, locale, limit }) {
        const { results } = yield* send(
          HttpClientRequest.post("https://webapi.oxylabs.io/v1/search").pipe(
            HttpClientRequest.bodyJsonUnsafe({
              location: locale,
              max_results: limit,
              query,
            })
          ),
          oxylabsResults
        );

        return results.map(({ title, url, outline, metadata }) => ({
          position: metadata.position,
          snippet: outline?.join(" "),
          title,
          url,
        }));
      })
    );
  });

const domains: Partial<Record<typeof CountryCode.Type, string>> = {
  AE: "ae",
  AU: "com.au",
  BR: "com.br",
  CA: "ca",
  CN: "cn",
  DE: "de",
  ES: "es",
  FR: "fr",
  GB: "co.uk",
  IN: "in",
  IT: "it",
  JP: "co.jp",
  MX: "com.mx",
  NL: "nl",
  PL: "pl",
  SA: "sa",
  SE: "se",
  SG: "com.sg",
  TR: "com.tr",
  US: "com",
};

export const scraperApiWebSearch = <const Name extends string = "default">(
  options: { readonly connection?: Name } = {}
) =>
  Connection.layer("scraperapi", options.connection, (connection) => {
    const send = webRequest("scraperapi", connection, options.connection);

    return searchLayer(
      Effect.fnUntraced(function* search({ query, locale }) {
        const tld = domains[locale ?? "US"];

        if (tld === undefined) {
          return yield* new InvalidInput({
            reason: "ScraperAPI does not support this Google domain",
          });
        }

        const { organic_results: results } = yield* send(
          HttpClientRequest.get(
            "https://api.scraperapi.com/structured/google/search"
          ).pipe(HttpClientRequest.setUrlParams({ query, tld })),
          googleResults
        );

        return results.map(({ title, link: url, position: rank, snippet }) => ({
          position: rank,
          snippet,
          title,
          url,
        }));
      })
    );
  });
