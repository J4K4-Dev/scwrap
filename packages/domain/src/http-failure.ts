import type { Cause } from "effect";
import { Effect, Match, Schedule } from "effect";
import type { HttpClientError } from "effect/http";
import { HttpClient } from "effect/http";

import { Blocked } from "./blocked.js";
import { RateLimited } from "./rate-limited.js";
import { UpstreamDown } from "./upstream-down.js";

export const httpStatusFailure = <E = never>(
  status: number,
  reason: string,
  overrides: Readonly<Record<number, (reason: string) => E>> = {}
): Blocked | RateLimited | UpstreamDown | E =>
  overrides[status]?.(reason) ??
  Match.value(status).pipe(
    Match.whenOr(401, 403, () => new Blocked({ reason })),
    Match.when(429, () => new RateLimited({ reason })),
    Match.orElse(() => new UpstreamDown({ reason }))
  );

export const httpFailure = <E = never>(
  error: HttpClientError.HttpClientError | Cause.TimeoutError,
  overrides: Readonly<Record<number, (reason: string) => E>> = {}
) =>
  Match.value(error).pipe(
    Match.tag(
      "TimeoutError",
      () =>
        new UpstreamDown({ reason: "HTTP request timed out after 30 seconds" })
    ),
    Match.tag("HttpClientError", ({ reason, message }) =>
      Match.value(reason).pipe(
        Match.tag("StatusCodeError", ({ response }) =>
          httpStatusFailure(response.status, message, overrides)
        ),
        Match.orElse(() => new UpstreamDown({ reason: message }))
      )
    ),
    Match.exhaustive
  );

export const isTransientHttpFailure = (
  error: HttpClientError.HttpClientError | Cause.TimeoutError
) =>
  Match.value(error).pipe(
    Match.tag("TimeoutError", () => true),
    Match.tag("HttpClientError", ({ reason }) =>
      Match.value(reason).pipe(
        Match.tag("TransportError", () => true),
        Match.tag(
          "StatusCodeError",
          ({ response: { status } }) =>
            status === 408 || (status >= 500 && status < 600)
        ),
        Match.orElse(() => false)
      )
    ),
    Match.exhaustive
  );

export const timedHttpClient = (client: HttpClient.HttpClient) =>
  client.pipe(
    HttpClient.filterStatusOk,
    HttpClient.transformResponse(Effect.timeout("30 seconds"))
  );

export const retryHttpClient = (client: HttpClient.HttpClient) =>
  timedHttpClient(client).pipe(
    HttpClient.retry({
      schedule: Schedule.exponential("250 millis"),
      times: 2,
      while: isTransientHttpFailure,
    })
  );
