import { Schema } from "effect";
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
} from "effect/http-api";

import { RunToken } from "./run-token.js";

export { ErrorBody, errorStatus, RunToken } from "./run-token.js";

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

export const RunList = Schema.Struct({
  nextCursor: Schema.NullOr(Schema.String),
  runs: Schema.Array(ResultRecord),
});

const scraper = { id: Schema.String };

export const RunsApi = HttpApi.make("runs").add(
  HttpApiGroup.make("runs")
    .add(
      HttpApiEndpoint.get("catalog", "/scrapers", { success: ScraperCatalog }),
      HttpApiEndpoint.get("describe", "/scrapers/:id", {
        params: scraper,
        success: ScraperDetails,
      }),
      HttpApiEndpoint.get("source", "/scrapers/:id/source", {
        params: scraper,
        query: { digest: Schema.optionalKey(Schema.String) },
        success: Schema.Json,
      }),
      HttpApiEndpoint.get("list", "/scrapers/:id/runs", {
        params: scraper,
        query: {
          cursor: Schema.optionalKey(Schema.String),
          limit: Schema.optionalKey(Schema.Int),
        },
        success: RunList,
      }),
      HttpApiEndpoint.post("run", "/scrapers/:id/run", {
        headers: { "idempotency-key": Schema.optionalKey(Schema.String) },
        params: scraper,
        payload: Schema.Json,
        success: [ResultRecord.pipe(HttpApiSchema.status(202)), ResultRecord],
      }),
      HttpApiEndpoint.get("result", "/results/:resultId", {
        params: { resultId: Schema.String },
        success: ResultRecord,
      }),
      HttpApiEndpoint.get("items", "/results/:resultId/items", {
        params: { resultId: Schema.String },
        success: HttpApiSchema.StreamUint8Array({
          contentType: "application/x-ndjson",
        }),
      })
    )
    .middleware(RunToken)
);

const ownerAndName = { name: Schema.String, owner: Schema.String };

export const ServedRunsApi = RunsApi.add(
  HttpApiGroup.make("ownerAndName")
    .add(
      HttpApiEndpoint.get("describe", "/scrapers/:owner/:name", {
        params: ownerAndName,
        success: ScraperDetails,
      }),
      HttpApiEndpoint.get("source", "/scrapers/:owner/:name/source", {
        params: ownerAndName,
        query: { digest: Schema.optionalKey(Schema.String) },
        success: Schema.Json,
      }),
      HttpApiEndpoint.get("list", "/scrapers/:owner/:name/runs", {
        params: ownerAndName,
        query: {
          cursor: Schema.optionalKey(Schema.String),
          limit: Schema.optionalKey(Schema.Int),
        },
        success: RunList,
      }),
      HttpApiEndpoint.post("run", "/scrapers/:owner/:name/run", {
        headers: { "idempotency-key": Schema.optionalKey(Schema.String) },
        params: ownerAndName,
        payload: Schema.Json,
        success: [ResultRecord.pipe(HttpApiSchema.status(202)), ResultRecord],
      })
    )
    .middleware(RunToken)
);
