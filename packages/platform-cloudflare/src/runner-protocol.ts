import {
  Cause,
  Effect,
  Option,
  Ref,
  Schema,
  Stream,
  Struct,
  Tracer,
} from "effect";
import { Ndjson } from "effect/encoding";

import { runTrace, TraceMetadata } from "./run-trace.js";

const frameBytes = 1024 * 1024;

const reasonCarryingFailures = new Set([
  "ReleaseUnavailable",
  "RunnerFailure",
  "RunOwnerFailure",
]);

const taggedFailure = Schema.decodeUnknownOption(
  Schema.Struct({
    _tag: Schema.String,
    reason: Schema.optionalKey(Schema.String),
  })
);

export const describeFailure = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  const tagged = taggedFailure(error);

  if (Option.isNone(tagged)) {
    return (error instanceof Error ? error.message : String(error)).slice(
      0,
      2000
    );
  }

  const { _tag: tag, reason = "" } = tagged.value;

  if (reasonCarryingFailures.has(tag)) {
    return reason.slice(0, 2000);
  }

  return (reason === "" ? tag : `${tag}: ${reason}`).slice(0, 2000);
};

export class RunnerFailure extends Schema.TaggedError<RunnerFailure>()(
  "RunnerFailure",
  {
    failure: Schema.optionalKey(Schema.Json),
    reason: Schema.String,
  }
) {}

export const encodedFailure = (
  schema: Schema.Codec<unknown, unknown>,
  cause: Cause.Cause<unknown>
) => {
  const found = Cause.findErrorOption(cause);

  const encoded =
    Option.isSome(found) && Schema.is(RunnerFailure)(found.value)
      ? found.value.failure
      : Option.getOrUndefined(
          found.pipe(Option.flatMap(Schema.encodeUnknownOption(schema)))
        );

  return Schema.is(Schema.toEncoded(schema))(encoded) &&
    Schema.is(Schema.Json)(encoded)
    ? encoded
    : undefined;
};

export const cancelBody = (body: ReadableStream | null) =>
  body === null
    ? Effect.void
    : Effect.ignore(Effect.tryPromise(body.cancel.bind(body)));

const Frame = Schema.Union([
  Schema.Struct({ item: Schema.Json }),
  Schema.Struct({
    done: Schema.Literal(true),
    ...TraceMetadata.fields,
  }),
  Schema.Struct({
    error: Schema.String,
    failure: Schema.optionalKey(Schema.Json),
    ...TraceMetadata.fields,
  }),
]);

export const readRunnerItems = (
  response: Response,
  summary?: Ref.Ref<typeof TraceMetadata.Type>
) =>
  Stream.unwrap(
    Effect.gen(function* readResponse() {
      const { body } = response;

      if (!response.ok || body === null) {
        yield* cancelBody(body);

        return yield* new RunnerFailure({
          reason: `Runner returned ${response.status}`,
        });
      }

      const done = yield* Ref.make(false);

      return Stream.fromReadableStream({
        evaluate: () => body,
        onError: (error) => new RunnerFailure({ reason: String(error) }),
      }).pipe(
        Stream.pipeThroughChannel(
          Ndjson.decode({ maxLineBytes: frameBytes - 1 })
        ),
        Stream.catchTag("NdjsonError", (failure) =>
          Stream.fail(
            new RunnerFailure({
              reason:
                failure.reason === "LineTooLarge"
                  ? "Runner frame exceeds 1 MiB"
                  : "Invalid Runner frame",
            })
          )
        ),
        Stream.mapEffect((value) =>
          Effect.gen(function* readFrame() {
            if (yield* Ref.get(done)) {
              return yield* new RunnerFailure({
                reason: "Runner data after completion",
              });
            }

            const frame = yield* Schema.decodeUnknownEffect(Frame)(value);

            if ("item" in frame) {
              return [frame.item];
            }

            if (summary !== undefined) {
              yield* Ref.set(summary, Struct.pick(frame, ["traceSummary"]));
            }

            if ("error" in frame) {
              return yield* new RunnerFailure({
                ...Struct.pick(frame, ["failure"]),
                reason: frame.error,
              });
            }

            yield* Ref.set(done, true);

            return [];
          })
        ),
        Stream.flatMap(Stream.fromIterable),
        Stream.onEnd(
          Ref.get(done).pipe(
            Effect.flatMap((completed) =>
              completed
                ? Effect.void
                : Effect.fail(
                    new RunnerFailure({
                      reason: "Runner response interrupted before completion",
                    })
                  )
            )
          )
        )
      );
    })
  );

export const encodeFrames = <E, R>(
  items: Stream.Stream<unknown, E, R>,
  errorSchema: Schema.Codec<unknown, unknown>
) =>
  Stream.unwrap(
    Effect.gen(function* traceFrames() {
      const { tracer, summary } = runTrace(yield* Effect.tracer);

      return items.pipe(
        Stream.provideService(Tracer.Tracer, tracer),
        Stream.mapEffect((item) =>
          Effect.gen(function* encodeItem() {
            const json = yield* Schema.decodeUnknownEffect(Schema.Json)(item);
            const line = `${JSON.stringify({ item: json })}\n`;

            if (new TextEncoder().encode(line).byteLength > frameBytes) {
              return yield* new RunnerFailure({
                reason: "Output item exceeds 1 MiB",
              });
            }

            return line;
          })
        ),
        Stream.concat(
          Stream.sync(
            () => `${JSON.stringify({ done: true, traceSummary: summary() })}\n`
          )
        ),
        Stream.catchCause((cause) => {
          const failure = {
            error: describeFailure(cause),
            failure: encodedFailure(errorSchema, cause),
          };

          const line = `${JSON.stringify({ ...failure, traceSummary: summary() })}\n`;

          return Stream.succeed(
            new TextEncoder().encode(line).byteLength > frameBytes
              ? `${JSON.stringify(failure)}\n`
              : line
          );
        })
      );
    })
  );
