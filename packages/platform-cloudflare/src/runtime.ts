import {
  ResultRecord,
  RunList,
  RunsApi,
  RunToken,
  ScraperDetails,
} from "@scwrap/client/protocol";
import { digest, KeptSource, ownerOf } from "@scwrap/deploy/protocol";
import type { PlatformError } from "effect";
import {
  Clock,
  Context,
  Effect,
  Layer,
  Option,
  Predicate,
  Result,
  Schema,
  Stream,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { HttpRouter, HttpServer, HttpTraceContext } from "effect/http";
import {
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
} from "effect/http-api";

import {
  errorFor,
  frontDoor,
  passThrough,
  serveApi,
  serveRoutes,
} from "./api-host.js";
import { authorizedToken, may } from "./bearer.js";
import type { AccessToken } from "./bearer.js";
import {
  errorResponse,
  notFound,
  notInitialized,
  unauthorized,
} from "./error-body.js";
import {
  IdempotencyClaim,
  IdempotencyConflict,
  IdempotencyKey,
} from "./idempotency.js";
import { ReleaseUnavailable } from "./release-contract.js";
import type { ReleaseContract } from "./release-contract.js";
import type { RunOwnerFailure, RunStart } from "./run-owner.js";

export interface InstalledRelease {
  readonly identity: {
    readonly id: string;
    readonly revision: string;
    readonly digest: string;
  };
  readonly deployedAt?: number | null | undefined;
  readonly deployedBy?: string | null | undefined;
  readonly sharing?: "private" | "run" | "edit" | undefined;
}

export const scraperRole = (
  token: AccessToken,
  role: "read" | "run",
  installed: Readonly<Record<string, InstalledRelease>>,
  id: string
) =>
  may(
    token,
    role,
    id,
    Object.hasOwn(installed, id) ? installed[id]?.sharing : undefined
  );

export const resolvedScraper = (
  id: string,
  aliases: Readonly<Record<string, string>> | undefined
) => {
  const decoded = decodeURIComponent(id);

  return decoded.includes("/") ? decoded : (aliases?.[decoded] ?? decoded);
};

const noSandboxes = new ReleaseUnavailable({
  reason: "This instance runs no sandboxes",
  reasonCode: "no_sandbox",
});

const noSandbox: ReleaseContract = {
  checkInput: () => noSandboxes,
  maxRunDuration: Effect.fail(noSandboxes),
  schemas: Effect.fail(noSandboxes),
};

const recordedUnavailability =
  ({ identity }: InstalledRelease) =>
  <A>(effect: Effect.Effect<A, ReleaseUnavailable>) =>
    effect.pipe(
      Effect.tapError(({ reason }) =>
        Effect.annotateCurrentSpan({
          "scwrap.release.unavailable": reason,
        }).pipe(
          Effect.andThen(
            Effect.logWarning(
              `Release ${identity.id}@${identity.revision} unavailable: ${reason}`
            )
          )
        )
      ),
      Effect.withSpan("Runtime.release", {
        attributes: {
          "scwrap.release.digest": identity.digest,
          "scwrap.release.revision": identity.revision,
          "scwrap.scraper": identity.id,
        },
      })
    );

export const releaseContract = (
  spec: InstalledRelease,
  sandbox: ((spec: InstalledRelease) => ReleaseContract) | undefined
): ReleaseContract => {
  const contract = sandbox?.(spec) ?? noSandbox;

  const recorded = recordedUnavailability(spec);

  return {
    checkInput: (input) => recorded(contract.checkInput(input)),
    maxRunDuration: recorded(contract.maxRunDuration),
    schemas: recorded(contract.schemas),
  };
};

export interface ResultBucket {
  readonly put: (
    key: string,
    value: string
  ) => Effect.Effect<void, ResultStorageFailure>;
  readonly get: (
    key: string
  ) => Effect.Effect<string | null, ResultStorageFailure>;
  readonly list: (
    prefix: string,
    page: { readonly cursor: string | undefined; readonly limit: number }
  ) => Effect.Effect<
    { readonly keys: readonly string[]; readonly cursor: string | null },
    ResultStorageFailure
  >;
}

interface SourceBucket {
  readonly get: (
    key: string
  ) => Effect.Effect<string | null, ResultStorageFailure>;
  readonly list: (prefix: string) => Effect.Effect<
    readonly {
      readonly key: string;
      readonly metadata: Readonly<Record<string, string>>;
    }[],
    ResultStorageFailure
  >;
}

const listLimit = 50;

export class ResultStorageFailure extends Schema.TaggedError<ResultStorageFailure>()(
  "ResultStorageFailure",
  { operation: Schema.String }
) {}

interface RunOwners {
  readonly start: (
    run: typeof RunStart.Type,
    record: Schema.Json
  ) => Effect.Effect<void, RunOwnerFailure>;
  readonly settle: (resultId: string) => Effect.Effect<void, RunOwnerFailure>;
  readonly claim: (
    scope: string,
    claim: { readonly input: string; readonly resultId: string }
  ) => Effect.Effect<unknown, RunOwnerFailure>;
  readonly release: (
    scope: string,
    resultId: string
  ) => Effect.Effect<void, RunOwnerFailure>;
}

export interface RuntimeEnvironment {
  readonly RESULTS: ResultBucket;
  readonly runTokens: readonly AccessToken[];
  readonly aliases?: Readonly<Record<string, string>> | undefined;
  readonly owners: RunOwners;
  readonly resultRetentionDays?: number | undefined;
  readonly sandbox?: ((spec: InstalledRelease) => ReleaseContract) | undefined;
  readonly sources?: SourceBucket | undefined;
  readonly traces?: TraceExport | undefined;
}

interface TraceExport {
  readonly link: string | undefined;
}

const traceOf = (
  traces: TraceExport | undefined,
  span: Option.Option<{ readonly traceId: string }>
) => {
  if (traces === undefined || Option.isNone(span)) {
    return {};
  }

  const { traceId } = span.value;

  return traces.link === undefined
    ? { traceId }
    : { traceId, traceUrl: traces.link.replaceAll("{traceId}", traceId) };
};

const StoredLayout = Schema.Struct({
  chunkEnds: Schema.optionalKey(Schema.Array(Schema.Int)),
});

const readMetadata = Effect.fnUntraced(function* readMetadata(
  env: Pick<RuntimeEnvironment, "RESULTS" | "owners">,
  key: string,
  id: string
) {
  const metadata = yield* env.RESULTS.get(key);

  if (metadata === null) {
    return metadata;
  }

  const { status } = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Struct({ status: Schema.String }))
  )(metadata);

  if (status !== "running") {
    return metadata;
  }

  yield* env.owners.settle(id);

  return yield* env.RESULTS.get(key);
});

