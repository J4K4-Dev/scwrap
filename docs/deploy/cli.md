---
title: The scwrap CLI
description: scwrap deployments shows what an instance runs, scwrap check typechecks a one-file Scraper, scwrap deploy builds and uploads Releases through a journal, scwrap retry finishes a pending deploy, scwrap remove uninstalls a Release, scwrap rollback and scwrap platform rollback reinstall what a deploy replaced, and scwrap secrets set rotates a secret.
---

`scwrap` is the command-line tool for an instance's Releases. It is the bin of `@scwrap/deploy`. A Scraper repository and the Scwrap repository both run it as `pnpm scwrap`, whose script sets the default catalog ([Installation](../getting-started/installation.md#the-root-package-json)).

```text
scwrap deployments
scwrap check <file.ts>
scwrap deploy <file.ts>
scwrap deploy [--changed] [--force] [--catalog <module>] [--export <name>] [--journal <dir>] [scraper-id…]
scwrap retry --journal <dir>
scwrap remove [--force] [--deployment-id <id>] <scraper-id>
scwrap rollback [--force] [--deployment-id <id>] <scraper-id> [revision]
scwrap platform rollback [--force] [--deployment-id <id>] [platform-digest]
scwrap secrets set <name>
```

> [!WARNING]
> `deploy`, `retry`, `remove`, `rollback`, `platform rollback` and `secrets set` change a live instance. Check which instance `SCWRAP_INSTANCE_URL` names before you run them.

## Connecting to an instance

Every command except `check` needs the instance's URL and its deployer token.

