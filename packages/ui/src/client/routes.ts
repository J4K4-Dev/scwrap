// @effect-diagnostics experimentalApiUsage:off -- @scwrap/ui is built on Effect UI, whose whole API is experimental.
import { Route } from "@effect/ui";
import { Schema } from "effect";

export const AppRoute = Route.union({
  NotFound: Route.make("/*"),
  Run: Route.make("/runs/:resultId", {
    params: { resultId: Schema.String },
  }),
  Scraper: Route.make("/scrapers/:scraperId", {
    params: { scraperId: Schema.String },
    search: { input: Schema.optionalKey(Schema.String) },
  }),
  Scrapers: Route.make("/"),
});
