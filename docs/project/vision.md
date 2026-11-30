---
title: Vision
description: Scwrap is one place to write, deploy and operate scrapers, built so that adding the next Scraper stays cheap.
---

Scwrap is one place to write, deploy and operate scrapers. Every Scraper has the same shape, so adding one is cheap. Every Scraper runs under the same checks and storage, so operating many is cheap. People and AI agents write them the same way.

## The shape of a Scraper

```mermaid
flowchart TB
    D["Definition<br/>input, output, errors"]:::scraper -->|implemented by| I["Implementation<br/>an Effect Layer that lists its Capabilities"]:::scraper
    I -->|released as| R["Release<br/>provides every Capability"]:::scraper
    R -->|pnpm scwrap deploy| W["Instance<br/>Workers, Release sandboxes, R2"]:::host
    W --> C["Client · HTTPS · MCP"]:::infra
    classDef scraper fill:#f3e8ff,stroke:#9333ea,color:#3b0764
    classDef host fill:#dcfce7,stroke:#16a34a,color:#052e16
    classDef infra fill:#ffedd5,stroke:#ea580c,color:#431407
```

A Definition says what a Scraper takes, what it returns and how it can fail. An Implementation is ordinary Effect code, and its requirement type is the list of Capabilities it needs. A Release provides those Capabilities. The instance checks every item against the Definition before storing it.

One Definition can have several Implementations, such as an official API and a browser scrape. A Release uses one. A consumer that wants a second source when the first fails composes Scrapers itself.

## Principles

- **Native Effect first.** Use `effect/rpc`, `effect/persistence`, `effect/ai`, `effect/cli`, Workflow, `Schedule` and `Schema.TaggedError` before writing an abstraction. Scwrap builds only what Effect and its ecosystem lack: the `ProxiedHttpClient`, `Browser` and `TextCaptchaSolver` ports, their providers, and the instance runtime.
- **Everything is pluggable.** Storage and execution stay out of Scraper packages. The domain SDK is platform-neutral, so a Scraper runs the same in a test, a script or an instance.
- **Everything is declared.** An instance's infrastructure is the `ScwrapInstance` Stack. Its Scrapers are the Releases of the catalogs deployed to it, one catalog module per repository.
- **Failures are typed.** Each Scraper declares its errors. Shared errors are the ones a caller can react to: retry on `RateLimited`, stop on `Blocked`, repair on `SchemaDrift`.

## Non-goals

These are decisions, not gaps. Scwrap will not grow them.

- **No scheduler.** An instance has no timetables, triggers or cron of its own, and never will. A scheduler brings catch-up, overlap and missed-run rules into the instance, and every caller already has a cron that does that job. Something outside the instance starts every Run; [Scheduling Runs](../instance/scheduling.md) shows a GitHub Actions schedule and a Cron Trigger Worker doing it with an `Idempotency-Key`.
- **No completion webhooks.** An instance never calls back when a Run ends. Starting a Run answers with its `resultId` at once; the caller reads the record until it is no longer `running` with [`GET /results/<resultId>`](../instance/http-api.md#get-results-lt-resultid-gt), or lists a Scraper's Runs with [`GET /scrapers/<id>/runs`](../instance/http-api.md#get-scrapers-lt-id-gt-runs). The same cron that starts Runs can check them ([Scheduling Runs](../instance/scheduling.md)).
- **Not hosted.** Scwrap is software you deploy, not a service: every instance runs in its owner's Cloudflare account, and the owner decides which repositories deploy to it.
- **No pricing and no fallback.** Scrapers are the whole model. Nothing sells, meters or silently swaps one source for another.

## Next

1. Close the instance's [known gaps](../instance/known-gaps.md), starting with secrets scoped per Release. Each Release in its own sandbox gets `CONFIG`, which is `RELEASE_ENV` without the Apify Proxy settings, `BROWSER_USE_API_KEY` and `CLOUDFLARE_AI_TOKEN`, but every sandbox gets the same `CONFIG`.
2. Operations on top of Runs: Canaries that detect breakage before callers do, Incidents from failure patterns, and Repair tasks handed to agents.
