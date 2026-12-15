import { Clock, Effect, Option, Schema, Semaphore } from "effect";

import type { ResultStorageFailure } from "./runtime.js";

const idempotencyRetentionMillis = 24 * 60 * 60 * 1000;

export const IdempotencyKey = Schema.String.check(
  Schema.isPattern(/^[\u0021-\u007E]{1,255}$/u)
);

const ClaimRequest = Schema.Struct({
  deploymentId: Schema.optionalKey(Schema.String),
  digest: Schema.optionalKey(Schema.String),
  input: Schema.String,
  resultId: Schema.String,
  revision: Schema.optionalKey(Schema.String),
});

export const IdempotencyClaim = Schema.Struct({
  ...ClaimRequest.fields,
  expiresAt: Schema.Finite,
});

export class IdempotencyConflict extends Schema.TaggedError<IdempotencyConflict>()(
  "IdempotencyConflict",
  { reason: Schema.Literals(["input changed", "starting"]) }
) {}

export interface IdempotencyStorage {
  readonly read: Effect.Effect<unknown, ResultStorageFailure>;
  readonly write: (
    claim: typeof IdempotencyClaim.Encoded
  ) => Effect.Effect<void, ResultStorageFailure>;
  readonly clear: Effect.Effect<void, ResultStorageFailure>;
  readonly setAlarm: (
    atMillis: number
  ) => Effect.Effect<void, ResultStorageFailure>;
}

export const idempotencyKeeper = (storage: IdempotencyStorage) => {
  const lock = Semaphore.makeUnsafe(1);

  const current = Effect.gen(function* current() {
    const stored = yield* storage.read;

    if (stored === undefined || stored === null) {
      return Option.none();
    }

    const claim = yield* Schema.decodeUnknownEffect(IdempotencyClaim)(stored);

    return claim.expiresAt > (yield* Clock.currentTimeMillis)
      ? Option.some(claim)
      : Option.none();
  });

  return {
    alarm: current.pipe(
      Effect.flatMap((claim) =>
        Option.isNone(claim) ? storage.clear : Effect.void
      ),
      lock.withPermits(1)
    ),
    claim: (body: Schema.Json) =>
      Effect.gen(function* claim() {
        const request = yield* Schema.decodeUnknownEffect(ClaimRequest)(body);
        const held = yield* current;

        if (Option.isSome(held)) {
          return held.value;
        }

        const fresh = {
          ...request,
          expiresAt:
            (yield* Clock.currentTimeMillis) + idempotencyRetentionMillis,
        };

        yield* storage.write(fresh);
        yield* storage.setAlarm(fresh.expiresAt);

        return fresh;
      }).pipe(lock.withPermits(1)),
  };
};
