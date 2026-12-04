import { GetRun } from "./get-run.js";
import { GetScraper } from "./get-scraper.js";
import { ListRuns } from "./list-runs.js";
import { ListScrapers } from "./list-scrapers.js";
import { PreviewItems } from "./preview-items.js";

export const queries = [
  ListScrapers.layer,
  GetScraper.layer,
  ListRuns.layer,
  GetRun.layer,
  PreviewItems.layer,
] as const;
