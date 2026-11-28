---
title: Instance overview
description: An instance is a private Scwrap installation in one Cloudflare account - a release Worker, a controller Worker, a Runner Container per Node Scraper and two R2 buckets - built by @scwrap/platform-cloudflare.
---

An **instance** is where Releases run. It is private: one Cloudflare account, one hostname, a run token for callers and a deployer token for deploys. `@scwrap/platform-cloudflare` is the package that implements it.

```mermaid
flowchart LR
    C["Client · HTTPS · MCP"]:::infra -->|run token| D["Controller Worker<br/>deployment controller"]:::host
    CLI["scwrap CLI"]:::infra -->|deployer token| D
    D -->|forwards other requests| W["Release Worker<br/>catalog, runs, results, MCP"]:::host
    D -->|installs Releases| W
    W -->|Node releases| R["Runner<br/>Container"]:::host
    R -->|CDP| B["Browser Use<br/>Chromium"]:::external
    W -->|BROWSER binding| BR["Browser Run<br/>Chromium"]:::external
    W --> S["Results bucket<br/>30-day retention"]:::external
    W --> A["Artifacts bucket<br/>Releases, docs"]:::external
    classDef host fill:#dcfce7,stroke:#16a34a,color:#052e16
    classDef infra fill:#ffedd5,stroke:#ea580c,color:#431407
    classDef external fill:#e5e7eb,stroke:#6b7280,color:#111827
```

## The parts

| Part | What it is | Job |
| --- | --- | --- |
| Release Worker | `scwrap-instance-<stage>` | Serves the catalog, runs Worker releases, checks every item, stores results, serves the MCP server and these docs. It has no route of its own. |
| Controller Worker | `scwrap-instance-<stage>-controller`, owner of the hostname | Its Durable Object accepts Releases, serializes deploys and activates new release Worker versions with the instance's Cloudflare token. Every other request goes on to the release Worker. |
| Runner | A Durable Object with a Cloudflare Container, one per Node Scraper | Runs that Scraper's Node Runs, several at a time, with a browser when a Release needs one. |
| Run owner | A `Runner` Durable Object named `run-<resultId>`, one per Run, without a Container | Executes one Run after its caller has gone, stores its items and final record, and marks the Run failed if it dies. |
| Idempotency keeper | A `Runner` Durable Object named `idempotency-<hash>`, one per run token name, Scraper and `Idempotency-Key`, without a Container | Holds the first Run's `resultId` and input digest for 24 hours, so a repeat request returns that Run ([Idempotency-Key](http-api.md#idempotency-key)). |
| Results bucket | A private R2 bucket | Holds every Run's record, items and listing index. A lifecycle rule deletes each object 30 days after it was written. |
| Artifacts bucket | A private R2 bucket | Holds Release artifacts, runtime archives and the docs site. Nothing expires. |

There is nothing else. An instance has no database, no queue and no scheduler.

## What happens in a Run

1. A caller sends `POST /scrapers/<id>/run` with the run token and a JSON input.
2. The Worker looks up the installed Release for that ID, hands the Run to a new Run owner, which writes a result record with status `running`, and answers 202 with that record.
3. The Run owner runs the Release's Stream from its alarm:
   - a **Worker release** runs in the Run owner itself,
   - a **Node release** is handed to the Runner, which returns its items as a stream.
4. The Run owner checks each item against the Definition's output schema and writes it to R2. This applies to the Runner's items too.
5. When the Stream ends, the Run owner writes the final record, `completed` or `failed`.

The caller reads the record by result ID until it is no longer `running`, then reads the items. Leaving does not stop the Run. A Run whose owner dies, for example during a deploy, ends `failed` with the error `Run abandoned: its owner stopped before the Run ended`.

## What an instance does not have

Knowing the limits saves time.

| It has no | So |
| --- | --- |
| Triggers or schedules | A Run starts only when a caller starts it. Scheduling belongs to the caller. |
| Capabilities of its own | A Release provides every Capability itself. |
| Per-user tokens | Every caller shares the run token, and every deployer the deployer token. |

[Known gaps](known-gaps.md) lists everything an instance does not do yet.

## Production

| | |
| --- | --- |
| Stack | `ScwrapInstance/production` |
| Worker | `scwrap-instance-production` |
| URL | `https://scwrap.j4k4.dev` |
| MCP | `https://scwrap.j4k4.dev/mcp` |
| Deployed by | CI, on every push to `main`, after the tests pass |
| Releases | The [example Scraper](../catalog/scrapers.md) from [`instance-scrapers.ts`](../../apps/infra/src/instance-scrapers.ts), plus the Releases other repositories deploy to it |

## In this section

| Page | Read it for |
| --- | --- |
| [HTTP API](http-api.md) | Every route, its request and its answers. |
| [MCP server](mcp.md) | The tools an agent gets. |
| [Runner](runner.md) | How Node releases and their browsers run. |
| [Tracing](tracing.md) | Where a Run's spans go and how to find its trace. |
| [Deployment service](deployment-service.md) | How the instance installs Releases and recovers from interrupted deploys. |
| [Credentials](credentials.md) | The front desk that holds vendor credentials and hands Releases capabilities under the owner's grants. |
| [Infrastructure](infrastructure.md) | The Stack, its bindings and credentials, and how to set up a new instance. |
| [Known gaps](known-gaps.md) | What an instance does not do yet. |

## Source

- [runtime.ts](../../packages/platform-cloudflare/src/runtime.ts): catalog, run and result routes
- [runtime-entry.ts](../../packages/platform-cloudflare/src/runtime-entry.ts): the Worker's entry and the Runner Durable Object
- [alchemy.instance.ts](../../apps/infra/alchemy.instance.ts): the `ScwrapInstance` Stack
