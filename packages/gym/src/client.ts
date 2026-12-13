import { Duration, Effect, Match, Option, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import type { HttpBody, HttpClientError } from "effect/http";

import { Selection, StartedRun } from "./app.js";
import type { TargetType } from "./app.js";
import type { VerdictType } from "./hurdle.js";
import type { ProductType } from "./product.js";
import { Report, Score } from "./score.js";
import type { ScoreType } from "./score.js";

export interface Outcome {
  readonly items: readonly ProductType[];
  readonly verdict: VerdictType;
  readonly browserSeconds?: number;
}

export interface RunResult {
  readonly id: string;
  readonly valid: boolean;
  readonly passed: boolean;
  readonly scores: readonly ScoreType[];
}

export class GymFailure extends Schema.TaggedError<GymFailure>()("GymFailure", {
  reason: Schema.String,
}) {}

const failure = (
  error:
    | HttpBody.HttpBodyError
    | HttpClientError.HttpClientError
    | Schema.SchemaError
) =>
  new GymFailure({
    reason: Match.value(error).pipe(
      Match.tag("HttpBodyError", ({ reason }) =>
        Match.value(reason).pipe(
          Match.tag(
            "SchemaError",
            ({ issue }) =>
              `The scraper's outcome does not match the report: ${new Schema.SchemaError(issue).message}`
          ),
          Match.orElse(() => "The scraper's outcome is not JSON")
        )
      ),
      Match.orElse(({ message }) => message)
    ),
  });

export const connect = Effect.fnUntraced(function* connect(url: string) {
  const origin = url.replace(/\/$/u, "");
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);

  const post = <B, A>(
    path: string,
    request: Schema.Codec<B, unknown>,
    body: B,
    response: Schema.Codec<A, unknown>
  ) =>
    HttpClientRequest.schemaBodyJson(request)(
      HttpClientRequest.post(`${origin}${path}`),
      body
    ).pipe(
      Effect.flatMap((built) => client.execute(built)),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(response)),
      Effect.mapError(failure)
    );

  const start = (hurdles?: readonly string[]) =>
    post(
      "/runs",
      Selection,
      hurdles === undefined ? {} : { hurdles },
      StartedRun
    );

  const report = (runId: string, hurdle: string, outcome: Outcome) =>
    post(`/runs/${runId}/report`, Report, { ...outcome, hurdle }, Score);

  const run = Effect.fnUntraced(function* run<E, R>(
    scraper: (target: TargetType) => Effect.Effect<Outcome, E, R>,
    hurdles?: readonly string[]
  ) {
    const started = yield* start(hurdles);
    const scores: ScoreType[] = [];

    for (const target of started.targets) {
      const outcome = yield* scraper(target).pipe(
        Effect.timeoutOption(Duration.minutes(3))
      );

      scores.push(
        yield* report(
          started.id,
          target.hurdle,
          Option.getOrElse(outcome, (): Outcome => ({
            items: [],
            verdict: "timeout",
          }))
        )
      );
    }

    const control = scores.find((score) => score.hurdle === "control");

    return {
      id: started.id,
      passed: scores.every((score) => !score.available || score.passed),
      scores,
      valid: control?.passed === true,
    } satisfies RunResult;
  });

  return { report, run, start, url: origin } as const;
});

export type Gym = Effect.Success<ReturnType<typeof connect>>;
