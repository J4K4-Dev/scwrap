// @effect-diagnostics experimentalApiUsage:off -- @scwrap/ui is built on Effect UI, whose whole API is experimental.
import { Query } from "@effect/ui";
import { Effect, Schema, Stream } from "effect";
import { HttpClientRequest } from "effect/http";

import {
  Connection,
  fetching,
  itemsPath,
  previewItems,
  reasonOfResponse,
  send,
} from "../api.js";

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
    fetching(
      Effect.fnUntraced(function* readPreview({
        resultId,
        ...connection
      }: typeof Connection.Type & { readonly resultId: string }) {
        const response = yield* send(
          connection,
          HttpClientRequest.get(itemsPath(resultId))
        );

        if (response.status !== 200) {
          return yield* Effect.fail(yield* reasonOfResponse(response));
        }

        return yield* response.stream.pipe(
          Stream.decodeText,
          Stream.splitLines,
          Stream.filter((line) => line !== ""),
          Stream.take(previewItems),
          Stream.mapEffect((line) =>
            Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(line)
          ),
          Stream.runCollect,
          Effect.mapError(() => "The items are unreadable")
        );
      })
    )
  );
}
