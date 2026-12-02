import { Effect, Layer, Schema, Stream } from "effect";
import type { Scope } from "effect";
import { Rpc, RpcGroup, RpcTest } from "effect/rpc";
import type { RpcSchema } from "effect/rpc";

import { InvalidInput } from "./invalid-input.js";
import { SchemaDrift } from "./schema-drift.js";

export type ScraperRpc<
  Tag extends string,
  Input extends Schema.Top,
  Output extends Schema.Top,
  Error extends Schema.Top,
> = Rpc.Rpc<Tag, Input, RpcSchema.Stream<Output, Error>>;

export type ScraperDefinition<
  Tag extends string = string,
  Input extends Schema.Top = Schema.Top,
  Output extends Schema.Top = Schema.Top,
  Error extends Schema.Top = Schema.Top,
> = RpcGroup.RpcGroup<ScraperRpc<Tag, Input, Output, Error>>;

type RpcOf<D> = D extends RpcGroup.RpcGroup<infer R> ? R : never;

export type ScraperHandler<D> = Rpc.ToHandler<RpcOf<D>>;

const make = <
  const Tag extends string,
  Input extends Schema.Top,
  Output extends Schema.Top,
  Error extends Schema.Top,
>(
  tag: Tag,
  options: {
    readonly input: Input;
    readonly output: Output;
    readonly error: Error;
  }
) =>
  RpcGroup.make(
    Rpc.make(tag, {
      error: options.error,
      payload: options.input,
      stream: true,
      success: options.output,
    })
  );

const scraperRpc = <
  Tag extends string,
  Input extends Schema.Top,
  Output extends Schema.Top,
  Error extends Schema.Top,
>(
  definition: ScraperDefinition<Tag, Input, Output, Error>
) =>
  Effect.fromNullishOr(definition.requests.values().next().value).pipe(
    Effect.orDie
  );

const decodeInput = <Input extends Schema.Top>(
  schema: Input,
  tag: string,
  input: Schema.Json
) =>
  Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(input).pipe(
    Effect.mapError(
      (issue) =>
        new InvalidInput({
          reason: `Input does not match ${tag}: ${issue.message}`,
        })
    )
  );

type ScraperClient<
  Tag extends string,
  Input extends Schema.Top,
  Output extends Schema.Top,
  Error extends Schema.Top,
> = (
  tag: Tag,
  payload: Input["Type"]
) => Stream.Stream<
  Output["Type"],
  Error["Type"],
  | Error["DecodingServices"]
  | Input["EncodingServices"]
  | Output["DecodingServices"]
>;

const run = Effect.fn("Scraper.run")(
  function* startRun<
    Tag extends string,
    Input extends Schema.Top,
    Output extends Schema.Top,
    Error extends Schema.Top,
  >(
    definition: ScraperDefinition<Tag, Input, Output, Error>,
    input: Schema.Json
  ): Effect.fn.Return<
    Stream.Stream<
      Output["Encoded"],
      Error["Type"] | SchemaDrift,
      Output["EncodingServices"]
    >,
    InvalidInput,
    | Scope.Scope
    | Rpc.ToHandler<ScraperRpc<Tag, Input, Output, Error>>
    | Input["DecodingServices"]
  > {
    const rpc = yield* scraperRpc(definition);

    yield* Effect.annotateCurrentSpan({ "scraper.id": rpc._tag });

    const payload = yield* decodeInput(rpc.payloadSchema, rpc._tag, input);

    const flat = yield* RpcTest.makeClient(definition, { flatten: true });

    // SAFETY: a Definition holds one streaming Rpc tagged rpc._tag, so the flat client answers this call with that Rpc's item Stream.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- effect/rpc types the flat client with ExtractTag, which stays unresolved while the Definition's Tag is generic.
    const client = flat as ScraperClient<Tag, Input, Output, Error>;

    const encodeItem = Schema.encodeUnknownEffect(rpc.successSchema.success);

    return client(rpc._tag, payload).pipe(
      Stream.mapEffect((item) =>
        encodeItem(item).pipe(
          Effect.mapError(
            (issue) =>
              new SchemaDrift({
                reason: `${rpc._tag} emitted an item that does not match its output schema`,
                sample: issue.message.slice(0, 500),
              })
          )
        )
      )
    );
  },
  Stream.unwrap,
  Stream.withSpan("Scraper.run")
);

interface HandlerLayers<
  Tag extends string,
  Input extends Schema.Top,
  Output extends Schema.Top,
  Error extends Schema.Top,
> {
  readonly toLayerHandler: <R, BuildError = never>(
    tag: Tag,
    handler: (
      input: Input["Type"]
    ) => Stream.Stream<Output["Type"], Error["Type"], R>
  ) => Layer.Layer<Rpc.Handler<Tag>, BuildError, Exclude<R, Scope.Scope>>;
}

const layer = <
  Tag extends string,
  Input extends Schema.Top,
  Output extends Schema.Top,
  Error extends Schema.Top,
  R,
>(
  definition: ScraperDefinition<Tag, Input, Output, Error>,
  handler: (
    input: Input["Type"]
  ) =>
    | Stream.Stream<Output["Type"], Error["Type"], R>
    | Effect.Effect<Iterable<Output["Type"]>, Error["Type"], R>
) => {
  // SAFETY: for a streaming Rpc without middleware, toLayerHandler takes this handler and requires what its Stream requires, without the Scope effect/rpc gives every call.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- effect/rpc types toLayerHandler with conditional types over the Rpc, which stay unresolved while the Definition is generic.
  const handlers = definition as HandlerLayers<Tag, Input, Output, Error>;

  return Layer.unwrap(
    Effect.map(scraperRpc(definition), (rpc) =>
      handlers.toLayerHandler(rpc._tag, (input) => {
        const items = handler(input);

        return Stream.isStream(items)
          ? items
          : Stream.fromIterableEffect(items);
      })
    )
  );
};

export const Scraper = {
  layer,
  make,
  rpc: scraperRpc,
  run,
} as const;
