import { Effect, Inspectable, Schema } from "effect";

import { SchemaDrift } from "./schema-drift.js";

export const decodeScrapedRecord = <S extends Schema.Top>(schema: S) => {
  const decode = Schema.decodeUnknownEffect(schema, {
    onExcessProperty: "error",
  });

  return <E, R>(read: Effect.Effect<unknown, E, R>) =>
    read.pipe(
      Effect.flatMap((record) =>
        decode(record).pipe(
          Effect.mapError(
            (issue) =>
              new SchemaDrift({
                reason: issue.message,
                sample: Inspectable.toStringUnknown(record).slice(0, 500),
              })
          )
        )
      )
    );
};