| Flag | Environment variable | Meaning |
| --- | --- | --- |
| `--instance` | `SCWRAP_INSTANCE_URL` | The instance's HTTPS origin. |
| `--token` | `SCWRAP_INSTANCE_DEPLOYER_TOKEN` | The deployer token, sent as a bearer token. The run token is refused. A [named deployer token](../instance/infrastructure.md#named-tokens) limited to some Scrapers deploys, removes and rolls back only those, and cannot upgrade or roll back the platform or set secrets. |

Flags override the environment. Prefer the environment for the token, so it does not end up in your shell history or in the process list.

The CLI is strict about where it sends the token:

- The URL must be HTTPS, without credentials, query string or fragment.
- It does not follow redirects.
- It reads no dotenv file, no repository configuration and no credential file.

## Before you deploy

Build the packages the catalog imports. The bundler reads their compiled output.

```sh
pnpm --filter '{./releases}^...' build
```

In the Scwrap repository, the catalog's package is `@scwrap/infra`: `pnpm turbo run build --filter='@scwrap/infra^...'`.

`deploy` also checks the installed `effect`. The SDKs and the instance share exactly one, `4.2.0`, and any other version stops the build:

```text
Releases build against effect 4.2.1, but the instance shares effect 4.2.0. Install effect 4.2.0 exactly.
```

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

## scwrap check

Typechecks a [one-file Scraper](one-file.md) with the Effect diagnostics, after checking that it imports only `effect` and the `@scwrap` SDKs. It needs no project and no instance.

```sh
pnpm dlx @scwrap/deploy@<version> check hn-top.ts
```

## scwrap deploy

`scwrap deploy <file.ts>` deploys the Release a [one-file Scraper](one-file.md) exports by default: it runs `check`, then builds and submits that Release like a catalog deploy, without reading a catalog. `--changed`, `--force` and `--journal` work the same.

Without a file, it builds the selected Releases, saves them to a journal and submits them one at a time.

```sh
pnpm scwrap deploy quotes
```

| Argument | Meaning |
| --- | --- |
| `scraper-id…` | The Releases to deploy, by Scraper ID. |
| `--changed` | Skip every selected Release the instance already runs with the same `id`, `revision` and `digest`. Without Scraper IDs it considers the whole catalog. It never removes an installed Release, so Releases from other catalogs stay. |
| `--catalog` | A module that exports an array of Releases. It is imported and executed, so use only modules you trust. Defaults to the `SCWRAP_CATALOG` environment variable, which `pnpm scwrap` sets unless it is already set: to `releases/src/catalog.ts` in a Scraper repository, to `apps/infra/src/instance-scrapers.ts` in the Scwrap repository. |
| `--export` | The name of the exported array. Defaults to the module's default export. |
| `--journal` | A new directory for this deploy's [journal](#the-journal). It must not exist yet, and its parent must. Without the flag the CLI creates one. |
| `--force` | Stop the instance's active Runs before each deploy instead of letting them finish ([Active Runs](#active-runs)). The journal keeps it, so `retry` forces too. |

The CLI first prints the journal's path, on standard error:

```text
Journal: /home/you/.local/state/scwrap/journals/2026-11-22T16-21-07-512Z-3f9a1c2e
```

Then it prints one line per Release, on standard output:

```json
{"digest":"…","id":"quotes","revision":"v1","deploymentId":"…","generation":"…","status":"active"}
```

`digest` and `revision` identify the new Release. Every result record it produces carries them.

With `--changed`, when nothing is left to deploy, it prints `Every selected release is already deployed` and writes no journal.

A Release that imports a [deprecated name](how-releases-are-built.md#the-shared-module-is-a-versioned-contract) from `scwrap-sdk.mjs` still deploys, with a warning on standard error:

```text
Warning: quotes imports OldName (deprecated in @scwrap/deploy 0.2.0) from scwrap-sdk.mjs. A later platform removes them; rebuild against the replacement before upgrading.
```

### What deploy does

1. **Builds everything first.** Every selected Release is bundled before the first upload. A build error stops the deploy before anything changed.
2. **Writes the journal.** `plan.json` holds the instance URL and the built code.
3. **Reads the generation** the instance is at.
4. **Submits one Release at a time.** Each command names the generation it expects and a new deployment ID, and is written to the journal before it is sent.
5. **Uses each answer for the next.** An `active` answer carries the new generation, which the next command expects.

A batch is sequential, not atomic. If the third of five Releases fails, the first two are installed.

### Statuses

| Outcome | Meaning | Do |
| --- | --- | --- |
| `active` | The instance runs this Release. | Nothing. The batch continues. |
| `pending` | The upload happened, the activation is not confirmed. The batch stops here and the command exits unsuccessfully, naming the `retry` command to run. | Run [`retry`](#scwrap-retry) with the same journal. |
| HTTP 409 | The instance is at another generation, another deploy is pending, or the Release imports a name the platform's `scwrap-sdk.mjs` does not export. Nothing changed. | Read the error and `scwrap deployments`, then decide. Start a new journal only on purpose. |
| Any other failure | The command exits unsuccessfully. The saved command is unchanged. | Run `retry`. Its outcome on the instance is unknown. |

A failure from the instance prints its HTTP status and the instance's error text, such as `Deployment returned HTTP 409: {"error":"Stale expectedGeneration"}`.

## Active Runs

`deploy`, `remove`, `rollback` and `platform rollback` first say on standard error how many Runs are active:

```text
3 Runs are active (earthquakes: 2, quotes: 1). They finish on the version they started on, for up to 15 minutes after the deploy. Pass --force to stop them now instead.
```

Without `--force` the deploy goes ahead at once and those Runs finish with all their items on the code they started on ([Runs during a deploy](../instance/deployment-service.md#runs-during-a-deploy)). With `--force` the instance stops them first: each keeps the items it produced, ends `failed` and says which deploy stopped it. Every Scraper's Runs are counted and stopped, because every deploy replaces the Run owners of all of them, so `--force` needs an unlimited deployer token.

When the instance cannot count its Runs, the CLI warns `the instance could not count its active Runs` and deploys anyway.

## scwrap retry

Sends a journal's saved commands again and continues the batch.

```sh
pnpm scwrap retry --journal "$HOME/.local/state/scwrap/journals/2026-11-22T16-21-07-512Z-3f9a1c2e"
```

`--journal` is required here: it is the path `deploy` printed. `retry` needs only the journal and the connection. It does not read the catalog or the source, and it never rebuilds, replaces a deployment ID or refreshes an expected generation. The instance recognises a repeated command by its ID and answers with the saved outcome instead of deploying twice.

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
| `revision` | Optional. The most recent replaced identity with this revision. Without it, the most recent replaced identity that differs from the installed one. |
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

Reinstalls the platform an upgrade replaced and keeps every installed Release. Without an argument it takes the most recent replaced platform; with a `platform-digest` from an earlier `scwrap deployments`, that retained platform.

```sh
pnpm scwrap platform rollback
```

It needs an unlimited deployer token. The instance refuses, with 409 and nothing changed, a platform whose `scwrap-sdk.mjs` lacks a name an installed Release imports, and a platform from before a [Durable Object class](../instance/deployment-service.md#durable-object-classes) the release Worker has since added. It restores the platform's code but keeps the current run tokens and grants. [Rolling back the platform](../instance/deployment-service.md#rolling-back) covers what to do afterwards.

## scwrap secrets set

Replaces one of the release Worker's secrets, `BROWSER_USE_API_KEY`, `RELEASE_ENV` or `SCRAPER_SETTINGS`, with the value on standard input. The instance answers 404 for any other name. One trailing newline is dropped.

```sh
pnpm scwrap secrets set SCRAPER_SETTINGS < scraper-settings.json
```

It prints the name, the generation and the new Worker version. The controller refuses while a deployment is pending (409). [Rotating secrets](../instance/infrastructure.md#rotating-secrets) describes what a rotation does to Runs.

## The journal

The journal is what makes a deploy safe to repeat.

```text
2026-11-22T16-21-07-512Z-3f9a1c2e/
  plan.json     the instance URL and the built artifacts
  1.json        the first command: artifact, deployment ID, expected generation
  2.json        the second command, written once the first is active
```

Without `--journal`, `deploy` creates the directory under `$XDG_STATE_HOME/scwrap/journals`, or under `$HOME/.local/state/scwrap/journals` when `XDG_STATE_HOME` is not set, and names it after the time it started.

Rules:

- **Keep it outside the repository.** It contains executable code. It never contains the token.
- **One journal per deploy.** `deploy` refuses a directory that exists.
- **Never start a new journal for a deploy whose outcome is unknown.** A new journal means new deployment IDs, and the instance would treat them as a second deploy. Use `retry`.
- **Never edit or delete its files.** A changed command no longer matches what the instance saved. A damaged journal fails closed: inspect it before doing anything else.
- **Keep it until every outcome is known.**

Files are created with mode `0600` and the directory with `0700`.

## In CI

The Scwrap repository's production deploy job runs the same commands after the tests pass, and a Scraper repository's CI can do the same:

```sh
pnpm scwrap deploy --changed --journal "$journal"
```

It passes `--journal` because it uploads that directory afterwards. When `deploy` does not finish, it runs `retry` up to five times with the same journal, waiting 15 seconds before the first and 15 seconds longer before each next one, keeps the journal as a workflow artifact, and then checks with `scwrap deployments` that nothing is pending.

## Source

- [cli.ts](../../packages/deploy/src/cli.ts)
- [ci.yml](../../.github/workflows/ci.yml): the Scwrap repository's deploy job