const openResult = Effect.fnUntraced(function* openResult(
  env: Pick<RuntimeEnvironment, "RESULTS" | "owners">,
  id: string
) {
  const results = env.RESULTS;
  const prefix = `runs/${id}`;
  const metadata = yield* readMetadata(env, `${prefix}/metadata`, id);

  if (metadata === null) {
    return Option.none();
  }

  const record = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(ResultRecord)
  )(metadata);

  const { chunkEnds } = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(StoredLayout)
  )(metadata);

  const partEnds = chunkEnds ?? [];

  return Option.some({
    partEnds,
    readPart: (index: number) =>
      results.get(`${prefix}/chunks/${index}`).pipe(
        Effect.flatMap((text) =>
          text === null
            ? Effect.fail(
                new ResultStorageFailure({
                  operation: `Missing ${prefix}/chunks/${index}`,
                })
              )
            : Effect.succeed(text)
        )
      ),
    record,
  });
});

const chunkReadConcurrency = 4;

export const readResultRecord = (
  env: Pick<RuntimeEnvironment, "RESULTS" | "owners">,
  id: string
) => openResult(env, id).pipe(Effect.map(Option.map(({ record }) => record)));

export const readResultItems = Effect.fn("Runtime.readItems")(
  function* readResultItems(
    env: Pick<RuntimeEnvironment, "RESULTS" | "owners">,
    id: string,
    offset: number
  ) {
    const opened = yield* openResult(env, id);

    return opened.pipe(
      Option.map(({ partEnds, readPart, record }) => {
        const first = partEnds.findIndex((end) => end > offset);

        return {
          items:
            first === -1
              ? Stream.empty
              : Stream.range(first, partEnds.length - 1).pipe(
                  Stream.mapEffect(readPart, {
                    concurrency: chunkReadConcurrency,
                  }),
                  Stream.flatMap((text) =>
                    Stream.fromIterable(
                      text.split("\n").filter((line) => line !== "")
                    )
                  ),
                  Stream.drop(offset - (partEnds[first - 1] ?? 0))
                ),
          record,
        };
      })
    );
  }
);

