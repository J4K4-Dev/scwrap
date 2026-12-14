---
title: The scwrap CLI
description: scwrap deployments shows what an instance runs, one deployment and the rollback history, scwrap check builds a Release on the instance without deploying it, scwrap builds lists recent builds, shows a build's log and deploys a passed build, scwrap deploy has the instance build and deploy Releases through a journal, scwrap source reads the source a Release was built from, scwrap run runs a Scraper and prints its items, scwrap results reads a Run's result, scwrap retry finishes a pending deploy, scwrap remove uninstalls a Release, scwrap rollback and scwrap platform rollback reinstall what a deploy replaced, scwrap users and scwrap tokens manage people and their tokens, scwrap connect stores a provider's key, and scwrap secrets set rotates a secret.
---

`scwrap` is the command-line tool for an instance's Releases. It is the bin of `@scwrap/deploy`. A Scraper repository and the Scwrap repository both run it as `pnpm scwrap`, whose script sets the default catalog ([Installation](../getting-started/installation.md#the-root-package-json)).

```text
scwrap build --out <file.scwrap>
scwrap install <file.scwrap> [--name <installation>]
scwrap sources add <name> github:<owner>/<repo> [--connection github:<name>]
scwrap sources reconnect <name>
scwrap sources update-token [--clear]
scwrap install <name>@<full-commit-sha>
scwrap update <name> --check
scwrap install --rollback <installation>
scwrap deployments [history | get <deploymentId>]
scwrap check <file.ts>
scwrap builds [--limit <n>] [log <buildId>]
scwrap builds deploy [--force] <buildId>
scwrap deploy <file.ts>…
scwrap deploy [--changed] [--force] [--catalog <module>] [--export <name>] [--journal <dir>] [scraper-id…]
scwrap source [--digest <digest>] [--out <dir>] <scraper-id>
scwrap run [--input <json>] <scraper-id>
scwrap results <resultId>
scwrap retry --journal <dir>
scwrap remove [--force] [--deployment-id <id>] <scraper-id>
scwrap rollback [--force] [--deployment-id <id>] <scraper-id> [revision]
scwrap platform rollback [--force] [--deployment-id <id>] [platform-digest]
scwrap users list | add <name> [--admin] | apply <file>
scwrap tokens create | revoke <name> [--user <user>]
scwrap connect <provider> [--name <name>] [--set name=value…]
scwrap connections [pull [--out <file>]]
scwrap disconnect <provider> [--name <name>]
scwrap secrets set <name>
```

> [!WARNING]
> `install`, `sources add`, `deploy`, `builds deploy`, `retry`, `remove`, `rollback`, `platform rollback`, `users`, `tokens`, `connect`, `disconnect` and `secrets set` change a live instance. Check which instance `SCWRAP_INSTANCE_URL` names before you run them.

## Connecting to an instance

