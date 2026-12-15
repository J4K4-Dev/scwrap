import { RequestLimitExceeded, RunTimeout, SchemaDrift } from "@scwrap/domain";
import type { Tracer } from "effect";
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Latch,
  Option,
  Layer,
  Ref,
  Schedule,
  Schema,
  Semaphore,
  Stream,
  Struct,
} from "effect";
import {
  Headers,
  HttpClient,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
  HttpTraceContext,
} from "effect/http";

import { frontDoor, serveRoutes } from "./api-host.js";
import { scraperSettings } from "./credentials.js";
import type { CredentialsRefused, SettingsEnvironment } from "./credentials.js";
import type { idempotencyKeeper } from "./idempotency.js";
import {
  runLimitMillis,
  runTimeout,
  sandboxItems,
} from "./release-contract.js";
import type { ReleaseSandbox } from "./release-contract.js";
import type { TraceMetadata } from "./run-trace.js";
import { describeFailure, encodedFailure } from "./runner-protocol.js";
import type {
  InstalledRelease,
  ResultBucket,
  ResultStorageFailure,
} from "./runtime.js";

export class RunOwnerFailure extends Schema.TaggedError<RunOwnerFailure>()(
  "RunOwnerFailure",
  { reason: Schema.String }
) {}

export const RunStart = Schema.Struct({
  deployedBy: Schema.optionalKey(Schema.NullOr(Schema.String)),
  deploymentId: Schema.optionalKey(Schema.String),
  digest: Schema.String,
  input: Schema.Json,
  resultId: Schema.String,
  revision: Schema.optionalKey(Schema.String),
  scraper: Schema.String,
  startedAt: Schema.Finite,
  tokenName: Schema.String.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("default"))
  ),
  trace: Schema.Record(Schema.String, Schema.String),
  traceId: Schema.optionalKey(Schema.String),
  traceUrl: Schema.optionalKey(Schema.String),
});

const StartRequest = Schema.Struct({
  record: Schema.Struct({ revision: Schema.String }),
  run: RunStart,
});

const Ownership = Schema.Struct({
  attempted: Schema.Boolean,
  ended: Schema.optionalKey(Schema.Json),
  generation: Schema.optionalKey(Schema.String),
  publishing: Schema.optionalKey(Schema.String),
  releaseChecks: Schema.optionalKey(Schema.Int),
  run: RunStart,
});

const BrowserSessions = Schema.Array(
  Schema.Struct({
    connection: Schema.optionalKey(Schema.String),
    expiresAt: Schema.Finite,
    id: Schema.String,
    stopAttempts: Schema.Int.pipe(
      Schema.withDecodingDefaultKey(Effect.succeed(0))
    ),
  })
);

const OpenedSession = Schema.Struct({
  connection: Schema.optionalKey(Schema.String),
  expiresAt: Schema.Finite,
  id: Schema.String,
});

const sessionStopBackoffMillis = (attempts: number) =>
  Math.min(15_000 * 2 ** attempts, 10 * 60 * 1000);

export interface RunOwnerStorage {
  readonly accept: (
    ownership: typeof Ownership.Encoded,
    atMillis: number
  ) => Effect.Effect<void, ResultStorageFailure>;
  readonly read: Effect.Effect<unknown, ResultStorageFailure>;
  readonly write: (
    ownership: typeof Ownership.Encoded
  ) => Effect.Effect<void, ResultStorageFailure>;
  readonly clear: Effect.Effect<void, ResultStorageFailure>;
  readonly readSessions: Effect.Effect<unknown, ResultStorageFailure>;
  readonly writeSessions: (
    sessions: typeof BrowserSessions.Encoded
  ) => Effect.Effect<void, ResultStorageFailure>;
  readonly setAlarm: (
    atMillis: number
  ) => Effect.Effect<void, ResultStorageFailure>;
}

export interface RunOwnerEnvironment extends SettingsEnvironment {
  readonly RESULTS: ResultBucket;
  readonly generation?: string | undefined;
  readonly stopBrowserSession: (
    id: string,
    connection: string | undefined
  ) => Effect.Effect<void, CredentialsRefused>;
  readonly sandboxFor?:
    | ((release: InstalledRelease) => () => ReleaseSandbox)
    | undefined;
}

