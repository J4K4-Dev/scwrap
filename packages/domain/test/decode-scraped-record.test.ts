import { describe, expect, it } from "@effect/vitest";
import { Arbitrary, Context, Effect, Schema, SchemaGetter } from "effect";

import {
  decodeScrapedRecord,
  SchemaDrift,
  UpstreamDown,
} from "../src/index.js";

const Scale = Context.Service<
  "decodeScrapedRecord/Scale",
  { readonly multiplier: number }
>("decodeScrapedRecord/Scale");

const SourceRecord = Schema.Struct({
  quantity: Schema.FiniteFromString.pipe(
    Schema.decodeTo(Schema.Finite, {
      decode: SchemaGetter.transformEffect((quantity) =>
        Scale.pipe(Effect.map(({ multiplier }) => quantity * multiplier))
      ),
      encode: SchemaGetter.transformEffect((quantity) =>
        Scale.pipe(Effect.map(({ multiplier }) => quantity / multiplier))
      ),
    })
  ),
});

const quantity = Arbitrary.schema(
  Schema.Int.check(Schema.isBetween({ maximum: 100_000, minimum: -100_000 }))
);

describe("decodeScrapedRecord", () => {
  it.effect.prop(
    "decodes records through transformed schemas and their Context requirements",
    {
      multiplier: Arbitrary.schema(
        Schema.Int.check(Schema.isBetween({ maximum: 10, minimum: 2 }))
      ),
      quantity,
    },
    ({ multiplier, quantity: value }) =>
      Effect.gen(function* decodeRecord() {
        const record = yield* decodeScrapedRecord(SourceRecord)(
          Effect.succeed({ quantity: String(value) })
        ).pipe(Effect.provideService(Scale, { multiplier }));

        expect(record).toEqual({ quantity: value * multiplier });
      })
  );

  it.effect.prop(
    "classifies unexpected source fields as SchemaDrift rather than silently stripping them",
    {
      quantity,
    },
    ({ quantity: value }) =>
      Effect.gen(function* rejectSourceFields() {
        const failure = yield* decodeScrapedRecord(SourceRecord)(
          Effect.succeed({ quantity: String(value), unexpected: true })
        ).pipe(Effect.provideService(Scale, { multiplier: 3 }), Effect.flip);

        expect(Schema.is(SchemaDrift)(failure)).toBe(true);
      })
  );

  it.effect(
    "preserves a read failure rather than misclassifying it as SchemaDrift",
    () =>
      Effect.gen(function* preserveReadFailure() {
        const failure = new UpstreamDown({
          reason: "Connection closed before any record was read",
        });

        const observed = yield* decodeScrapedRecord(Schema.String)(
          Effect.fail(failure)
        ).pipe(Effect.flip);

        expect(observed).toBe(failure);
      })
  );
});
