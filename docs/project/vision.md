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
    R -->|pnpm scwrap deploy| W["Instance<br/>Worker, Runner Container, R2"]:::host
    W --> C["Client · HTTPS · MCP"]:::infra
    classDef scraper fill:#f3e8ff,stroke:#9333ea,color:#3b0764
    classDef host fill:#dcfce7,stroke:#16a34a,color:#052e16
    classDef infra fill:#ffedd5,stroke:#ea580c,color:#431407
```

A Definition says what a Scraper takes, what it returns and how it can fail. An Implementation is ordinary Effect code, and its requirement type is the list of Capabilities it needs. A Release provides those Capabilities. The instance's Worker checks every item against the Definition before storing it.

One Definition can have several Implementations, such as an official API and a browser scrape. A Release uses one. A consumer that wants a second source when the first fails composes Scrapers itself.

## Principles

- **Native Effect first.** Use `effect/rpc`, `effect/persistence`, `effect/ai`, `effect/cli`, Workflow, `Schedule` and `Schema.TaggedError` before writing an abstraction. Scwrap builds only what Effect and its ecosystem lack: the `ProxiedHttpClient` and `TextCaptchaSolver` ports, a `Browser` port that adds a proxy route to effect-playwright, and the instance runtime.
- **Everything is pluggable.** Storage and execution stay out of Scraper packages. The domain SDK is platform-neutral, so a Scraper runs the same in a test, a script or an instance.
- **Everything is declared.** An instance's infrastructure is the `ScwrapInstance` Stack. Its Scrapers are the Releases of the catalogs deployed to it, one catalog module per repository.
- **Failures are typed.** Each Scraper declares its errors. Shared errors are the ones a caller can react to: retry on `RateLimited`, stop on `Blocked`, repair on `SchemaDrift`.
- **No pricing and no fallback.** Scrapers are the whole model. Nothing sells, meters or silently swaps one source for another.

## Next

1. Close the instance's [known gaps](../instance/known-gaps.md), in this order: secret rotation through the controller, Runner secrets scoped per Release, then a `ProxiedHttpClient` for Worker releases once one needs a proxy.
2. Operations on top of Runs: Canaries that detect breakage before callers do, Incidents from failure patterns, and Repair tasks handed to agents.
