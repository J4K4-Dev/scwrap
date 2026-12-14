import { Context, Effect, Layer, Schema } from "effect";
import { HttpClientRequest } from "effect/http";

import { Connection } from "./connection.js";
import { InvalidInput } from "./invalid-input.js";
import { SchemaDrift } from "./schema-drift.js";
import { webRequest, webUrl } from "./web-search-request.js";
import type { WebRequestError } from "./web-search-request.js";

export const Extract = Context.Service<{
  readonly extract: (
    url: string
  ) => Effect.Effect<Schema.JsonObject, WebRequestError>;
}>("@scwrap/domain/Scrape.Extract");

export const extract = Effect.fn("Scrape.extract")(function* extract<
  S extends Schema.Top,
>(url: string, schema: S) {
  if (!webUrl(url)) {
    return yield* new InvalidInput({
      reason: "Extraction requires an HTTP or HTTPS URL",
    });
  }

  const service = yield* Extract;
  const record = yield* service.extract(url);

  return yield* Schema.decodeUnknownEffect(schema)(record).pipe(
    Effect.mapError(
      (issue) =>
        new SchemaDrift({
          reason: issue.message,
          sample: JSON.stringify(record).slice(0, 500),
        })
    )
  );
});

const scraped = Schema.Struct({
  results: Schema.Tuple([Schema.Struct({ json: Schema.JsonObject })]),
  status: Schema.Literal(200),
});

type OxylabsOptions =
  | { readonly prompt?: string; readonly jsonSchema?: never }
  | { readonly jsonSchema: Schema.JsonObject; readonly prompt?: never };

export const oxylabsExtraction = <const Name extends string = "default">(
  options: OxylabsOptions & { readonly connection?: Name } = {}
) =>
  Connection.layer("oxylabs-web", options.connection, (connection) => {
    const send = webRequest("oxylabs-web", connection, options.connection);
    const { prompt, jsonSchema } = options;

    return Layer.succeed(
      Extract,
      Extract.of({
        extract: Effect.fnUntraced(function* scrape(url) {
          if (prompt !== undefined && !prompt.trim()) {
            return yield* new InvalidInput({
              reason: "Extraction prompt must not be blank",
            });
          }

          const { results } = yield* send(
            HttpClientRequest.post("https://webapi.oxylabs.io/v1/scrape").pipe(
              HttpClientRequest.bodyJsonUnsafe({
                json:
                  prompt === undefined && jsonSchema === undefined
                    ? undefined
                    : { prompt, schema: jsonSchema },
                output: ["json"],
                url,
              })
            ),
            scraped
          );

          return results[0].json;
        }),
      })
    );
  });

const parsed = Schema.Struct({ result: Schema.JsonObject });

type ScraperApiOptions =
  | { readonly parserId?: never; readonly version?: never }
  | { readonly parserId: string; readonly version?: number };

export const scraperApiExtraction = <const Name extends string = "default">(
  options: ScraperApiOptions & { readonly connection?: Name } = {}
) =>
  Connection.layer("scraperapi", options.connection, (connection) => {
    const send = webRequest("scraperapi", connection, options.connection);
    const { parserId, version } = options;

    return Layer.succeed(
      Extract,
      Extract.of({
        extract: Effect.fnUntraced(function* parse(url) {
          if (parserId === undefined) {
            return yield* send(
              HttpClientRequest.get("https://api.scraperapi.com/").pipe(
                HttpClientRequest.setUrlParams({ autoparse: true, url })
              ),
              Schema.JsonObject
            );
          }

          if (
            !/^[\w-]+$/u.test(parserId) ||
            (version !== undefined &&
              (!Number.isSafeInteger(version) || version < 0))
          ) {
            return yield* new InvalidInput({
              reason: "Invalid ScraperAPI parser ID or version",
            });
          }

          const path =
            version === undefined ? parserId : `${parserId}/${version}`;

          const { result } = yield* send(
            HttpClientRequest.get(
              `https://aiparser.scraperapi.com/parse/${path}`
            ).pipe(HttpClientRequest.setUrlParam("url", url)),
            parsed
          );

          return result;
        }),
      })
    );
  });
