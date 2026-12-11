---
title: Infrastructure
description: Set up a Scwrap instance with @scwrap/instance, and the reference for what the Scwrap repository's ScwrapInstance Stack creates and how it is configured.
---

An instance is one stage of an Alchemy Stack: three Workers, a proxy relay Container and R2 buckets in your Cloudflare account. Each stage has its own state, resources and credentials.

## Setting up a new instance

Declare it in your own repository with [`@scwrap/instance`](../../packages/instance/src/instance.ts), next to your Scrapers, and deploy both with `alchemy deploy` ([Installation](../getting-started/installation.md)). That needs one Cloudflare token; everything else is generated or defaulted.

The rest of this page describes the Scwrap repository's own Stack, `ScwrapInstance` in [`apps/infra/alchemy.instance.ts`](../../apps/infra/alchemy.instance.ts). It composes the same resources from the variables below, with the platform built from the repository's sources instead of the package's prebuilt bundles. It deploys `scwrap.j4k4.dev` and the [fresh-instance test](#testing-a-fresh-install):

```sh
pnpm infra:instance:setup --stage acme     # asks for the URL and a Cloudflare token, generates the admin token, writes .env.acme
pnpm infra:instance:deploy --stage acme
```

`.env.acme` holds every credential of the instance; values in the environment take precedence over the file.

### Removing an instance

```sh
pnpm infra:instance:destroy --stage acme
```

It asks you to type the stage name, then deletes the stage's Workers with their Durable Objects, its Custom Domain, Container applications, Secrets Store secrets, buckets with every Run and item in them, AI Gateway and Alchemy state, and checks that none of them is left. It touches nothing named for another stage. `.env.acme` stays; delete it and the two Cloudflare tokens yourself.

## Variables

`pnpm infra:instance:*` reads a stage's variables from the process environment and from `.env.<stage>` in the repository root; the environment wins. Every name is declared in `.env.schema`.