const sortedKeys = (value: Schema.Json): Schema.Json => {
  if (Array.isArray(value)) {
    return value.map(sortedKeys);
  }

  if (Schema.is(Schema.JsonObject)(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .toSorted(([a], [b]) => a.localeCompare(b, "en"))
        .map(([key, item]) => [key, sortedKeys(item)])
    );
  }

  return value;
};

const handOver = Effect.fnUntraced(function* handOver(
  spec: InstalledRelease,
  input: Schema.Json,
  token: AccessToken,
  env: Pick<RuntimeEnvironment, "owners" | "traces">,
  resultId: string
) {
  const startedAt = yield* Clock.currentTimeMillis;
  const span = yield* Effect.currentSpan.pipe(Effect.option);
  const trace = traceOf(env.traces, span);

  const record = {
    count: 0,
    digest: spec.identity.digest,
    endedAt: null,
    error: null,
    implementationDigest: spec.identity.digest,
    input,
    resultId,
    revision: spec.identity.revision,
    scraper: spec.identity.id,
    startedAt,
    status: "running" as const,
    tokenName: token.name,
    ...trace,
  };

  yield* env.owners.start(
    {
      digest: spec.identity.digest,
      input,
      resultId,
      scraper: spec.identity.id,
      startedAt,
      tokenName: token.name,
      trace: Option.isSome(span) ? HttpTraceContext.toHeaders(span.value) : {},
      ...trace,
    },
    record
  );

  return record;
});

const begin = Effect.fnUntraced(function* begin(
  spec: InstalledRelease,
  input: Schema.Json,
  token: AccessToken,
  env: Pick<RuntimeEnvironment, "owners" | "traces">,
  resultId: string
) {
  const caller = yield* Effect.currentSpan.pipe(Effect.option);

  return yield* handOver(spec, input, token, env, resultId).pipe(
    Effect.withSpan("Runtime.start", {
      attributes: {
        "scwrap.result.id": resultId,
        "scwrap.scraper": spec.identity.id,
      },
      links: Option.toArray(caller).map((span) => ({ attributes: {}, span })),
      root: true,
    })
  );
});

export const startRun = Effect.fn("Runtime.trigger")(function* startRun(
  spec: InstalledRelease,
  input: Schema.Json,
  token: AccessToken,
  env: Pick<RuntimeEnvironment, "RESULTS" | "owners" | "traces">,
  idempotencyKey?: string
): Effect.fn.Return<
  {
    readonly record: typeof ResultRecord.Type;
    readonly replayed: boolean;
  },
  | IdempotencyConflict
  | PlatformError.PlatformError
  | ResultStorageFailure
  | RunOwnerFailure
  | Schema.SchemaError,
  SecureRandom.SecureRandom
> {
  const resultId = yield* (yield* SecureRandom.SecureRandom).uuidV4();

  yield* Effect.annotateCurrentSpan({
    "scwrap.release.digest": spec.identity.digest,
    "scwrap.release.revision": spec.identity.revision,
    "scwrap.scraper": spec.identity.id,
  });

  if (idempotencyKey === undefined) {
    yield* Effect.annotateCurrentSpan({ "scwrap.result.id": resultId });

    return {
      record: yield* begin(spec, input, token, env, resultId),
      replayed: false,
    };
  }

  const scope = yield* digest(
    JSON.stringify([token.name, spec.identity.id, idempotencyKey])
  ).pipe(Effect.orDie);

  const inputDigest = yield* digest(JSON.stringify(sortedKeys(input))).pipe(
    Effect.orDie
  );

  const held = yield* env.owners
    .claim(scope, { input: inputDigest, resultId })
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(IdempotencyClaim)));

  const replayed = held.resultId !== resultId;

  yield* Effect.annotateCurrentSpan({
    "scwrap.idempotency.replayed": replayed,
    "scwrap.result.id": held.resultId,
  });

  if (!replayed) {
    return {
      record: yield* begin(spec, input, token, env, resultId).pipe(
        Effect.tapError(() =>
          env.owners.release(scope, resultId).pipe(Effect.ignore)
        )
      ),
      replayed,
    };
  }

  if (held.input !== inputDigest) {
    return yield* new IdempotencyConflict({ reason: "input changed" });
  }

  const stored = yield* readResultRecord(env, held.resultId);

  if (Option.isNone(stored)) {
    return yield* new IdempotencyConflict({ reason: "starting" });
  }

  return { record: stored.value, replayed };
});