const newestFirst = 9_999_999_999_999;

const runIndexKey = (scraper: string, startedAt: number, resultId: string) =>
  `index/${scraper}/${String(newestFirst - startedAt).padStart(13, "0")}-${resultId}`;

const outputLimit = 1024 * 1024;

const tracedWrites = 10;

const chunkItems = 100;

const chunkBytes = 4 * outputLimit;

const chunkAgeMillis = 5000;

const chunkWriteConcurrency = 4;

const progressDelay = Duration.seconds(1);

const watchdogMillis = 16 * 60 * 1000;

const stopWaitMillis = 45_000;

const releaseCheckMillis = 5000;

const releaseChecks = 12;

const endRetryMillis = 30_000;

export const abandonedReason =
  "Run abandoned: its owner stopped before the Run ended";

export const cutByDeployReason =
  "Run cut by a deploy: its owner restarted on a newer version before the Run ended, so items not yet stored were lost";

interface StoreState {
  readonly buffer: readonly string[];
  readonly bufferBytes: number;
  readonly bufferedAt: number;
  readonly chunkEnds: readonly number[];
  readonly chunkWrites: readonly Fiber.Fiber<void, ResultStorageFailure>[];
  readonly itemWrites: Duration.Duration;
  readonly metadataWrites: Duration.Duration;
  readonly progress: readonly Fiber.Fiber<void>[];
  readonly span: Option.Option<Tracer.Span>;
}

const put = (bucket: ResultBucket, key: string, value: Schema.Json) =>
  bucket.put(key, JSON.stringify(value));

const storeEnded = (
  results: ResultBucket,
  resultId: string,
  ended: Schema.Json
) =>
  put(results, `runs/${resultId}/metadata`, ended).pipe(
    Effect.retry({ schedule: Schedule.exponential("200 millis"), times: 4 }),
    Effect.withSpan("Runtime.storeResult")
  );

const StoredMetadata = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Json)
);

export const activeRuns = Effect.fn("RunOwner.activeRuns")(function* activeRuns(
  results: ResultBucket,
  scrapers: readonly string[]
) {
  const since = (yield* Clock.currentTimeMillis) - watchdogMillis;

  const recentRuns = (scraper: string) =>
    Stream.paginate(undefined, (cursor: string | undefined) =>
      results.list(`index/${scraper}/`, { cursor, limit: 100 }).pipe(
        Effect.map((page) => {
          const recent = page.keys
            .map((key) => key.slice(key.lastIndexOf("/") + 1))
            .filter((name) => newestFirst - Number(name.slice(0, 13)) >= since)
            .map((name) => ({ resultId: name.slice(14), scraper }));

          return [
            recent,
            recent.length < page.keys.length
              ? Option.none()
              : Option.fromNullishOr(page.cursor),
          ] as const;
        })
      )
    ).pipe(Stream.runCollect);

  const recent = yield* Effect.forEach(scrapers, recentRuns, {
    concurrency: 5,
  });

  const running = yield* Effect.forEach(
    recent.flat(),
    (run) =>
      results.get(`runs/${run.resultId}/metadata`).pipe(
        Effect.flatMap((text) =>
          text === null
            ? Effect.succeed(false)
            : Schema.decodeUnknownEffect(StoredMetadata)(text).pipe(
                Effect.map((metadata) => metadata.status === "running"),
                Effect.orElseSucceed(() => false)
              )
        ),
        Effect.map((active) => (active ? [run] : []))
      ),
    { concurrency: 10 }
  );

  return running.flat();
});