| Variable | Required | Is |
| --- | --- | --- |
| `SCWRAP_INSTANCE_URL` | Yes | The instance's HTTPS origin ([Rules for the URL](#rules-for-the-url)). |
| `CLOUDFLARE_API_TOKEN` | Yes | The infrastructure token Alchemy uses: Account Settings Read, Secrets Store Read and Write, Workers Containers Write, Workers R2 Storage Write, Workers Scripts Write, AI Gateway Write, Zone Read. |
| `SCWRAP_INSTANCE_DEPLOY_TOKEN` | Yes | The deployment token, Workers Scripts Write and Secrets Store Write. Becomes the controller Worker's `DEPLOY_API_TOKEN`. |
| `SCWRAP_INSTANCE_TOKEN` | Generated | The admin token ([Tokens](#tokens)), a random value of at least 32 characters. Its digest becomes `ADMIN_TOKEN_SHA256` on both Workers. |
| `CLOUDFLARE_ACCOUNT_ID` | Derived | The account the instance lives in. When unset, the only account the infrastructure token reaches; a token that reaches several needs it set. |
| `SCWRAP_INSTANCE_ZONE_ID` | Derived | The zone of the hostname. When unset, the zone of the account whose name the hostname ends in, found with Zone Read. |
| `SCWRAP_INSTANCE_SHARED_ACCOUNT` | No | `accept` to run in an account that holds other Workers or secrets ([A dedicated account](#a-dedicated-account)). |
| `SCWRAP_INSTANCE_REDIRECT_ORIGIN` | No | An HTTPS origin that every `GET` or `HEAD` outside the API answers `301` to, with the same path and query ([Other paths](http-api.md#other-paths)); unset, those answer `404`. Becomes `REDIRECT_ORIGIN`. |
| `SCWRAP_INSTANCE_DASHBOARD` | No | `on` to serve the [dashboard](dashboard.md) at `/dashboard/` from its own Worker, `scwrap-instance-<stage>-dashboard`; `off` or unset serves none. |
| `SCWRAP_INSTANCE_BROWSER_ORIGINS` | No | A JSON array of HTTPS origins whose browser pages may read `/scrapers` and `/results` ([Browsers](http-api.md#browsers)); unset, none may. Becomes `BROWSER_ORIGINS`. |
| `SCWRAP_INSTANCE_RESULT_RETENTION_DAYS` | No | How many days Run records and items are kept, a whole number from 1 to 3650; 30 when unset. Sets the `RunResults` lifecycle rule and becomes `RESULT_RETENTION_DAYS`. |
| `SCWRAP_INSTANCE_SCRAPER_SETTINGS` | No | The JSON object from Scraper IDs to their [settings](credentials.md#settings) that becomes `SCRAPER_SETTINGS` on a fresh install; `{}` when unset. |
| `SCWRAP_INSTANCE_TRACES_URL`, `…_HEADERS`, `…_TOKEN`, `…_PROTOCOL`, `…_LINK` | No | Connect a traces provider with an ingest-only credential. Without `SCWRAP_INSTANCE_TRACES_URL` the instance exports no traces ([Connecting your provider](tracing.md#connecting-your-provider)). |

The wrapper, [`with-credentials.ts --instance`](../../apps/infra/src/with-credentials.ts), names every missing required variable without printing any value, derives the two IDs, and starts the command with the variables in its environment. Credentials never reach a log or a shell argument.

## Commands

```sh
pnpm infra:instance:setup --stage <stage>
CI=1 pnpm infra:instance:plan --stage <stage> --no-input --detailed
pnpm infra:instance:deploy --stage <stage> --detailed
pnpm infra:instance:destroy --stage <stage>
```

Plan and deploy build the platform first. Planning is read-only. When you deploy by hand, never pass `--yes`, never approve the creation or upgrade of Alchemy's state store as a side effect, and never adopt existing resources. A stage selects state, not credentials: check that the account, zone, stage and hostname are the ones you mean before you deploy.

### In CI

To deploy an instance from GitHub Actions, add the three required values and the two generated tokens as secrets of a GitHub environment and pass them to the deploy step:

```yaml
- name: Deploy the instance
  env:
    CI: "1"
    CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
    SCWRAP_INSTANCE_URL: ${{ secrets.SCWRAP_INSTANCE_URL }}
    SCWRAP_INSTANCE_DEPLOY_TOKEN: ${{ secrets.SCWRAP_INSTANCE_DEPLOY_TOKEN }}
    SCWRAP_INSTANCE_TOKEN: ${{ secrets.SCWRAP_INSTANCE_TOKEN }}
  run: pnpm infra:instance:deploy --stage <stage> --no-input --yes < /dev/null
```

This repository's own deploy job in [`ci.yml`](../../.github/workflows/ci.yml) deploys production from OpenBao instead (below), and runs only in this repository: its `if:` guard names this repository's `github.repository_id`. In a copy, put your repository's ID there and replace its two OpenBao steps with the `env` block above.

### Using OpenBao

The maintainer's production instance, stage `production` at `https://scwrap.j4k4.dev`, keeps its variables in an OpenBao document instead of a file. The wrapper reads a stage's document when an OpenBao address is set and the stage has no `.env.<stage>` file, or when `SCWRAP_CREDENTIAL_SOURCE=openbao`; `SCWRAP_CREDENTIAL_SOURCE=env` turns it off.

| Setting | Default | Is |
| --- | --- | --- |
| `SCWRAP_OPENBAO_ADDR` | `PERSONAL_OPENBAO_ADDR` | The server's HTTPS address. |
| `SCWRAP_OPENBAO_MOUNT` | `scwrap` | The KV v2 mount that holds `<stage>/instance`. |
| `SCWRAP_OPENBAO_LOGIN` | `amp` | `amp` exchanges a short-lived Amp orb identity token for a role through the `amp` auth method and revokes the session when the command ends. `token` uses an existing token. |
| `SCWRAP_OPENBAO_ROLE` | `personal-manager` | The role of the `amp` login. |
| `SCWRAP_OPENBAO_AUDIENCE` | `urn:openbao:amp:personal:manager` | The audience of the Amp identity token. |
| `SCWRAP_OPENBAO_TOKEN` | | The token of the `token` login. |

The document's fields replace any `SCWRAP_INSTANCE_*` values already in the environment, except `SCWRAP_INSTANCE_SHARED_ACCOUNT`, which production plans set there, and a missing document stops the command. Production's document is `scwrap/production/instance`. CI's deploy job reads it through the GitHub OIDC role `scwrap-ci` and revokes its token before deploying; it reads only the fields it lists, so add a new variable to that list once the document holds it.

## What the Stack creates

Before it creates or changes anything, the Stack builds the platform and, when the stage's controller Worker exists, asks it to check the platform against the installed Releases ([Compatibility check](deployment-service.md#compatibility-check)). A platform that would break one stops plan and apply with the Releases named. A new stage skips the check, so nothing looks up its hostname before the Custom Domain exists and resolvers do not cache it as missing.

The Stack creates resources in this order.

1. **The R2 buckets.** Both private, with no public domain, and retained when the Stack is destroyed. `Results` holds Release artifacts and platform manifests, with no lifecycle rule; its name predates the split. `RunResults` holds Run records and items, with one lifecycle rule, `delete-expired-results`, that deletes every object `SCWRAP_INSTANCE_RESULT_RETENTION_DAYS` days after it was written (30 by default).
2. **The release Worker's bootstrap.** The `ReleaseBootstrap` resource calls `bootstrapInstance`, which uploads the release Worker only when it does not exist yet: the platform with no Releases, the initial migration for the `Runner` class and the bootstrap secrets. On an installed instance it changes nothing. The controller binds the release Worker, and Cloudflare refuses a service binding to a Worker that does not exist (error 10143), so this comes first.
3. **The build Worker and its toolchain.** `Toolchains`, a private R2 bucket. `Toolchain` packs the seven SDKs from the repository and installs them with effect, TypeScript, `@effect/tsgo`, `@effect/platform-node`, esbuild and the curated packages Scrapers may import (`cheerio`) at their pinned versions into one archive, `toolchains/<digest>.tgz` ([Builds](deployment-service.md#builds)). It builds and uploads only when no archive with that digest exists, and deletes the previous one after an upgrade; building needs Linux x64, as CI has, because the Effect patch rewrites the native TypeScript binary. `Builder` is `scwrap-instance-<stage>-builder`, an Alchemy Worker with no secrets, no route and no workers.dev URL, its `BuildChecker` Durable Object class and their `BuildBox` Container application, four Containers that each run one build at a time. It takes its name from `ALCHEMY_STAGE`, which `pnpm infra:instance:*` and CI set to the stage; the Stack stops when the two differ. The controller binds it, so it comes before the controller.
4. **The dashboard Worker.** Only while `SCWRAP_INSTANCE_DASHBOARD` is `on`: `scwrap-instance-<stage>-dashboard`, an Alchemy Worker with no bindings, no route and no workers.dev URL that serves the [dashboard](dashboard.md). It comes before the controller, which binds it.
5. **The controller Worker.** The `Controller` resource uploads `scwrap-instance-<stage>-controller` with the Cloudflare API, `DEPLOY_API_TOKEN` included, and attaches the instance hostname to it as its Custom Domain. It refuses a hostname that another Worker serves, then waits for the controller to answer `GET /deployments`. workers.dev and preview routes are disabled. Both are retained on teardown.
6. **The release Worker's platform.** The `SharedWorker` resource builds the platform and calls [`installInstance`](deployment-service.md#installing-and-upgrading-the-platform), which uploads it through the controller. It has no route of its own: the controller forwards every request that is not a deployment request to it through a service binding. `installInstance` turns off its workers.dev and preview URLs on every apply.
7. **The AI Gateway.** `scwrap-captcha-<stage>`, authenticated, with logs and no cache, which Clef captcha calls from Worker releases with a `workers-ai` connection go through with the AI token ([Workers AI](../providers/workers-ai.md)).
8. **The Container application.** `ProxyRelay`, created with `scheduling_policy: "durable_object"` and attached to the Worker's `ProxyRelay` class, the [proxy relay](credentials.md#the-proxy-relay).

`Runner`, the class of Run owners and idempotency keepers, and `ProxyRelay` are Durable Object classes of the release Worker. The deployment controller is a Durable Object class of the controller Worker, which release code cannot reach: it shares no isolate with the release Worker, and the release Worker has no binding to it.

### One owner of Worker uploads

Alchemy never uploads the release Worker on its own. Installing, upgrading and repairing all go through `installInstance` and the instance's [deployment service](deployment-service.md), so a platform upgrade keeps the installed Releases. The controller Worker is small and holds no Releases, so the Stack uploads it directly.

The Stack's state holds identifiers and digests. It holds no module bodies and no secret values. An unchanged platform is a no-op, and deploying a Scraper does not change the platform digest.

### Things that cannot be changed in place

A Worker's name, hostname, zone and bucket cannot be moved to another instance. Use a new stage for a separate instance. A change to the Container application's account, Worker or class replaces it.

## Bindings

The release Worker runs with the `nodejs_compat` compatibility flag and is configured through these bindings.

| Binding | Value |
| --- | --- |
| `RUNNER` | The `Runner` Durable Object class: each [Run owner](overview.md#the-parts), `run-<resultId>`, and each idempotency keeper, `idempotency-<hash>`. It has no Container. |
| `PROXY_RELAY` | The `ProxyRelay` Durable Object class, attached to its own Container application, the [proxy relay](credentials.md#the-proxy-relay). Only the front desk uses it. |
| `RESULTS` | The `RunResults` bucket: Run records, items and the run index. |
| `ARTIFACTS` | The `Results` bucket, read for Release modules and `scwrap-sdk.mjs`. |
| `INSTANCE_URL` | The instance's public HTTPS origin. |
| `BROWSER_ORIGINS` | Only while `SCWRAP_INSTANCE_BROWSER_ORIGINS` is set: the origins allowed to read the API from a browser, as JSON. |
| `REDIRECT_ORIGIN` | Only while `SCWRAP_INSTANCE_REDIRECT_ORIGIN` is set: the origin that other `GET` requests are redirected to. |
| `ADMIN_TOKEN_SHA256` | The SHA-256 digest of the admin token ([Tokens](#tokens)). Plain text: the Worker stores no copy of the token. |
| `RESULT_RETENTION_DAYS` | The result retention in days, plain text, from `SCWRAP_INSTANCE_RESULT_RETENTION_DAYS`. The MCP `list_runs` tool states it. |
| `ACCESS` | The [users table](#users), once the instance has users. The controller sets it with every version it uploads; the Stack never does. |
| `LOADER` | The Worker Loader that runs each [isolated Release](credentials.md#each-release-in-its-own-sandbox) in its own Dynamic Worker. |
| `BROWSER` | The account's [Browser Run](https://developers.cloudflare.com/browser-run/), which `browserRun` launches Chromium through in Worker releases ([Providing a Browser](../browser/providing-a-browser.md#browserrun)). |
| `CONNECTION_<hash>` | Secrets the controller writes, one per [connection](credentials.md#connections): its provider, name, owner and key. Only the front desk reads them. |
| `SCRAPER_SETTINGS` | Optional secret. A JSON object from Scraper IDs to objects of strings, the only `Config` a Worker release reads: each Run gets its own Scraper's entry plus its own `SCWRAP_RUN_ID`, its result ID ([Settings](credentials.md#settings)). A value that is not such an object fails every Worker Run. While it is unset, an instance from before it gets `RELEASE_ENV` without the provider keys ([Settings](credentials.md#settings)). |
| `TRACES_URL`, `TRACES_PROTOCOL`, `TRACES_LINK` | Only while the instance exports traces: the OTLP/HTTP traces endpoint, `http/protobuf` when set, and the URL template of a trace ([Tracing](tracing.md)). |
| `TRACES_HEADERS`, `TRACES_TOKEN` | Optional. Secrets Store secrets `scwrap-instance-<stage>-traces-headers` and `-traces-token`: the headers sent with every export and the bearer token. Unlike the secrets above, applying the Stack updates them. |

The release Worker also exports an inert `DeploymentController` class. Production created it when the controller still lived there, and only a migration could remove it.

The controller Worker is configured through these bindings.

| Binding | Value |
| --- | --- |
| `DEPLOYMENTS` | The `DeploymentController` Durable Object class. Always addressed as `instance`. |
| `DeploymentArtifacts` | The `Results` bucket, the release Worker's `ARTIFACTS`. |
| `RELEASE` | A service binding to the release Worker, for every request that is not a deployment request. |
| `DASHBOARD` | Only while `SCWRAP_INSTANCE_DASHBOARD` is `on`: a service binding to the dashboard Worker, which the controller forwards `/dashboard/*` to. |
| `DEPLOY_ACCOUNT_ID`, `DEPLOY_WORKER_NAME` | The instance's account and the release Worker's name. |
| `ADMIN_TOKEN_SHA256` | The SHA-256 digest of the admin token. |
| `DEPLOY_API_TOKEN` | Secret. The instance's own Cloudflare token with Workers Scripts Write and Secrets Store Edit ([why it cannot be narrower](#a-dedicated-account)). The Stack uploads it with every controller upload, so applying the Stack rotates it. |

Both Workers use compatibility date `2026-11-12`, without compatibility flags.

The release Worker's secrets are installed when it is first created, and later uploads keep them, so applying the Stack does not change them. [Rotate them](#rotating-secrets) with `scwrap secrets set`. The admin token is not a secret of either Worker, so applying the Stack rotates them.

## Tokens

Each person who uses an instance is a [user](#users) with tokens of their own. The instance also has one token of its own, the **admin token**.

| Token | Variable | Accepted on | Held by |
| --- | --- | --- | --- |
| Admin token | `SCWRAP_INSTANCE_TOKEN` | Every route: `/scrapers`, `/results`, `/deployments`, `/platform-deployments`, `/builds`, `/secrets`, `/users`, `/tokens` and every tool of `/mcp` | The instance's owner, CI, the `scwrap` CLI and the Stack's installer |
| A user's token | none, it lives only with its holder | Every route and `/mcp` tool, on the Scrapers its user may reach | People and their callers: `@scwrap/client`, MCP clients, raw HTTP, the [dashboard](dashboard.md), schedulers, CI |

The admin token is an admin. When no user holds it, it appears as `admin/default`. Only admins add users, upgrade or roll back the platform, set secrets, share connections and force a deploy. Whoever gets an admin's token is an admin of the instance, so give people and programs their own user's token instead. A bearer the instance does not know answers 401. The dashboard page at `/dashboard/` takes no token: it is static and holds no data. The release Worker checks the run routes and the controller Worker the deployment routes; each compares the SHA-256 digest of the bearer with the digests it holds, so a leaked digest does not authenticate.

To rotate the admin token, store a new random value under `SCWRAP_INSTANCE_TOKEN` and apply the Stack. The platform upgrade binds the new digest and the old value stops working.

#### Upgrading from 0.13

0.13 had a `default` run token and a `default` deployer token. From 0.14.0 the deployer token is the admin token, and the run token stops working:

- Rename `SCWRAP_INSTANCE_DEPLOYER_TOKEN` to `SCWRAP_INSTANCE_TOKEN` wherever it is set, and drop `SCWRAP_INSTANCE_RUN_TOKEN`. `@scwrap/instance` keeps the deployer token from its state as the admin token; its `runToken` and `deployerToken` props become `adminToken`.
- Before applying the upgrade, add every caller of the old run token as a [user](#adding-someone) and hand it the user's token.

### Users

Everyone, such as a colleague, a scheduler or another repository's CI, acts as a user. A user name is lowercase letters, digits and hyphens. `scwrap` and `admin` are reserved. A user has one or more tokens, named `<user>/<label>`, such as `christof/default`, `christof/hermes` and `christof/ci`. Every token acts as its user.

| A user may | On |
| --- | --- |
| See, run and read the source, Runs, results and items | Their own Scrapers, every `scwrap/` Scraper and every Scraper shared as `run` or `edit` |
| Deploy, roll back and remove | Their own Scrapers and every Scraper shared as `edit` |
| Share | Their own Scrapers |

An admin may do all of this on every Scraper.

#### Scraper IDs and sharing

A Scraper ID is `<owner>/<name>`, such as `christof/sa-transfers`. A deploy goes under the deploying user's prefix. `--owner <user>`, or `SCWRAP_OWNER`, deploys under another prefix. That needs the Scraper there to be shared as `edit`, or an admin. Instance Scrapers live under the fixed prefix `scwrap/` on every instance. Everyone can run them, and only admins deploy, roll back or remove them. The Scwrap repository's CI deploys them with `SCWRAP_OWNER=scwrap`.

A new Scraper is private: only its owner and admins see it, and everyone else gets 404, on HTTP and MCP alike, as if it were not installed. The owner shares it with `scwrap share <id> private|run|edit` ([`scwrap share`](../deploy/cli.md#scwrap-share)):

| Sharing | Lets everyone |
| --- | --- |
| `private` | Nothing. Only the owner and admins see it. |
| `run` | List and run it, and read its source, Runs, results and items. |
| `edit` | Everything `run` does, and deploy, roll back and remove it. |

`scwrap/` Scrapers are always shared as `run`. A private Scraper uses its owner's own [connections](credentials.md#connections) by name, else the shared one. A shared Scraper and every `scwrap/` Scraper use only shared connections, never a person's keys. Sharing a Scraper, or deploying a new Release of a shared one, fails with `no_shared_connection` when one of its connections has no shared counterpart; an admin adds one with `scwrap connect <provider> --share`. A Scraper's entry in [`SCRAPER_SETTINGS`](credentials.md#settings) stays the admins'.

A user who may run a Scraper but not edit it forks it to change it for themselves: `scwrap fork scwrap/flashscore` ([`scwrap fork`](../deploy/cli.md#scwrap-fork)) installs the same Release as `christof/flashscore`, private and on christof's own connections, and copies its source there. Christof then edits that source and deploys it as his own Scraper; the original stays as it was. The fork records the Scraper ID, revision and digest it came from as `forkedFrom`, which `GET /deployments?include=deployed` shows and its kept source carries. Forking again while that fork of the same Release exists succeeds and changes nothing, so a retried fork is safe. Forking fails with 409 when the fork's ID is taken by another Scraper or Release, or no source is kept for the original.

Each result record carries the name of the token that started it as `tokenName`, each installed Release the token that deployed it as `deployedBy`, and every request's span carries `scwrap.token.name` and `scwrap.user` ([Tracing](tracing.md)).

#### Adding someone

1. An admin adds the person:

   ```sh
   pnpm scwrap users add anna
   ```

   `--admin` makes them an admin. The CLI prints a link, `https://<instance>/t/<id>`. It works for 24 hours and opens once, and shows the user's first token, `anna/default`. The instance keeps only its digest.
2. Hand the link to the person. They open it and keep the token.
3. They make more tokens for their agents and CI, each with its own link:

   ```sh
   pnpm scwrap tokens create hermes
   ```

`scwrap users list` shows who the token is and the user's token names; admins see every user. To revoke a token, its user or an admin runs `scwrap tokens revoke <name>`; it stops working within seconds and the others keep working. On MCP the same tools are `add_user`, `list_users`, `create_token` and `revoke_token`.

For migrations, an admin can replace the whole table with `scwrap users apply <file>`:

```json
{
  "christof": {
    "admin": true,
    "tokens": { "default": "<sha256>", "ci": "<sha256>" }
  },
  "anna": { "tokens": { "default": "<sha256>" } }
}
```

No two tokens share a digest. The controller changes the users like a deploy, under the same lock: it stores the table in its own storage and uploads a release Worker version with the table as its `ACCESS` binding, then keeps it on every later deploy, platform upgrade, rollback and secret rotation. Applying the Stack does not change it ([`scwrap users`](../deploy/cli.md#scwrap-users)).

#### Upgrading to users

After the upgrade, every installed Scraper becomes `scwrap/<id>`, shared as `run`. Old bare IDs, such as `earthquakes`, still resolve to `scwrap/<id>` until an admin runs `scwrap aliases clear`, and responses report the new ID. Each entry of the old access table becomes a user of the same name, its token `<name>/default`, and its rules no longer apply. Update callers to the new IDs, then clear the aliases.

## A dedicated account

Put each instance in a Cloudflare account of its own. The controller's `DEPLOY_API_TOKEN` can replace any Worker in its account and bind any Secrets Store secret, and a platform upload chooses the release Worker's bindings, so an admin can reach every other Worker and secret in that account.

Cloudflare cannot narrow this token today:

- Workers Scripts Write and Secrets Store Edit are account-wide permissions ([API token permissions](https://developers.cloudflare.com/fundamentals/api/reference/permissions/)). Edit is required to upload a Worker that binds a Secrets Store secret ([Secrets Store access control](https://developers.cloudflare.com/secrets-store/access-control/)).
- Cloudflare documents an "Individual Workers Editor" token scoped to one Worker ([Roles and permissions](https://developers.cloudflare.com/workers/authorization/)). Tested on 2026-11-28, such a token could still upload to and delete other Workers in the account, create new ones and bind Secrets Store secrets through the Workers Scripts API, so it does not contain the controller.

The Stack checks the account before it plans or deploys. When the account holds Workers or Secrets Store secrets that are not the stage's own or the Alchemy state store's, it stops and lists them. Set `SCWRAP_INSTANCE_SHARED_ACCOUNT=accept` to run in a shared account anyway; it then logs the same list as a warning on every plan and deploy. Production runs in a shared account with that setting.

## Monthly cost

An instance runs on the account's Workers Paid plan, $5 a month, and most of a small instance's usage fits in what the plan includes. These are Cloudflare's list prices as of 2026-11-30; check the linked pages before you rely on them.

| Part | Included each month | Beyond that | What an instance uses |
| --- | --- | --- | --- |
| [Workers](https://developers.cloudflare.com/workers/platform/pricing/#workers) | 10 million requests, 30 million CPU ms | $0.30 per million requests, $0.02 per million CPU ms | Every API request, including each read while a caller polls a Run. |
| [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) | 1 million requests, 400,000 GB-s | $0.15 per million requests, $12.50 per million GB-s | Each Run owner is billed at 128 MB for as long as its Run runs: 15 GB-s for a 2-minute Run, 75 GB-s for 10 minutes. The included duration covers about 890 hours of Runs. |
| [Dynamic Workers](https://developers.cloudflare.com/dynamic-workers/pricing/) (`LOADER`) | 1,000 unique Dynamic Workers | $0.002 per Dynamic Worker per day | Cloudflare counts each unique Worker ID and code once per day. The instance loads each Release under a stable ID, its Scraper ID with the digests of its code, the sandbox and the shared SDK, so a Release counts once on each day it runs, however many Runs it has: 20 Releases that run daily are about 600 a month. A deploy that changes a Release's code, or every Release's after an instance update, counts it again that day. Their requests and CPU time count as Workers usage. |
| [R2](https://developers.cloudflare.com/r2/pricing/) | 10 GB-month, 1 million Class A and 10 million Class B operations | $0.015 per GB-month, $4.50 per million Class A, $0.36 per million Class B | Run records and items, kept for the result retention (30 days by default), plus Release artifacts and the build toolchain, about 85 MB. Each stored chunk of items is two Class A writes. |
| [Containers](https://developers.cloudflare.com/containers/pricing/) (`ProxyRelay` and `BuildBox`, both `basic`) | 25 GiB-hours memory, 375 vCPU-minutes, 200 GB-hours disk | $0.009 per GiB-hour, $0.072 per vCPU-hour, $0.000252 per GB-hour | Each only while it is awake: the relay from a proxied request, the build Container from a build, each until 10 minutes after its last one. Awake, a `basic` instance bills 1 GiB of memory and 4 GB of disk per hour, and CPU only while it works. |

For example, 20 Releases that run every day, 3,000 Runs a month of 2 minutes each, with the relay awake 60 hours:

| Item | Cost |
| --- | --- |
| Workers Paid plan | $5.00 |
| Workers, Durable Objects (45,000 GB-s), R2 | $0, within the included usage |
| Dynamic Workers: 20 Releases × 30 days = 600, within the 1,000 included | $0 |
| Container: 60 − 25 GiB-hours of memory, 240 − 200 GB-hours of disk | about $0.33 |
| **Total** | **about $5.33** |

A relay kept awake all month by steady proxied traffic adds about $7 for memory and disk. The vendors a Release uses bill separately: Browser Run and Workers AI on the Cloudflare bill, and Browser Use, Apify Proxy and a traces backend on their own terms.

## Testing a fresh install

`pnpm infra:instance:fresh --stage fresh-<name>` runs the whole setup against a stage that must not exist yet, then removes it:

1. It runs `infra:instance:setup` without prompts, which generates the admin token and applies the Stack.
2. It deploys the earthquakes example as a Worker release, runs it once and reads back its stored items.
3. It applies [users](#users) with `scwrap users apply` and checks them: a user who is not an admin may not add a user, rotate a secret or share a connection, another user does not see or run that user's private `anna/earthquakes`, sharing it as `run` lets them run it and as `edit` lets them deploy it with `--owner anna`, and revoking one user at runtime leaves the others working.
4. It deploys the Capability probes from [`fresh-instance/catalog.ts`](../../apps/infra/fresh-instance/catalog.ts), one Worker release per documented Capability, and runs each whose credential it has:

   | Probe | Checks | Runs when set |
   | --- | --- | --- |
   | `fresh-egress` | One Run fetches an IP echo directly and through `apifyProxy`; the two addresses must differ. | `APIFY_PROXY_PASSWORD` |
   | `fresh-browser-run` | `browserRun` opens `https://scwrap.dev/` and reads the title. | Always |
   | `fresh-browser-use` | `browserUse` does the same, in one Browser Use session with a 2-minute timeout. | `BROWSER_USE_API_KEY` |
   | `fresh-captcha` | captcha-templates, `firstConfident` and Clef through `AiGateway` read a [fixture captcha](../../apps/infra/fresh-instance/fixtures/captcha.jpg). | `CLOUDFLARE_AI_TOKEN` |
   | `fresh-throughput` | Three Runs: `SCWRAP_FRESH_ITEMS` items without requests (20,000), `SCWRAP_FRESH_FETCHES` items with one direct request each (2,000), and `SCWRAP_FRESH_PROXIED` items with one Apify Proxy request each (50, when `APIFY_PROXY_PASSWORD` is set). Each must store every item. | Always |

   `SCWRAP_PROXY_GROUPS` chooses the Apify Proxy group, as on any instance. The three credentials become shared `default` [connections](credentials.md#connections) with `scwrap connect --share`, and `fresh-captcha`'s gateway goes into its entry of `SCRAPER_SETTINGS`; none is required.
5. It removes the stage with `infra:instance:destroy`, which fails if anything of the stage is left.

It takes the three required [variables](#variables) from the environment, and it refuses a stage name that does not start with `fresh-`. One run takes 8 to 13 minutes. The [Fresh instance](../../.github/workflows/fresh-instance.yml) workflow runs it on demand and for every `v*` tag, with the variables as secrets of the GitHub environment `fresh-instance`. Set `SCWRAP_FRESH_KEEP=1` to keep the stage for inspection; remove it with `infra:instance:destroy` afterwards. Each run creates the instance's hostname anew; running stages back to back on one hostname can meet resolvers that still cache it as missing, for up to the zone's 30-minute negative TTL. The workflow therefore resolves through Cloudflare's 1.1.1.1, which answered for a recreated hostname within seconds where other resolvers still cached it as missing; elsewhere, point the machine at it too or wait out the TTL.

## Rules for the URL

The instance URL must be an HTTPS origin without credentials, query, fragment or a path. This Stack refuses workers.dev URLs; `@scwrap/instance` serves on the controller's workers.dev URL when it has no `domain`. So are cloud-backed `alchemy dev` and resource adoption.

## Rotating secrets

| Secret | Rotate it with |
| --- | --- |
| `SCRAPER_SETTINGS` | `scwrap secrets set SCRAPER_SETTINGS`, below. |
| A [connection](credentials.md#connections)'s key | `scwrap connect` with the same provider and name. |
| Admin token, `DEPLOY_API_TOKEN` | A new value under its [variable](#variables), then applying the Stack. |
| `TRACES_HEADERS`, `TRACES_TOKEN` | A new value under `SCWRAP_INSTANCE_TRACES_HEADERS` or `SCWRAP_INSTANCE_TRACES_TOKEN`, then applying the Stack, which updates the Secrets Store secret. |

`scwrap secrets set` takes the new value on standard input and the instance and admin token like every [`scwrap` command](../deploy/cli.md#scwrap-secrets-set):

```sh
pnpm scwrap secrets set SCRAPER_SETTINGS < scraper-settings.json
```

The controller sets the secret under its deployment lock: it uploads a new version of the release Worker with the active platform and Releases, the new value and every other secret inherited by name, activates it like a deploy, and records that version as its own. Cloudflare's secrets endpoints take no code update strategy, so the controller does not use them. It refuses while a deployment is pending, and refuses when the active version is not the one it last deployed. It keeps no copy of the value. Store the new value under its variable too, so a [fresh install](#testing-a-fresh-install) of the same stage gets it.

If the controller loses the upload or activation reply, the next connection lookup, rotation or new deploy checks the recorded version or finds it by its upload tag. It finishes activation and saves the version and any connection changes together. If the upload never reached Cloudflare, submit the value again. For an unnamed connection, check `scwrap connections` first so a retry does not create another name.

A rotation lets active Runs finish, as any deploy does ([Runs during a deploy](deployment-service.md#runs-during-a-deploy)): they keep the value they started with, and new Runs get the new one.

Other changes to the release Worker's secrets, such as Cloudflare's own secret command, create a version the controller did not make. Its outside-change guard then refuses the next deployment. Never clear pending state or weaken the guard to accept an unknown version.

## The Container application

The proxy relay's Container application is declared by a small native-API provider in [`instance-container.ts`](../../packages/instance/src/instance-container.ts), because the pinned Alchemy Container provider can only declare a deprecated scheduling policy.

- The provider verifies the application's name, policy and namespace before it accepts an existing application or deletes a recorded one.
- A lost create response is recovered by the stable generated name, without a second create.
- The image, size, network access and entrypoint are chosen by the `ProxyRelay` Durable Object at start, not by the application declaration.
- Applications with the current policy do not support `max_instances`. The application runs one Container per `ProxyRelay` Durable Object, and the Worker names one relay per platform version.

## The docs site

The docs at `https://scwrap.dev` are the project's own site, not part of any instance: an instance, production included, serves no docs. A separate Alchemy Stack, `ScwrapDocs` in [`apps/infra/alchemy.docs.ts`](../../apps/infra/alchemy.docs.ts), uploads the VitePress build in `apps/docs/.vitepress/dist` as the static assets of the Worker `scwrap-docs`, with no script and no workers.dev URL, and attaches `scwrap.dev` to it as its Custom Domain. It has one stage, `production`, in the maintainer's account; CI's deploy job applies it before the production instance with the same Cloudflare credentials, and by hand:

```sh
pnpm infra:docs:plan --stage production
pnpm infra:docs:deploy --stage production
```

Both build the docs first. Every page loads the [Amp feedback widget](https://ampcode.com/docs/feedback-widget) of the `j4k4dev/scwrap` Amp project, allowed on `https://scwrap.dev`; it stays hidden until a page is opened with `?amp`, and only members of the project can send comments. The production instance sets `SCWRAP_INSTANCE_REDIRECT_ORIGIN=https://scwrap.dev`, so a docs link to `https://scwrap.j4k4.dev/<path>` lands on the same page of the site. A copy of the repository that deploys its own instance needs neither this Stack nor a docs build.

## Source

- [alchemy.instance.ts](../../apps/infra/alchemy.instance.ts): the Stack
- [alchemy.docs.ts](../../apps/infra/alchemy.docs.ts): the docs site
- [instance-worker.ts](../../packages/instance/src/instance-worker.ts), [instance-controller.ts](../../packages/instance/src/instance-controller.ts), [instance-container.ts](../../packages/instance/src/instance-container.ts), [instance-secret.ts](../../packages/instance/src/instance-secret.ts): its resources
- [instance-metadata.ts](../../packages/instance/src/instance-metadata.ts): the Worker's nonsecret metadata
