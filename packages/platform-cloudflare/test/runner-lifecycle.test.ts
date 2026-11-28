import { describe, expect, it } from "@effect/vitest";
import {
  Arbitrary,
  Deferred,
  Effect,
  Fiber,
  Ref,
  Schema,
  Stream,
} from "effect";

import { makeRunner } from "../src/runner-lifecycle.js";
import type { RunnerContainer } from "../src/runner-lifecycle.js";
import { RunnerFailure } from "../src/runner-protocol.js";

const Cancellations = Schema.Array(Schema.Boolean).check(Schema.isMaxLength(3));

interface FakeRun {
  readonly cancel: boolean;
  readonly gate: Deferred.Deferred<true>;
}

const fakeRuns = (cancelled: readonly boolean[]) =>
  Effect.all(
    cancelled.map((cancel) =>
      Effect.map(Deferred.make<true>(), (gate): FakeRun => ({ cancel, gate }))
    )
  );

const fakeContainer = Effect.fnUntraced(function* fakeContainer(
  runs: readonly FakeRun[]
) {
  const running = yield* Ref.make(false);
  const starts = yield* Ref.make(0);
  const destroys = yield* Ref.make(0);
  const forwarded = yield* Ref.make(0);

  const container: RunnerContainer = {
    destroy: Ref.set(running, false).pipe(
      Effect.andThen(Ref.update(destroys, (count) => count + 1))
    ),
    forward: Effect.fnUntraced(function* forward(request: Request) {
      const { hash } = new URL(request.url);
      const run = runs[Number(hash.slice(1))];
      yield* Ref.update(forwarded, (count) => count + 1);

      if (hash === "#rejected") {
        const rejection = yield* Stream.toReadableStreamEffect(
          Stream.make("Digest ", "mismatch").pipe(Stream.encodeText)
        );

        return new Response(rejection, { status: 400 });
      }

      const body = yield* Stream.toReadableStreamEffect(
        Stream.make(new TextEncoder().encode('{"item":1}\n')).pipe(
          Stream.concat(
            Stream.fromEffect(
              run === undefined ? Effect.void : Deferred.await(run.gate)
            ).pipe(Stream.drain)
          )
        )
      );

      return new Response(body);
    }),
    keepAlive: Effect.void,
    probe: Effect.yieldNow,
    running: Ref.get(running),
    start: Effect.yieldNow.pipe(
      Effect.andThen(Ref.update(starts, (count) => count + 1)),
      Effect.andThen(Ref.set(running, true))
    ),
  };

  return { container, destroys, forwarded, starts };
});

const drain = (response: Response, cancel: boolean) => {
  const items = Stream.fromReadableStream({
    evaluate: () => response.body ?? new ReadableStream(),
    onError: String,
  });

  return (cancel ? items.pipe(Stream.take(1)) : items).pipe(Stream.runDrain);
};

const request = (index: number) => new Request(`http://container/run#${index}`);

