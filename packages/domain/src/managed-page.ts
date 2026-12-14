import { Context, Effect, Layer, Schema } from "effect";
import { HttpClientRequest } from "effect/http";
import type { HttpClient } from "effect/http";

import type { Blocked } from "./blocked.js";
import { Connection } from "./connection.js";
import type { ConnectionCalls } from "./connection.js";
import { httpStatusFailure } from "./http-failure.js";
import type { ManagedProvider } from "./instance-credentials.js";
import { InvalidInput } from "./invalid-input.js";
import { QuotaExhausted } from "./quota-exhausted.js";
import type { RateLimited } from "./rate-limited.js";
import { SchemaDrift } from "./schema-drift.js";
import { UpstreamDown } from "./upstream-down.js";
import { webUrl } from "./web-search-request.js";

export type ManagedPageProvider = ManagedProvider;

export type ManagedPageError =
  | Blocked
  | InvalidInput
  | QuotaExhausted
  | RateLimited
  | SchemaDrift
  | UpstreamDown;

export type ManagedPageAction =
  | { readonly type: "click" | "scroll" | "wait"; readonly selector: string }
  | { readonly type: "type"; readonly selector: string; readonly text: string };

export interface ManagedPageOptions {
  readonly format?: "html" | "markdown";
  readonly actions?: readonly ManagedPageAction[];
  readonly screenshot?: boolean;
}

type FetchOptions = Pick<ManagedPageOptions, "format">;

export interface ManagedPageResult {
  readonly provider: ManagedPageProvider;
  readonly url: string;
  readonly providerStatus: number;
  readonly targetStatus?: number;
  readonly format: "html" | "markdown";
  readonly content: string;
  readonly screenshot?: { readonly url: string } | { readonly png: Uint8Array };
  readonly credits?: number;
  readonly trafficBytes?: number;
  readonly requestId?: string;
}

type PageCall<Options> = (
  url: string,
  options?: Options
) => Effect.Effect<ManagedPageResult, ManagedPageError>;

export const Fetch = Context.Service<{
  readonly fetch: PageCall<FetchOptions>;
}>("@scwrap/domain/Scrape.Fetch");

export const Render = Context.Service<{
  readonly render: PageCall<ManagedPageOptions>;
}>("@scwrap/domain/Scrape.Render");

const deadlines = {
  "oxylabs-scraper": "160 seconds",
  "oxylabs-web": "160 seconds",
  scraperapi: "80 seconds",
  surfsky: "130 seconds",
} as const;

const instructions = (actions: readonly ManagedPageAction[]) =>
  JSON.stringify(
    actions.map((action) => {
      const selector = { type: "css", value: action.selector };

      return action.type === "type"
        ? { selector, type: "input", value: action.text }
        : {
            selector,
            type: action.type === "wait" ? "wait_for_selector" : action.type,
          };
    })
  ).replaceAll(/[^ -~]/gu, (character) =>
    Array.from(
      { length: character.length },
      (_, index) =>
        // oxlint-disable-next-line unicorn/prefer-code-point -- JSON escapes each UTF-16 code unit separately.
        `\\u${character.charCodeAt(index).toString(16).padStart(4, "0")}`
    ).join("")
  );

const validatePage = (
  url: string,
  render: boolean,
  { screenshot = false, actions = [] }: ManagedPageOptions
) => {
  if (!webUrl(url)) {
    return new InvalidInput({
      reason: "Scrape needs an HTTP(S) URL without credentials",
    });
  }

  if (!render && (actions.length > 0 || screenshot)) {
    return new InvalidInput({
      reason: "Actions and screenshots require Scrape.render",
    });
  }

  if (actions.some(({ selector }) => selector.trim() === "")) {
    return new InvalidInput({
      reason: "Scrape actions need a CSS selector",
    });
  }

  return null;
};