const runError = errorFor([400, 401, 403, 404, 409, 422, 500, 503]);

const invoke = Effect.fnUntraced(function* invoke(
  spec: InstalledRelease,
  request: Request,
  token: AccessToken,
  env: RuntimeEnvironment
) {
  const header = request.headers.get("idempotency-key");

  if (header !== null && !Schema.is(IdempotencyKey)(header)) {
    return yield* runError(400, {
      code: "invalid_idempotency_key",
      error: "invalid Idempotency-Key",
    });
  }

  const input = yield* Effect.tryPromise(request.json.bind(request)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
    Effect.result
  );

  if (Result.isFailure(input)) {
    return yield* runError(400, {
      code: "invalid_input",
      error: "invalid input",
    });
  }

  const rejection = yield* releaseContract(spec, env.sandbox)
    .checkInput(input.success)
    .pipe(Effect.result);

  if (Result.isFailure(rejection)) {
    return yield* runError(503, {
      code: "release_unavailable",
      error: "Release unavailable",
      reason: rejection.failure.reasonCode,
    });
  }

  if (Option.isSome(rejection.success)) {
    return yield* runError(400, {
      code: "invalid_input",
      error: "invalid input",
    });
  }

  return yield* startRun(
    spec,
    input.success,
    token,
    env,
    header ?? undefined
  ).pipe(
    Effect.map(({ record, replayed }) => {
      const headers = new Headers({ location: `/results/${record.resultId}` });

      if (replayed) {
        headers.set("idempotent-replayed", "true");
      }

      return passThrough(
        Response.json(record, { headers, status: replayed ? 200 : 202 })
      );
    }),
    Effect.catchTag("IdempotencyConflict", ({ reason }) =>
      reason === "input changed"
        ? runError(422, {
            code: "idempotency_key_reused",
            error: "Idempotency-Key was already used with a different input",
          })
        : Effect.succeed(
            passThrough(
              errorResponse(
                409,
                {
                  code: "run_starting",
                  error: "The Run for this Idempotency-Key is still starting",
                },
                { "retry-after": "1" }
              )
            )
          )
    )
  );
});

export const scraperCatalog = (
  installed: Readonly<Record<string, InstalledRelease>>,
  generation: string | null,
  token: AccessToken
) => ({
  generation,
  scrapers: Object.values(installed)
    .filter(({ identity }) =>
      scraperRole(token, "read", installed, identity.id)
    )
    .map(({ deployedAt, identity, sharing }) => ({
      ...identity,
      deployedAt: deployedAt ?? null,
      owner: ownerOf(identity.id),
      sharing: sharing ?? "private",
    })),
});

export const visibleRelease = (
  installed: Readonly<Record<string, InstalledRelease>>,
  id: string,
  token: AccessToken
) =>
  Object.hasOwn(installed, id) && scraperRole(token, "read", installed, id)
    ? installed[id]
    : undefined;

export const scraperDetails = Effect.fnUntraced(function* scraperDetails(
  spec: InstalledRelease,
  env: Pick<RuntimeEnvironment, "sandbox">
) {
  const contract = releaseContract(spec, env.sandbox);

  return {
    ...spec.identity,
    deployedAt: spec.deployedAt ?? null,
    sharing: spec.sharing ?? "private",
    ...(yield* contract.schemas),
    maxRunDuration: yield* contract.maxRunDuration,
  };
});

export const SourceDigest = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/u)
);

const KeptSourceMetadata = Schema.Struct({
  revision: Schema.NonEmptyString,
  storedAt: Schema.FiniteFromString,
});

