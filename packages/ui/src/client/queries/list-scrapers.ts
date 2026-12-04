// @effect-diagnostics experimentalApiUsage:off -- @scwrap/ui is built on Effect UI, whose whole API is experimental.
import { Query } from "@effect/ui";
import { ScraperCatalog } from "@scwrap/client/protocol";
import { Schema } from "effect";

import { Connection, fetching, readJson } from "../api.js";

export class ListScrapers extends Query.Service<ListScrapers>()(
  "scwrap/ListScrapers",
  {
    args: Connection.fields,
    error: Schema.String,
    staleTime: "30 seconds",
    success: ScraperCatalog,
  }
) {
  static readonly layer = this.toLayer(
    fetching((connection: typeof Connection.Type) =>
      readJson(ScraperCatalog)(connection, "/scrapers")
    )
  );
}
