---
title: Deploy and call quotes
description: Deploy the same scraper to your own Cloudflare account, then call it from the terminal.
---

Continue in `my-scrapers` from the [local run](your-first-scraper.md). The template's `alchemy.run.ts` creates an instance and deploys each top-level `.ts` file in `scrapers/` except tests (`*.test.ts`). Move the bundled `hn-top.ts` out of that directory before the first deploy if you only want `quotes`. Keep `run.ts` at the project root.

Already have an instance? Use the [existing instance guide](../deploy/one-file.md) instead.

## Requirements

Use a [dedicated Cloudflare account](../instance/infrastructure.md#a-dedicated-account) with Workers Paid ($5/month) and R2 enabled. You'll also need `jq` to read the generated token.

## Deploy

[Create the Cloudflare token](https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=%5B%7B%22key%22%3A%22c1fde68c7bcc44588cbb6ddbc16d6480%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%225e33b7d77788455c9fdf18cbd38ee5a0%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22adc8fa2bc6124928a8b3314dc63a1235%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22bdbcd690c763475a985e8641dddc09f7%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22bf7481a1826f439697cb59a20b22293e%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22e086da7e2179491d91ee5f35b3ca210a%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%226c8a3737f07f46369c1ea1f22138daaf%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22c8fed203ed3043cba015a93ad1616f1f%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%225bc3f8b21c554832afc660159ab75fa4%22%2C%22type%22%3A%22edit%22%7D%5D&name=scwrap) in the Cloudflare dashboard: choose the account and keep every permission the link selects. The Stack uses its *Account API Tokens Write* to create the narrower token the instance installs Releases with; Cloudflare grants that permission only to tokens created in its dashboard.

Set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` in your shell through your secret manager. Run these commands from `my-scrapers`:

```sh
pnpm typecheck
pnpm run deploy --stage acme
```

Save the printed URL. Redeploy with the same stage to update changed files. Removing a file from `scrapers/` removes its release on the next deploy.

## Call the scraper

Set `SCWRAP_INSTANCE_URL` to the printed HTTPS origin. Read the generated admin token into the environment for this first call. Keep it private and give each application [its own token](../instance/infrastructure.md#users).

```sh
SCWRAP_INSTANCE_TOKEN=$(pnpm exec alchemy state read Scrapers/acme/ScwrapTokens --reveal |
  sed -n '/^{/,$p' | jq -er .attr.adminToken.__redacted__)
export SCWRAP_INSTANCE_TOKEN
pnpm exec scwrap run --input '{"maxPages":2}' quotes
```

Expect 20 JSON lines on standard output and a `completed` record on standard error. A failed run can still have items. Check its status before treating them as complete.

| Caller | How to run `quotes` |
| --- | --- |
| [TypeScript](../client/client.md) | Import `Quotes` from `./scrapers/quotes.ts` and use `client.scraper(Quotes).stream({ maxPages: 2 })`. |
| [HTTP](../instance/http-api.md) | POST `{"maxPages":2}` to `/scrapers/quotes/run` with a bearer token. Poll `/results/<resultId>`, then read `/results/<resultId>/items`. |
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

`@scwrap/instance` pins the platform, the toolchain the instance builds with and the SDK version it accepts. Upgrade every `@scwrap/*` package to the same version, then deploy: the instance is upgraded first, then every Release is built again against the new SDKs.

`pnpm run destroy --stage acme` deletes the instance with every Release, Run and item in it, and the token the Stack created.