export const readScraperSource = Effect.fn("Runtime.source")(
  function* readScraperSource(
    installed: Readonly<Record<string, InstalledRelease>>,
    id: string,
    chosen: string | undefined,
    env: Pick<RuntimeEnvironment, "sources">
  ) {
    if (env.sources === undefined) {
      return Option.none();
    }

    const bare = id.startsWith("scwrap/") ? id.slice("scwrap/".length) : null;
    const listed = yield* env.sources.list(`sources/${id}/`);

    const prefix =
      listed.length === 0 && bare !== null
        ? `sources/${bare}/`
        : `sources/${id}/`;

    const current = Object.hasOwn(installed, id)
      ? installed[id]?.identity.digest
      : undefined;

    const releases = (
      prefix === `sources/${id}/` ? listed : yield* env.sources.list(prefix)
    )
      .flatMap(({ key, metadata }) =>
        Option.toArray(
          Schema.decodeUnknownOption(KeptSourceMetadata)(metadata)
        ).map((kept) => {
          const keptDigest = key.slice(prefix.length, -".json".length);

          return {
            digest: keptDigest,
            installed: keptDigest === current,
            revision: kept.revision,
            storedAt: kept.storedAt,
          };
        })
      )
      .filter((release) => Schema.is(SourceDigest)(release.digest))
      .toSorted((a, b) => b.storedAt - a.storedAt);

    const wanted = chosen ?? current ?? releases[0]?.digest;

    if (wanted === undefined) {
      return Option.none();
    }

    const text = yield* env.sources.get(`${prefix}${wanted}.json`);

    if (text === null) {
      return Option.none();
    }

    const source = yield* Schema.decodeEffect(
      Schema.fromJsonString(KeptSource)
    )(text);

    return Option.some({
      ...source,
      id,
      installed: source.digest === current,
      releases,
    });
  }
);

export const noSourceKept = (id: string, chosen?: string) =>
  `No source is kept for ${id}${chosen === undefined ? "" : ` at digest ${chosen}`}. A Release keeps its source when it is deployed through a build, since @scwrap/instance 0.14.0; redeploy it to keep its source`;

const scraperSource = Effect.fnUntraced(function* scraperSource(
  installed: Readonly<Record<string, InstalledRelease>>,
  id: string,
  chosen: string | undefined,
  env: RuntimeEnvironment
) {
  if (chosen !== undefined && !Schema.is(SourceDigest)(chosen)) {
    return yield* runError(400, {
      code: "invalid_digest",
      error: "digest is a Release's 64-character SHA-256 digest",
    });
  }

  const source = yield* readScraperSource(installed, id, chosen, env);

  return Option.isSome(source)
    ? source.value
    : yield* runError(404, {
        code: "source_not_found",
        error: noSourceKept(id, chosen),
      });
});

export const unknownScraperMessage = (
  installed: Readonly<Record<string, InstalledRelease>>,
  id: string,
  token: AccessToken
) => {
  if (id.includes("/")) {
    return "Unknown scraper";
  }

  const named = Object.keys(installed).filter(
    (candidate) =>
      candidate.endsWith(`/${id}`) &&
      visibleRelease(installed, candidate, token) !== undefined
  );

  const [only] = named;

  return named.length === 1 && only !== undefined
    ? `Unknown scraper ${id}: Scraper IDs are <owner>/<name>; did you mean ${only}?`
    : `Unknown scraper ${id}: Scraper IDs are <owner>/<name>, such as scwrap/earthquakes`;
};

const unknownScraper = (
  installed: Readonly<Record<string, InstalledRelease>>,
  id: string,
  token: AccessToken
) =>
  runError(404, {
    code: "unknown_scraper",
    error: unknownScraperMessage(installed, id, token),
  });

const notFoundHere = () =>
  runError(404, { code: "not_found", error: "Not found" });

const describeScraper = Effect.fnUntraced(function* describeScraper(
  installed: Readonly<Record<string, InstalledRelease>>,
  id: string,
  token: AccessToken,
  env: RuntimeEnvironment
) {
  const spec = visibleRelease(installed, id, token);

  if (spec === undefined) {
    return yield* unknownScraper(installed, id, token);
  }

  return yield* scraperDetails(spec, env).pipe(
    Effect.catchTag("ReleaseUnavailable", ({ reasonCode }) =>
      runError(503, {
        code: "release_unavailable",
        error: "Release unavailable",
        reason: reasonCode,
      })
    )
  );
});