const abandon = Effect.fn("RunOwner.abandon")(function* abandon(
  results: ResultBucket,
  resultId: string,
  reason: string
) {
  const key = `runs/${resultId}/metadata`;
  const text = yield* results.get(key);

  if (text === null) {
    return;
  }

  const metadata = yield* Schema.decodeUnknownEffect(StoredMetadata)(text);

  if (metadata.status !== "running") {
    return;
  }

  yield* Effect.annotateCurrentSpan({ "scwrap.result.id": resultId });
  yield* put(results, key, {
    ...metadata,
    endedAt: yield* Clock.currentTimeMillis,
    error: reason,
    status: "failed",
  });
});

const stopGraceMillis = 30 * 1000;

const runOutcome = <E>(
  stopReason: Option.Option<string>,
  exit: Exit.Exit<void, E>,
  flushed: Exit.Exit<void, ResultStorageFailure>
): Exit.Exit<void, E | ResultStorageFailure | RunOwnerFailure> => {
  if (Option.isSome(stopReason) && Exit.isSuccess(flushed)) {
    return Exit.fail(new RunOwnerFailure({ reason: stopReason.value }));
  }

  return Exit.isFailure(exit) ? exit : flushed;
};

const errorTag = Schema.decodeUnknownOption(
  Schema.Struct({ _tag: Schema.String })
);

const endAttributes = <A, E>(
  outcome: Exit.Exit<A, E>,
  failure: Schema.Json | undefined,
  items: number
) => {
  const ended = {
    "scwrap.run.items": items,
    "scwrap.run.status": Exit.isSuccess(outcome) ? "completed" : "failed",
  };

  return Exit.isSuccess(outcome)
    ? ended
    : {
        ...ended,
        "scwrap.run.error_tag": errorTag(failure).pipe(
          Option.orElse(() => errorTag(Cause.squash(outcome.cause))),
          Option.match({ onNone: () => "Defect", onSome: ({ _tag }) => _tag })
        ),
      };
};

const initialRecord = (run: typeof RunStart.Type, revision: string) => ({
  count: 0,
  digest: run.digest,
  endedAt: null,
  error: null,
  implementationDigest: run.digest,
  input: run.input,
  resultId: run.resultId,
  revision,
  scraper: run.scraper,
  startedAt: run.startedAt,
  status: "running" as const,
  tokenName: run.tokenName,
  ...Struct.pick(run, ["deploymentId", "traceId", "traceUrl"]),
});

