// @effect-diagnostics experimentalApiUsage:off -- @scwrap/ui is built on Effect UI, whose whole API is experimental.
import { Query } from "@effect/ui";
import { Effect, Schema, Stream } from "effect";
import { Ndjson } from "effect/encoding";

import { Connection, get, itemsPath, previewItems } from "../api.js";

export class PreviewItems extends Query.Service<PreviewItems>()(
  "scwrap/PreviewItems",
  {
    args: { ...Connection.fields, resultId: Schema.String },
    error: Schema.String,
    staleTime: "Infinity",
    success: Schema.Array(Schema.Json),
  }
) {
  static readonly layer = this.toLayer(
    Effect.fnUntraced(function* readPreview({
      resultId,
      ...connection
    }: typeof Connection.Type & { readonly resultId: string }) {
      const response = yield* get(connection, itemsPath(resultId));

      return yield* response.stream.pipe(
        Stream.pipeThroughChannel(Ndjson.decodeSchema(Schema.Json)()),
        Stream.take(previewItems),
        Stream.runCollect,
        Effect.mapError(() => "The items are unreadable")
      );
    })
  );
}
