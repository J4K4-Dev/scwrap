---
title: Tracing
description: An instance exports its spans over OTLP to its own Axiom dataset. One Run is one trace, from the Worker's request through the Runner and the Release's own steps.
---

An instance exports the spans of every Run to Axiom. The Worker and the Runner each send theirs to the same dataset, and a Node Run carries its trace context to the Runner, so one Run is one trace.

## Where spans go

| | Production |
| --- | --- |
| Dataset | `scwrap-traces-production` (kind `otel:traces:v1`, 30-day retention) |
| Endpoint | `https://us-east-1.aws.edge.axiom.co/v1/traces` |
| Token | An ingest-only Axiom token for that dataset alone |

Each instance has its own dataset, `scwrap-traces-<stage>`, and its own ingest-only token. The Stack output `tracesDataset` names it.

## What a trace holds

| Span | Service | What it is |
| --- | --- | --- |
| `Runtime.fetch` | `scwrap-instance` | The Worker's handling of one request. Carries `scwrap.token.name`, the run token that authenticated it ([Named tokens](infrastructure.md#named-tokens)); MCP's `Instance.mcp` span does too. |
| `Runtime.trigger` | `scwrap-instance` | Starting a Run: checking the input and handing the Run to its owner. |
| `Runtime.run` | `scwrap-instance` | One Run, executed by its owner after the trigger has answered, a child of `Runtime.trigger`. Carries `scwrap.result.id`, `scwrap.scraper`, `scwrap.release.revision`, `scwrap.release.digest` and `scwrap.token.name`. |
| `Runtime.storeItems` | `scwrap-instance` | Storing a Run's items, from the first item to the end of the stream, a child of `Runtime.run`. Carries `scwrap.store.items`, `scwrap.store.chunks`, and `scwrap.store.item_write_ms` and `scwrap.store.metadata_write_ms`, the totals over every chunk. |
| `Runtime.writeChunk`, `Runtime.writeMetadata` | `scwrap-instance` | The two R2 writes of one chunk of up to 100 items, children of `Runtime.storeItems` with `scwrap.chunk.index`. Only the first 10 chunks get them; the totals cover the rest. |
| `Runtime.storeResult` | `scwrap-instance` | The final write of the result record. |
| `Runner.start` | `scwrap-instance` | The Runner Durable Object waiting for a place among its Scraper's four Runs and for its Container. Carries `scwrap.runner.cold` and `scwrap.runner.runs_before` ([Runner](runner.md#starting-the-container)). |
| `POST` | `scwrap-runner` | The Runner server's `/run` request, a child of `Runtime.run`. |
| `Runner.run` | `scwrap-runner` | The Node release's Run. Carries `scwrap.release.node_digest`. |
| `Scraper.run` and below | either | The Release's own spans: every `Effect.fn` step, `Download.*`, `Browser`, proxy and captcha spans, with their annotations. |

A Worker release's spans all come from `scwrap-instance`. A Node release's steps come from `scwrap-runner`, under `Runner.run`.

The trace ID does not leave the instance. Requests a Scraper sends to the sites it scrapes carry no `traceparent` or `b3` header; only the Worker's call to the Runner does.

## Finding a Run's trace

Every result record has a `resultId`. In Axiom, open the dataset `scwrap-traces-production` and filter on that ID:

```text copy Copy APL
['scwrap-traces-production']
| where ['attributes.custom']['scwrap.result.id'] == "<resultId>"
| project trace_id
```

Open the trace ID in Axiom's trace view to see the whole Run, Worker and Runner spans together, or list its spans:

```text copy Copy APL
['scwrap-traces-production']
| where trace_id == "<trace_id>"
| project _time, ['service.name'], name, span_id, parent_span_id, duration
```

The record's `startedAt` and `endedAt` bound the time range to search. A Node Run's trace reads `Runtime.fetch` → `Runtime.trigger` → `Runtime.run` → `Runner.start` → `POST` → `Runner.run` → `Scraper.run` → the Release's steps, such as `Quotes.readRendered` from [Adding a browser](../getting-started/adding-a-browser.md).

## Finding slow Container starts

List the slowest Container starts of the last week, cold or warm:

```text copy Copy APL
['scwrap-traces-production']
| where name == "Runner.start"
| extend cold = tobool(['attributes.custom']['scwrap.runner.cold'])
| project _time, trace_id, cold, seconds = duration / 1s
| order by seconds desc
| take 20
```

A cold start includes Cloudflare placing the Container, downloading the runtime archive and Node starting; a warm start that takes long waited for a place among the four Runs.

## How it is wired

- The Worker builds an `OtlpTracer` from `effect/observability` for each request and flushes it with `waitUntil` after the response, so export never delays a caller.
- The Runner server builds one `OtlpTracer` at start and flushes it when each Run's stream ends.
- The Worker passes the token to the Runner's environment as `TRACES_TOKEN`, with `TRACES_URL` and `TRACES_DATASET`. Without them the Runner exports nothing and Runs still work.
- The Worker's `TRACES_TOKEN` binding is a Secrets Store secret, `scwrap-instance-<stage>-traces-token`, which the Stack writes from `SCWRAP_INSTANCE_TRACES_TOKEN`. Applying the Stack with a new value updates it in place. The Runner reads the new value the next time its Container starts.

## Keeping secrets out

Spans are exported as recorded. Never put a credential in a span name, a span attribute or an error message, and hold credentials as `Redacted`. HTTP client spans record no headers unless a Scraper opts in, and Effect redacts `authorization` and similar headers when it does.

Axiom access controls who can read the traces.

## Source

- [tracing.ts](../../packages/platform-cloudflare/src/tracing.ts): the OTLP exporter
- [runtime-entry.ts](../../packages/platform-cloudflare/src/runtime-entry.ts): the Worker's per-request tracer and the trace context sent to the Runner
- [runner-server.ts](../../packages/platform-cloudflare/src/runner-server.ts): the Runner's tracer
- [instance-secret.ts](../../apps/infra/src/instance-secret.ts): the token's Secrets Store secret
