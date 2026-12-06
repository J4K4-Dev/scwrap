import { RunTimeout, Scraper } from "@scwrap/domain";
import { Effect, Schema } from "effect";

export const CheckName = Schema.Literals([
  "settings",
  "http",
  "proxy",
  "captcha-templates",
  "workers-ai",
  "browser-run",
  "browser-use",
  "firecrawl",
]);

export type CheckNameType = typeof CheckName.Type;

const billed: ReadonlySet<CheckNameType> = new Set([
  "browser-use",
  "firecrawl",
]);

export const defaultChecks: readonly CheckNameType[] =
  CheckName.literals.filter((check) => !billed.has(check));

export const KitchenSinkInput = Schema.Struct({
  checks: Schema.Array(CheckName).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(defaultChecks))
  ),
});

export const CheckReport = Schema.Struct({
  capability: Schema.NonEmptyString,
  check: CheckName,
  detail: Schema.String,
  durationMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  status: Schema.Literals(["passed", "failed", "skipped"]),
});

export type CheckReportType = typeof CheckReport.Type;

export const KitchenSink = Scraper.make("kitchen-sink", {
  error: RunTimeout,
  input: KitchenSinkInput,
  output: CheckReport,
});
