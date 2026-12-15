---
title: The scwrap CLI
description: Build Collections locally, install bundles, run Scrapers, inspect results, roll back releases and manage access.
---

Start with [Collections and bundles](#collections-and-bundles) or [migrate a standalone Scraper](one-file.md). Run `pnpm exec scwrap --help` in the [template](../getting-started/your-first-scraper.md) for the commands in your installed SDK.

```text
scwrap build --out <file.scwrap> [--source-map-out <file.map>]
scwrap install <file.scwrap> [--name <installation>] [--source-map <file.map>]
scwrap sources add <name> github:<owner>/<repo> [--connection github:<name>]
scwrap sources reconnect <name>
scwrap sources update-token [--clear]
scwrap install <name>@<full-commit-sha>
scwrap update <name> --check
scwrap install --rollback <installation>
scwrap deployments [history | get <deploymentId>]
scwrap run [--input <json>] <scraper-id>
scwrap results <resultId>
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
> `install`, `sources add`, `remove`, `rollback`, `platform rollback`, `users`, `tokens`, `connect`, `disconnect` and `secrets set` change a live instance. Check which instance `SCWRAP_INSTANCE_URL` names before you run them.

## Connecting to an instance

`build` runs locally without credentials. Remote commands need the instance's URL and a token from one of its [users](../instance/infrastructure.md#users). Use an admin token for `sources`, `install` and `update`.

| Flag | Environment variable | Meaning |
| --- | --- | --- |
| `--instance` | `SCWRAP_INSTANCE_URL` | The instance's HTTPS origin. |
| `--token` | `SCWRAP_INSTANCE_TOKEN` | The user's bearer token. Only admins can manage installations and sources, upgrade or roll back the platform, set secrets, add users and force a deploy. |

Flags override the environment. Prefer the environment for the token, so it does not end up in your shell history or in the process list.

The CLI is strict about where it sends the token:

- The URL must be HTTPS, without credentials, query string or fragment.
- It does not follow redirects.
- It reads no dotenv file, no repository configuration and no credential file.

## Collections and bundles

The [template workflow](../getting-started/installation.md#deploy) builds and deploys directly from `main`. It does not publish a GitHub Release. The example below also shows how to install a local file or a published package.

Export only Collections from `index.ts`. Each Scraper module must default-export a `Deployment.worker` with `module: import.meta.url`. A Folder can contain Workers and other Folders. Reuse leaf names in different folders, but keep sibling names unique.

```ts
// index.ts
import { Collection, Folder } from "@scwrap/deploy";
import hnTop from "./scrapers/hn-top.ts";
import quotes from "./scrapers/quotes.ts";

const news = Folder.make("news", [hnTop]);
export const examples = Collection.make("examples", [quotes, news]);
```

Run `pnpm typecheck` and `pnpm build` in the template root. The latter runs `scwrap build --out bundle.scwrap`. This imports local code, so build only trusted projects. The package carries the paths and a SHA-256 digest for each bundled module. The instance loads the modules without a checkout or build.

As an alternative to CI, an admin can run `pnpm exec scwrap install ./bundle.scwrap --name my-source`. Without `--name`, the filename supplies the installation name. Each install replaces all its paths. Another installation cannot take an active Collection. A stale generation or failed check leaves the active version alone. `pnpm exec scwrap install --rollback my-source` restores the previous package. Runs already started keep their version and results.

### Keep or send original source

By default, only the executable bundle goes to the instance. To keep a local copy of the original source and its mappings, choose a **new, private file**. Review it before sending it. The second command explicitly uploads it:

```sh
scwrap build --out bundle.scwrap --source-map-out bundle.scwrap.map
scwrap install bundle.scwrap --name my-source --source-map bundle.scwrap.map
```

Omit `--source-map` to install without source, even if the map sits beside the bundle. The [GitHub Action](https://github.com/J4K4-Dev/scwrap/tree/main/actions/deploy) sends source only with `deploy: true` and `upload-source: true`. It publishes only the bundle to GitHub Releases. Installing from a GitHub Release never fetches a map.

The companion contains original project code, including comments and types. Keep it out of version control and public artifacts. Each entry in `releases` pairs a Collection path and executable digest with a separately hashed v3 source map. Parse its `map` string to compare `sourcesContent` by filename or resolve a `release.mjs` line and column. Use the map from the same build: a comment can change the map without changing the bundle. The instance limits the companion to 16 MiB and the whole request to 32 MiB.

The instance keeps the companion privately with that installation version. Each new Run records its deployment ID when available. A map-only install creates a new deployment of the same Release. Rollback restores the previous association, including an installation with no map. The controller never guesses a map for an older Run without a deployment ID. Sending a map grants no new read access and does not add stack locations to Runs.

Scwrap's own production workflow opts in only when the GitHub Actions variable `SCWRAP_UPLOAD_SOURCE` is `true`. It generates the companion privately on the deployment runner, checks that the bundle matches the checked build byte for byte and compares the companion digest as well as the Release identities. Without opt-in, the workflow skips unchanged Releases and ignores local maps.

### GitHub sources

For a public GitHub repository, run `scwrap sources add sport github:team/sport`. For a private one, add `--connection github:sport` and open the returned link within 30 minutes. Enter a fine-grained GitHub token with read-only Contents access to this repository. Only the source manager can use it. Keep the command output private: it also includes the deploy token for the [GitHub Action](https://github.com/J4K4-Dev/scwrap/tree/main/actions/deploy). Repeating the command rotates the deploy token.

To replace a private repository's read token, run `scwrap sources reconnect sport`. Open the new single-use link within 30 minutes. It supersedes earlier links. The controller keeps using the existing read token until you submit the replacement. The repository, installation and Action deploy token stay unchanged.

`scwrap install sport@<full-commit-sha>` downloads `bundle.scwrap` from the release tagged `scwrap-<full-commit-sha>`. `scwrap update sport --check` compares the latest published successor on `main` without installing it. The Action can publish, deploy directly, or do both with the same bytes. The source name never enters the Scraper path: the template runs as `examples/quotes` and `examples/news/hn-top`.

Public update checks share GitHub's anonymous API quota with other callers on the same IP. As an instance admin, run `scwrap sources update-token` and enter a fine-grained GitHub token with **Public repositories (read-only)** at the hidden prompt or via stdin. Never use an admin token for this. Repeat to replace it or run `scwrap sources update-token --clear` to return to anonymous checks. Only the controller uses this token, only for public update checks. Public installs still download directly without a token. Private sources always use their own credentials.

## In CI

After checkout and dependency installation, run `pnpm typecheck` separately. The [GitHub Action](../../actions/deploy/action.yml) runs the project's `scwrap build` on the runner. Enable at least one input:

| Input | Result |
| --- | --- |
| `deploy: true` | Sends the package directly to `instance` with `deploy-token`, the repository token from `sources add`. See the [template setup](../getting-started/installation.md#deploy). |
| `release: true` | Publishes `bundle.scwrap` on a GitHub Release tagged `scwrap-<full-commit-sha>`. Grant the workflow `contents: write`. An admin can install that exact package later with `scwrap install sport@<full-commit-sha>` for the registered source `sport`. |

With both inputs enabled the Action publishes and deploys the same bytes. For a check without either side effect, run `pnpm exec scwrap build --out bundle.scwrap` instead.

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
    { "digest": "…", "id": "scwrap/earthquakes", "isolation": "dynamic-worker", "revision": "v1" },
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

## Active Runs

`remove`, `rollback` and `platform rollback` first say on standard error how many Runs are active:

```text
3 Runs are active (scwrap/earthquakes: 2, quotes: 1). They finish on the version they started on, for up to 15 minutes after the deploy. Pass --force to stop them now instead.
```

Without `--force` the deploy goes ahead at once and those Runs finish with all their items on the code they started on ([Runs during a deploy](../instance/deployment-service.md#runs-during-a-deploy)). With `--force` the instance stops them first: each keeps the items it produced, ends `failed` and says which deploy stopped it. Every Scraper's Runs are counted and stopped, because every deploy replaces the Run owners of all of them, so `--force` needs an admin.

When the instance cannot count its Runs, the CLI warns `the instance could not count its active Runs` and deploys anyway.

## scwrap run

Runs a Scraper through [`POST /scrapers/<id>/run`](../instance/http-api.md#post-scrapers-lt-id-gt-run), waits for the Run to end, and prints its result record on standard error and its items on standard output as NDJSON, one item per line, through [`GET /results/<resultId>/items`](../instance/http-api.md#get-results-lt-resultid-gt-items). It needs a token whose user may run the Scraper.

```sh
pnpm scwrap run scwrap/earthquakes --input '{"minMagnitude":"significant","period":"week"}' > quakes.ndjson
```

`--input` is the Scraper's JSON input, `{}` unless given; an input that does not match its Definition fails with the instance's 400 and nothing runs. The CLI first names the Run's `resultId` on standard error. It reads the record every 2 seconds for up to 15 minutes, a Run's longest [duration](../instance/http-api.md#run-duration) plus a minute. A Run that ends `failed` prints its record, whose `error` says why, and the items checked before the failure, then exits unsuccessfully.

The Run continues on the instance when you stop waiting, so do not run the command again to get the same result: read it with `scwrap results`. The CLI sends no `Idempotency-Key` and never retries a Run.

Both commands stream items to standard output as they arrive. If the download breaks, the command exits unsuccessfully and the output may end partway through a line. Use `scwrap results <resultId>` to download the same result again, replacing the partial file.

## scwrap results

Waits for a Run by its `resultId`, as `scwrap run` names it or a result record carries it, and prints its record and items as `scwrap run` does. A `completed` Run prints at once; an unknown or expired ID fails with the instance's 404.

```sh
pnpm scwrap results <resultId>
```

## scwrap remove

Removes a standalone Release. Its stored results stay until they expire. To remove a Worker from a Collection, omit it from `index.ts`, rebuild and reinstall the complete package.

```sh
pnpm scwrap remove quotes
```

The instance answers 404 for a Release it does not run. When the activation is not confirmed, it exits unsuccessfully with the same command plus `--deployment-id`, which resubmits the removal under its original ID.

## scwrap rollback

Reinstalls a standalone Release by its original name, revision and digest without rebuilding it. For a Collection use `scwrap install --rollback <installation>` instead. That restores the whole previous package.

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
| 409 | The generation changed, another deployment is pending or the identity imports a name the current platform no longer exports. Nothing changed. |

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

## Source

- [cli.ts](../../packages/deploy/src/cli.ts)
- [ci.yml](../../.github/workflows/ci.yml): the Scwrap repository's deploy job
