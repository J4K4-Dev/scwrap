import { DeploymentStatus } from "@scwrap/deploy/protocol";
import { Effect, Option, Schedule, Schema } from "effect";

import { errorResponse } from "./error-body.js";

const servedStreak = 5;

const servedCheckMillis = 1000;

const servedLimitMillis = 30_000;

export const answerWhenServed = Effect.fn("Deployment.answerWhenServed")(
  function* answerWhenServed<E, F>(
    response: Response,
    serving: Effect.Effect<string | null | undefined, E>,
    current: Effect.Effect<string | null, F>
  ): Effect.fn.Return<Response> {
    if (response.status !== 200) {
      return response;
    }

    const status = yield* Effect.tryPromise(
      // oxlint-disable-next-line typescript/promise-function-async -- text reads the response body, a Promise boundary.
      () => response.clone().text()
    ).pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(Schema.fromJsonString(DeploymentStatus))
      ),
      Effect.option
    );

    if (
      Option.isNone(status) ||
      status.value.status !== "active" ||
      status.value.generation === null ||
      (yield* current.pipe(Effect.orElseSucceed(() => null))) !==
        status.value.generation
    ) {
      return response;
    }

    const { deploymentId, generation } = status.value;
    let streak = 0;

    const served = yield* serving.pipe(
      Effect.orElseSucceed(() => null),
      Effect.repeat({
        schedule: Schedule.spaced(servedCheckMillis),
        until: (answered) => {
          streak = answered === generation ? streak + 1 : 0;

          return answered === undefined || streak === servedStreak;
        },
      }),
      Effect.timeoutOption(servedLimitMillis)
    );

    if (Option.isSome(served)) {
      return response;
    }

    return errorResponse(
      503,
      {
        code: "not_served_yet",
        error: `Deployment ${deploymentId} is installed, but the release Worker does not serve it here yet; ask again in a few seconds`,
      },
      { "retry-after": "5" }
    );
  }
);
