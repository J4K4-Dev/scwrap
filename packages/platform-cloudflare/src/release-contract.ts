import {
  defaultRunDurationMillis,
  maxRunDurationMillis,
} from "@scwrap/deploy/protocol";
import { RunTimeout } from "@scwrap/domain";
import { Duration, Effect, Option, Predicate, Schema, Stream } from "effect";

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

export class ReleaseUnavailable extends Schema.TaggedError<ReleaseUnavailable>()(
  "ReleaseUnavailable",
  { reason: Schema.String }
) {}

export interface ReleaseContract {
  readonly checkInput: (
    input: Schema.Json
  ) => Effect.Effect<Option.Option<string>, ReleaseUnavailable>;
  readonly schemas: Effect.Effect<ReleaseSchemas, ReleaseUnavailable>;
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
      () => new ReleaseUnavailable({ reason: "Release defines no Scraper" })
    )
  );

const jsonSchemaOf = (schema: RuntimeSchema) =>
  Schema.decodeUnknownEffect(Schema.Json)(
    Schema.toJsonSchemaDocument(schema)
  ).pipe(
    Effect.mapError(
      () => new ReleaseUnavailable({ reason: "Schema has no JSON Schema" })
    )
  );

export const definitionContract = (
  definition: ReleaseDefinition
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
    runId: string,
    stopRequested: () => Promise<void>
  ) => Promise<ReadableStream<Uint8Array>>;
}

const sandboxFailure = (cause: unknown) =>
  `Release sandbox failed: ${cause instanceof Error ? cause.message : String(cause)}`;

export const sandboxContract = (
  sandbox: () => ReleaseSandbox
): ReleaseContract => ({
  checkInput: (input) =>
    Effect.tryPromise({
      catch: (cause) =>
        new ReleaseUnavailable({ reason: sandboxFailure(cause) }),
      // oxlint-disable-next-line typescript/promise-function-async -- checkInput is the sandbox's RPC method, a Promise boundary.
      try: () => sandbox().checkInput(input),
    }).pipe(Effect.map(Option.fromNullishOr)),
  schemas: Effect.tryPromise({
    catch: (cause) => new ReleaseUnavailable({ reason: sandboxFailure(cause) }),
    // oxlint-disable-next-line typescript/promise-function-async -- schemas is the sandbox's RPC method, a Promise boundary.
    try: () => sandbox().schemas(),
  }),
});

export const sandboxItems = (
  sandbox: () => ReleaseSandbox,
  input: Schema.Json,
  runId: string,
  stopRequested: () => Promise<void>
) =>
  Stream.unwrap(
    Effect.tryPromise({
      catch: (cause) => new RunnerFailure({ reason: sandboxFailure(cause) }),
      // oxlint-disable-next-line typescript/promise-function-async -- run is the sandbox's RPC method, a Promise boundary.
      try: () => sandbox().run(input, runId, stopRequested),
    }).pipe(Effect.map((body) => readRunnerItems(new Response(body))))
  );