const requestFor = (
  provider: ManagedPageProvider,
  url: string,
  render: boolean,
  options: ManagedPageOptions
) => {
  const invalid = validatePage(url, render, options);

  if (invalid !== null) {
    return invalid;
  }

  const { format = "html", screenshot = false, actions = [] } = options;
  const formats = screenshot ? [format, "screenshot"] : [format];

  switch (provider) {
    case "surfsky": {
      if (!render || actions.length > 10) {
        return new InvalidInput({
          reason: "Surfsky requires Scrape.render with at most 10 actions",
        });
      }

      return HttpClientRequest.post("https://surfsky.connection/scrape").pipe(
        HttpClientRequest.bodyJsonUnsafe({
          actions,
          auto_captcha_solve: false,
          formats,
          new_browser: true,
          retry: false,
          url,
        })
      );
    }

    case "oxylabs-scraper": {
      if (render || format !== "html") {
        return new InvalidInput({
          reason: "Oxylabs Classic supports only static HTML fetches in Scwrap",
        });
      }

      return HttpClientRequest.post(
        "https://realtime.oxylabs.io/v1/queries"
      ).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          context: [{ key: "follow_redirects", value: false }],
          source: "universal",
          url,
        })
      );
    }

    case "oxylabs-web": {
      if (actions.length > 0) {
        return new InvalidInput({
          reason: "Oxylabs Web API does not support page actions",
        });
      }

      return HttpClientRequest.post("https://webapi.oxylabs.io/v1/scrape").pipe(
        HttpClientRequest.bodyJsonUnsafe({
          output: formats,
          run_js: render,
          url,
        })
      );
    }

    case "scraperapi": {
      const request = HttpClientRequest.get("https://api.scraperapi.com/", {
        urlParams: {
          url,
          ...(render && { render: true }),
          ...(screenshot && { screenshot: true }),
          ...(format === "markdown" && { output_format: format }),
        },
      });

      return actions.length === 0
        ? request
        : HttpClientRequest.setHeader(
            request,
            "x-sapi-instruction_set",
            instructions(actions)
          );
    }

    default: {
      return new InvalidInput({ reason: "Unknown managed page provider" });
    }
  }
};

const optionalText = Schema.optional(Schema.NullOr(Schema.String));

const screenshot = Schema.optional(Schema.NullOr(Schema.Uint8ArrayFromBase64));

const Surfsky = Schema.Struct({
  data: Schema.Struct({
    content: optionalText,
    final_url: Schema.NonEmptyString,
    markdown: optionalText,
    screenshot,
    status: Schema.Int,
    traffic_bytes: Schema.optional(Schema.Int),
  }),
  success: Schema.Literal(true),
});

const Classic = Schema.Struct({
  results: Schema.Tuple([
    Schema.Struct({
      content: Schema.String,
      job_id: Schema.String.check(Schema.isPattern(/^\d{1,32}$/u)),
      status_code: Schema.Int,
      url: Schema.NonEmptyString,
    }),
  ]),
});

const Oxylabs = Schema.Struct({
  metadata: Schema.Struct({
    request_id: Schema.String.check(Schema.isPattern(/^[\w-]{1,128}$/u)),
  }),
  results: Schema.Tuple([
    Schema.Struct({
      html: optionalText,
      markdown: optionalText,
      metadata: Schema.Struct({ url: Schema.NonEmptyString }),
      screenshot,
    }),
  ]),
  status: Schema.Literal(200),
});

const drift = (provider: ManagedPageProvider) =>
  new SchemaDrift({
    reason: `${provider} did not return the requested page format`,
    sample: "[response omitted]",
  });

const decodePage = Effect.fnUntraced(function* decodePage(
  provider: "surfsky" | "oxylabs-web" | "oxylabs-scraper",
  text: string
) {
  if (provider === "oxylabs-scraper") {
    const {
      results: [result],
    } = yield* Schema.decodeEffect(Schema.fromJsonString(Classic))(text).pipe(
      Effect.mapError(() => drift(provider))
    );

    const usage = {
      requestId: result.job_id,
      targetStatus: result.status_code,
    };

    yield* Effect.annotateCurrentSpan(usage);

    if (result.status_code < 200 || result.status_code > 299) {
      return yield* httpStatusFailure(
        result.status_code,
        `Target answered ${result.status_code} through Oxylabs Classic`
      );
    }

    return {
      html: result.content,
      markdown: undefined,
      png: undefined,
      url: result.url,
      usage,
    };
  }

  if (provider === "surfsky") {
    const { data } = yield* Schema.decodeEffect(Schema.fromJsonString(Surfsky))(
      text
    ).pipe(Effect.mapError(() => drift(provider)));

    const usage = {
      targetStatus: data.status,
      ...(data.traffic_bytes !== undefined && {
        trafficBytes: data.traffic_bytes,
      }),
    };

    yield* Effect.annotateCurrentSpan(usage);

    if (data.status < 200 || data.status > 299) {
      return yield* httpStatusFailure(
        data.status,
        `Target answered ${data.status} through Surfsky`
      );
    }

    return {
      html: data.content,
      markdown: data.markdown,
      png: data.screenshot,
      url: data.final_url,
      usage,
    };
  }

  const {
    metadata,
    results: [result],
  } = yield* Schema.decodeEffect(Schema.fromJsonString(Oxylabs))(text).pipe(
    Effect.mapError(() => drift(provider))
  );

  const usage = { requestId: metadata.request_id };

  yield* Effect.annotateCurrentSpan(usage);

  return {
    html: result.html,
    markdown: result.markdown,
    png: result.screenshot,
    url: result.metadata.url,
    usage,
  };
});