const trigger = Effect.fnUntraced(function* trigger(
  installed: Readonly<Record<string, InstalledRelease>>,
  run: string,
  request: Request,
  token: AccessToken,
  env: RuntimeEnvironment
) {
  const spec = visibleRelease(installed, run, token);

  if (spec === undefined) {
    return yield* unknownScraper(installed, run, token);
  }

  if (!scraperRole(token, "run", installed, run)) {
    return yield* runError(403, {
      code: "out_of_scope",
      error: `This token may read ${run} but not run it`,
    });
  }

  return yield* invoke(spec, request, token, env);
});

export const listRunPage = Effect.fn("Runtime.listRuns")(function* listRunPage(
  env: Pick<RuntimeEnvironment, "RESULTS" | "owners">,
  scraper: string,
  query: { readonly cursor: string | undefined; readonly limit: number }
) {
  const page = yield* env.RESULTS.list(`index/${scraper}/`, query);

  const runs = yield* Effect.forEach(
    page.keys,
    (key) =>
      readResultRecord(env, key.slice(key.lastIndexOf("/") + 15)).pipe(
        Effect.catchTag("SchemaError", () => Effect.succeedNone)
      ),
    { concurrency: 10 }
  );

  return {
    nextCursor: page.cursor,
    runs: runs.flatMap((record) => Option.toArray(record)),
  };
});

const resultItems = Effect.fnUntraced(function* resultItems(
  env: RuntimeEnvironment,
  installed: Readonly<Record<string, InstalledRelease>>,
  token: AccessToken,
  id: string
) {
  const stored = /^[\w-]+$/u.test(id)
    ? yield* openResult(env, id)
    : Option.none();

  if (
    Option.isNone(stored) ||
    !scraperRole(token, "read", installed, stored.value.record.scraper)
  ) {
    return yield* notFoundHere();
  }

  const { partEnds, readPart } = stored.value;

  return Stream.range(0, partEnds.length - 1).pipe(
    Stream.take(partEnds.length),
    Stream.mapEffect(readPart, { concurrency: chunkReadConcurrency }),
    Stream.encodeText
  );
});

const oneSegmentId = { id: Schema.String };

const ServedRunsApi = RunsApi.add(
  HttpApiGroup.make("oneSegmentId")
    .add(
      HttpApiEndpoint.get("describe", "/scrapers/:id", {
        params: oneSegmentId,
        success: ScraperDetails,
      }),
      HttpApiEndpoint.get("source", "/scrapers/:id/source", {
        params: oneSegmentId,
        query: { digest: Schema.optionalKey(Schema.String) },
        success: Schema.Json,
      }),
      HttpApiEndpoint.get("list", "/scrapers/:id/runs", {
        params: oneSegmentId,
        query: {
          cursor: Schema.optionalKey(Schema.String),
          limit: Schema.optionalKey(Schema.Int),
        },
        success: RunList,
      }),
      HttpApiEndpoint.post("run", "/scrapers/:id/run", {
        headers: { "idempotency-key": Schema.optionalKey(Schema.String) },
        params: oneSegmentId,
        payload: Schema.Json,
        success: [ResultRecord.pipe(HttpApiSchema.status(202)), ResultRecord],
      })
    )
    .middleware(RunToken)
);

const RunsCall = Context.Service<{
  readonly env: RuntimeEnvironment;
  readonly generation: string | null;
  readonly installed: Readonly<Record<string, InstalledRelease>>;
  readonly request: Request;
  readonly token: AccessToken;
}>("@scwrap/platform-cloudflare/RunsCall");

const failures = {
  PlatformError: [500, "instance_failure", "Instance failure"],
  ResultStorageFailure: [
    503,
    "result_storage_unavailable",
    "Result storage unavailable",
  ],
  RunOwnerFailure: [503, "run_owner_unavailable", "Run owner unavailable"],
  SchemaError: [500, "stored_result_unreadable", "Stored result is unreadable"],
} as const;

type Failure = keyof typeof failures;

const failed = (tag: Failure) => {
  const [status, code, error] = failures[tag];

  return { body: { code, error }, status };
};

const isFailure = <E>(
  error: E
): error is Extract<E, { readonly _tag: Failure }> =>
  Predicate.hasProperty(error, "_tag") &&
  Predicate.isString(error._tag) &&
  Object.hasOwn(failures, error._tag);

const answered = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catchIf(isFailure<E>, ({ _tag }) => {
      const { body, status } = failed(_tag);

      return runError(status, body);
    })
  );

