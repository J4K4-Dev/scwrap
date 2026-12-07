---
title: Instance overview
description: An instance is a private Scwrap installation in one Cloudflare account - a release Worker that runs each Release in its own sandbox, a controller Worker and two R2 buckets - built by @scwrap/platform-cloudflare.
---

An **instance** is where Releases run. It is private: one Cloudflare account, one hostname, an admin token for its owner and an access table of tokens for everyone else. `@scwrap/platform-cloudflare` is the package that implements it.

```mermaid
flowchart LR
    C["Client · HTTPS · MCP"]:::infra -->|access entry token| D["Controller Worker<br/>deployment controller"]:::host
    CLI["scwrap CLI"]:::infra -->|admin token| D
    D -->|forwards other requests| W["Release Worker<br/>catalog, runs, results, MCP"]:::host
    D -->|installs Releases| W
    W -->|front desk| B["Browser Use<br/>Chromium"]:::external
    W -->|BROWSER binding| BR["Browser Run<br/>Chromium"]:::external
    W --> S["Results bucket<br/>30-day retention"]:::external
    W --> A["Artifacts bucket<br/>Releases"]:::external
    classDef host fill:#dcfce7,stroke:#16a34a,color:#052e16
    classDef infra fill:#ffedd5,stroke:#ea580c,color:#431407
    classDef external fill:#e5e7eb,stroke:#6b7280,color:#111827
```

## The parts

| Part | What it is | Job |
| --- | --- | --- |
| Release Worker | `scwrap-instance-<stage>` | Serves the catalog, runs Worker releases, checks every item, stores results and serves the MCP run tools. It serves no pages; any other `GET` answers `404` or a redirect ([Other paths](http-api.md#other-paths)). It has no route of its own. |
| Controller Worker | `scwrap-instance-<stage>-controller`, owner of the hostname | Its Durable Object accepts Releases, serializes deploys and activates new release Worker versions with the instance's Cloudflare token. It serves `/mcp`, forwarding run tools to the release Worker. Every other request goes on to the release Worker. |
| Run owner | A `Runner` Durable Object named `run-<resultId>`, one per Run | Executes one Run after its caller has gone, stores its items and final record, ends the Run at its maximum duration, marks the Run failed if it dies, and stops the Browser Use sessions the Run left open. |
| Idempotency keeper | A `Runner` Durable Object named `idempotency-<hash>`, one per token name, Scraper and `Idempotency-Key` | Holds the first Run's `resultId` and input digest for 24 hours, so a repeat request returns that Run ([Idempotency-Key](http-api.md#idempotency-key)). |
| Results bucket | A private R2 bucket | Holds every Run's record, items and listing index. A lifecycle rule deletes each object when the instance's result retention runs out, 30 days after it was written by default. |
| Artifacts bucket | A private R2 bucket | Holds Release artifacts and platform manifests. Nothing expires. |

There is nothing else. An instance has no database, no queue and no scheduling.

## What happens in a Run

1. A caller sends `POST /scrapers/<id>/run` with a token that may run it and a JSON input.
2. The Worker looks up the installed Release for that ID, hands the Run to a new Run owner, which writes a result record with status `running`, and answers 202 with that record.
3. The Run owner runs the Release's Stream from its alarm, in the Release's own Dynamic Worker sandbox ([Each Release in its own sandbox](credentials.md#each-release-in-its-own-sandbox)).
4. The sandbox checks each item against the Definition's output schema, and the Run owner writes it to R2.
5. When the Stream ends, the Run owner writes the final record, `completed` or `failed`.

Every Run starts as soon as it is accepted, in its own Run owner: there are no slots and no queue to wait in. A Run lasts at most its Release's maximum duration, 10 minutes unless the Release sets [`maxRunDuration`](../deploy/releases.md#deployment-worker), and never more than 14 minutes. At the limit the Release's sandbox stops the Stream, which closes its scope and with it the Run's browser session, and the Run owner keeps the items checked so far and ends the Run `failed` with `RunTimeout` ([Run duration](http-api.md#run-duration)).

The caller reads the record by result ID until it is no longer `running`, then reads the items. Leaving does not stop the Run, and neither does a deploy: a Run active during one finishes on the version it started on ([Runs during a deploy](deployment-service.md#runs-during-a-deploy)). A Run whose owner dies ends `failed` with the error `Run abandoned: its owner stopped before the Run ended`.

## What an instance does not have

Knowing the limits saves time.

| It has no | So |
| --- | --- |
| Triggers or schedules | A Run starts only when a caller starts it. Scheduling belongs to the caller, by design ([Scheduling Runs](scheduling.md)). |
| Completion webhooks | A finished Run is not pushed to anyone, by design ([Non-goals](../project/vision.md#non-goals)). The caller reads the record by result ID. |
| Rate limiter | Every authenticated request is served until a Cloudflare limit stops it ([Rate limits](http-api.md#rate-limits)). |
| Capabilities of its own | A Release provides every Capability itself. |
| User accounts | Access is by bearer token: the admin token reaches everything, and the [access table](infrastructure.md#the-access-table) gives each colleague, team or CI its own token with `read`, `run` or `deploy` on some Scrapers or a prefix of them. Every result record names the token that started it in `tokenName`. |

[Known gaps](known-gaps.md) lists everything an instance does not do yet.

## Production

| | |
| --- | --- |
| Stack | `ScwrapInstance/production` |
| Worker | `scwrap-instance-production` |
| URL | `https://scwrap.j4k4.dev` |
| MCP | `https://scwrap.j4k4.dev/mcp` |
| Deployed by | CI, on every push to `main`, after the tests pass |
| Releases | The [example Scrapers](../catalog/scrapers.md) from [`instance-scrapers.ts`](../../apps/infra/src/instance-scrapers.ts), plus the Releases other repositories deploy to it |

## In this section

| Page | Read it for |
| --- | --- |
| [HTTP API](http-api.md) | Every route, its request and its answers. |
| [MCP server](mcp.md) | The tools an agent gets. |
| [Tracing](tracing.md) | Where a Run's spans go and how to find its trace. |
| [Deployment service](deployment-service.md) | How the instance installs Releases and recovers from interrupted deploys. |
| [Credentials](credentials.md) | The front desk that holds provider keys as connections and hands Releases capabilities instead of values. |
| [Infrastructure](infrastructure.md) | The Stack, its bindings and credentials, and how to set up a new instance. |
| [Known gaps](known-gaps.md) | What an instance does not do yet. |

## Source

- [runtime.ts](../../packages/platform-cloudflare/src/runtime.ts): catalog, run and result routes
- [runtime-entry.ts](../../packages/platform-cloudflare/src/runtime-entry.ts): the Worker's entry and the `Runner` Durable Object class of Run owners and idempotency keepers
- [alchemy.instance.ts](../../apps/infra/alchemy.instance.ts): the `ScwrapInstance` Stack
