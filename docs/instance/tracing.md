---
title: Tracing
description: An instance exports its spans over OTLP to its own Axiom dataset. One Run is one trace, from the Worker's request to the Run's final record.
---

An instance exports the spans of every Run to Axiom. The release Worker sends them to the instance's dataset, and a Run's owner continues the trace of the request that started it, so one Run is one trace.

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
| `Scraper.run` and below | `scwrap-instance` | The Release's own spans, for a Release in the shared isolate: every `Effect.fn` step, `Download.*`, `Browser`, proxy and captcha spans, with their annotations. |

Every span comes from `scwrap-instance`. A Release in its own sandbox exports no spans of its own ([Known gaps](known-gaps.md#capabilities)).

The trace ID does not leave the instance. Requests a Scraper sends to the sites it scrapes carry no `traceparent` or `b3` header.

## Finding a Run's trace

Every result record has a `resultId`. In Axiom, open the dataset `scwrap-traces-production` and filter on that ID:

```text copy Copy APL
['scwrap-traces-production']
| where ['attributes.custom']['scwrap.result.id'] == "<resultId>"
| project trace_id
```

Open the trace ID in Axiom's trace view to see the whole Run, or list its spans:

```text copy Copy APL
['scwrap-traces-production']
| where trace_id == "<trace_id>"
| project _time, ['service.name'], name, span_id, parent_span_id, duration
```

The record's `startedAt` and `endedAt` bound the time range to search. A Run's trace reads `Runtime.fetch` → `Runtime.trigger` → `Runtime.run`, with the Run's storage spans below `Runtime.run`.

## How it is wired

- The Worker builds an `OtlpTracer` from `effect/observability` for each request and flushes it with `waitUntil` after the response, so export never delays a caller.
- The Worker's `TRACES_TOKEN` binding is a Secrets Store secret, `scwrap-instance-<stage>-traces-token`, which the Stack writes from `SCWRAP_INSTANCE_TRACES_TOKEN`. Applying the Stack with a new value updates it in place.

## Keeping secrets out

Spans are exported as recorded. Never put a credential in a span name, a span attribute or an error message, and hold credentials as `Redacted`. HTTP client spans record no headers unless a Scraper opts in, and Effect redacts `authorization` and similar headers when it does.

Axiom access controls who can read the traces.

## Source

- [tracing.ts](../../packages/platform-cloudflare/src/tracing.ts): the OTLP exporter
- [runtime-entry.ts](../../packages/platform-cloudflare/src/runtime-entry.ts): the Worker's per-request tracer and the Run owner's tracer
- [instance-secret.ts](../../apps/infra/src/instance-secret.ts): the token's Secrets Store secret