const invalidLimit = () =>
  runError(400, { code: "invalid_limit", error: "invalid limit" });

const describeById = (id: string) =>
  answered(
    Effect.gen(function* describe() {
      const { env, installed, token } = yield* RunsCall;

      return yield* describeScraper(installed, id, token, env);
    })
  );

const sourceById = (id: string, chosen: string | undefined) =>
  answered(
    Effect.gen(function* source() {
      const { env, installed, token } = yield* RunsCall;

      return scraperRole(token, "read", installed, id)
        ? yield* scraperSource(installed, id, chosen, env)
        : yield* unknownScraper(installed, id, token);
    })
  );

const runsById = (
  id: string,
  query: { readonly cursor?: string; readonly limit?: number }
) =>
  answered(
    Effect.gen(function* list() {
      const { env, installed, token } = yield* RunsCall;
      const limit = query.limit ?? listLimit;

      if (!scraperRole(token, "read", installed, id)) {
        return yield* notFoundHere();
      }

      if (limit < 1 || limit > listLimit) {
        return yield* invalidLimit();
      }

      return yield* listRunPage(env, id, { cursor: query.cursor, limit });
    })
  );

const runById = (id: string) =>
  answered(
    Effect.gen(function* run() {
      const { env, installed, request, token } = yield* RunsCall;

      return yield* trigger(installed, id, request, token, env);
    })
  );

const ownerAndName = (params: {
  readonly name: string;
  readonly owner: string;
}) => `${params.owner}/${params.name}`;

const RunHandlers = HttpApiBuilder.group(ServedRunsApi, "runs", (handlers) =>
  handlers
    .handle("catalog", () =>
      RunsCall.pipe(
        Effect.map(({ generation, installed, token }) =>
          scraperCatalog(installed, generation, token)
        )
      )
    )
    .handle("describe", ({ params }) => describeById(ownerAndName(params)))
    .handle("source", ({ params, query }) =>
      sourceById(ownerAndName(params), query.digest)
    )
    .handle("list", ({ params, query }) =>
      runsById(ownerAndName(params), query)
    )
    .handleRaw("run", ({ params }) => runById(ownerAndName(params)))
    .handle("result", ({ params }) =>
      answered(
        Effect.gen(function* result() {
          const { env, installed, token } = yield* RunsCall;

          if (!/^[\w-]+$/u.test(params.resultId)) {
            return yield* notFoundHere();
          }

          const stored = yield* readResultRecord(env, params.resultId);

          return Option.isSome(stored) &&
            scraperRole(token, "read", installed, stored.value.scraper)
            ? stored.value
            : yield* notFoundHere();
        })
      )
    )
    .handle("items", ({ params }) =>
      answered(
        Effect.gen(function* items() {
          const { env, installed, token } = yield* RunsCall;

          return yield* resultItems(env, installed, token, params.resultId);
        })
      )
    )
);

const oneSegmentScraper = Effect.fnUntraced(
  function* oneSegmentScraper(params: { readonly id: string }) {
    const { env } = yield* RunsCall;

    return resolvedScraper(params.id, env.aliases);
  }
);

const OneSegmentHandlers = HttpApiBuilder.group(
  ServedRunsApi,
  "oneSegmentId",
  (handlers) =>
    handlers
      .handle("describe", ({ params }) =>
        Effect.flatMap(oneSegmentScraper(params), describeById)
      )
      .handle("source", ({ params, query }) =>
        Effect.flatMap(oneSegmentScraper(params), (id) =>
          sourceById(id, query.digest)
        )
      )
      .handle("list", ({ params, query }) =>
        Effect.flatMap(oneSegmentScraper(params), (id) => runsById(id, query))
      )
      .handleRaw("run", ({ params }) =>
        Effect.flatMap(oneSegmentScraper(params), runById)
      )
);

const runsApp = Effect.runSync(
  Effect.scoped(
    HttpRouter.toHttpEffect(
      HttpApiBuilder.layer(ServedRunsApi).pipe(
        Layer.provide(
          Layer.mergeAll(RunHandlers, OneSegmentHandlers).pipe(
            Layer.provide(
              Layer.succeed(RunToken, { bearer: (effect) => effect })
            )
          )
        ),
        Layer.provide(HttpServer.layerServices)
      )
    )
  )
);