const execute = Effect.fn("Runtime.run")(function* execute(
  spec: InstalledRelease,
  run: typeof RunStart.Type,
  env: RunOwnerEnvironment,
  stopping: Deferred.Deferred<string>
) {
  const stopRequest = Deferred.await(stopping);
  const services = yield* Effect.context();

  const { resultId } = run;

  const sandbox = env.sandboxFor?.(spec);

  const limit = runLimitMillis(
    sandbox === undefined
      ? undefined
      : yield* Effect.tryPromise(
          // oxlint-disable-next-line typescript/promise-function-async -- maxRunDuration is the sandbox's RPC method, a Promise boundary.
          () => sandbox().maxRunDuration()
        ).pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(Schema.NullOr(Schema.Finite))
          ),
          Effect.orElseSucceed(() => null)
        )
  );

  yield* Effect.annotateCurrentSpan({
    "scwrap.release.digest": spec.identity.digest,
    "scwrap.release.revision": spec.identity.revision,
    "scwrap.result.id": resultId,
    "scwrap.run.max_duration_ms": limit,
    "scwrap.scraper": spec.identity.id,
    "scwrap.token.name": run.tokenName,
  });
  const prefix = `runs/${resultId}`;

  const initial = initialRecord(run, spec.identity.revision);

  const errorSchema = Schema.Union([
    RunTimeout,
    RequestLimitExceeded,
    SchemaDrift,
    Schema.Json,
  ]);

  const summary = yield* Ref.make<typeof TraceMetadata.Type>({});

  const stream =
    sandbox === undefined
      ? Stream.die("This instance runs no sandboxes")
      : Stream.unwrap(
          scraperSettings(env, spec.identity.id).pipe(
            Effect.mapError(
              () =>
                new RunOwnerFailure({
                  reason:
                    env.SCRAPER_SETTINGS === undefined
                      ? "RELEASE_ENV is not a JSON object of strings"
                      : "SCRAPER_SETTINGS is not a JSON object from Scraper IDs to objects of strings",
                })
            ),
            Effect.map((settings) =>
              sandboxItems(
                sandbox,
                run.input,
                {
                  deployedBy: spec.deployedBy ?? null,
                  runId: resultId,
                  settings,
                  // oxlint-disable-next-line typescript/promise-function-async -- The sandbox awaits this over RPC; it settles when a deploy asks the Run to stop.
                  stopRequested: () =>
                    Effect.runPromiseWith(services)(Effect.asVoid(stopRequest)),
                  tokenName: run.tokenName,
                },
                summary
              )
            )
          )
        );

  const storing = yield* Ref.make<StoreState>({
    buffer: [],
    bufferBytes: 0,
    bufferedAt: 0,
    chunkEnds: [],
    chunkWrites: [],
    itemWrites: Duration.zero,
    metadataWrites: Duration.zero,
    progress: [],
    span: Option.none<Tracer.Span>(),
  });

  const chunkWriters = yield* Semaphore.make(chunkWriteConcurrency);
  const chunkFailed = yield* Deferred.make<never, ResultStorageFailure>();

  const write = Effect.fnUntraced(function* write(
    kind: "itemWrites" | "metadataWrites",
    chunk: number,
    effect: Effect.Effect<void, ResultStorageFailure>
  ) {
    const { span } = yield* Ref.get(storing);

    const traced =
      Option.isSome(span) && chunk < tracedWrites
        ? effect.pipe(
            Effect.withSpan(
              kind === "itemWrites"
                ? "Runtime.writeChunk"
                : "Runtime.writeMetadata",
              { attributes: { "scwrap.chunk.index": chunk } }
            ),
            Effect.withParentSpan(span.value)
          )
        : effect;

    const [duration] = yield* Effect.timed(traced);

    yield* Ref.update(storing, (state) => ({
      ...state,
      [kind]: Duration.sum(state[kind], duration),
    }));
  });

  const flush = Effect.fnUntraced(function* flush() {
    const { buffer, chunkEnds } = yield* Ref.get(storing);

    if (buffer.length === 0) {
      return;
    }

    const chunk = chunkEnds.length;
    const ends = [...chunkEnds, (chunkEnds.at(-1) ?? 0) + buffer.length];

    yield* Semaphore.take(chunkWriters, 1);
    yield* Effect.uninterruptible(
      Effect.forkDetach(
        write(
          "itemWrites",
          chunk,
          env.RESULTS.put(`${prefix}/chunks/${chunk}`, `${buffer.join("\n")}\n`)
        ).pipe(
          Effect.tapError((failure) => Deferred.fail(chunkFailed, failure)),
          Effect.ensuring(Semaphore.release(chunkWriters, 1))
        )
      ).pipe(
        Effect.flatMap((fiber) =>
          Ref.update(storing, (state) => ({
            ...state,
            buffer: [],
            bufferBytes: 0,
            chunkEnds: ends,
            chunkWrites: [...state.chunkWrites, fiber],
          }))
        )
      )
    );
  });

  const recordProgress = Effect.fnUntraced(function* recordProgress() {
    const { chunkEnds, chunkWrites } = yield* Ref.get(storing);

    const fiber = yield* Effect.forkDetach(
      Effect.sleep(progressDelay).pipe(
        Effect.andThen(Ref.get(storing)),
        Effect.flatMap((latest) =>
          latest.chunkEnds.length === chunkEnds.length
            ? Effect.uninterruptible(
                Effect.forEach(chunkWrites, Fiber.join, { discard: true }).pipe(
                  Effect.andThen(
                    write(
                      "metadataWrites",
                      chunkEnds.length - 1,
                      put(env.RESULTS, `${prefix}/metadata`, {
                        ...initial,
                        chunkEnds,
                        count: chunkEnds.at(-1) ?? 0,
                      })
                    )
                  )
                )
              )
            : Effect.void
        ),
        Effect.ignore
      )
    );

    yield* Ref.update(storing, (state) => ({
      ...state,
      progress: [...state.progress, fiber],
    }));
  });

  const exit = yield* stream.pipe(
    Stream.runForEach((item) =>
      Effect.gen(function* storeItem() {
        if (Option.isNone((yield* Ref.get(storing)).span)) {
          const span = yield* Effect.makeSpan("Runtime.storeItems");
          yield* Ref.update(storing, (state) => ({
            ...state,
            span: Option.some(span),
          }));
        }

        const encoded = JSON.stringify(item);
        const bytes = new TextEncoder().encode(encoded).byteLength;

        if (bytes > outputLimit) {
          return yield* new SchemaDrift({
            reason: "Output item exceeds 1 MiB",
            sample: "Item omitted",
          });
        }

        const now = yield* Clock.currentTimeMillis;

        const state = yield* Ref.updateAndGet(storing, (current) => ({
          ...current,
          buffer: [...current.buffer, encoded],
          bufferBytes: current.bufferBytes + bytes,
          bufferedAt: current.buffer.length === 0 ? now : current.bufferedAt,
        }));

        return yield* state.buffer.length >= chunkItems ||
        state.bufferBytes >= chunkBytes ||
        now - state.bufferedAt >= chunkAgeMillis
          ? flush().pipe(Effect.andThen(recordProgress()))
          : Effect.void;
      })
    ),
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: Duration.millis(limit + stopGraceMillis),
      orElse: () => Effect.fail(runTimeout(limit)),
    }),
    Effect.raceFirst(
      stopRequest.pipe(
        Effect.tap(() => Effect.sleep(Duration.millis(stopGraceMillis))),
        Effect.flatMap((reason) => Effect.fail(new RunOwnerFailure({ reason })))
      )
    ),
    Effect.raceFirst(Deferred.await(chunkFailed)),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.exit
  );

  yield* flush();

  const { chunkWrites, progress } = yield* Ref.get(storing);
  yield* Fiber.interruptAll(progress);

  const written = yield* Fiber.awaitAll(chunkWrites);

  const lost = written.findIndex(Exit.isFailure);
  const flushed = written.find(Exit.isFailure) ?? Exit.void;

  const outcome = runOutcome(
    (yield* Deferred.isDone(stopping))
      ? Option.some(yield* stopRequest)
      : Option.none(),
    exit,
    flushed
  );

  const stored = yield* Ref.get(storing);

  const storedEnds =
    lost === -1 ? stored.chunkEnds : stored.chunkEnds.slice(0, lost);

  const storedCount = storedEnds.at(-1) ?? 0;

  if (Option.isSome(stored.span)) {
    stored.span.value.attribute("scwrap.store.items", storedCount);
    stored.span.value.attribute("scwrap.store.chunks", storedEnds.length);
    stored.span.value.attribute(
      "scwrap.store.item_write_ms",
      Math.round(Duration.toMillis(stored.itemWrites))
    );
    stored.span.value.attribute(
      "scwrap.store.metadata_write_ms",
      Math.round(Duration.toMillis(stored.metadataWrites))
    );
    stored.span.value.end(yield* Clock.currentTimeNanos, outcome);
  }

  const ended = {
    ...initial,
    ...(yield* Ref.get(summary)),
    chunkEnds: storedEnds,
    count: storedCount,
    endedAt: yield* Clock.currentTimeMillis,
    error: Exit.isFailure(outcome) ? describeFailure(outcome.cause) : null,
    status: Exit.isSuccess(outcome)
      ? ("completed" as const)
      : ("failed" as const),
  };

  const failure = Exit.isFailure(outcome)
    ? encodedFailure(errorSchema, outcome.cause)
    : undefined;

  yield* Effect.annotateCurrentSpan(
    endAttributes(outcome, failure, storedCount)
  );

  const record = failure === undefined ? ended : { ...ended, failure };

  return yield* storeEnded(env.RESULTS, resultId, record).pipe(
    Effect.as(Option.none<Schema.Json>()),
    Effect.orElseSucceed(() => Option.some<Schema.Json>(record))
  );
});