describe("Runner lifecycle", () => {
  it.effect.prop(
    "starts one Container for overlapping Runs and keeps it until the last Run ends",
    { cancelled: Arbitrary.schema(Cancellations) },
    ({ cancelled }) =>
      Effect.gen(function* overlappingRuns() {
        const runs = yield* fakeRuns([...cancelled, false]);
        const fake = yield* fakeContainer(runs);
        const runner = yield* makeRunner(fake.container);

        const responses = yield* Effect.forEach(
          runs,
          (_, index) => runner.serve(request(index)),
          { concurrency: "unbounded" }
        );

        expect(yield* Ref.get(fake.starts)).toBe(1);
        expect(yield* Ref.get(fake.forwarded)).toBe(runs.length);

        const readers = yield* Effect.all(
          responses.map((response, index) =>
            Effect.forkChild(drain(response, runs[index]?.cancel === true))
          )
        );

        for (const [index, reader] of readers.entries()) {
          yield* runner.alarm;
          expect(yield* Ref.get(fake.destroys)).toBe(0);

          const run = runs[index];

          if (run !== undefined) {
            yield* Deferred.succeed(run.gate, true);
          }

          yield* Fiber.join(reader);
        }

        yield* runner.alarm;
        expect(yield* Ref.get(fake.destroys)).toBe(1);
      })
  );

  it.effect("queues a fifth Run until one of the first four ends", () =>
    Effect.gen(function* queuedRun() {
      const runs = yield* fakeRuns([false, false, false, false, false]);
      const fake = yield* fakeContainer(runs);
      const runner = yield* makeRunner(fake.container);

      const serving = yield* Effect.all(
        runs.map((_, index) => Effect.forkChild(runner.serve(request(index))))
      );

      const settle = Effect.repeat(Effect.yieldNow, { times: 50 });

      yield* settle;
      expect(yield* Ref.get(fake.forwarded)).toBe(4);

      yield* runner.alarm;
      expect(yield* Ref.get(fake.destroys)).toBe(0);

      const [first] = serving;
      const [firstRun] = runs;

      expect(first).toBeDefined();
      expect(firstRun).toBeDefined();

      if (first !== undefined && firstRun !== undefined) {
        yield* Deferred.succeed(firstRun.gate, true);
        yield* drain(yield* Fiber.join(first), false);
      }

      yield* settle;

      expect(yield* Ref.get(fake.forwarded)).toBe(5);
    })
  );

  it.effect(
    "frees the slot of a Run the Container rejects and stops it once idle",
    () =>
      Effect.gen(function* rejectedRuns() {
        const runs = yield* fakeRuns([false]);
        const fake = yield* fakeContainer(runs);
        const runner = yield* makeRunner(fake.container);
        const rejected = new Request("http://container/run#rejected");

        for (const _ of [1, 2, 3, 4, 5]) {
          const response = yield* runner.serve(rejected);
          expect(response.status).toBe(400);
        }

        const accepted = yield* Effect.forkChild(runner.serve(request(0)));
        yield* Effect.repeat(Effect.yieldNow, { times: 50 });
        expect(yield* Ref.get(fake.forwarded)).toBe(6);

        const [run] = runs;

        if (run !== undefined) {
          yield* Deferred.succeed(run.gate, true);
        }

        yield* drain(yield* Fiber.join(accepted), false);
        yield* runner.alarm;
        expect(yield* Ref.get(fake.destroys)).toBe(1);
      })
  );

  it.effect("fails a Run at once when its Container exits during startup", () =>
    Effect.gen(function* crashedStartup() {
      const fake = yield* fakeContainer([]);
      const running = yield* Ref.make(false);

      const runner = yield* makeRunner({
        ...fake.container,
        probe: Ref.set(running, false).pipe(
          Effect.andThen(
            Effect.fail(new RunnerFailure({ reason: "Connection refused" }))
          )
        ),
        running: Ref.get(running),
        start: Ref.set(running, true),
      });

      expect(yield* Effect.flip(runner.serve(request(0)))).toMatchObject({
        reason: "Runner not ready",
      });
      expect(yield* Ref.get(fake.forwarded)).toBe(0);
    })
  );

  it.effect("keeps four Runs the limit after a queued Run is cancelled", () =>
    Effect.gen(function* cancelledQueuedRun() {
      const runs = yield* fakeRuns([false, false, false, false, false, false]);
      const fake = yield* fakeContainer(runs);
      const runner = yield* makeRunner(fake.container);
      const settle = Effect.repeat(Effect.yieldNow, { times: 50 });

      yield* Effect.all(
        runs
          .slice(0, 4)
          .map((_, index) => Effect.forkChild(runner.serve(request(index))))
      );
      yield* settle;

      const queued = yield* Effect.forkChild(runner.serve(request(4)));
      yield* settle;
      yield* Fiber.interrupt(queued);

      yield* Effect.forkChild(runner.serve(request(5)));
      yield* settle;

      expect(yield* Ref.get(fake.forwarded)).toBe(4);
    })
  );
});
