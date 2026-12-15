---
title: Vision
description: Scwrap is one place to write, deploy and operate scrapers, built so that adding the next Scraper stays cheap.
---

Scwrap is one place to write, deploy and operate scrapers. Every Scraper has the same shape, so adding one is cheap. Every Scraper runs under the same checks and storage, so operating many is cheap. People and AI agents write them the same way.

## Core values

Use these questions to decide whether a feature belongs in Scwrap:

- **Can an agent finish the job?** An AI agent with repository access should be able to write and run a Scraper, inspect the Run’s trace summary with [MCP](../instance/mcp.md), fix the code and rerun the same input to verify the fix. Only [full trace queries](../instance/tracing.md) need a separate tracing tool.
- **Can a person take over?** Keep the scraping logic in simple TypeScript that anyone maintaining the Scraper can read and change without the agent.
- **Can the next Scraper reuse the setup?** Connect providers once per instance. Let Scrapers ask for Capabilities like a browser or a proxy without integrating each vendor themselves.

## The shape of a Scraper

```mermaid
flowchart TB
    D["Definition<br/>input, output, errors"]:::scraper -->|implemented by| I["Implementation<br/>an Effect Layer that lists its Capabilities"]:::scraper
    I -->|released as| R["Release<br/>provides every Capability"]:::scraper
    R -->|build and install a Collection| W["Instance<br/>Workers, Release sandboxes, R2"]:::host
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
- **Everything is declared.** An instance's infrastructure is the `ScwrapInstance` Stack. Each repository exports its Collections from `index.ts`.
- **Failures are typed.** Each Scraper declares its errors. Shared errors are the ones a caller can react to: retry on `RateLimited`, stop on `Blocked`, repair on `SchemaDrift`.

## Non-goals

These are decisions, not gaps. Scwrap will not grow them.

- **No scheduling.** Scwrap never starts a Run by itself: it has no cron, timetables or triggers, and never will. A Run starts only when a caller starts it. To run a Scraper on a timetable, start its Runs from a scheduler outside Scwrap, such as a GitHub Actions cron or a Cloudflare Cron Trigger; [Scheduling Runs](../instance/scheduling.md) shows both.
- **No completion webhooks.** An instance never calls back when a Run ends. Starting a Run answers with its `resultId` at once; the caller reads the record until it is no longer `running` with [`GET /results/<resultId>`](../instance/http-api.md#get-results-lt-resultid-gt), or lists a Scraper's Runs with [`GET /scrapers/<id>/runs`](../instance/http-api.md#get-scrapers-lt-id-gt-runs). The scheduler that starts your Runs can check them ([Scheduling Runs](../instance/scheduling.md)).
- **Not hosted.** Scwrap is software you deploy, not a service: every instance runs in its owner's Cloudflare account, and the owner decides which repositories deploy to it.
- **No pricing and no fallback between sources.** Scrapers are the whole model. Nothing sells, meters or swaps one source or Implementation for another. A Release may list fallback providers for one Capability, such as a second Browser provider, because the Scraper still reads the same site the same way; every fallback shows in the Run's trace.

## Next

1. Close the instance's [known gaps](../instance/known-gaps.md), starting with those under [Security](../instance/known-gaps.md#security).
2. Operations on top of Runs: Canaries that detect breakage before callers do, Incidents from failure patterns, and Repair tasks handed to agents.
