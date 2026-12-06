---
title: Introduction
description: Scwrap is one way to write scrapers with Effect, deploy them into your own Cloudflare account and call them over HTTPS or MCP.
---

Welcome to the Scwrap documentation.

Scwrap ("scraper wrapper") gives every scraper the same shape. You describe what a Scraper takes, returns and how it can fail. You write the scraping code as an Effect Layer, usually with an AI agent. You deploy it as a Release into your own Scwrap instance in your Cloudflare account, and any program or agent with the instance's run token can run it.

The Scwrap repository is what you deploy: the instance's Stack, the SDKs, the `scwrap` CLI and one example Scraper. You install the instance once from your copy of the repository ([Setting up a new instance](instance/infrastructure.md#setting-up-a-new-instance)). Your own Scrapers live in a separate repository of your own, which installs the SDKs and deploys its Releases to the instance with the `scwrap` CLI ([Installation](getting-started/installation.md)). Several repositories can deploy to one instance, and upgrading the instance keeps every installed Release. Scwrap is not hosted and has no scheduling: a scheduler outside Scwrap starts Runs on a timetable ([Non-goals](project/vision.md#non-goals)), and choosing sources you are allowed to scrape is up to you. [Known gaps](instance/known-gaps.md) lists what an instance does not do yet.

| Feature | Description |
| --- | --- |
| **Typed contracts** | A Definition holds the input, output and error schemas. Client types, JSON Schemas and MCP tool schemas are derived from it. |
| **Checked output** | Every item a caller sees has passed the Definition's output schema. An item that does not match fails the Run instead of reaching the caller. |
| **Declared errors** | Each Scraper lists the failures it can end with, such as `Blocked` or `RateLimited`. Code that can fail with anything else does not compile. |
| **Capabilities** | A Scraper asks for what it needs, such as an HTTP client, a proxy route or a browser, in its type. Tests pass a fake, a Release passes the real one. |
| **One way to deploy** | A Release is a few lines. A Worker release runs in the instance's Worker, with a proxy route or a browser when it needs one. |
| **Callable from anywhere** | Run a Scraper with the typed client, plain HTTPS or the instance's MCP server. |

## How to use these docs

Start with Getting Started. It builds one Scraper from nothing and grows it step by step:

1. [How Scwrap works](getting-started/how-scwrap-works.md) names the parts.
2. [Installation](getting-started/installation.md) sets up your Scraper repository.
3. [Your first Scraper](getting-started/your-first-scraper.md) reads a JSON API with a plain HTTP client.
4. [Testing your Scraper](getting-started/testing-your-scraper.md) proves it without the network.
5. [Deploying to a Worker](getting-started/deploying-to-a-worker.md) releases it into an instance.
6. [Calling your Scraper](getting-started/calling-your-scraper.md) runs it from code, HTTPS and MCP.
7. [Adding a proxy](getting-started/adding-a-proxy.md) sends its requests through a proxy route.
8. [Adding a browser](getting-started/adding-a-browser.md) reads pages that only render with JavaScript.

The steps use the same Definition from start to finish. Only the Implementation and its Release change, which is the point: a Scraper that starts as one HTTP request can grow to proxies, browsers and captchas without changing what its callers see.

After that, each package has its own section in the sidebar:

| Section | Package | Read it for |
| --- | --- | --- |
| [Domain](domain/overview.md) | `@scwrap/domain` | Definitions, `Scraper.run`, Shared errors, HTTP helpers and the Capability ports. |
| [Browser](browser/browser.md) | `@scwrap/domain`, `@scwrap/browser` | The `Browser` Capability, how to write browser Implementations, and its providers. |
| [Deploy](deploy/releases.md) | `@scwrap/deploy` | Releases, the `scwrap` CLI and how releases are built. |
| [Client](client/client.md) | `@scwrap/client` | The typed client for an instance. |
| [Instance](instance/overview.md) | `@scwrap/platform-cloudflare` | The instance's HTTP API, MCP server, tracing, deployment service, credentials, infrastructure and known gaps. |
| [Capability providers](providers/apify-proxy.md) | `@scwrap/platform-apify`, `@scwrap/captcha-templates`, `@scwrap/ai-cloudflare`, `@scwrap/firecrawl` | Proxies, captcha solving, Workers AI and Firecrawl. |
| [Example Scraper](catalog/scrapers.md) | `@scwrap/earthquakes` | The example Scraper in the Scwrap repository and what it returns. |

New to Effect? Read [Effect essentials](getting-started/effect-essentials.md) first. It covers the few ideas these docs rely on.

Already running scrapers in TypeScript or Python? [Porting an existing scraper](getting-started/porting-a-scraper.md) moves one onto Scwrap.

## Project

| | |
| --- | --- |
| Status | In active development, before 1.0. The SDKs are at 0.4 on npm, and a minor version such as 0.5 may break them ([Compatibility](project/shipping-safely.md#compatibility)). The maintainer's production instance runs at `https://scwrap.j4k4.dev` and these docs at `https://scwrap.dev`; both are deployed from `main` on every push. |
| Licence | MIT ([LICENSE](../LICENSE)). Borrowed code keeps its own notice ([PROVENANCE.md](../PROVENANCE.md)). |
| Maintainer | Jakob Kruse. Report problems and ask questions in [J4K4-Dev/scwrap](https://github.com/J4K4-Dev/scwrap/issues). |

## Coding with agents

People and AI agents write Scrapers the same way.

- [AGENTS.md](../AGENTS.md) holds the rules the checks enforce in the Scwrap repository. An agent reads it before changing anything there, and your Scraper repository can keep its own.
- `pnpm vendor:agent-sources` in the Scwrap repository fetches the pinned Effect and Alchemy sources into `.agent_sources/`, so an agent reads the real API instead of guessing.
- The instance's [MCP server](instance/mcp.md) lets an agent list Scrapers, read their schemas, run them and read the items.
- The [glossary](../GLOSSARY.md) defines every term these docs use.
