import { Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

export const advancedThroughSleeps = Effect.fn("advancedThroughSleeps")(
  function* advancedThroughSleeps<A, E, R>(
    effect: Effect.Effect<A, E, R>,
    within: Duration.Input
  ) {
    const horizon = Duration.toMillis(Duration.fromInputUnsafe(within));
    const fiber = yield* Effect.forkChild(effect);

    yield* TestClock.testClockWith((clock) =>
      Effect.suspend(() => {
        const { sleeps, timestamp } = clock.stateUnsafe();
        const [next] = sleeps;

        return next !== undefined && next[0] <= timestamp + horizon
          ? clock.setTime(next[0])
          : Effect.yieldNow;
      })
    ).pipe(Effect.repeat({ until: () => fiber.pollUnsafe() !== undefined }));

    return yield* Fiber.join(fiber);
  }
);

export const untilSleeping = TestClock.testClockWith((clock) =>
  Effect.yieldNow.pipe(
    Effect.repeat({ until: () => clock.stateUnsafe().sleeps.length > 0 })
  )
);