const BrowserOrigins = Schema.fromJsonString(Schema.Array(Schema.String));

const browserAccess = (
  origins: string | undefined,
  request: Request
): Readonly<Record<string, string>> | undefined => {
  const origin = request.headers.get("origin");

  const allowed =
    origin !== null &&
    Schema.decodeOption(BrowserOrigins)(origins ?? "[]").pipe(
      Option.exists((list) => list.includes(origin))
    );

  return allowed
    ? {
        "access-control-allow-headers":
          "authorization, content-type, idempotency-key",
        "access-control-allow-methods": "GET, POST",
        "access-control-allow-origin": origin,
        "access-control-expose-headers": "idempotent-replayed, location",
        "access-control-max-age": "600",
        vary: "Origin",
      }
    : undefined;
};

export const serveRuntimeRequest = Effect.fn("Runtime.fetch")(
  function* serveRuntimeRequest(
    installed: Readonly<Record<string, InstalledRelease>>,
    generation: string | null,
    request: Request,
    env: RuntimeEnvironment
  ): Effect.fn.Return<Response, never, SecureRandom.SecureRandom> {
    if (env.runTokens.length === 0) {
      return notInitialized();
    }

    const authorized = yield* authorizedToken(request, env.runTokens);

    if (Option.isNone(authorized)) {
      return unauthorized();
    }

    return yield* serveApi(runsApp, request, (kind) =>
      kind === "Query"
        ? errorResponse(400, { code: "invalid_limit", error: "invalid limit" })
        : notFound()
    ).pipe(
      Effect.provideService(RunsCall, {
        env,
        generation,
        installed,
        request,
        token: authorized.value,
      })
    );
  }
);

export interface ReleaseHost {
  readonly api: (request: Request) => Promise<Response>;
  readonly browserOrigins: string | undefined;
  readonly mcp: (request: Request) => Promise<Response>;
  readonly redirectOrigin: string | undefined;
}

const ReleaseCall = Context.Service<
  ReleaseHost & { readonly request: Request }
>("@scwrap/platform-cloudflare/ReleaseCall");

const answeredBy = (pick: (host: ReleaseHost) => ReleaseHost["api"]) =>
  ReleaseCall.pipe(
    Effect.flatMap((call) =>
      Effect.promise(
        // oxlint-disable-next-line typescript/promise-function-async -- the release Worker answers through Promise-based handlers.
        () => pick(call)(call.request)
      )
    )
  );

const fromBrowser = Effect.gen(function* fromBrowser() {
  const call = yield* ReleaseCall;
  const cors = browserAccess(call.browserOrigins, call.request);

  if (cors !== undefined && call.request.method === "OPTIONS") {
    return passThrough(new Response(null, { headers: cors, status: 204 }));
  }

  const response = yield* answeredBy((host) => host.api);

  for (const [name, value] of Object.entries(cors ?? {})) {
    response.headers.set(name, value);
  }

  return passThrough(response);
});

const elsewhere = ReleaseCall.pipe(
  Effect.map(({ redirectOrigin, request }) => {
    const url = new URL(request.url);

    return passThrough(
      redirectOrigin === undefined || redirectOrigin === ""
        ? new Response("Not found", { status: 404 })
        : Response.redirect(
            `${redirectOrigin}${url.pathname}${url.search}`,
            301
          )
    );
  })
);

const releaseApp = frontDoor(
  HttpRouter.toHttpEffect(
    Layer.mergeAll(
      HttpRouter.add(
        "*",
        "/mcp",
        Effect.map(
          answeredBy((host) => host.mcp),
          passThrough
        )
      ),
      HttpRouter.add(
        "*",
        "/mcp/*",
        Effect.map(
          answeredBy((host) => host.api),
          passThrough
        )
      ),
      HttpRouter.add("*", "/scrapers/*", fromBrowser),
      HttpRouter.add("*", "/results/*", fromBrowser),
      HttpRouter.add("GET", "/*", elsewhere)
    )
  )
);

export const serveReleaseRequest = (host: ReleaseHost, request: Request) =>
  serveRoutes(
    releaseApp,
    request,
    answeredBy((call) => call.api)
  ).pipe(
    Effect.orDie,
    Effect.provideService(ReleaseCall, { ...host, request })
  );
