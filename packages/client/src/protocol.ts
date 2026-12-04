import { Schema } from "effect";

export const ReleaseIdentity = Schema.Struct({
  digest: Schema.String,
  id: Schema.String,
  revision: Schema.String,
});

export const ScraperCatalog = Schema.Struct({
  generation: Schema.NullOr(Schema.String),
  scrapers: Schema.Array(
    Schema.Struct({
      ...ReleaseIdentity.fields,
      deployedAt: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
    })
  ),
});

export const ScraperDetails = Schema.Struct({
  ...ReleaseIdentity.fields,
  deployedAt: Schema.NullOr(Schema.Finite),
  errorSchema: Schema.Json,
  grants: Schema.Array(Schema.String),
  inputSchema: Schema.Json,
  maxRunDuration: Schema.Int,
  outputSchema: Schema.Json,
});

export const ResultRecord = Schema.Struct({
  count: Schema.Int,
  digest: Schema.String,
  endedAt: Schema.NullOr(Schema.Finite),
  error: Schema.NullOr(Schema.String),
  failure: Schema.optionalKey(Schema.Json),
  implementationDigest: Schema.String,
  input: Schema.Json,
  resultId: Schema.String,
  revision: Schema.String,
  scraper: Schema.String,
  startedAt: Schema.Finite,
  status: Schema.Literals(["running", "completed", "failed"]),
  tokenName: Schema.optionalKey(Schema.String),
  traceId: Schema.optionalKey(Schema.String),
  traceUrl: Schema.optionalKey(Schema.String),
});

export const ErrorBody = Schema.Struct({
  code: Schema.String,
  error: Schema.String,
  reason: Schema.optionalKey(Schema.String),
});

export const RunList = Schema.Struct({
  nextCursor: Schema.NullOr(Schema.String),
  runs: Schema.Array(ResultRecord),
});
