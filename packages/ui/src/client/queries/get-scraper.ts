// @effect-diagnostics experimentalApiUsage:off -- @scwrap/ui is built on Effect UI, whose whole API is experimental.
import { Query } from "@effect/ui";
import { ScraperDetails } from "@scwrap/client/protocol";
import { Schema } from "effect";

import { Connection, enc, fetching, readJson } from "../api.js";

export class GetScraper extends Query.Service<GetScraper>()(
  "scwrap/GetScraper",
  {
    args: { ...Connection.fields, scraperId: Schema.String },
    error: Schema.String,
    staleTime: "1 minute",
    success: ScraperDetails,
  }
) {
  static readonly layer = this.toLayer(
    fetching(
      ({
        scraperId,
        ...connection
      }: typeof Connection.Type & { readonly scraperId: string }) =>
        readJson(ScraperDetails)(connection, `/scrapers/${enc(scraperId)}`)
    )
  );
}
