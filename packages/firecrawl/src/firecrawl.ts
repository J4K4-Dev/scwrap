import {
  Connection,
  httpStatusFailure,
  InvalidInput,
  isTransientHttpFailure,
  QuotaExhausted,
  SchemaDrift,
  Scrape,
  UpstreamDown,
} from "@scwrap/domain";
import type {
  Blocked,
  ConnectionCalls,
  CountryCode,
  RateLimited,
} from "@scwrap/domain";
import {
  Context,
  Duration,
  Effect,
  Layer,
  Match,
  Option,
  Predicate,
  Schedule,
  Schema,
} from "effect";
import type { Cause } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import type { HttpClientError, HttpClientResponse } from "effect/http";

type Code = typeof CountryCode.Type;

export type FirecrawlError =
  | Blocked
  | QuotaExhausted
  | RateLimited
  | SchemaDrift
  | UpstreamDown;

export type ScrapeFormat = "html" | "links" | "markdown" | "rawHtml";

export interface ScrapeOptions {
  readonly formats?: readonly ScrapeFormat[];
  readonly onlyMainContent?: boolean;
  readonly waitFor?: Duration.Input;
  readonly timeout?: Duration.Input;
  readonly maxAge?: Duration.Input;
  readonly location?: Code;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface MapOptions {
  readonly search?: string;
  readonly limit?: number;
  readonly includeSubdomains?: boolean;
  readonly location?: Code;
}

const optionalText = Schema.optional(Schema.NullOr(Schema.String));

const ScrapeResponse = Schema.Struct({
  data: Schema.Struct({
    html: optionalText,
    links: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
    markdown: optionalText,
    metadata: Schema.Struct({
      sourceURL: optionalText,
      statusCode: Schema.Int,
      title: Schema.optional(
        Schema.Union([Schema.String, Schema.Array(Schema.String)])
      ),
      url: optionalText,
    }),
    rawHtml: optionalText,
  }),
});

const MapResponse = Schema.Struct({
  links: Schema.Array(
    Schema.Struct({
      description: optionalText,
      title: optionalText,
      url: Schema.String,
    })
  ),
});

export interface ScrapedPage {
  readonly url: string;
  readonly status: number;
  readonly title: string | undefined;
  readonly markdown: string | undefined;
  readonly html: string | undefined;
  readonly rawHtml: string | undefined;
  readonly links: readonly string[] | undefined;
}

export interface MappedLink {
  readonly url: string;
  readonly title: string | undefined;
  readonly description: string | undefined;
}

export class Firecrawl extends Context.Service<
  Firecrawl,
  {
    readonly scrape: (
      url: string,
      options?: ScrapeOptions
    ) => Effect.Effect<ScrapedPage, FirecrawlError>;
    readonly map: (
      url: string,
      options?: MapOptions
    ) => Effect.Effect<readonly MappedLink[], FirecrawlError>;
  }
>()("@scwrap/firecrawl/Firecrawl") {
  static readonly scrape = (url: string, options?: ScrapeOptions) =>
    Firecrawl.use((firecrawl) => firecrawl.scrape(url, options));

  static readonly map = (url: string, options?: MapOptions) =>
    // oxlint-disable-next-line unicorn/no-array-method-this-argument -- Firecrawl's map lists a site's URLs; it is not Array#map.
    Firecrawl.use((firecrawl) => firecrawl.map(url, options));
}

const origin = "https://firecrawl.connection";

const sampleLength = 500;

const deadline = "2 minutes";

const firecrawlStatus = (status: number, reason: string): FirecrawlError =>
  httpStatusFailure<QuotaExhausted | UpstreamDown>(status, reason, {
    401: (message) => new UpstreamDown({ reason: message }),
    402: (message) => new QuotaExhausted({ reason: message }),
  });

const ErrorBody = Schema.fromJsonString(
  Schema.Struct({ error: Schema.optional(Schema.String) })
);

type Client = HttpClient.HttpClient.With<
  HttpClientError.HttpClientError | Cause.TimeoutError
>;

const statusFailure = (
  path: string,
  response: HttpClientResponse.HttpClientResponse
) =>
  response.text.pipe(
    Effect.timeout(deadline),
    Effect.map((body) =>
      Schema.decodeOption(ErrorBody)(body).pipe(
        Option.flatMapNullishOr(({ error: message }) => message),
        Option.getOrElse(() => body.slice(0, sampleLength))
      )
    ),
    Effect.orElseSucceed(() => ""),
    Effect.map((message) =>
      firecrawlStatus(
        response.status,
        `Firecrawl ${path} answered ${response.status}${message === "" ? "" : `: ${message}`}`
      )
    )
  );

const answered = (
  path: string,
  error: HttpClientError.HttpClientError | Cause.TimeoutError
): Effect.Effect<FirecrawlError> =>
  Match.value(error).pipe(
    Match.tag("TimeoutError", () =>
      Effect.succeed(
        new UpstreamDown({
          reason: `Firecrawl ${path} did not answer within ${deadline}`,
        })
      )
    ),
    Match.tag("HttpClientError", ({ message, reason }) =>
      Match.value(reason).pipe(
        Match.tag("StatusCodeError", ({ response }) =>
          statusFailure(path, response)
        ),
        Match.orElse(() =>
          Effect.succeed(
            new UpstreamDown({
              reason: `Firecrawl ${path} is unreachable: ${message}`,
            })
          )
        )
      )
    ),
    Match.exhaustive
  );

const post = Effect.fnUntraced(function* post<S extends Schema.Top>(
  client: Client,
  request: HttpClientRequest.HttpClientRequest,
  schema: S
) {
  const path = request.url;

  const response = yield* client
    .execute(request)
    .pipe(Effect.catch((error) => Effect.flip(answered(path, error))));

  const text = yield* response.text.pipe(
    Effect.mapError(
      (error) =>
        new UpstreamDown({
          reason: `Firecrawl ${path} answer could not be read: ${error.message}`,
        })
    ),
    Effect.timeoutOrElse({
      duration: deadline,
      orElse: () =>
        Effect.fail(
          new UpstreamDown({
            reason: `Firecrawl ${path} did not finish its answer within ${deadline}`,
          })
        ),
    })
  );

  return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(text).pipe(
    Effect.mapError(
      (issue) =>
        new SchemaDrift({
          reason: `Firecrawl ${path} answered an unexpected body: ${issue.message}`,
          sample: text.slice(0, sampleLength),
        })
    )
  );
});

const millis = (input: Duration.Input | undefined) =>
  input === undefined ? undefined : Duration.toMillis(input);

const checkTarget = Effect.fnUntraced(function* checkTarget(
  url: string,
  status: number
) {
  yield* Effect.annotateCurrentSpan({ "http.status": status });

  if (status < 200 || status > 299) {
    return yield* httpStatusFailure(
      status,
      `${url} answered ${status} through Firecrawl`
    );
  }

  return status;
});

const scrape = Effect.fn("Firecrawl.scrape")(function* scrape(
  client: Client,
  url: string,
  options: ScrapeOptions
) {
  yield* Effect.annotateCurrentSpan({ url });

  const { data } = yield* post(
    client,
    HttpClientRequest.post("/v2/scrape").pipe(
      HttpClientRequest.bodyJsonUnsafe({
        formats: options.formats ?? ["markdown"],
        headers: options.headers,
        location:
          options.location === undefined
            ? undefined
            : { country: options.location },
        maxAge: millis(options.maxAge ?? 0),
        onlyMainContent: options.onlyMainContent,
        timeout: millis(options.timeout),
        url,
        waitFor: millis(options.waitFor),
      })
    ),
    ScrapeResponse
  );

  const { metadata } = data;
  const status = yield* checkTarget(url, metadata.statusCode);

  return {
    html: data.html ?? undefined,
    links: data.links ?? undefined,
    markdown: data.markdown ?? undefined,
    rawHtml: data.rawHtml ?? undefined,
    status,
    title: Predicate.isString(metadata.title)
      ? metadata.title
      : metadata.title?.[0],
    url: metadata.url ?? metadata.sourceURL ?? url,
  } satisfies ScrapedPage;
});

const map = Effect.fn("Firecrawl.map")(function* map(
  client: Client,
  url: string,
  options: MapOptions
) {
  yield* Effect.annotateCurrentSpan({ url });

  const { links } = yield* post(
    client,
    HttpClientRequest.post("/v2/map").pipe(
      HttpClientRequest.bodyJsonUnsafe({
        includeSubdomains: options.includeSubdomains,
        limit: options.limit,
        location:
          options.location === undefined
            ? undefined
            : { country: options.location },
        search: options.search,
        url,
      })
    ),
    MapResponse
  );

  return links.map((link): MappedLink => ({
    description: link.description ?? undefined,
    title: link.title ?? undefined,
    url: link.url,
  }));
});

const firecrawlClient = (
  connection: ConnectionCalls["firecrawl"],
  name = "default"
): Client =>
  Connection.httpClient(
    // oxlint-disable-next-line typescript/promise-function-async -- a connection's fetch is a Promise boundary.
    (request) => connection.fetch(request),
    { "scwrap.firecrawl.connection": name }
  ).pipe(
    HttpClient.mapRequest(HttpClientRequest.prependUrl(origin)),
    HttpClient.filterStatusOk,
    HttpClient.transformResponse(Effect.timeout(deadline))
  );

const ExtractionResponse = Schema.Struct({
  data: Schema.Struct({
    json: Schema.optional(Schema.Unknown),
    metadata: Schema.Struct({ statusCode: Schema.Int }),
  }),
});

type ExtractionOptions =
  | { readonly prompt: string; readonly jsonSchema?: never }
  | { readonly jsonSchema: Schema.JsonObject; readonly prompt?: string };

export const firecrawlExtraction = <const Name extends string = "default">(
  options: ExtractionOptions & { readonly connection?: Name }
) =>
  Connection.layer("firecrawl", options.connection, (connection) => {
    const client = firecrawlClient(connection, options.connection);
    const { prompt, jsonSchema } = options;

    return Layer.succeed(
      Scrape.Extract,
      Scrape.Extract.of({
        extract: Effect.fnUntraced(function* extract(url) {
          if (prompt !== undefined && !prompt.trim()) {
            return yield* new InvalidInput({
              reason: "Extraction prompt must not be blank",
            });
          }

          const { data } = yield* post(
            client,
            HttpClientRequest.post("/v2/scrape").pipe(
              HttpClientRequest.bodyJsonUnsafe({
                formats: [{ prompt, schema: jsonSchema, type: "json" }],
                maxAge: 0,
                url,
              })
            ),
            ExtractionResponse
          );

          yield* checkTarget(url, data.metadata.statusCode);

          if (!Schema.is(Schema.JsonObject)(data.json)) {
            return yield* new SchemaDrift({
              reason: "Firecrawl did not return a JSON object in data.json",
              sample: "[response omitted]",
            });
          }

          return data.json;
        }),
      })
    );
  });

export const firecrawl = <const Name extends string = "default">(
  options: { readonly connection?: Name } = {}
) =>
  Connection.layer("firecrawl", options.connection, (connection) => {
    const client = firecrawlClient(connection, options.connection).pipe(
      HttpClient.retry({
        schedule: Schedule.exponential("1 second"),
        times: 2,
        while: isTransientHttpFailure,
      })
    );

    return Layer.succeed(
      Firecrawl,
      Firecrawl.of({
        map: (url, mapOptions = {}) => map(client, url, mapOptions),
        scrape: (url, scrapeOptions = {}) => scrape(client, url, scrapeOptions),
      })
    );
  });
