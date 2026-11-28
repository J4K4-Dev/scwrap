import { ResultRecord } from "@scwrap/client/protocol";
import type { PlatformError } from "effect";
import { Clock, Crypto, Effect, Option, Result, Schema, Stream } from "effect";
import { HttpTraceContext } from "effect/http";

import { authorizedToken, mayUse } from "./bearer.js";
import type { AccessToken } from "./bearer.js";
import type { RunOwnerFailure, RunStart } from "./run-owner.js";

type RuntimeSchema = Schema.Codec<unknown, unknown>;

export interface InstalledRelease {
  readonly identity: {
    readonly id: string;
    readonly revision: string;
    readonly digest: string;
    readonly nodeDigest?: string | undefined;
  };
  readonly release: {
    readonly definition: {
      readonly requests: ReadonlyMap<
        string,
        {
          readonly payloadSchema: RuntimeSchema;
          readonly successSchema: {
            readonly success: RuntimeSchema;
            readonly error: RuntimeSchema;
          };
        }
      >;
    };
    readonly stream?: (input: Schema.Json) => Stream.Stream<unknown, unknown>;
  };
}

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
}

export interface RuntimeEnvironment {
  readonly RESULTS: ResultBucket;
  readonly runTokens: readonly AccessToken[];
  readonly owners: RunOwners;
}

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
                  Stream.mapEffect(readPart),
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

export const startRun = Effect.fn("Runtime.trigger")(function* startRun(
  spec: InstalledRelease,
  input: Schema.Json,
  token: AccessToken,
  env: Pick<RuntimeEnvironment, "owners">
) {
  const resultId = yield* (yield* Crypto.Crypto).randomUUIDv4();

  yield* Effect.annotateCurrentSpan({
    "scwrap.release.digest": spec.identity.digest,
    "scwrap.release.revision": spec.identity.revision,
    "scwrap.result.id": resultId,
    "scwrap.scraper": spec.identity.id,
  });
  const startedAt = yield* Clock.currentTimeMillis;

  const record = {
    count: 0,
    digest: spec.identity.digest,
    endedAt: null,
    error: null,
    implementationDigest: spec.identity.nodeDigest ?? spec.identity.digest,
    input,
    resultId,
    revision: spec.identity.revision,
    scraper: spec.identity.id,
    startedAt,
    status: "running" as const,
    tokenName: token.name,
  };

  const span = yield* Effect.currentSpan.pipe(Effect.option);

  yield* env.owners.start(
    {
      digest: spec.identity.digest,
      input,
      resultId,
      scraper: spec.identity.id,
      startedAt,
      tokenName: token.name,
      trace: Option.isSome(span) ? HttpTraceContext.toHeaders(span.value) : {},
    },
    record
  );

  return record;
});

const invoke = Effect.fnUntraced(function* invoke(
  spec: InstalledRelease,
  request: Request,
  token: AccessToken,
  env: RuntimeEnvironment
) {
  const rpc = yield* Effect.fromNullishOr(
    spec.release.definition.requests.values().next().value
  ).pipe(Effect.orDie);

  const input = yield* Effect.tryPromise(request.json.bind(request)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
    Effect.tap(
      Schema.decodeUnknownEffect(rpc.payloadSchema, {
        onExcessProperty: "error",
      })
    ),
    Effect.result
  );

  if (Result.isFailure(input)) {
    return Response.json({ error: "invalid input" }, { status: 400 });
  }

  return yield* startRun(spec, input.success, token, env).pipe(
    Effect.map((record) =>
      Response.json(record, {
        headers: { location: `/results/${record.resultId}` },
        status: 202,
      })
    ),
    Effect.catchTag("RunOwnerFailure", () =>
      Effect.succeed(
        Response.json({ error: "Run owner unavailable" }, { status: 503 })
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
    .map(({ identity }) => identity)
    .filter(({ id }) => mayUse(token, id)),
});

export const visibleRelease = (
  installed: Readonly<Record<string, InstalledRelease>>,
  id: string,
  token: AccessToken
) =>
  Object.hasOwn(installed, id) && mayUse(token, id) ? installed[id] : undefined;

const trigger = Effect.fnUntraced(function* trigger(
  installed: Readonly<Record<string, InstalledRelease>>,
  run: string,
  request: Request,
  token: AccessToken,
  env: RuntimeEnvironment
) {
  const spec = visibleRelease(installed, run, token);

  if (spec === undefined) {
    return new Response("Unknown scraper", { status: 404 });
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
    return Response.json({ error: "invalid limit" }, { status: 400 });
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
  token: AccessToken,
  id: string,
  items: boolean
) {
  const stored = yield* openResult(env, id);

  if (Option.isNone(stored) || !mayUse(token, stored.value.record.scraper)) {
    return new Response("Not found", { status: 404 });
  }

  const { partEnds, readPart, record } = stored.value;

  if (!items) {
    return Response.json(record);
  }

  const lines = Stream.range(0, partEnds.length - 1).pipe(
    Stream.take(partEnds.length),
    Stream.mapEffect(readPart),
    Stream.encodeText
  );

  return new Response(Stream.toReadableStream(lines), {
    headers: { "content-type": "application/x-ndjson" },
  });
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
  Crypto.Crypto
> {
  if (env.runTokens.length === 0) {
    return new Response("Instance not initialized", { status: 503 });
  }

  const authorized = yield* authorizedToken(request, env.runTokens);

  if (Option.isNone(authorized)) {
    return new Response("Unauthorized", { status: 401 });
  }

  const token = authorized.value;
  const url = new URL(request.url);

  if (request.method === "GET" && url.pathname === "/scrapers") {
    return Response.json(scraperCatalog(installed, generation, token));
  }

  const listed = /^\/scrapers\/(?<id>[^/]+)\/runs$/u.exec(url.pathname)?.groups
    ?.id;

  if (request.method === "GET" && listed !== undefined) {
    return mayUse(token, listed)
      ? yield* listRuns(env, listed, url.searchParams)
      : new Response("Not found", { status: 404 });
  }

  const run = /^\/scrapers\/(?<id>[^/]+)\/run$/u.exec(url.pathname)?.groups?.id;

  if (request.method === "POST" && run !== undefined) {
    return yield* trigger(installed, run, request, token, env);
  }

  const result = /^\/results\/(?<id>[\w-]+)(?<items>\/items)?$/u.exec(
    url.pathname
  )?.groups;

  if (request.method !== "GET" || result?.id === undefined) {
    return new Response("Not found", { status: 404 });
  }

  return yield* readResult(env, token, result.id, result.items !== undefined);
});

export const serveRuntimeRequest = Effect.fn("Runtime.fetch")(
  function* serveRuntimeRequest(
    installed: Readonly<Record<string, InstalledRelease>>,
    generation: string | null,
    request: Request,
    env: RuntimeEnvironment
  ): Effect.fn.Return<Response, never, Crypto.Crypto> {
    return yield* route(installed, generation, request, env).pipe(
      Effect.catchTags({
        PlatformError: () =>
          Effect.succeed(
            Response.json({ error: "Instance failure" }, { status: 500 })
          ),
        ResultStorageFailure: () =>
          Effect.succeed(
            Response.json(
              { error: "Result storage unavailable" },
              { status: 503 }
            )
          ),
        RunOwnerFailure: () =>
          Effect.succeed(
            Response.json({ error: "Run owner unavailable" }, { status: 503 })
          ),
        SchemaError: () =>
          Effect.succeed(
            Response.json(
              { error: "Stored result is unreadable" },
              { status: 500 }
            )
          ),
      })
    );
  }
);
