// @effect-diagnostics experimentalApiUsage:off -- @scwrap/ui is built on Effect UI, whose whole API is experimental.
import { Query } from "@effect/ui";
import { ResultRecord } from "@scwrap/client/protocol";
import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";

import { Connection, enc, fetching, readJson } from "../api.js";

export class GetRun extends Query.Service<GetRun>()("scwrap/GetRun", {
  args: { ...Connection.fields, resultId: Schema.String },
  error: Schema.String,
  refetchInterval: (result) =>
    AsyncResult.isSuccess(result) && result.value.status === "running"
      ? "2 seconds"
      : undefined,
  staleTime: "2 seconds",
  success: ResultRecord,
}) {
  static readonly layer = this.toLayer(
    fetching(
      ({
        resultId,
        ...connection
      }: typeof Connection.Type & { readonly resultId: string }) =>
        readJson(ResultRecord)(connection, `/results/${enc(resultId)}`)
    )
  );
}
