import {
  defaultRunDurationMillis,
  digest,
  maxRunDurationMillis,
} from "@scwrap/deploy/protocol";
import { RunTimeout } from "@scwrap/domain";
import {
  Duration,
  Effect,
  Option,
  Predicate,
  Schedule,
  Schema,
  Stream,
} from "effect";
import type { Ref } from "effect";
import { HttpTraceContext } from "effect/http";

import type { TraceMetadata } from "./run-trace.js";
import { readRunnerItems, RunnerFailure } from "./runner-protocol.js";

type RuntimeSchema = Schema.Codec<unknown, unknown>;

export interface ReleaseDefinition {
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
}

interface ReleaseSchemas {
  readonly errorSchema: Schema.Json;
  readonly inputSchema: Schema.Json;
  readonly outputSchema: Schema.Json;
}

const UnavailableCode = Schema.Literals([
  "artifact_read_failed",
  "artifact_missing",
  "artifact_digest_mismatch",
  "sandbox_failed",
  "no_sandbox",
  "no_scraper",
  "no_json_schema",
]);

export class ReleaseUnavailable extends Schema.TaggedError<ReleaseUnavailable>()(
  "ReleaseUnavailable",
  { reason: Schema.String, reasonCode: UnavailableCode }
) {}

export interface ReleaseContract {
  readonly checkInput: (
    input: Schema.Json
  ) => Effect.Effect<Option.Option<string>, ReleaseUnavailable>;
  readonly schemas: Effect.Effect<ReleaseSchemas, ReleaseUnavailable>;
  readonly maxRunDuration: Effect.Effect<number, ReleaseUnavailable>;
}

export const runLimitMillis = (declared: number | null | undefined) =>
  Predicate.isNumber(declared) && declared > 0
    ? Math.min(declared, maxRunDurationMillis)
    : defaultRunDurationMillis;

export const runTimeout = (limitMillis: number) =>
  new RunTimeout({
    reason: `Run exceeded its maximum duration of ${Duration.format(Duration.millis(limitMillis))}`,
  });

export const withinRunLimit = <A, E, R>(
  items: Stream.Stream<A, E, R>,
  limitMillis: number
) =>
  items.pipe(
    Stream.interruptWhen(
      Effect.sleep(Duration.millis(limitMillis)).pipe(
        Effect.andThen(Effect.fail(runTimeout(limitMillis)))
      )
    )
  );

export const firstRequest = (definition: ReleaseDefinition) =>
  Effect.fromNullishOr(definition.requests.values().next().value).pipe(
    Effect.mapError(
      () =>
        new ReleaseUnavailable({
          reason: "Release defines no Scraper",
          reasonCode: "no_scraper",
        })
    )
  );

const jsonSchemaOf = (schema: RuntimeSchema) =>
  Schema.decodeUnknownEffect(Schema.Json)(
    Schema.toJsonSchemaDocument(schema)
  ).pipe(
    Effect.mapError(
      () =>
        new ReleaseUnavailable({
          reason: "Schema has no JSON Schema",
          reasonCode: "no_json_schema",
        })
    )
  );

export const definitionContract = (
  definition: ReleaseDefinition,
  declaredRunDuration?: number | null
): ReleaseContract => ({
  checkInput: (input) =>
    firstRequest(definition).pipe(
      Effect.flatMap((rpc) =>
        Schema.decodeUnknownEffect(rpc.payloadSchema, {
          onExcessProperty: "error",
        })(input).pipe(
          Effect.match({
            onFailure: (issue) => Option.some(issue.message),
            onSuccess: () => Option.none<string>(),
          })
        )
      )
    ),
  maxRunDuration: Effect.succeed(runLimitMillis(declaredRunDuration)),
  schemas: Effect.gen(function* schemas() {
    const rpc = yield* firstRequest(definition);

    return {
      errorSchema: yield* jsonSchemaOf(rpc.successSchema.error),
      inputSchema: yield* jsonSchemaOf(rpc.payloadSchema),
      outputSchema: yield* jsonSchemaOf(rpc.successSchema.success),
    };
  }),
});

export interface ReleaseSandbox {
  readonly checkInput: (input: Schema.Json) => Promise<string | null>;
  readonly maxRunDuration: () => Promise<number | null>;
  readonly schemas: () => Promise<ReleaseSchemas>;
  readonly run: (
    input: Schema.Json,
    run: SandboxRunArguments & {
      readonly trace: Readonly<Record<string, string>>;
    }
  ) => Promise<ReadableStream<Uint8Array>>;
}