const apiFailure = (provider: ManagedPageProvider, status: number) => {
  const reason =
    provider === "scraperapi" && status === 404
      ? "Target answered 404 through ScraperAPI"
      : `${provider} API answered ${status}`;

  if (status === 402 || (provider === "scraperapi" && status === 403)) {
    return new QuotaExhausted({ reason });
  }

  return httpStatusFailure(status, reason, {
    401: () => new UpstreamDown({ reason }),
    403: () => new UpstreamDown({ reason }),
  });
};

const readPage = Effect.fnUntraced(function* readPage(
  client: HttpClient.HttpClient,
  provider: ManagedPageProvider,
  url: string,
  render: boolean,
  options: ManagedPageOptions
) {
  const request = requestFor(provider, url, render, options);

  if (Schema.is(InvalidInput)(request)) {
    return yield* request;
  }

  const response = yield* client
    .execute(request)
    .pipe(
      Effect.mapError(
        () => new UpstreamDown({ reason: `${provider} is unreachable` })
      )
    );

  const providerStatus = response.status;
  const cost = Number(response.headers["sa-credit-cost"]);

  const credits =
    provider === "scraperapi" && Number.isFinite(cost) ? { credits: cost } : {};

  yield* Effect.annotateCurrentSpan({ provider, providerStatus, ...credits });

  if (providerStatus !== 200) {
    return yield* apiFailure(provider, providerStatus);
  }

  const text = yield* response.text.pipe(
    Effect.mapError(
      () => new UpstreamDown({ reason: `Could not read ${provider} response` })
    )
  );

  const format = options.format ?? "html";
  const base = { format, provider, providerStatus, url };
  const capture = options.screenshot ?? false;

  if (provider === "scraperapi") {
    const image = response.headers["sa-screenshot"] ?? "";

    if (capture && URL.parse(image)?.protocol !== "https:") {
      return yield* drift(provider);
    }

    return {
      ...base,
      ...credits,
      content: text,
      ...(capture && { screenshot: { url: image } }),
    };
  }

  const page = yield* decodePage(provider, text);
  const content = page[format];
  const { png } = page;

  if (
    !Schema.is(Schema.String)(content) ||
    (capture && (png?.length ?? 0) === 0)
  ) {
    return yield* drift(provider);
  }

  return {
    ...base,
    ...page.usage,
    content,
    ...(capture && png && { screenshot: { png } }),
    url: page.url,
  };
});

const pageCall = (
  provider: ManagedPageProvider,
  connection: ConnectionCalls[ManagedPageProvider],
  name: string | undefined,
  rendering: boolean
): PageCall<ManagedPageOptions> => {
  const client = Connection.httpClient(
    // oxlint-disable-next-line typescript/promise-function-async -- the front desk is a Promise boundary.
    (request) => connection.fetch(request),
    { "scwrap.connection": name ?? "default" }
  );

  const deadline = deadlines[provider];

  return (url, pageOptions = {}) =>
    readPage(client, provider, url, rendering, pageOptions).pipe(
      Effect.timeoutOrElse({
        duration: deadline,
        orElse: () =>
          Effect.fail(
            new UpstreamDown({
              reason: `${provider} timed out after ${deadline}`,
            })
          ),
      }),
      Effect.withSpan(rendering ? "Scrape.render" : "Scrape.fetch")
    );
};

export const scrapeFetch = <
  P extends Exclude<ManagedPageProvider, "surfsky">,
  const Name extends string = "default",
>(
  provider: P,
  options: { readonly connection?: Name } = {}
) =>
  Connection.layer(provider, options.connection, (connection) =>
    Layer.succeed(Fetch, {
      fetch: pageCall(provider, connection, options.connection, false),
    })
  );

export const scrapeRender = <
  P extends Exclude<ManagedPageProvider, "oxylabs-scraper">,
  const Name extends string = "default",
>(
  provider: P,
  options: { readonly connection?: Name } = {}
) =>
  Connection.layer(provider, options.connection, (connection) =>
    Layer.succeed(Render, {
      render: pageCall(provider, connection, options.connection, true),
    })
  );
