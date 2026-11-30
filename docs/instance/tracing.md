---
title: Tracing
description: An instance can export its spans over OTLP/HTTP to any traces backend; production uses Axiom. One Run is one trace, from the Worker's request to the Run's final record, and the record names it.
---

An instance can export the spans of every Run to an OTLP/HTTP traces endpoint. The release Worker sends them, and a Run's owner continues the trace of the request that started it, so one Run is one trace. Tracing is optional: an instance without a traces endpoint exports nothing.

## Choosing a backend

Four optional [Stack variables](infrastructure.md#variables) configure the exporter:

| Variable | Meaning |
| --- | --- |
| `SCWRAP_INSTANCE_TRACES_URL` | The HTTPS OTLP/HTTP traces endpoint, including its path, such as `/v1/traces`. Unset turns tracing off, along with the other three. |
| `SCWRAP_INSTANCE_TRACES_HEADERS` | A JSON object of headers sent with every export, such as a dataset name. Not for credentials: it becomes a plain-text binding, and an `authorization` key is refused. |
| `SCWRAP_INSTANCE_TRACES_TOKEN` | The backend's ingest-only token, sent as `authorization: Bearer <token>`, stored as a Secrets Store secret. |
| `SCWRAP_INSTANCE_TRACES_LINK` | An HTTPS URL template containing `{traceId}`, which gives every result record a `traceUrl` ([Linking a record to its trace](#linking-a-record-to-its-trace)). |

The exporter sends OTLP JSON over HTTP; backends that need protobuf, gRPC or another kind of credential are in [Known gaps](known-gaps.md#capabilities).

## Where production's spans go

| | Production |
| --- | --- |
| Endpoint | `https://us-east-1.aws.edge.axiom.co/v1/traces` |
| Headers | `{"x-axiom-dataset":"scwrap-traces-production"}` |
| Dataset | `scwrap-traces-production` (kind `otel:traces:v1`, 30-day retention) |
| Token | An ingest-only Axiom token for that dataset alone |
| Link | `https://app.axiom.co/jakob-kruse-yy9n/trace?traceDataset=scwrap-traces-production&traceId={traceId}` |

Each Axiom-backed instance has its own dataset, `scwrap-traces-<stage>`, and its own ingest-only token. The values live in the instance's OpenBao document.

## What a trace holds

| Span | Service | What it is |
| --- | --- | --- |
| `Runtime.fetch` | `scwrap-instance` | The Worker's handling of one request. Carries `scwrap.token.name`, the run token that authenticated it ([Named tokens](infrastructure.md#named-tokens)); MCP's `Instance.mcp` span does too. |
| `Runtime.release` | `scwrap-instance` | Asking a Release for its input check or its schemas, a child of `Runtime.fetch` or `Instance.mcp`, with `scwrap.scraper`, `scwrap.release.revision` and `scwrap.release.digest`. When the Release is unavailable, the span fails and carries `scwrap.release.unavailable`, the reason, such as `Release sandbox failed: Missing artifact sdk/<digest>.mjs`, `Artifact digest mismatch: <key>` or `Artifact read failed: <key>: <R2 error>`; the same reason is logged as a warning, which the Worker's logs show and the span holds as an event. The caller's 503 `release_unavailable` body does not include it ([Finding why a Release was unavailable](#finding-why-a-release-was-unavailable)). |
| `Runtime.trigger` | `scwrap-instance` | Starting a Run: checking the input and handing the Run to its owner. |
| `Runtime.run` | `scwrap-instance` | One Run, executed by its owner after the trigger has answered, a child of `Runtime.trigger`. Carries `scwrap.result.id`, `scwrap.scraper`, `scwrap.release.revision`, `scwrap.release.digest` and `scwrap.token.name`. |
| `Runtime.storeItems` | `scwrap-instance` | Storing a Run's items, from the first item to the end of the stream, a child of `Runtime.run`. Carries `scwrap.store.items`, `scwrap.store.chunks`, and `scwrap.store.item_write_ms` and `scwrap.store.metadata_write_ms`, the totals over every chunk. |
| `Runtime.writeChunk`, `Runtime.writeMetadata` | `scwrap-instance` | The two R2 writes of one chunk of up to 100 items, children of `Runtime.storeItems` with `scwrap.chunk.index`. Only the first 10 chunks get them; the totals cover the rest. |
| `Runtime.storeResult` | `scwrap-instance` | The final write of the result record. |
| `Scraper.run` and below | `scwrap-instance` | The Release's own spans, for a Release in the shared isolate: every `Effect.fn` step, `Download.*`, `Browser`, proxy and captcha spans, with their annotations. |

Every span comes from `scwrap-instance`. A Release in its own sandbox exports no spans of its own ([Known gaps](known-gaps.md#capabilities)).

The trace ID does not leave the instance. Requests a Scraper sends to the sites it scrapes carry no `traceparent` or `b3` header.

## Linking a record to its trace

While an instance exports traces, every result record carries `traceId`, the Run's 32-hex OTLP trace ID, set when the Run starts and kept in every later write of the record. With `SCWRAP_INSTANCE_TRACES_LINK` set, it also carries `traceUrl`, the template with `{traceId}` replaced. Production's `traceUrl` opens the Run's trace in Axiom's trace view.

An instance that exports no traces writes neither field, so a record never names a trace that went nowhere. Records written before the fields existed have neither.

## Finding a Run's trace

Open the record's `traceUrl`, or search the backend for its `traceId`. Without a `traceId`, find the trace by its `resultId`: in Axiom, open the dataset `scwrap-traces-production` and filter on that ID:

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

## Finding why a Release was unavailable

A 503 `release_unavailable` answers a Run before it has a record, so search for the failing `Runtime.release` spans in the time range of the 503s:

```text copy Copy APL
['scwrap-traces-production']
| where name == "Runtime.release" and isnotempty(['attributes.custom']['scwrap.release.unavailable'])
| project _time, trace_id, ['attributes.custom']['scwrap.scraper'], ['attributes.custom']['scwrap.release.unavailable']
```

## How it is wired

- The Worker builds an `OtlpTracer` from `effect/observability` for each request and flushes it with `waitUntil` after the response, so export never delays a caller.
- The Stack turns the variables into the Worker's `TRACES_URL`, `TRACES_HEADERS` and `TRACES_LINK` bindings. Without `SCWRAP_INSTANCE_TRACES_URL` it adds none of them.
- The Worker's `TRACES_TOKEN` binding is a Secrets Store secret, `scwrap-instance-<stage>-traces-token`, which the Stack writes from `SCWRAP_INSTANCE_TRACES_TOKEN`. Applying the Stack with a new value updates it in place. When the binding exists but the secret cannot be read, the Worker exports nothing for that request rather than sending spans without credentials.

## Keeping secrets out

Spans are exported as recorded. Never put a credential in a span name, a span attribute or an error message, and hold credentials as `Redacted`. HTTP client spans record no headers unless a Scraper opts in, and Effect redacts `authorization` and similar headers when it does.

The backend's access controls decide who can read the traces; a `traceUrl` is only a link.

## Source

- [tracing.ts](../../packages/platform-cloudflare/src/tracing.ts): the OTLP exporter
- [runtime-entry.ts](../../packages/platform-cloudflare/src/runtime-entry.ts): the Worker's per-request tracer and the Run owner's tracer
- [instance-secret.ts](../../apps/infra/src/instance-secret.ts): the token's Secrets Store secret