`scwrap build` runs locally without credentials. Other commands need the instance's URL and a token: one of your [user's](../instance/infrastructure.md#users) tokens, or the admin token. Use an admin token for `sources`, `install` and `update --check`.

| Flag | Environment variable | Meaning |
| --- | --- | --- |
| `--instance` | `SCWRAP_INSTANCE_URL` | The instance's HTTPS origin. |
| `--token` | `SCWRAP_INSTANCE_TOKEN` | The token, sent as a bearer token. `SCWRAP_INSTANCE_DEPLOYER_TOKEN` was its name before 0.14.0. The token acts as its user, and every user deploys, removes and rolls back every Scraper; the instance records which token did it. Only an admin's token upgrades or rolls back the platform, sets secrets, adds users and forces a deploy. |

Flags override the environment. Prefer the environment for the token, so it does not end up in your shell history or in the process list.

The CLI is strict about where it sends the token:

- The URL must be HTTPS, without credentials, query string or fragment.
- It does not follow redirects.
- It reads no dotenv file, no repository configuration and no credential file.

## Before you deploy

`deploy` imports the catalog to learn each Release's `module`, so build the packages the catalog imports first:

```sh
pnpm --filter '{./releases}^...' build
```

In the Scwrap repository, the catalog's package is `@scwrap/infra`: `pnpm turbo run build --filter='@scwrap/infra^...'`. Only the deprecated [Cloud Build](../instance/deployment-service.md#builds) path builds on the instance against its own SDKs.

## What the CLI sends

`check` and `deploy` send each Release as source to the instance's `POST /builds`. The CLI starts at the Release's module, a `.ts` file, and follows its imports:

- `effect`, the seven SDKs, the curated packages such as `cheerio`, and their subpaths stay as they are. The instance provides them.
- A relative import of a `.ts` file, and an import of a workspace package whose `types` resolve to `.ts` source outside `node_modules`, such as `@j4k4/tff` in a Scraper repository, add that file. The CLI rewrites a package import to a relative one, such as `../../packages/tff/src/index.ts`.
- A local import that resolves to anything but a `.ts` file stops the CLI before it sends anything. Any other package is left as it is and fails the build on the instance with the [allowed imports](../instance/deployment-service.md#builds).

The files are sent by their paths relative to the directory that holds all of them, with the Release's module as `entry`. A build takes at most 100 files and 1 MiB.

## Collections and bundles

Export only Collections from `index.ts`. Each Scraper module must default-export a `Deployment.worker` with `module: import.meta.url`. A Folder can contain Workers and other Folders. Reuse leaf names in different folders, but keep sibling names unique.

```ts
// index.ts
import { Collection, Folder } from "@scwrap/deploy";
import club from "./club.ts";

const plan = Folder.make("plan", [club]);
export const football = Collection.make("football", [plan]);
```

Run `scwrap build --out sport.scwrap` in the project root. This imports your local code, so build only trusted projects. Run your project's typecheck separately. The package carries the paths and a SHA-256 digest for each bundled module. The instance loads the modules in its sandbox without a checkout or build.

With an instance admin token, `scwrap install ./sport.scwrap` replaces the entire `sport` installation. Use `--name sport` to keep that identity when the filename changes. A removed export removes its paths. Another installation cannot take an active Collection. A stale generation or failed check leaves the active version alone. `scwrap install --rollback sport` restores the previous package. Runs already started keep their version and results.

For a public GitHub repository, run `scwrap sources add sport github:team/sport`. For a private one, add `--connection github:sport` and open the returned link within 30 minutes. Enter a fine-grained GitHub token with read-only Contents access to this repository. Only the source manager can use it. Keep the command output private: it also includes the deploy token for the [GitHub Action](https://github.com/J4K4-Dev/scwrap/tree/main/actions/deploy). Repeating the command rotates the deploy token.

To replace a private repository's read token, run `scwrap sources reconnect sport`. Open the new single-use link within 30 minutes. It supersedes earlier links. The controller keeps using the existing read token until you submit the replacement. The repository, installation and Action deploy token stay unchanged.

`scwrap install sport@<full-commit-sha>` downloads `bundle.scwrap` from the release tagged `scwrap-<full-commit-sha>`. `scwrap update sport --check` compares the latest published successor on `main` without installing it. The Action can publish, deploy directly, or do both with the same bytes. The source name never enters the Scraper path: the example runs as `football/plan/club`.

Public update checks share GitHub's anonymous API quota with other callers on the same IP. As an instance admin, run `scwrap sources update-token` and enter a fine-grained GitHub token with **Public repositories (read-only)** at the hidden prompt or via stdin. Never use an admin token for this. Repeat to replace it or run `scwrap sources update-token --clear` to return to anonymous checks. Only the controller uses this token, only for public update checks. Public installs still download directly without a token. Private sources always use their own credentials.

Cloud Build (`check`, `builds`, `deploy`) is deprecated. The commands below remain available in this version.

## scwrap deployments

Prints what the instance runs.

```sh
pnpm scwrap deployments
```

```json
{
  "activeRuns": [{ "count": 2, "scraper": "quotes" }],
  "generation": "…",
  "pendingDeploymentId": null,
  "platformDigest": "…",
  "releases": [
    { "digest": "…", "id": "earthquakes", "isolation": "dynamic-worker", "revision": "v1" },
    { "digest": "…", "id": "quotes", "isolation": "dynamic-worker", "revision": "v1" }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `activeRuns` | How many Runs each Scraper has running ([Active Runs](#active-runs)), or `null` when the instance cannot count them. |
| `generation` | The identity of everything installed: the platform plus every Release. It changes with every deploy. |
| `pendingDeploymentId` | A deployment that has not finished, or `null`. |
| `releases` | The installed Release identities. |

`scwrap deployments history` prints what a rollback chooses from, as [`GET /deployments/history`](../instance/deployment-service.md#routes) answers it: the retained platform digests, newest first, and per Scraper the Releases a later deploy replaced, with `revision`, `digest`, `deployedAt`, `deploymentId` and `deployedBy`. The installed Release is not among them.

`scwrap deployments get <deploymentId>` prints one deployment's status, `pending` or `active`, after the instance reconciled it with Cloudflare, such as one an agent started through MCP.

## scwrap check

Builds a Release file on the instance without deploying it: the instance checks its imports, typechecks it with the Effect diagnostics, bundles it and reads its `id` and `revision`.

```sh
pnpm scwrap check releases/src/quotes.ts
```

It prints `releases/src/quotes.ts typechecks and builds as quotes v1 in build <buildId>`, or fails with `… failed to build:` and the diagnostics. A [one-file Scraper](one-file.md) is checked the same way. [`scwrap builds deploy <buildId>`](#scwrap-builds) deploys exactly what was checked.

## scwrap builds

Lists the token's recent builds on the instance, newest first, one per line: when it was submitted, its `buildId`, status (`running`, `passed`, `failed` or `unavailable`, with `(deploy)` for a deploying build), the token that sent it, its entry and the Scraper it built. `--limit` takes 1 to 100, 20 unless given. An admin sees every token's builds ([Reading builds](../instance/deployment-service.md#reading-builds)).

```sh
pnpm scwrap builds
pnpm scwrap builds log <buildId>
```

`scwrap builds deploy <buildId>` deploys the Release a passed build bundled, such as the one `scwrap check` names, without sending or building the source again ([`POST /builds/<buildId>/deploy`](../instance/deployment-service.md#routes)). `--force` works as for `deploy`. It waits like `deploy` and prints the same line; running it again never deploys the build twice, so it also finishes a `pending` one.

`scwrap builds log <buildId>` prints a build's status, its log, one line per step with its seconds and the bundler's output, and its TypeScript diagnostics. For a build that failed with `unavailable`, the last line says which step stopped and why.

## scwrap deploy

`scwrap deploy <file.ts>` deploys the Release a `.ts` file exports by default, such as a [one-file Scraper](one-file.md), without reading a catalog. `--force` and `--journal` work the same.

Pass multiple files together, such as `scwrap deploy scrapers/*.ts`, or select Releases by catalog ID. The CLI saves their source in one journal and deploys the changes together. Upgrade the instance before using the new CLI for batches.

```sh
pnpm scwrap deploy quotes
```

| Argument | Meaning |
| --- | --- |
| `scraper-id…` | The Releases to deploy, by their name in the catalog. Each is installed under its name, replacing a Release of that name whoever deployed it. |
| `--changed` | Without Scraper IDs, select the whole catalog. The instance builds each and skips every Release it already runs with the same `id` and `digest`, with or without the flag. It never removes an installed Release, so Releases from other catalogs stay. |
| `--catalog` | A module that exports an array of Releases. It is imported and executed, so use only modules you trust. Defaults to the `SCWRAP_CATALOG` environment variable, which `pnpm scwrap` sets unless it is already set: to `releases/src/catalog.ts` in a Scraper repository, to `apps/infra/src/instance-scrapers.ts` in the Scwrap repository. |
| `--export` | The name of the exported array. Defaults to the module's default export. |
| `--journal` | A new directory for this deploy's [journal](#the-journal). It must not exist yet, and its parent must. Without the flag the CLI creates one. |
| `--force` | Stop the instance's active Runs before each deploy instead of letting them finish ([Active Runs](#active-runs)). The journal keeps it, so `retry` forces too. |

The CLI first prints the journal's path, on standard error:

```text
Journal: /home/you/.local/state/scwrap/journals/2026-11-22T16-21-07-512Z-3f9a1c2e
```

Then it prints one line per Release, on standard output, the instance's build status without its diagnostics:

```json
{"buildId":"…","status":"passed","scraper":{"id":"quotes","revision":"v1"},"deployment":{"deploymentId":"build-…","generation":"…","status":"active"}}
```

All lines in a batch report the same deployment. If nothing changed, there is no `deploymentId`. `scwrap deployments` shows each Release's `digest`, which every result record it produces carries.

A Release that imports a [deprecated name](how-releases-are-built.md#the-shared-module-is-a-versioned-contract) from `scwrap-sdk.mjs` still deploys; the instance names it in the build's diagnostics, which the CLI prints on standard error:

```text
Warning: quotes imports OldName (deprecated in @scwrap/deploy 0.2.0) from scwrap-sdk.mjs. A later platform removes them; rebuild against the replacement before upgrading.
```

A Release that names a [connection](../instance/credentials.md#connections) the deploying user cannot reach fails the build's typecheck.

### What deploy does

1. **Collects every source first.** Every selected Release's files are read before the first request. A local import the CLI cannot send stops the deploy before anything changed.
2. **Writes the journal.** `plan.json` holds the instance URL and the build requests.
3. **Builds up to four Releases at once.** For multiple Releases the CLI sends check-only requests to `POST /builds`. If any build fails, none of the batch goes live. A single Release still uses `deploy: true`.
4. **Activates the changed Releases together.** The CLI sends the passed build IDs and the journal's batch ID to `POST /builds/batch`. The instance skips unchanged Releases and installs the rest in one Worker version. If another deployment wins the race, the instance reads the new generation and retries up to three times. `retry` uses the saved batch ID. Older journals still finish one Release at a time.

### Statuses

| Outcome | Meaning | Do |
| --- | --- | --- |
| `active` | The instance runs this Release, and a Run started now runs it. While the instance answers 503 `not_served_yet`, the deployment is installed but not served everywhere yet ([Runs during a deploy](../instance/deployment-service.md#runs-during-a-deploy)); the CLI asks again after the `retry-after` the instance sends, up to 24 times, before it reports the failure. | Nothing. The batch continues. |
| `pending` | The deployment did not confirm within the CLI's wait. The batch stops and the command exits unsuccessfully, naming the `retry` command to run. | Run [`retry`](#scwrap-retry) with the same journal. |
| `failed` | The build failed: an import the instance refuses, a type error, a bundling error or no Release. Nothing changed. | Fix the source and deploy again. |
| Any other failure | The command exits unsuccessfully with the HTTP status and the instance's error text, such as `Build returned HTTP 403: …` for a Scraper the token's user may not deploy. | Run `retry`. |

## Active Runs

`deploy`, `remove`, `rollback` and `platform rollback` first say on standard error how many Runs are active:

```text
3 Runs are active (earthquakes: 2, quotes: 1). They finish on the version they started on, for up to 15 minutes after the deploy. Pass --force to stop them now instead.
```

Without `--force` the deploy goes ahead at once and those Runs finish with all their items on the code they started on ([Runs during a deploy](../instance/deployment-service.md#runs-during-a-deploy)). With `--force` the instance stops them first: each keeps the items it produced, ends `failed` and says which deploy stopped it. Every Scraper's Runs are counted and stopped, because every deploy replaces the Run owners of all of them, so `--force` needs an admin.

When the instance cannot count its Runs, the CLI warns `the instance could not count its active Runs` and deploys anyway.

## scwrap source

Reads the source the instance kept for a Scraper's installed Release, or with `--digest` for an earlier Release, through [`GET /scrapers/<id>/source`](../instance/http-api.md#get-scrapers-lt-id-gt-source). It needs a token whose user may see the Scraper.

```sh
pnpm scwrap source earthquakes --out ./earthquakes
```

With `--out`, it writes the files, by their relative paths, into that directory, which must not exist yet, prints the Release's identity, `entry` and who deployed it as one JSON line, and names the `scwrap check` command for the entry, so a change can be checked and then deployed with `scwrap deploy <entry>`. Without `--out`, it prints the whole answer as JSON, with the files and `releases`, every Release of the Scraper whose source is kept. A Release deployed before the instance kept sources answers 404 `source_not_found`; deploying it again keeps its source.

## scwrap run

Runs a Scraper through [`POST /scrapers/<id>/run`](../instance/http-api.md#post-scrapers-lt-id-gt-run), waits for the Run to end, and prints its result record on standard error and its items on standard output as NDJSON, one item per line, through [`GET /results/<resultId>/items`](../instance/http-api.md#get-results-lt-resultid-gt-items). It needs a token whose user may run the Scraper.

```sh
pnpm scwrap run earthquakes --input '{"minMagnitude":"significant","period":"week"}' > quakes.ndjson
```

`--input` is the Scraper's JSON input, `{}` unless given; an input that does not match its Definition fails with the instance's 400 and nothing runs. The CLI first names the Run's `resultId` on standard error. It reads the record every 2 seconds for up to 15 minutes, a Run's longest [duration](../instance/http-api.md#run-duration) plus a minute. A Run that ends `failed` prints its record, whose `error` says why, and the items checked before the failure, then exits unsuccessfully.

The Run continues on the instance when you stop waiting, so do not run the command again to get the same result: read it with `scwrap results`. The CLI sends no `Idempotency-Key` and never retries a Run.

Both commands stream items to standard output as they arrive. If the download breaks, the command exits unsuccessfully and the output may end partway through a line. Use `scwrap results <resultId>` to download the same result again, replacing the partial file.

## scwrap results

Waits for a Run by its `resultId`, as `scwrap run` names it or a result record carries it, and prints its record and items as `scwrap run` does. A `completed` Run prints at once; an unknown or expired ID fails with the instance's 404.

```sh
pnpm scwrap results <resultId>
```

## scwrap retry

Sends a journal's saved commands again and continues the batch.

```sh
pnpm scwrap retry --journal "$HOME/.local/state/scwrap/journals/2026-11-22T16-21-07-512Z-3f9a1c2e"
```

`--journal` is required here: it is the path `deploy` printed. `retry` needs only the journal and the connection. It does not read the catalog or the source: it sends the saved build requests again. The instance recognises a repeated request as the same build, and that build's deployment by its ID `build-<buildId>`, so it answers with the saved outcome instead of deploying twice.

Run it until every Release is `active`.

## scwrap remove

Removes one installed Release from the instance. The controller deploys a new release Worker version without it, so its Definition leaves the catalog, the MCP tools and the run routes. Its stored results stay in the results bucket until they expire.

```sh
pnpm scwrap remove quotes
```

The instance answers 404 for a Release it does not run. `remove` uses no journal: when the activation is not confirmed, it exits unsuccessfully with the same command plus `--deployment-id`, which resubmits the removal under its original ID. Remove the Release from the catalog too, or the next `deploy --changed` installs it again.

## scwrap rollback

Reinstalls a Release identity that a later deploy replaced: its `revision` and `digest` come back, and so does its exact code, which the instance keeps by digest. It builds nothing and reads no catalog.

```sh
pnpm scwrap rollback quotes
pnpm scwrap rollback quotes v3
```

| Argument | Meaning |
| --- | --- |
| `scraper-id` | The Release to roll back. |
| `revision` | Optional. The most recent replaced identity with this revision, as `scwrap deployments history` lists them. Without it, the most recent replaced identity that differs from the installed one. |
| `--deployment-id` | Resubmit a pending rollback under its original ID. |

```json
{"id":"quotes","deploymentId":"…","generation":"…","status":"active"}
```

The instance records the identity every deploy, removal and rollback replaces, the last 20 per Scraper, so a rollback can be rolled forward again by naming the newer revision, and a removed Release can be reinstalled. Identities replaced before the instance kept this record cannot be rolled back to.

| Answer | Meaning |
| --- | --- |
| 404 | No replaced identity this instance can run matches. The error lists the recorded revisions and any Node releases it skipped. |
| 409 | Another generation or a pending deploy, as for `deploy`; or the identity imports a name the current platform no longer exports. Nothing changed. |

After `scwrap deployments` and `GET /scrapers` show the old identity, fix or revert the Release in its catalog too. The next `deploy --changed`, which CI runs on every push, otherwise installs the catalog's identity again.

## scwrap platform rollback

Reinstalls the platform an upgrade replaced and keeps every installed Release. Without an argument it takes the most recent replaced platform; with a `platform-digest` from `scwrap deployments history`, that retained platform.

```sh
pnpm scwrap platform rollback
```

It needs an admin. The instance refuses, with 409 and nothing changed, a platform whose `scwrap-sdk.mjs` lacks a name an installed Release imports, and a platform from before a [Durable Object class](../instance/deployment-service.md#durable-object-classes) the release Worker has since added. It restores the platform's code but keeps the current admin token, users and grants. [Rolling back the platform](../instance/deployment-service.md#rolling-back) covers what to do afterwards.

## scwrap users

Manages the people who use the instance ([Users](../instance/infrastructure.md#users)).

```sh
pnpm scwrap users list
pnpm scwrap users add anna [--admin]
pnpm scwrap users apply users.json
```

- `users list` prints who the token is, `{ token, user, users }`, with each user's name, `admin` and token names, never the tokens. A user who is not an admin sees only themselves.
- `users add <name>` adds a user, `--admin` an admin, and prints a link, `https://<instance>/t/<id>`, that shows their first token, `<name>/default`. The link works for 24 hours and opens once, and the instance keeps only the token's digest. Hand the link to the person. A name is lowercase letters, digits and hyphens; `scwrap` and `admin` are reserved.
- `users apply <file>` replaces the whole users table with the file, `{ "<user>": { "admin"?: true, "tokens": { "<label>": "<sha256>" } } }`, and prints the deployment status, like a deploy. It is for migrations; `users add` and `tokens create` cover everyday changes. It changes no Release. A pending apply is finished with `users apply <file> --deployment-id <id>`.

`add` and `apply` need an admin; any other user gets 403. The instance refuses a table with a user named `scwrap` or two tokens with the same digest (400).

## scwrap tokens

Makes and revokes the tokens of your own user. Every token acts as its user.

```sh
pnpm scwrap tokens create hermes
pnpm scwrap tokens revoke hermes
```

- `tokens create <name>` makes the token `<user>/<name>`, such as `christof/hermes` for an agent or `christof/ci` for CI, and prints a one-time link to it, like `users add`.
- `tokens revoke <name>` revokes it. It stops working within seconds, and your other tokens keep working.

An admin passes `--user <user>` to make or revoke someone else's token.

## scwrap connect

Stores a provider's key on the instance as a [connection](../instance/credentials.md#connections), owned by the token's user. The key is read at a hidden prompt, or from standard input when piped, and never printed. Before storing it, the CLI checks it with the provider where it can (Browser Use, Workers AI on the connection's account, Firecrawl Cloud) and stops on 401 or 403.

```sh
scwrap connect browser-use
printf %s "$KEY" | scwrap connect firecrawl --name self --set url=https://fc.example
scwrap connect apify-proxy --set groups=RESIDENTIAL
```

| Flag | Meaning |
| --- | --- |
| `--name` | The connection's name; without it `default`, then `default-2`, `default-3`, …. |
| `--set name=value` | A provider setting: `groups`, `hostname` and `port` for `apify-proxy`, `url` for `firecrawl`, `account` for `workers-ai`. |

`scwrap connections` lists the instance's connections, which every Release can use, with whether each holds a key and when it was stored, never the key itself; `scwrap connections pull` writes them as `scwrap-connections.d.ts`, so your editor refuses a name the instance would. `scwrap disconnect <provider> [--name]` removes one; Releases that used it change on their next call.

## scwrap secrets set

Replaces the release Worker's `SCRAPER_SETTINGS` secret with the value on standard input. The instance answers 404 for any other name. One trailing newline is dropped.

```sh
pnpm scwrap secrets set SCRAPER_SETTINGS < scraper-settings.json
```

It prints the name, the generation and the new Worker version. The controller refuses while a deployment is pending (409). [Rotating secrets](../instance/infrastructure.md#rotating-secrets) describes what a rotation does to Runs.

## The journal

The journal is what makes a deploy safe to repeat.

```text
2026-11-22T16-21-07-512Z-3f9a1c2e/
  plan.json     the instance URL and the build requests: each Release's source files and entry
```

Without `--journal`, `deploy` creates the directory under `$XDG_STATE_HOME/scwrap/journals`, or under `$HOME/.local/state/scwrap/journals` when `XDG_STATE_HOME` is not set, and names it after the time it started.

Rules:

- **Keep it outside the repository.** It contains your source. It never contains the token.
- **One journal per deploy.** `deploy` refuses a directory that exists.
- **Prefer `retry` for a deploy whose outcome is unknown.** It sends exactly what the first attempt sent, even after the source changed.
- **Never edit or delete its files.** Changed source is a new build and a new deployment. A damaged journal fails closed: inspect it before doing anything else.
- **Keep it until every outcome is known.**

`plan.json` is created with mode `0600` and the directory with `0700`.

## In CI

The Scwrap repository's production deploy job runs the same commands after the tests pass, and a Scraper repository's CI can do the same:

```sh
pnpm scwrap deploy --changed --journal "$journal"
```

It passes `--journal` because it uploads that directory afterwards. When `deploy` does not finish, it runs `retry` up to five times with the same journal, waiting 15 seconds before the first and 15 seconds longer before each next one, keeps the journal as a workflow artifact, and then checks with `scwrap deployments` that nothing is pending.

For one-file Scrapers, replace the per-file deployment loop with `pnpm exec scwrap deploy --journal "$journal" scrapers/*.ts`. Give the whole workflow one concurrency group per branch with `cancel-in-progress: false`. GitHub can replace a waiting push with a newer one. Passing the full catalog or file list ensures the next run also picks up changes from those skipped pushes.

## Source

- [cli.ts](../../packages/deploy/src/cli.ts)
- [ci.yml](../../.github/workflows/ci.yml): the Scwrap repository's deploy job