const replaced = Effect.fn("RunOwner.releaseReplaced")(function* replaced(
  results: ResultBucket,
  run: typeof RunStart.Type
) {
  const key = `runs/${run.resultId}/metadata`;
  const text = yield* results.get(key);

  if (text === null) {
    return;
  }

  yield* put(results, key, {
    ...(yield* Schema.decodeUnknownEffect(StoredMetadata)(text)),
    endedAt: yield* Clock.currentTimeMillis,
    error: `Release ${run.digest} of ${run.scraper} was replaced before the Run started`,
    status: "failed",
  });
});

export const runOwner = (
  storage: RunOwnerStorage,
  installed: Readonly<Record<string, InstalledRelease>>,
  env: RunOwnerEnvironment
) => {
  const owned = storage.read.pipe(
    Effect.flatMap((stored) =>
      stored === undefined || stored === null
        ? Effect.succeedNone
        : Schema.decodeUnknownEffect(Ownership)(stored).pipe(Effect.asSome)
    )
  );

  const stopping = Deferred.makeUnsafe<string>();
  const finished = Latch.makeUnsafe(false);
  const executing = Ref.makeUnsafe(false);

  const sessions = storage.readSessions.pipe(
    Effect.flatMap((stored) =>
      stored === undefined || stored === null
        ? Effect.succeed([])
        : Schema.decodeUnknownEffect(BrowserSessions)(stored)
    )
  );

  const stopSessions = Effect.fn("RunOwner.stopBrowserSessions")(
    function* stopSessions() {
      const recorded = yield* sessions;

      if (recorded.length === 0) {
        return;
      }

      const now = yield* Clock.currentTimeMillis;
      const open = recorded.filter(({ expiresAt }) => expiresAt > now);

      if (open.length > 0) {
        yield* storage.setAlarm(
          now +
            sessionStopBackoffMillis(
              Math.min(...open.map(({ stopAttempts }) => stopAttempts))
            )
        );
      }

      const stopped = yield* Effect.forEach(
        open,
        ({ connection, id }) =>
          env.stopBrowserSession(id, connection).pipe(
            Effect.as([id]),
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterrupts(cause),
              (cause) =>
                Effect.logWarning(
                  "Browser session could not be stopped yet; its Run owner retries",
                  cause
                ).pipe(Effect.as([]))
            )
          ),
        { concurrency: 5 }
      );

      const ended = new Set(stopped.flat());
      const attempted = new Set(open.map(({ id }) => id));

      const left = (yield* sessions)
        .filter(({ expiresAt, id }) => expiresAt > now && !ended.has(id))
        .map((session) =>
          attempted.has(session.id)
            ? { ...session, stopAttempts: session.stopAttempts + 1 }
            : session
        );

      yield* Effect.annotateCurrentSpan({
        "scwrap.browser_sessions.left": left.length,
        "scwrap.browser_sessions.stopped": ended.size,
      });
      yield* storage.writeSessions(left);
    }
  );

  const storeKept = Effect.fnUntraced(function* storeKept(
    run: typeof RunStart.Type,
    ended: Schema.Json
  ) {
    yield* storeEnded(env.RESULTS, run.resultId, ended);
    yield* storage.clear;
    yield* stopSessions();
  });

  const admission = Semaphore.makeUnsafe(1);

  const publish = Effect.fnUntraced(function* publish({
    run,
    publishing,
  }: typeof Ownership.Type) {
    if (publishing === undefined) {
      return;
    }

    yield* put(
      env.RESULTS,
      `runs/${run.resultId}/metadata`,
      initialRecord(run, publishing)
    );
    yield* env.RESULTS.put(
      runIndexKey(run.scraper, run.startedAt, run.resultId),
      ""
    );
    yield* storage.write({ attempted: false, run });
  });

  const resumePublication = Effect.fnUntraced(function* resumePublication(
    current: typeof Ownership.Type
  ) {
    if (current.publishing !== undefined) {
      yield* storage.setAlarm(yield* Clock.currentTimeMillis);
      yield* publish(current);
    }
  });

  const start = Effect.fnUntraced(function* start(body: Schema.Json) {
    const { record, run } =
      yield* Schema.decodeUnknownEffect(StartRequest)(body);

    const current = yield* owned;

    if (Option.isSome(current)) {
      yield* resumePublication(current.value);

      return;
    }

    if ((yield* env.RESULTS.get(`runs/${run.resultId}/metadata`)) !== null) {
      return;
    }

    const pending = { attempted: false, publishing: record.revision, run };
    yield* storage.accept(pending, yield* Clock.currentTimeMillis);
    yield* publish(pending);
  });

  const alarm = Effect.gen(function* alarm() {
    const ownership = yield* admission.withPermit(
      owned.pipe(
        Effect.tap(Option.match({ onNone: () => Effect.void, onSome: publish }))
      )
    );

    if (Option.isNone(ownership)) {
      yield* stopSessions();

      return;
    }

    const { ended } = ownership.value;

    if (ended !== undefined) {
      yield* storage.setAlarm(
        (yield* Clock.currentTimeMillis) + endRetryMillis
      );
      yield* storeKept(ownership.value.run, ended).pipe(
        Effect.tapCause((cause) =>
          Effect.logWarning(
            "The Run's result record could not be stored yet; its Run owner retries",
            cause
          )
        ),
        Effect.ignore
      );

      return;
    }

    const {
      attempted,
      generation,
      releaseChecks: checked = 0,
      run,
    } = ownership.value;

    if (attempted) {
      yield* abandon(
        env.RESULTS,
        run.resultId,
        generation !== undefined &&
          env.generation !== undefined &&
          generation !== env.generation
          ? cutByDeployReason
          : abandonedReason
      );
      yield* storage.clear;
      yield* stopSessions();

      return;
    }

    const current = Object.hasOwn(installed, run.scraper)
      ? installed[run.scraper]
      : undefined;

    const spec =
      run.revision === undefined
        ? current
        : {
            deployedBy: run.deployedBy,
            ...Struct.pick(run, ["deploymentId"]),
            identity: {
              digest: run.digest,
              id: run.scraper,
              revision: run.revision,
            },
          };

    if (spec?.identity.digest !== run.digest && checked < releaseChecks) {
      yield* storage.write({
        attempted: false,
        releaseChecks: checked + 1,
        run,
      });
      yield* storage.setAlarm(
        (yield* Clock.currentTimeMillis) + releaseCheckMillis
      );

      return;
    }

    const attempt =
      env.generation === undefined
        ? { attempted: true, run }
        : { attempted: true, generation: env.generation, run };

    yield* storage.write(attempt);
    yield* storage.setAlarm((yield* Clock.currentTimeMillis) + watchdogMillis);

    const running =
      spec?.identity.digest === run.digest
        ? Ref.set(executing, true).pipe(
            Effect.andThen(execute(spec, run, env, stopping)),
            Effect.flatMap(
              Option.match({
                onNone: () => storage.clear,
                onSome: (unstored) =>
                  storage.write({ ...attempt, ended: unstored }).pipe(
                    Effect.andThen(Clock.currentTimeMillis),
                    Effect.flatMap((now) =>
                      storage.setAlarm(now + endRetryMillis)
                    )
                  ),
              })
            )
          )
        : replaced(env.RESULTS, run).pipe(Effect.andThen(storage.clear));

    const parent = HttpTraceContext.fromHeaders(Headers.fromInput(run.trace));

    yield* (
      Option.isSome(parent)
        ? running.pipe(Effect.withParentSpan(parent.value))
        : running
    ).pipe(
      Effect.ensuring(
        stopSessions().pipe(
          Effect.tapCause((cause) =>
            Effect.logError("Stopping the Run's browser sessions failed", cause)
          ),
          Effect.ignore
        )
      ),
      Effect.ensuring(finished.open)
    );
  });

  return {
    alarm,
    sessionClosed: (id: string) =>
      sessions.pipe(
        Effect.flatMap((current) =>
          current.some((session) => session.id === id)
            ? storage.writeSessions(
                current.filter((session) => session.id !== id)
              )
            : Effect.void
        )
      ),
    sessionOpened: (body: Schema.Json) =>
      Schema.decodeUnknownEffect(OpenedSession)(body).pipe(
        Effect.flatMap((session) =>
          owned.pipe(
            Effect.flatMap((ownership) =>
              Option.isSome(ownership) && ownership.value.attempted
                ? sessions.pipe(
                    Effect.flatMap((current) =>
                      storage.writeSessions([
                        ...current,
                        { ...session, stopAttempts: 0 },
                      ])
                    ),
                    Effect.as(true)
                  )
                : Effect.succeed(false)
            )
          )
        )
      ),
    settle: (resultId: string) =>
      owned.pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => abandon(env.RESULTS, resultId, abandonedReason),
            onSome: (current) =>
              current.ended === undefined
                ? resumePublication(current)
                : storeKept(current.run, current.ended),
          })
        ),
        admission.withPermits(1)
      ),
    start: (body: Schema.Json) => admission.withPermit(start(body)),
    stop: (reason: string) =>
      Ref.get(executing).pipe(
        Effect.flatMap((active) =>
          active
            ? Deferred.succeed(stopping, reason).pipe(
                Effect.andThen(finished.await),
                Effect.timeout(stopWaitMillis),
                Effect.ignore
              )
            : Effect.void
        )
      ),
  };
};

