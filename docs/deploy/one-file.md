---
title: Migrate a standalone Scraper
description: Package a single Worker in a Collection, move callers to its installed path and keep the old Release available for rollback.
---

Cloud Build has been removed. Even for one file, build a Collection in your repository or on a GitHub Actions runner. The instance installs the finished package. **Installing `examples/quotes` leaves `quotes` and its rollback history under the original ID.** No caller switches automatically.

> [!WARNING]
> **Save missing source before upgrading the instance or CLI.** If the only copy is on the old instance, use its matching CLI to retrieve it, for example `pnpm exec scwrap source quotes --out ./saved-quotes`. Check that you have all the files and revisions you need. The new CLI, HTTP API and MCP server no longer retrieve source. See the [Alchemy upgrade precautions](../getting-started/installation.md#upgrading-and-removing) before changing the Stack.

## Package the Worker

Start with [scwrap-template](https://github.com/J4K4-Dev/scwrap-template). Put your Worker in `scrapers/quotes.ts` with its [Release](releases.md#deployment-worker) as the default export and `module: import.meta.url`. Include its local imports and declare its dependencies in the project. Replace the template's `index.ts` with:

```ts
import { Collection } from "@scwrap/deploy";
import quotes from "./scrapers/quotes.ts";

export const examples = Collection.make("examples", [quotes]);
```

Choose a free Collection name and a new installation name for this migration. If you're updating an existing installation, keep all the Workers you want to retain in `index.ts`: each install replaces the entire package.

```sh
pnpm typecheck
pnpm exec scwrap build --out bundle.scwrap
```

An [admin](cli.md#connecting-to-an-instance) can run `pnpm exec scwrap install ./bundle.scwrap --name my-source`. Alternatively, [register the repository and deploy through the Action](../getting-started/installation.md#deploy). Neither route needs Cloudflare credentials. If the CLI reports `pending`, check `pnpm exec scwrap deployments get <deploymentId>` before proceeding.

## Move callers explicitly

1. If the Worker uses [settings](../instance/credentials.md#settings), add an entry for `examples/quotes` while keeping the original. [Run the new path](../getting-started/installation.md#call-the-scraper) and compare its results with the standalone Release.
2. Update clients, schedules and [MCP agents](../instance/mcp.md#deploy-tools) to use `examples/quotes`. In HTTP URLs use `examples%2Fquotes`. Keep the standalone Release until callers have switched.
3. To switch back, point callers at `quotes`. If you removed it, use [standalone rollback](cli.md#scwrap-rollback) with that original name and a retained revision. `scwrap install --rollback my-source` restores a **previous package** of the installation, if one exists. It cannot restore or rename `quotes`.
