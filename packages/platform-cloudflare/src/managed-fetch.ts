import type { ManagedProvider } from "@scwrap/domain";
import { Effect, Option, Schema } from "effect";
import { Base64 } from "effect/encoding";

import {
  annotateUsage,
  CredentialsRefused,
  jsonAnswer,
  resolveConnection,
  surfskyOrigin,
} from "./credentials.js";
import type {
  CredentialsIdentity,
  FrontDeskEnvironment,
} from "./credentials.js";

const scraperApi = "https://api.scraperapi.com";

const parser = "https://aiparser.scraperapi.com";

const postEndpoints: Record<
  Exclude<ManagedProvider, "scraperapi">,
  readonly string[]
> = {
  "oxylabs-scraper": ["https://realtime.oxylabs.io/v1/queries"],
  "oxylabs-web": [
    "https://webapi.oxylabs.io/v1/search",
    "https://webapi.oxylabs.io/v1/scrape",
  ],
  surfsky: ["https://surfsky.connection/scrape"],
};

const paramsFor = (url: URL) => {
  if (url.origin === scraperApi && url.pathname === "/") {
    return ["url", "render", "output_format", "screenshot", "autoparse"];
  }

  if (
    url.origin === scraperApi &&
    url.pathname === "/structured/google/search"
  ) {
    return ["query", "tld"];
  }

  if (
    url.origin === parser &&
    /^\/parse\/[a-zA-Z0-9_-]+(?:\/\d+)?$/u.test(url.pathname)
  ) {
    return ["url"];
  }

  return null;
};

const Answer = Schema.Struct({
  data: Schema.optional(
    Schema.Struct({
      status: Schema.Int,
      traffic_bytes: Schema.optional(Schema.Int),
    })
  ),
  metadata: Schema.optional(
    Schema.Struct({ request_id: Schema.optional(Schema.String) })
  ),
  organic_results: Schema.optional(Schema.Array(Schema.Unknown)),
  results: Schema.optional(Schema.Array(Schema.Unknown)),
});

const usage = Effect.fnUntraced(function* usage(
  provider: ManagedProvider,
  url: URL,
  response: Response
) {
  yield* Effect.annotateCurrentSpan("scwrap.provider.status", response.status);

  if (provider === "scraperapi") {
    const credits = response.headers.get("sa-credit-cost");

    if (credits !== null && /^\d+$/u.test(credits)) {
      yield* annotateUsage({ credits: Number(credits) });
    }

    if (url.pathname !== "/structured/google/search") {
      return;
    }
  }

  const answer = yield* jsonAnswer(response, Answer);

  if (Option.isSome(answer)) {
    if (provider === "surfsky" && answer.value.data !== undefined) {
      yield* Effect.annotateCurrentSpan(
        "scwrap.target.status",
        answer.value.data.status
      );

      yield* annotateUsage({ bytes: answer.value.data.traffic_bytes });

      return;
    }

    const { metadata, results, organic_results: organic } = answer.value;

    yield* annotateUsage({
      results: provider === "scraperapi" ? organic?.length : results?.length,
    });

    if (provider === "oxylabs-scraper") {
      const result = Schema.decodeUnknownOption(
        Schema.Struct({
          job_id: Schema.String.check(Schema.isPattern(/^\d{1,32}$/u)),
          status_code: Schema.Int,
        })
      )(results?.[0]);

      if (Option.isSome(result)) {
        yield* Effect.annotateCurrentSpan({
          "scwrap.provider.request_id": result.value.job_id,
          "scwrap.target.status": result.value.status_code,
        });
      }
    }

    const id = metadata?.request_id;

    if (
      provider === "oxylabs-web" &&
      id !== undefined &&
      /^[a-zA-Z0-9_-]{1,128}$/u.test(id)
    ) {
      yield* Effect.annotateCurrentSpan("scwrap.provider.request_id", id);
    }
  }
});

export const managedFetch = Effect.fn("Credentials.managedFetch")(
  function* managedFetch(
    env: FrontDeskEnvironment,
    identity: CredentialsIdentity,
    provider: ManagedProvider,
    name: string,
    request: Request,
    send: (request: Request) => Promise<Response>
  ): Effect.fn.Return<Response, CredentialsRefused> {
    const refused = new CredentialsRefused({
      reason: "Unsupported managed API request",
    });

    const url = new URL(request.url);
    const headers = new Headers();

    if (provider === "scraperapi") {
      const allowed = paramsFor(url);

      if (
        request.method !== "GET" ||
        !allowed ||
        [...url.searchParams.keys()].some((param) => !allowed.includes(param))
      ) {
        return yield* refused;
      }
    } else if (
      request.method !== "POST" ||
      !Object.hasOwn(postEndpoints, provider) ||
      !postEndpoints[provider].includes(url.href)
    ) {
      return yield* refused;
    }

    const connection = yield* resolveConnection(env, identity, provider, name);
    const { key } = connection.secret;

    if (key === undefined || key === "") {
      return yield* new CredentialsRefused({
        reason: `Missing ${provider} API key`,
      });
    }

    if (provider === "scraperapi") {
      if (url.pathname === "/") {
        headers.set("x-sapi-api_key", key);
        const actions = request.headers.get("x-sapi-instruction_set");

        if (actions !== null) {
          headers.set("x-sapi-instruction_set", actions);
        }
      } else {
        url.searchParams.set("api_key", key);
      }
    } else {
      headers.set("content-type", "application/json");

      if (provider === "surfsky") {
        url.host = new URL(yield* surfskyOrigin(connection)).host;
        headers.set("x-cloud-api-token", key);
      } else if (provider === "oxylabs-scraper") {
        const { username } = connection.secret;

        if (username === undefined || username === "") {
          return yield* new CredentialsRefused({
            reason: "Missing Web Scraper API username",
          });
        }

        headers.set(
          "authorization",
          `Basic ${Base64.encode(`${username}:${key}`)}`
        );
      } else {
        headers.set("authorization", `Bearer ${key}`);
      }
    }

    yield* annotateUsage({ calls: 1 });

    const response = yield* Effect.tryPromise({
      catch: () =>
        new CredentialsRefused({ reason: `${provider} is unreachable` }),
      // oxlint-disable-next-line typescript/promise-function-async -- the Worker's fetch is a Promise boundary.
      try: (signal) =>
        send(
          new Request(url, {
            body: request.body,
            duplex: "half",
            headers,
            method: request.method,
            redirect: "manual",
            signal,
          })
        ),
    });

    yield* usage(provider, url, response);
    const returned = new Headers();

    for (const header of ["content-type", "sa-credit-cost", "sa-screenshot"]) {
      const value = response.headers.get(header);

      if (value !== null) {
        returned.set(header, value);
      }
    }

    return new Response(response.body, {
      headers: returned,
      status: response.status,
    });
  }
);