const RunnerCall = Context.Service<{
  readonly keeper: () => ReturnType<typeof idempotencyKeeper>;
  readonly owner: () => ReturnType<typeof runOwner>;
}>("@scwrap/platform-cloudflare/RunnerCall");

const JsonBody = Schema.Record(Schema.String, Schema.Json);

const runnerStep = <T, I, A, E, R>(
  body: Schema.Codec<T, I>,
  step: (call: typeof RunnerCall.Service, read: T) => Effect.Effect<A, E, R>,
  respond: (answer: A) => HttpServerResponse.HttpServerResponse
) =>
  Effect.gen(function* answerRunnerStep() {
    const call = yield* RunnerCall;

    const read = yield* HttpServerRequest.schemaBodyJson(body).pipe(
      Effect.orDie
    );

    return respond(yield* step(call, read).pipe(Effect.orDie));
  });

const answered = (answer: Schema.Json) => HttpServerResponse.jsonUnsafe(answer);

const done = () => HttpServerResponse.empty({ status: 204 });

const runnerApp = frontDoor(
  HttpRouter.toHttpEffect(
    Layer.mergeAll(
      HttpRouter.add(
        "POST",
        "/claim",
        runnerStep(
          JsonBody,
          ({ keeper }, body) => keeper().claim(body),
          answered
        )
      ),
      HttpRouter.add(
        "POST",
        "/start",
        runnerStep(JsonBody, ({ owner }, body) => owner().start(body), done)
      ),
      HttpRouter.add(
        "POST",
        "/stop",
        runnerStep(
          Schema.Struct({ reason: Schema.String }),
          ({ owner }, { reason }) => owner().stop(reason),
          done
        )
      ),
      HttpRouter.add(
        "POST",
        "/settle",
        runnerStep(
          Schema.Struct({ resultId: Schema.String }),
          ({ owner }, { resultId }) => owner().settle(resultId),
          done
        )
      ),
      HttpRouter.add(
        "POST",
        "/session-opened",
        runnerStep(
          JsonBody,
          ({ owner }, body) => owner().sessionOpened(body),
          answered
        )
      ),
      HttpRouter.add(
        "POST",
        "/session-closed",
        runnerStep(
          Schema.Struct({ id: Schema.String }),
          ({ owner }, { id }) => owner().sessionClosed(id),
          done
        )
      )
    )
  )
);

export const serveRunnerRequest = (
  call: typeof RunnerCall.Service,
  request: Request
): Effect.Effect<Response> =>
  serveRoutes(
    runnerApp,
    request,
    Effect.sync(() => new Response(null, { status: 404 }))
  ).pipe(Effect.orDie, Effect.provideService(RunnerCall, call));
