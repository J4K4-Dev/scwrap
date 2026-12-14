// @effect-diagnostics asyncFunction:off -- The in-process sandbox implements the sandbox's Promise-based RPC methods, as on an instance.
import type { InstanceCredentialsService } from "@scwrap/domain";
import { Effect, Option, Ref, Schema, Stream } from "effect";

import type {
  CredentialsIdentity,
  SettingsEnvironment,
} from "../src/credentials.js";
import { IdempotencyClaim, idempotencyKeeper } from "../src/idempotency.js";
import {
  definitionContract,
  sandboxContract,
} from "../src/release-contract.js";
import type { ReleaseSandbox } from "../src/release-contract.js";
import { sandboxFrames } from "../src/release-sandbox.js";
import type { ReleaseModule } from "../src/release-sandbox.js";
import {
  runOwner,
  RunOwnerFailure,
  serveRunnerRequest,
} from "../src/run-owner.js";
import type { RunOwnerEnvironment } from "../src/run-owner.js";
import type { InstalledRelease, RuntimeEnvironment } from "../src/runtime.js";

export type CredentialsFor = (
  identity: CredentialsIdentity
) => InstanceCredentialsService;

export interface TestRelease extends InstalledRelease {
  readonly release?: ReleaseModule;
}

const inProcessSandbox = Effect.fnUntraced(function* inProcessSandbox(
  installed: Readonly<Record<string, TestRelease>>,
  credentialsFor: CredentialsFor
) {
  const context = yield* Effect.context();
  const run = Effect.runPromiseWith(context);

  return ({ identity }: InstalledRelease): ReleaseSandbox => {
    const release = installed[identity.id]?.release;

    if (release === undefined) {
      throw new Error(`No Release module for ${identity.id}`);
    }

    const contract = definitionContract(release.definition);

    return {
      checkInput: async (input) =>
        Option.getOrNull(await run(contract.checkInput(input))),
      maxRunDuration: async () =>
        await Promise.resolve(release.maxRunDuration ?? null),
      run: async (
        input,
        { deployedBy, runId, settings, stopRequested, tokenName }
      ) =>
        await Promise.resolve(
          Stream.toReadableStreamWith(
            Stream.encodeText(
              sandboxFrames(release, input, {
                credentials: credentialsFor({
                  deployedBy,
                  runId,
                  scraperId: identity.id,
                  tokenName,
                }),
                runId,
                settings,
                stopRequested,
              })
            ),
            context
          )
        ),
      schemas: async () => await run(contract.schemas),
    };
  };
});