export interface SandboxRunArguments {
  readonly runId: string;
  readonly tokenName: string;
  readonly deployedBy: string | null;
  readonly settings: Readonly<Record<string, string>>;
  readonly stopRequested: () => Promise<void>;
}

const messageOf = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause);

const sandboxFailure = (cause: unknown) =>
  `Release sandbox failed: ${messageOf(cause)}`;

const artifactFailures = [
  ["Artifact read failed", "artifact_read_failed"],
  ["Missing artifact", "artifact_missing"],
  ["Artifact digest mismatch", "artifact_digest_mismatch"],
] as const;

const sandboxUnavailable = (cause: unknown) => {
  const reason = sandboxFailure(cause);

  return new ReleaseUnavailable({
    reason,
    reasonCode:
      artifactFailures.find(([prefix]) => reason.includes(prefix))?.[1] ??
      "sandbox_failed",
  });
};

interface ArtifactObject {
  readonly text: () => Promise<string>;
}

export const verifiedArtifact = Effect.fnUntraced(function* verifiedArtifact(
  read: (key: string) => Promise<ArtifactObject | null>,
  key: string,
  expectedDigest: string
) {
  const text = yield* Effect.tryPromise({
    catch: (cause) =>
      new ReleaseUnavailable({
        reason: `Artifact read failed: ${key}: ${messageOf(cause)}`,
        reasonCode: "artifact_read_failed",
      }),
    // oxlint-disable-next-line typescript/promise-function-async -- read is the R2 bucket binding, a Promise boundary.
    try: () =>
      // oxlint-disable-next-line typescript/promise-function-async -- text reads the R2 object body, a Promise boundary.
      read(key).then((object) => object?.text() ?? null),
  }).pipe(
    Effect.retry({ schedule: Schedule.exponential("100 millis"), times: 2 })
  );

  if (text === null) {
    return yield* new ReleaseUnavailable({
      reason: `Missing artifact ${key}`,
      reasonCode: "artifact_missing",
    });
  }

  if ((yield* digest(text).pipe(Effect.orDie)) !== expectedDigest) {
    return yield* new ReleaseUnavailable({
      reason: `Artifact digest mismatch: ${key}`,
      reasonCode: "artifact_digest_mismatch",
    });
  }

  return text;
});

export const sandboxContract = (
  sandbox: () => ReleaseSandbox
): ReleaseContract => ({
  checkInput: (input) =>
    Effect.tryPromise({
      catch: sandboxUnavailable,
      // oxlint-disable-next-line typescript/promise-function-async -- checkInput is the sandbox's RPC method, a Promise boundary.
      try: () => sandbox().checkInput(input),
    }).pipe(Effect.map(Option.fromNullishOr)),
  maxRunDuration: Effect.tryPromise({
    catch: sandboxUnavailable,
    // oxlint-disable-next-line typescript/promise-function-async -- maxRunDuration is the sandbox's RPC method, a Promise boundary.
    try: () => sandbox().maxRunDuration(),
  }).pipe(Effect.map(runLimitMillis)),
  schemas: Effect.tryPromise({
    catch: sandboxUnavailable,
    // oxlint-disable-next-line typescript/promise-function-async -- schemas is the sandbox's RPC method, a Promise boundary.
    try: () => sandbox().schemas(),
  }),
});

export const sandboxItems = (
  sandbox: () => ReleaseSandbox,
  input: Schema.Json,
  options: SandboxRunArguments,
  summary: Ref.Ref<typeof TraceMetadata.Type>
) =>
  Stream.unwrap(
    Effect.currentSpan.pipe(
      Effect.map((span) => ({ ...HttpTraceContext.toHeaders(span) })),
      Effect.orElseSucceed(() => ({})),
      Effect.flatMap((trace) =>
        Effect.tryPromise({
          catch: (cause) =>
            new RunnerFailure({ reason: sandboxFailure(cause) }),
          // oxlint-disable-next-line typescript/promise-function-async -- run is the sandbox's RPC method, a Promise boundary.
          try: () => sandbox().run(input, { ...options, trace }),
        })
      ),
      Effect.map((body) => readRunnerItems(new Response(body), summary))
    )
  );
