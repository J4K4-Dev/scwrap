import { Effect, Ref, Schedule, Semaphore, Stream } from "effect";

import { cancelBody, RunnerFailure } from "./runner-protocol.js";

export interface RunnerContainer {
  readonly running: Effect.Effect<boolean>;
  readonly start: Effect.Effect<void, RunnerFailure>;
  readonly probe: Effect.Effect<void, RunnerFailure>;
  readonly forward: (
    request: Request
  ) => Effect.Effect<Response, RunnerFailure>;
  readonly destroy: Effect.Effect<void, RunnerFailure>;
  readonly keepAlive: Effect.Effect<void, RunnerFailure>;
}

interface Runner {
  readonly serve: (request: Request) => Effect.Effect<Response, RunnerFailure>;
  readonly alarm: Effect.Effect<void, RunnerFailure>;
}

const runsPerContainer = 4;

const readyAttempts = 180;

export const makeRunner = Effect.fnUntraced(function* makeRunner(
  container: RunnerContainer,
  concurrency?: number
): Effect.fn.Return<Runner> {
  const runs = yield* Ref.make(0);
  const starting = yield* Semaphore.make(1);
  const slots = yield* Semaphore.make(concurrency ?? runsPerContainer);

  const leave = Ref.update(runs, (count) => count - 1);

  const finish = leave.pipe(
    Effect.andThen(slots.release(1)),
    Effect.andThen(container.keepAlive)
  );

  const started = starting.withPermits(1)(
    Effect.gen(function* startOnce() {
      const cold = !(yield* container.running);

      if (cold) {
        yield* container.start;
      }

      yield* container.probe.pipe(
        Effect.retry({
          schedule: Schedule.spaced("500 millis"),
          times: readyAttempts,
          while: () => container.running,
        }),
        Effect.mapError(() => new RunnerFailure({ reason: "Runner not ready" }))
      );
      yield* Effect.annotateCurrentSpan({ "scwrap.runner.cold": cold });
    })
  );

  const serve = Effect.fnUntraced(function* serve(request: Request) {
    const inFlight = yield* Ref.getAndUpdate(runs, (count) => count + 1);

    const response = yield* Effect.uninterruptibleMask((restore) =>
      restore(slots.take(1)).pipe(
        Effect.onError(() => leave),
        Effect.andThen(
          restore(started).pipe(Effect.onError(() => Effect.ignore(finish)))
        ),
        Effect.withSpan("Runner.start", {
          attributes: { "scwrap.runner.runs_before": inFlight },
        }),
        Effect.andThen(
          restore(
            container.keepAlive.pipe(Effect.andThen(container.forward(request)))
          ).pipe(Effect.onError(() => Effect.ignore(finish)))
        )
      )
    );

    const { body } = response;

    if (!response.ok || body === null) {
      yield* cancelBody(body);
      yield* finish;

      return new Response(null, {
        headers: response.headers,
        status: response.status,
      });
    }

    const tracked = yield* Stream.toReadableStreamEffect(
      Stream.fromReadableStream({
        evaluate: () => body,
        onError: (cause) => new RunnerFailure({ reason: String(cause) }),
      }).pipe(Stream.ensuring(Effect.ignore(finish)))
    );

    return new Response(tracked, {
      headers: response.headers,
      status: response.status,
    });
  });

  const alarm = Effect.gen(function* alarm() {
    if ((yield* Ref.get(runs)) > 0) {
      yield* container.keepAlive;
    } else if (yield* container.running) {
      yield* container.destroy;
    }
  });

  return { alarm, serve };
});