export const resultsIn = (
  objects: Ref.Ref<Map<string, string>>
): RuntimeEnvironment["RESULTS"] => ({
  get: (key) =>
    Ref.get(objects).pipe(Effect.map((stored) => stored.get(key) ?? null)),
  list: (prefix, { cursor, limit }) =>
    Ref.get(objects).pipe(
      Effect.map((stored) => {
        const matching = [...stored.keys()]
          .filter(
            (key) =>
              key.startsWith(prefix) &&
              !key.includes("/", prefix.length) &&
              key > (cursor ?? "")
          )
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
  installed: Readonly<Record<string, TestRelease>>,
  options: {
    readonly credentialsFor?: CredentialsFor | undefined;
    readonly generation?: () => string;
    readonly immediate?: boolean;
    readonly settings?: SettingsEnvironment | undefined;
    readonly sandboxFor?: RunOwnerEnvironment["sandboxFor"];
    readonly stopBrowserSession?: RunOwnerEnvironment["stopBrowserSession"];
  } = {}
) {
  const {
    credentialsFor = () => ({
      // oxlint-disable-next-line typescript/promise-function-async -- aiFetch is a Promise-based RPC stub, as on an instance.
      aiFetch: () => Promise.reject(new Error("Unexpected front desk call")),
      // oxlint-disable-next-line typescript/promise-function-async -- browserOpen is a Promise-based RPC stub, as on an instance.
      browserOpen: () =>
        Promise.reject(new Error("Unexpected front desk call")),
      // oxlint-disable-next-line typescript/promise-function-async -- firecrawlFetch is a Promise-based RPC stub, as on an instance.
      firecrawlFetch: () =>
        Promise.reject(new Error("Unexpected front desk call")),
      // oxlint-disable-next-line typescript/promise-function-async -- managedFetch is a Promise-based RPC stub.
      managedFetch: () =>
        Promise.reject(new Error("Unexpected front desk call")),
      // oxlint-disable-next-line typescript/promise-function-async -- proxyFetch is a Promise-based RPC stub, as on an instance.
      proxyFetch: () => Promise.reject(new Error("Unexpected front desk call")),
    }),
    generation,
    immediate = false,
    settings,
    stopBrowserSession = () => Effect.die("Unexpected browser session stop"),
  } = options;

  const sandboxOf = yield* inProcessSandbox(installed, credentialsFor);

  const sandboxFor =
    options.sandboxFor ?? ((spec: InstalledRelease) => () => sandboxOf(spec));

  const sandbox = (spec: InstalledRelease) =>
    sandboxContract(() => sandboxOf(spec));

  const storage = yield* Ref.make(new Map<string, unknown>());
  const sessions = yield* Ref.make(new Map<string, unknown>());
  const alarms = yield* Ref.make(new Set<string>());

  const live = new Map<string, ReturnType<typeof runOwner>>();

  const owner = (resultId: string) =>
    live.get(resultId) ??
    runOwner(
      {
        accept: (ownership) =>
          Ref.update(storage, (stored) =>
            new Map(stored).set(resultId, ownership)
          ).pipe(
            Effect.andThen(
              Ref.update(alarms, (set) => new Set(set).add(resultId))
            )
          ),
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
        readSessions: Ref.get(sessions).pipe(
          Effect.map((stored) => stored.get(resultId))
        ),
        setAlarm: () => Ref.update(alarms, (set) => new Set(set).add(resultId)),
        write: (ownership) =>
          Ref.update(storage, (stored) =>
            new Map(stored).set(resultId, ownership)
          ),
        writeSessions: (open) =>
          Ref.update(sessions, (stored) => {
            const next = new Map(stored);

            if (open.length === 0) {
              next.delete(resultId);
            } else {
              next.set(resultId, open);
            }

            return next;
          }),
      },
      installed,
      {
        ...settings,
        RESULTS: results,
        generation: generation?.(),
        sandboxFor,
        stopBrowserSession,
      }
    );

  const fire = (resultId: string) =>
    Effect.suspend(() => {
      const instance = owner(resultId);

      live.set(resultId, instance);

      return Ref.update(alarms, (set) => {
        const next = new Set(set);

        next.delete(resultId);

        return next;
      }).pipe(
        Effect.andThen(instance.alarm),
        Effect.ensuring(Effect.sync(() => live.delete(resultId)))
      );
    }).pipe(Effect.orDie);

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

  const viaRunner = (
    call: { readonly keeper?: string; readonly owner?: string },
    path: string,
    body: Schema.Json
  ) =>
    serveRunnerRequest(
      {
        keeper: () => keeper(call.keeper ?? ""),
        owner: () => owner(call.owner ?? ""),
      },
      new Request(`http://runner/${path}`, {
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
    ).pipe(
      Effect.flatMap((response) =>
        response.status === 204
          ? Effect.succeed(null)
          : Effect.promise(async () => await response.text()).pipe(
              Effect.flatMap(
                Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))
              ),
              Effect.orDie
            )
      )
    );

  const stop = (resultId: string, reason: string) =>
    viaRunner({ owner: resultId }, "stop", { reason }).pipe(Effect.asVoid);

  const owners: RuntimeEnvironment["owners"] = {
    claim: (scope, claim) =>
      viaRunner({ keeper: scope }, "claim", claim).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(IdempotencyClaim)),
        Effect.orDie
      ),
    settle: (resultId) =>
      viaRunner({ owner: resultId }, "settle", { resultId }).pipe(
        Effect.catchDefect(() =>
          Effect.fail(new RunOwnerFailure({ reason: "Run owner unavailable" }))
        ),
        Effect.asVoid
      ),
    start: (run, record) =>
      viaRunner({ owner: run.resultId }, "start", { record, run }).pipe(
        Effect.andThen(immediate ? fire(run.resultId) : Effect.void),
        Effect.asVoid
      ),
  };

  const drain = Ref.get(alarms).pipe(
    Effect.flatMap((pending) => Effect.forEach([...pending], fire)),
    Effect.asVoid
  );

  const browserSessions = {
    closed: (resultId: string, id: string) =>
      viaRunner({ owner: resultId }, "session-closed", { id }).pipe(
        Effect.asVoid
      ),
    opened: (resultId: string, id: string, expiresAt: number) =>
      viaRunner({ owner: resultId }, "session-opened", { expiresAt, id }).pipe(
        Effect.map((recorded) => recorded === true)
      ),
    stored: sessions,
  };

  return {
    alarms,
    browserSessions,
    claims,
    drain,
    fire,
    owners,
    sandbox,
    stop,
    storage,
  };
});

export const promising = Effect.fnUntraced(function* promising() {
  return Effect.runPromiseWith(yield* Effect.context());
});
