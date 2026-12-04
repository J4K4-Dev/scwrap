// @effect-diagnostics experimentalApiUsage:off -- @scwrap/ui is built on Effect UI, whose whole API is experimental.
import { Query } from "@effect/ui";
import { RunList } from "@scwrap/client/protocol";
import { Schema } from "effect";

import { Connection, enc, fetching, readJson } from "../api.js";

export class ListRuns extends Query.Service<ListRuns>()("scwrap/ListRuns", {
  args: {
    ...Connection.fields,
    limit: Schema.Int,
    scraperId: Schema.String,
  },
  error: Schema.String,
  staleTime: "5 seconds",
  success: RunList,
}) {
  static readonly layer = this.toLayer(
    fetching(
      ({
        limit,
        scraperId,
        ...connection
      }: typeof Connection.Type & {
        readonly limit: number;
        readonly scraperId: string;
      }) =>
        readJson(RunList)(
          connection,
          `/scrapers/${enc(scraperId)}/runs?limit=${limit}`
        )
    )
  );
}
