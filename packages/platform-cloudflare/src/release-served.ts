import { DeploymentStatus } from "@scwrap/deploy/protocol";
import { Clock, Effect, Option, Schema } from "effect";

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
    const deadline = (yield* Clock.currentTimeMillis) + servedLimitMillis;
    let streak = 0;

    while ((yield* Clock.currentTimeMillis) <= deadline) {
      const answered = yield* serving.pipe(Effect.orElseSucceed(() => null));
      streak = answered === generation ? streak + 1 : 0;

      if (answered === undefined || streak === servedStreak) {
        return response;
      }

      yield* Effect.sleep(servedCheckMillis);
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
