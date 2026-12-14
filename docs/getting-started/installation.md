---
title: Deploy and call quotes
description: Deploy a Collection to an existing Scwrap instance or provision your own with @scwrap/instance.
---

Use your own GitHub repository created from [scwrap-template](https://github.com/J4K4-Dev/scwrap-template). Run the [local checks](your-first-scraper.md#build-the-collection) in its root. Choose a free Collection name on the instance. If you rename `examples` in `index.ts`, use that name in every call below.

**Already have an instance that supports Collections?** Ask the admin for its HTTPS URL and [register your repository](#deploy) with them. Skip Cloudflare and Alchemy. An admin can also [install a local bundle](../deploy/cli.md#collections-and-bundles) without registering a repository.

## Requirements

To host your own instance, use a [dedicated Cloudflare account](../instance/infrastructure.md#a-dedicated-account) with Workers Paid ($5/month) and R2 enabled. You'll also need `jq` to read the generated token.

## Provision your own instance

[Create the Cloudflare token](https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=%5B%7B%22key%22%3A%22c1fde68c7bcc44588cbb6ddbc16d6480%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%225e33b7d77788455c9fdf18cbd38ee5a0%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22adc8fa2bc6124928a8b3314dc63a1235%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22bdbcd690c763475a985e8641dddc09f7%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22bf7481a1826f439697cb59a20b22293e%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22e086da7e2179491d91ee5f35b3ca210a%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%226c8a3737f07f46369c1ea1f22138daaf%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22c8fed203ed3043cba015a93ad1616f1f%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%225bc3f8b21c554832afc660159ab75fa4%22%2C%22type%22%3A%22edit%22%7D%5D&name=scwrap) in the Cloudflare dashboard: choose the account and keep every permission the link selects. The Stack uses its *Account API Tokens Write* to create the narrower token the instance installs Releases with; Cloudflare grants that permission only to tokens created in its dashboard.

Set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` locally through your secret manager. The template's `alchemy.run.ts` uses `@scwrap/instance` to provision only the instance:

```sh
pnpm run provision --stage acme
```

Set `SCWRAP_INSTANCE_URL` to the printed HTTPS origin. Read the generated admin token from Alchemy state into your shell (replace `acme` if you chose another stage):

```sh
SCWRAP_INSTANCE_TOKEN=$(pnpm exec alchemy state read Scrapers/acme/ScwrapTokens --reveal |
  sed -n '/^{/,$p' | jq -er .attr.adminToken.__redacted__)
export SCWRAP_INSTANCE_TOKEN
```

## Deploy

The admin sets `SCWRAP_INSTANCE_URL` and `SCWRAP_INSTANCE_TOKEN` locally and registers the repository once. Replace `my-source` with a unique source name and `OWNER/REPO` with your repository. For a private repository, append `--connection github:my-source` and follow the [one-time link](../deploy/cli.md#collections-and-bundles).

```sh
pnpm exec scwrap sources add my-source github:OWNER/REPO
```

In GitHub **Settings → Secrets and variables → Actions**, set the variable `SCWRAP_URL` to the HTTPS origin and the secret `SCWRAP_DEPLOY_TOKEN` to the returned deploy token. Keep admin and Cloudflare credentials out of CI.

Push to `main` or run the [Deploy workflow](https://github.com/J4K4-Dev/scwrap-template/blob/main/.github/workflows/deploy.yml) on `main`. Pull requests and runs without `SCWRAP_URL` only typecheck and build.

> [!WARNING]
> Each deploy replaces the entire installation. Removing or moving a Worker in `index.ts` removes its old path. Other installations stay intact.

## Call the scraper

Set `SCWRAP_INSTANCE_URL` and use a [user token](../instance/infrastructure.md#users) for `SCWRAP_INSTANCE_TOKEN`, never the repository deploy token. If you provisioned the instance, you can use the [generated admin token](#provision-your-own-instance) for this first call.

```sh
pnpm exec scwrap run --input '{"maxPages":2}' examples/quotes
```

Expect 20 JSON lines on standard output and a `completed` record on standard error. A failed run can still have items. Check its status before treating them as complete.

| Caller | How to run `quotes` |
| --- | --- |
| [TypeScript](../client/client.md) | Select `{ examples: [examples] }` in `createClient` and use `client.examples.quotes.stream({ maxPages: 2 })`. |
| [HTTP](../instance/http-api.md) | POST `{"maxPages":2}` to `/scrapers/examples%2Fquotes/run` with a bearer token. Poll `/results/<resultId>`, then read `/results/<resultId>/items`. |
| [AI agent](../instance/mcp.md) | Connect to `/mcp` with a bearer token. Use `get_scraper` for the schema and `run_scraper` to start. |

Use the same idempotency key on the first request and any retry to avoid starting two runs.

## Options

`Instance` takes these props; all are optional.

| Prop | Default | Is |
| --- | --- | --- |
| `domain` | none | A hostname in a zone of the account, such as `scwrap.example.com`, instead of the workers.dev URL. The token's Zone Read finds the zone. |
| `dashboard` | `false` | Serve the [dashboard](../instance/dashboard.md) at `/dashboard/`. |
| `retentionDays` | `30` | Days Run records and items are kept, 1 to 3650. |
| `browserOrigins` | none | HTTPS origins whose browser pages may read `/scrapers` and `/results` ([Browsers](../instance/http-api.md#browsers)). |
| `redirectOrigin` | none | An HTTPS origin every `GET` outside the API redirects to. |
| `sharedAccount` | `false` | Run in an account that holds other Workers or secrets ([A dedicated account](../instance/infrastructure.md#a-dedicated-account)). |
| `adminToken` | generated | Supply your own admin token instead of using the generated one from state. |
| `deployToken` | created | A token with Workers Scripts Write and Secrets Store Write on the account, for a `CLOUDFLARE_API_TOKEN` that cannot create tokens. |

A stage holds one instance: its Workers are named `scwrap-instance-<stage>`.

## Upgrading and removing

Before upgrading the CLI or instance, [retrieve any source missing from your repository](../deploy/one-file.md). Source downloads are no longer available after the upgrade.

> [!WARNING]
> **Never apply the removal of `Scwrap.Releases` with the old SDK.** Its delete handler removes installed Releases. Upgrade the SDK and remove the declarations in the same change. Keep `Scwrap.providers()` in the Stack so the new provider retires only the Alchemy state. Remove `Instance.toolchain` configuration too. Check the plan for each stage before applying it.

Provisioning no longer deploys Scrapers. [Migrate standalone Releases](../deploy/one-file.md) separately: installing a Collection does not rename existing IDs or redirect callers.

For a self-hosted instance, upgrade the `@scwrap/*` packages together and rerun `pnpm run provision --stage acme` with the same stage. Deploy the Collection separately through the workflow.

`pnpm run destroy --stage acme` deletes the instance with every Release, Run and item in it, and the token the Stack created.
