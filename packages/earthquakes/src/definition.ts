import {
  Blocked,
  QuotaExhausted,
  RateLimited,
  SchemaDrift,
  Scraper,
  UpstreamDown,
} from "@scwrap/domain";
import { Schema } from "effect";

import { Earthquake, EarthquakeQuery } from "./earthquake.js";

export { Earthquake, EarthquakeQuery } from "./earthquake.js";

export const Earthquakes = Scraper.make("earthquakes", {
  error: Schema.Union([
    Blocked,
    QuotaExhausted,
    RateLimited,
    SchemaDrift,
    UpstreamDown,
  ]),
  input: EarthquakeQuery,
  output: Earthquake,
});
