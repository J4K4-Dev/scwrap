import { Effect, Ref, Stream } from "effect";

import { idempotencyKeeper } from "../src/idempotency.js";
import { runOwner } from "../src/run-owner.js";
import type { RunOwnerEnvironment } from "../src/run-owner.js";
import type { InstalledRelease, RuntimeEnvironment } from "../src/runtime.js";

export const resultsIn = (
  objects: Ref.Ref<Map<string, string>>
): RuntimeEnvironment["RESULTS"] => ({
  get: (key) =>
    Ref.get(objects).pipe(Effect.map((stored) => stored.get(key) ?? null)),
  list: (prefix, { cursor, limit }) =>
    Ref.get(objects).pipe(
      Effect.map((stored) => {
        const matching = [...stored.keys()]
          .filter((key) => key.startsWith(prefix) && key > (cursor ?? ""))
          .toSorted();

        const keys = matching.slice(0, limit);

        return {
          cursor: matching.length > limit ? (keys.at(-1) ?? null) : null,
          keys,
        };
      })
    ),
  put: (key, value) =>
    Ref.update(objects, (stored) => new Map(stored).set(key, value)),
});

export const ownersIn = Effect.fnUntraced(function* ownersIn(
  results: RuntimeEnvironment["RESULTS"],
  installed: Readonly<Record<string, InstalledRelease>>,
  options: {
    readonly credentialsFor?: RunOwnerEnvironment["credentialsFor"] | undefined;
    readonly immediate?: boolean;
    readonly releaseEnv?: string | undefined;
    readonly runIsolated?: RunOwnerEnvironment["runIsolated"];
    readonly runNode?: RunOwnerEnvironment["runNode"] | undefined;
  } = {}
) {
  const {
    credentialsFor = () => ({
      // oxlint-disable-next-line typescript/promise-function-async -- aiFetch is a Promise-based RPC stub, as on an instance.
      aiFetch: () => Promise.reject(new Error("Unexpected front desk call")),
      // oxlint-disable-next-line typescript/promise-function-async -- browserOpen is a Promise-based RPC stub, as on an instance.
      browserOpen: () =>
        Promise.reject(new Error("Unexpected front desk call")),
      // oxlint-disable-next-line typescript/promise-function-async -- proxyFetch is a Promise-based RPC stub, as on an instance.
      proxyFetch: () => Promise.reject(new Error("Unexpected front desk call")),
    }),
    immediate = false,
    releaseEnv,
    runIsolated,
    runNode = () => Stream.die("Unexpected Node call"),
  } = options;

  const storage = yield* Ref.make(new Map<string, unknown>());
  const alarms = yield* Ref.make(new Set<string>());

  const owner = (resultId: string) =>
    runOwner(
      {
        clear: Ref.update(storage, (stored) => {
          const next = new Map(stored);

          next.delete(resultId);

          return next;
        }).pipe(
          Effect.andThen(
            Ref.update(alarms, (set) => {
              const next = new Set(set);

              next.delete(resultId);

              return next;
            })
          )
        ),
        read: Ref.get(storage).pipe(
          Effect.map((stored) => stored.get(resultId))
        ),
        setAlarm: () => Ref.update(alarms, (set) => new Set(set).add(resultId)),
        write: (ownership) =>
          Ref.update(storage, (stored) =>
            new Map(stored).set(resultId, ownership)
          ),
      },
      installed,
      {
        RELEASE_ENV: releaseEnv,
        RESULTS: results,
        credentialsFor,
        runIsolated,
        runNode,
      }
    );

  const fire = (resultId: string) =>
    Ref.update(alarms, (set) => {
      const next = new Set(set);

      next.delete(resultId);

      return next;
    }).pipe(Effect.andThen(owner(resultId).alarm), Effect.orDie);

  const claims = yield* Ref.make(new Map<string, unknown>());

  const keeper = (scope: string) =>
    idempotencyKeeper({
      clear: Ref.update(claims, (stored) => {
        const next = new Map(stored);

        next.delete(scope);

        return next;
      }),
      read: Ref.get(claims).pipe(Effect.map((stored) => stored.get(scope))),
      setAlarm: () => Effect.void,
      write: (claim) =>
        Ref.update(claims, (stored) => new Map(stored).set(scope, claim)),
    });

  const owners: RuntimeEnvironment["owners"] = {
    claim: (scope, claim) => keeper(scope).claim(claim).pipe(Effect.orDie),
    release: (scope, resultId) =>
      keeper(scope).release({ resultId }).pipe(Effect.orDie),
    settle: (resultId) => owner(resultId).settle(resultId).pipe(Effect.orDie),
    start: (run, record) =>
      owner(run.resultId)
        .start({ record, run })
        .pipe(
          Effect.andThen(immediate ? fire(run.resultId) : Effect.void),
          Effect.orDie
        ),
  };

  const drain = Ref.get(alarms).pipe(
    Effect.flatMap((pending) => Effect.forEach([...pending], fire)),
    Effect.asVoid
  );

  return { alarms, claims, drain, fire, owners, storage };
});
