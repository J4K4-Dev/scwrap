import {
  frontDeskHttpClient,
  httpStatusFailure,
  InstanceCredentials,
  isTransientHttpFailure,
  QuotaExhausted,
  SchemaDrift,
  UpstreamDown,
} from "@scwrap/domain";
import type {
  Blocked,
  CountryCode,
  FrontDeskFirecrawlProvider,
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
import type { Cause, Redacted } from "effect";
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

const frontDeskOrigin = "https://firecrawl.front-desk";

const sampleLength = 500;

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
          reason: `Firecrawl ${path} did not answer within 2 minutes`,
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
    )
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
  const status = metadata.statusCode;

  yield* Effect.annotateCurrentSpan({ "http.status": status });

  if (status < 200 || status > 299) {
    return yield* httpStatusFailure(
      status,
      `${url} answered ${status} through Firecrawl`
    );
  }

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

const resilient = (client: HttpClient.HttpClient): Client =>
  client.pipe(
    HttpClient.filterStatusOk,
    HttpClient.transformResponse(Effect.timeout("2 minutes")),
    HttpClient.retry({
      schedule: Schedule.exponential("1 second"),
      times: 2,
      while: isTransientHttpFailure,
    })
  );

export interface Direct {
  readonly url: string;
  readonly token: Option.Option<Redacted.Redacted>;
}

export const firecrawlProvider = (
  provider: FrontDeskFirecrawlProvider,
  direct: () => Effect.Effect<Direct, UpstreamDown>
) =>
  Layer.effect(
    Firecrawl,
    Effect.gen(function* provided() {
      const http = yield* HttpClient.HttpClient;

      const connect = Effect.gen(function* connect() {
        const credentials = yield* InstanceCredentials;

        if (Option.isSome(credentials)) {
          return frontDeskHttpClient({
            annotations: { "scwrap.firecrawl": provider },
            outsideInstance:
              "Firecrawl reaches the front desk only inside an instance",
            // oxlint-disable-next-line typescript/promise-function-async -- firecrawlFetch is the front desk's RPC method, a Promise boundary.
            send: (desk, request) => desk.firecrawlFetch(provider, request),
          }).pipe(
            HttpClient.mapRequest(HttpClientRequest.prependUrl(frontDeskOrigin))
          );
        }

        const { token, url } = yield* direct();

        return http.pipe(
          HttpClient.mapRequest(HttpClientRequest.prependUrl(url)),
          HttpClient.mapRequest((request) =>
            Option.match(token, {
              onNone: () => request,
              onSome: (value) => HttpClientRequest.bearerToken(request, value),
            })
          )
        );
      }).pipe(Effect.map(resilient));

      return Firecrawl.of({
        map: (url, options = {}) =>
          connect.pipe(Effect.flatMap((client) => map(client, url, options))),
        scrape: (url, options = {}) =>
          connect.pipe(
            Effect.flatMap((client) => scrape(client, url, options))
          ),
      });
    })
  );
