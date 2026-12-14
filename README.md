# Scwrap

Docs: [scwrap.dev](https://scwrap.dev)

Scwrap ("scraper wrapper") is a way to build scrapers with [Effect](https://effect.website) and AI agents, and run them on your own Cloudflare account. Each Scraper is a typed Definition (input, output and error schemas) plus an Implementation, and every item a caller sees has passed the Definition's output schema.

This repository is what you deploy. It holds:

- **The instance**: the `ScwrapInstance` Alchemy Stack, which installs a release Worker, a controller Worker that deploys Releases into it, a sandbox per Release, and R2 buckets, all in one Cloudflare account you own.
- **The SDKs**: `@scwrap/domain` to write a Scraper, `@scwrap/browser` to give it a browser, `@scwrap/deploy` and its `scwrap` CLI to deploy Releases, and `@scwrap/client` to call them. Capability providers add proxies (Apify Proxy), captcha solving and Workers AI.
- **Two example Scrapers**: a USGS earthquake feed, the template for your own, and `kitchen-sink`, which checks every Capability on an instance in one Run. The Getting Started guide grows another one from a JSON API to a proxy route and a browser.

You deploy an instance once from this repository. In your own repository, group Scrapers into Collections, [build and install a complete package](docs/deploy/cli.md#collections-and-bundles), and call them with `@scwrap/client`, plain HTTPS or the instance's MCP server. Cloud Build (`scwrap deploy`) remains available but is deprecated. The SDKs are on npm as `@scwrap/*` ([Installation](docs/getting-started/installation.md)).

## What it is not

- Not a data provider. You choose the sources, and you are responsible for being allowed to scrape them.
- Not hosted. Your instance runs in your Cloudflare account, and you pay for it and for any proxy or browser vendor it uses.
- No scheduling. To run a Scraper on a timetable, start its Runs from a scheduler outside Scwrap, such as a GitHub Actions cron or a Cloudflare Cron Trigger ([Scheduling Runs](docs/instance/scheduling.md)).

[Known gaps](docs/instance/known-gaps.md) lists what an instance does not do yet, including what still ties a new instance to the maintainer's setup.

## Quick start

Node `>=24.18.0` and pnpm `11.3.0`, from the repository root:

```sh
pnpm install --frozen-lockfile
pnpm verify
pnpm scwrap --help
```

The tests need no cloud credentials.

## Where to read

| Need | Read |
| --- | --- |
| What Scwrap is and how to read the docs | [Introduction](docs/README.md), [glossary](GLOSSARY.md) |
| Write, test, deploy and call a Scraper, step by step | [Getting Started](docs/getting-started/how-scwrap-works.md) |
| Set up your own instance | [Infrastructure](docs/instance/infrastructure.md#setting-up-a-new-instance) |
| The SDKs | [Domain](docs/domain/overview.md), [Browser](docs/browser/browser.md), [Deploy](docs/deploy/releases.md), [Client](docs/client/client.md) |
| The instance, its API, MCP server and infrastructure | [Instance](docs/instance/overview.md) |
| The example Scrapers | [Example Scrapers](docs/catalog/scrapers.md) |
| Rules for agents working in this repository | [AGENTS.md](AGENTS.md) |
| Checks and CI | [Shipping safely](docs/project/shipping-safely.md) |

## Licence

Scwrap is released under the [MIT License](LICENSE). [PROVENANCE.md](PROVENANCE.md) lists borrowed code and its licences.
