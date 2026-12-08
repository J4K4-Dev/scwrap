import { ResultRecord } from "@scwrap/client/protocol";
import { digest, KeptSource, ownerOf } from "@scwrap/deploy/protocol";
import type { PlatformError } from "effect";
import { Clock, Effect, Option, Result, Schema, Stream } from "effect";
import { SecureRandom } from "effect/crypto";
import { HttpTraceContext } from "effect/http";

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

const invoke = Effect.fnUntraced(function* invoke(
  spec: InstalledRelease,
  request: Request,
  token: AccessToken,
  env: RuntimeEnvironment
) {
  const header = request.headers.get("idempotency-key");

  if (header !== null && !Schema.is(IdempotencyKey)(header)) {
    return errorResponse(400, {
      code: "invalid_idempotency_key",
      error: "invalid Idempotency-Key",
    });
  }

  const input = yield* Effect.tryPromise(request.json.bind(request)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
    Effect.result
  );

  if (Result.isFailure(input)) {
    return errorResponse(400, {
      code: "invalid_input",
      error: "invalid input",
    });
  }

  const rejection = yield* releaseContract(spec, env.sandbox)
    .checkInput(input.success)
    .pipe(Effect.result);

  if (Result.isFailure(rejection)) {
    return errorResponse(503, {
      code: "release_unavailable",
      error: "Release unavailable",
      reason: rejection.failure.reasonCode,
    });
  }

  if (Option.isSome(rejection.success)) {
    return errorResponse(400, {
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

      return Response.json(record, { headers, status: replayed ? 200 : 202 });
    }),
    Effect.catchTags({
      IdempotencyConflict: ({ reason }) =>
        Effect.succeed(
          reason === "input changed"
            ? errorResponse(422, {
                code: "idempotency_key_reused",
                error:
                  "Idempotency-Key was already used with a different input",
              })
            : errorResponse(
                409,
                {
                  code: "run_starting",
                  error: "The Run for this Idempotency-Key is still starting",
                },
                { "retry-after": "1" }
              )
        ),
      RunOwnerFailure: () =>
        Effect.succeed(
          errorResponse(503, {
            code: "run_owner_unavailable",
            error: "Run owner unavailable",
          })
        ),
    })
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

export const noSourceKept = (id: string, chosen: string | undefined) =>
  `No source is kept for ${id}${chosen === undefined ? "" : ` at digest ${chosen}`}. A Release keeps its source when it is deployed through a build, since @scwrap/instance 0.14.0; redeploy it to keep its source`;

const scraperSource = Effect.fnUntraced(function* scraperSource(
  installed: Readonly<Record<string, InstalledRelease>>,
  id: string,
  query: URLSearchParams,
  env: RuntimeEnvironment
) {
  const chosen = query.get("digest") ?? undefined;

  if (chosen !== undefined && !Schema.is(SourceDigest)(chosen)) {
    return errorResponse(400, {
      code: "invalid_digest",
      error: "digest is a Release's 64-character SHA-256 digest",
    });
  }

  const source = yield* readScraperSource(installed, id, chosen, env);

  return Option.isSome(source)
    ? Response.json(source.value)
    : errorResponse(404, {
        code: "source_not_found",
        error: noSourceKept(id, chosen),
      });
});

const describeScraper = (
  installed: Readonly<Record<string, InstalledRelease>>,
  id: string,
  token: AccessToken,
  env: RuntimeEnvironment
) => {
  const spec = visibleRelease(installed, id, token);

  if (spec === undefined) {
    return Effect.succeed(
      errorResponse(404, { code: "unknown_scraper", error: "Unknown scraper" })
    );
  }

  return scraperDetails(spec, env).pipe(
    Effect.match({
      onFailure: ({ reasonCode }) =>
        errorResponse(503, {
          code: "release_unavailable",
          error: "Release unavailable",
          reason: reasonCode,
        }),
      onSuccess: (details) => Response.json(details),
    })
  );
};

const trigger = Effect.fnUntraced(function* trigger(
  installed: Readonly<Record<string, InstalledRelease>>,
  run: string,
  request: Request,
  token: AccessToken,
  env: RuntimeEnvironment
) {
  const spec = visibleRelease(installed, run, token);

  if (spec === undefined) {
    return errorResponse(404, {
      code: "unknown_scraper",
      error: "Unknown scraper",
    });
  }

  if (!scraperRole(token, "run", installed, run)) {
    return errorResponse(403, {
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

const listRuns = Effect.fnUntraced(function* listRuns(
  env: Pick<RuntimeEnvironment, "RESULTS" | "owners">,
  scraper: string,
  query: URLSearchParams
) {
  const limit = Number(query.get("limit") ?? listLimit);

  if (!Number.isInteger(limit) || limit < 1 || limit > listLimit) {
    return errorResponse(400, {
      code: "invalid_limit",
      error: "invalid limit",
    });
  }

  return Response.json(
    yield* listRunPage(env, scraper, {
      cursor: query.get("cursor") ?? undefined,
      limit,
    })
  );
});

const readResult = Effect.fnUntraced(function* readResult(
  env: RuntimeEnvironment,
  installed: Readonly<Record<string, InstalledRelease>>,
  token: AccessToken,
  id: string,
  items: boolean
) {
  const stored = yield* openResult(env, id);

  if (
    Option.isNone(stored) ||
    !scraperRole(token, "read", installed, stored.value.record.scraper)
  ) {
    return notFound();
  }

  const { partEnds, readPart, record } = stored.value;

  if (!items) {
    return Response.json(record);
  }

  const lines = Stream.range(0, partEnds.length - 1).pipe(
    Stream.take(partEnds.length),
    Stream.mapEffect(readPart, { concurrency: chunkReadConcurrency }),
    Stream.encodeText
  );

  return new Response(Stream.toReadableStream(lines), {
    headers: { "content-type": "application/x-ndjson" },
  });
});

const readScrapers = Effect.fnUntraced(function* readScrapers(
  installed: Readonly<Record<string, InstalledRelease>>,
  generation: string | null,
  url: URL,
  token: AccessToken,
  env: RuntimeEnvironment
) {
  if (url.pathname === "/scrapers") {
    return Response.json(scraperCatalog(installed, generation, token));
  }

  const path = (suffix: string) => {
    const id = new RegExp(
      `^/scrapers/(?<id>[^/]+(?:/[^/]+)?)${suffix}$`,
      "u"
    ).exec(url.pathname)?.groups?.id;

    return id === undefined ? undefined : resolvedScraper(id, env.aliases);
  };

  const listed = path("/runs");

  if (listed !== undefined) {
    return scraperRole(token, "read", installed, listed)
      ? yield* listRuns(env, listed, url.searchParams)
      : notFound();
  }

  const sourced = path("/source");

  if (sourced !== undefined) {
    return scraperRole(token, "read", installed, sourced)
      ? yield* scraperSource(installed, sourced, url.searchParams, env)
      : errorResponse(404, {
          code: "unknown_scraper",
          error: "Unknown scraper",
        });
  }

  const described = path("");

  return described === undefined
    ? notFound()
    : yield* describeScraper(installed, described, token, env);
});

const route = Effect.fnUntraced(function* route(
  installed: Readonly<Record<string, InstalledRelease>>,
  generation: string | null,
  request: Request,
  env: RuntimeEnvironment
): Effect.fn.Return<
  Response,
  | Schema.SchemaError
  | ResultStorageFailure
  | RunOwnerFailure
  | PlatformError.PlatformError,
  SecureRandom.SecureRandom
> {
  if (env.runTokens.length === 0) {
    return notInitialized();
  }

  const authorized = yield* authorizedToken(request, env.runTokens);

  if (Option.isNone(authorized)) {
    return unauthorized();
  }

  const token = authorized.value;
  const url = new URL(request.url);

  if (request.method === "GET" && /^\/scrapers(?:\/|$)/u.test(url.pathname)) {
    return yield* readScrapers(installed, generation, url, token, env);
  }

  const runPath = /^\/scrapers\/(?<id>[^/]+(?:\/[^/]+)?)\/run$/u.exec(
    url.pathname
  )?.groups?.id;

  const run =
    runPath === undefined ? undefined : resolvedScraper(runPath, env.aliases);

  if (request.method === "POST" && run !== undefined) {
    return yield* trigger(installed, run, request, token, env);
  }

  const result = /^\/results\/(?<id>[\w-]+)(?<items>\/items)?$/u.exec(
    url.pathname
  )?.groups;

  if (request.method !== "GET" || result?.id === undefined) {
    return notFound();
  }

  return yield* readResult(
    env,
    installed,
    token,
    result.id,
    result.items !== undefined
  );
});

const BrowserOrigins = Schema.fromJsonString(Schema.Array(Schema.String));

const browserPaths = /^\/(?:scrapers|results)(?:\/|$)/u;

export const browserAccess = (
  origins: string | undefined,
  request: Request
): Readonly<Record<string, string>> | undefined => {
  const origin = request.headers.get("origin");

  const allowed =
    origin !== null &&
    browserPaths.test(new URL(request.url).pathname) &&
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
    return yield* route(installed, generation, request, env).pipe(
      Effect.catchTags({
        PlatformError: () =>
          Effect.succeed(
            errorResponse(500, {
              code: "instance_failure",
              error: "Instance failure",
            })
          ),
        ResultStorageFailure: () =>
          Effect.succeed(
            errorResponse(503, {
              code: "result_storage_unavailable",
              error: "Result storage unavailable",
            })
          ),
        RunOwnerFailure: () =>
          Effect.succeed(
            errorResponse(503, {
              code: "run_owner_unavailable",
              error: "Run owner unavailable",
            })
          ),
        SchemaError: () =>
          Effect.succeed(
            errorResponse(500, {
              code: "stored_result_unreadable",
              error: "Stored result is unreadable",
            })
          ),
      })
    );
  }
);
