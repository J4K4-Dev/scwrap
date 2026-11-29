---
title: Infrastructure
description: The ScwrapInstance Stack declares an instance's two Workers, Runner Container, buckets, docs and hostname. Each instance has its own credentials.
---

An instance's infrastructure is one Alchemy Stack, `ScwrapInstance`, in [`apps/infra/alchemy.instance.ts`](../../apps/infra/alchemy.instance.ts). Each stage of the Stack is one instance, with its own state, resources and credentials.

Production is stage `production`: Stack `ScwrapInstance/production`, release Worker `scwrap-instance-production` and controller Worker `scwrap-instance-production-controller`, at `https://scwrap.j4k4.dev`. CI deploys it on every push to `main`. Other stages are deployed by hand from an Amp orb.

> [!WARNING]
> Deploying an instance creates or changes Cloudflare resources. Ask the owner first. Approval must name the instance and its hostname. Planning is read-only and needs no approval.

## Commands

```sh
CI=1 pnpm infra:instance:plan --stage production --no-input --detailed
pnpm infra:instance:deploy --stage production --detailed
```

Both require `--stage` and take that instance's credentials from the environment or OpenBao (see [Credentials](#credentials)). Both build the docs site and the platform first.

When you run them by hand:

- Never pass `--yes`.
- Never approve the creation or upgrade of Alchemy's state store as a side effect.
- Never adopt existing resources.

## What the Stack creates

Before it creates or changes anything, the Stack builds the platform and asks the running controller to check it against the installed Releases ([Compatibility check](deployment-service.md#compatibility-check)). A platform that would break one stops plan and apply with the Releases named.

The Stack creates resources in this order.

1. **The R2 buckets.** Both private, with no public domain, and retained when the Stack is destroyed. `Results` holds Release artifacts, runtime archives and the docs, with no lifecycle rule; its name predates the split. `RunResults` holds Run records and items, with one lifecycle rule, `delete-results-after-30-days`, that deletes every object 30 days after it was written.
2. **The release Worker's bootstrap.** The `ReleaseBootstrap` resource calls `bootstrapInstance`, which uploads the release Worker only when it does not exist yet: the platform with no Releases, the initial migration for the `Runner` class and the bootstrap secrets. On an installed instance it changes nothing. The controller binds the release Worker, and Cloudflare refuses a service binding to a Worker that does not exist (error 10143), so this comes first.
3. **The controller Worker.** The `Controller` resource uploads `scwrap-instance-<stage>-controller` with the Cloudflare API, `DEPLOY_API_TOKEN` included, and attaches the instance hostname to it as its Custom Domain. It refuses a hostname that another Worker serves, then waits for the controller to answer `GET /deployments`. workers.dev and preview routes are disabled. Both are retained on teardown.
4. **The release Worker's platform.** The `SharedWorker` resource builds the platform and calls [`installInstance`](deployment-service.md#installing-and-upgrading-the-platform), which uploads it through the controller. It has no route of its own: the controller forwards every request that is not a deployment request to it through a service binding. `installInstance` turns off its workers.dev and preview URLs on every apply.
5. **The docs.** The VitePress build in `apps/docs/.vitepress/dist` is uploaded to the `Results` bucket under `docs/`. A changed build is uploaded again and stale files are deleted.
6. **The AI Gateway.** `scwrap-captcha-<stage>`, authenticated, with logs and no cache, which Clef captcha calls from Node releases go through with the AI token ([Workers AI](../providers/workers-ai.md)).
7. **The Container applications.** Two, each created with `scheduling_policy: "durable_object"`: `Runner` attached to the Worker's `Runner` class, and `ProxyRelay` to its `ProxyRelay` class, the [proxy relay](credentials.md#the-proxy-relay).

The Runner is a Durable Object class of the release Worker. The deployment controller is a Durable Object class of the controller Worker, which release code cannot reach: it shares no isolate with the release Worker, and the release Worker has no binding to it.

### One owner of Worker uploads

Alchemy never uploads the release Worker on its own. Installing, upgrading and repairing all go through `installInstance` and the instance's [deployment service](deployment-service.md), so a platform upgrade keeps the installed Releases. The controller Worker is small and holds no Releases, so the Stack uploads it directly.

The Stack's state holds identifiers and digests. It holds no module bodies, no archive bytes and no secret values. An unchanged platform is a no-op, and deploying a Scraper does not change the platform digest.

### Things that cannot be changed in place

A Worker's name, hostname, zone and bucket cannot be moved to another instance. Use a new stage for a separate instance. A change to the Container application's account, Worker or class replaces it.

## Bindings

The release Worker runs with the `nodejs_compat` compatibility flag and is configured through these bindings.

| Binding | Value |
| --- | --- |
| `RUNNER` | The `Runner` Durable Object class, attached to the Container application. |
| `PROXY_RELAY` | The `ProxyRelay` Durable Object class, attached to its own Container application, the [proxy relay](credentials.md#the-proxy-relay). Only the front desk uses it. |
| `GRANTS` | The owner's [grants table](credentials.md#grants), plain text, from `SCWRAP_INSTANCE_GRANTS`. |
| `RESULTS` | The `RunResults` bucket: Run records, items and the run index. |
| `ARTIFACTS` | The `Results` bucket, read for Node release modules, the Runner's runtime archive and the docs. |
| `INSTANCE_URL` | The instance's public HTTPS origin. |
| `RUN_TOKEN_SHA256` | The SHA-256 digest of the run token ([Tokens](#tokens)). Plain text: the Worker stores no copy of the token. |
| `RUN_TOKENS` | The named run tokens as a JSON array of name, digest and optional Scraper IDs ([Named tokens](#named-tokens)). |
| `INSTANCE_TOKEN` | Secret, production only. A retired bearer from the first install. No route accepts it, and new instances do not get it. |
| `RUNNER_TOKEN` | Secret. Authenticates the Worker and the Runner to each other. |
| `LOADER` | The Worker Loader that runs each [isolated Release](credentials.md#each-release-in-its-own-sandbox) in its own Dynamic Worker. |
| `BROWSER` | The account's [Browser Run](https://developers.cloudflare.com/browser-run/), which `browserRun` launches Chromium through in Worker releases ([Providing a Browser](../browser/providing-a-browser.md#browserrun)). |
| `RELEASE_ENV` | Optional secret. A JSON object of strings, the only `Config` a Worker release reads: each Worker Run gets these keys plus its own `SCWRAP_RUN_ID`, its result ID. Production holds the [Apify Proxy settings](../providers/apify-proxy.md#configuration), which only the [front desk](credentials.md) reads and Worker Runs do not get, the [Workers AI](../providers/workers-ai.md) settings for Clef and `BROWSER_USE_API_KEY`. A value that is not such an object fails every Worker Run. |
| `BROWSER_USE_API_KEY` | Optional secret. The Browser Use key each Run of a Node release that chooses Browser Use gets its own session with. Worker releases read theirs from `RELEASE_ENV`. |
| `RUNNER_ENV` | Optional secret. A JSON object of extra environment strings for the Runner. |
| `TRACES_TOKEN` | Secrets Store secret `scwrap-instance-<stage>-traces-token`, the ingest-only Axiom token. Unlike the secrets above, applying the Stack updates it. |
| `TRACES_URL`, `TRACES_DATASET` | The Axiom OTLP endpoint and the dataset `scwrap-traces-<stage>` ([Tracing](tracing.md)). |

The release Worker also exports an inert `DeploymentController` class. Production created it when the controller still lived there, and only a migration could remove it.

The controller Worker is configured through these bindings.

| Binding | Value |
| --- | --- |
| `DEPLOYMENTS` | The `DeploymentController` Durable Object class. Always addressed as `instance`. |
| `DeploymentArtifacts` | The `Results` bucket, the release Worker's `ARTIFACTS`. |
| `RELEASE` | A service binding to the release Worker, for every request that is not a deployment request. |
| `DEPLOY_ACCOUNT_ID`, `DEPLOY_WORKER_NAME` | The instance's account and the release Worker's name. |
| `DEPLOYER_TOKEN_SHA256` | The SHA-256 digest of the deployer token. |
| `DEPLOYER_TOKENS` | The named deployer tokens, the same shape as `RUN_TOKENS`. |
| `DEPLOY_API_TOKEN` | Secret. The instance's own Cloudflare token with Workers Scripts Write and Secrets Store Edit ([why it cannot be narrower](#a-dedicated-account)). The Stack uploads it with every controller upload, so applying the Stack rotates it. |

Both Workers use compatibility date `2026-11-12`, without compatibility flags.

The release Worker's secrets are installed when it is first created, and later uploads keep them, so applying the Stack does not change them. [Rotate them](#rotating-secrets) with `scwrap secrets set`. The run and deployer tokens are not secrets of either Worker, so applying the Stack rotates them.

## Tokens

Callers and deployers hold different bearer tokens. Each route group checks only its own, and either group can hold several [named tokens](#named-tokens).

| Token | OpenBao field | Accepted on | Held by |
| --- | --- | --- | --- |
| Run token | `SCWRAP_INSTANCE_RUN_TOKEN` | `/scrapers`, `/results`, `/mcp` | `@scwrap/client` callers, MCP clients, raw HTTP |
| Deployer token | `SCWRAP_INSTANCE_DEPLOYER_TOKEN` | `/deployments`, `/platform-deployments` | CI, the `scwrap` CLI and the Stack's installer |

Each token on the other group's routes answers 401, and so does any other bearer. The release Worker checks the run routes and the controller Worker the deployment routes; each compares the SHA-256 digest of the bearer with the digest it binds, so a leaked digest does not authenticate. The Runner token is separate from both.

To rotate the run or deployer token, store a new random value under its variable and apply the Stack. The platform upgrade binds the new digest and the old value stops working.

### Named tokens

Besides the one run token and the one deployer token, which are named `default` and reach everything, an instance can hold any number of named tokens, each optionally limited to some Scrapers. Give each caller or team its own, so a leak is contained to that token and its Scrapers, and every Run names the token that started it.

```sh
SCWRAP_INSTANCE_RUN_TOKENS='{"team-a": {"token": "<random>", "scrapers": ["fff-schedule"]}, "dashboard": {"token": "<random>"}}'
SCWRAP_INSTANCE_DEPLOYER_TOKENS='{"team-a-ci": {"token": "<random>", "scrapers": ["fff-schedule"]}}'
```

A name is lowercase letters, digits and hyphens, and not `default`. A token is at least 32 characters, such as `openssl rand -hex 32`, and no two names share one. The Stack refuses anything else and names only the variable, never a value. It binds only the digests, as `RUN_TOKENS` on the release Worker and `DEPLOYER_TOKENS` on the controller.

| A token limited to some Scrapers | Gets |
| --- | --- |
| Run token | Only those Scrapers in `GET /scrapers` and MCP `list_scrapers`. Every other Scraper's run, runs list, results and items answer 404, as if it were not installed, on HTTP and MCP alike. |
| Deployer token | `GET /deployments` and deployment status. Deploying or removing only those Scrapers; any other command, a platform upgrade and `PUT` or `DELETE /secrets` answer 403. |

A token without `scrapers` reaches every Scraper, and only an unlimited deployer token can upgrade the platform or rotate secrets. Each result record carries `tokenName`, and every request's span carries `scwrap.token.name` ([Tracing](tracing.md)).

To revoke one token, delete its entry and apply the Stack. The others keep working. In production CI, also add each variable to the deploy job's list of OpenBao keys in `.github/workflows/ci.yml` once its document holds it: the job reads only the keys it lists, and fails on a key the document lacks.

## Credentials

Each instance has its own credentials and its own Cloudflare tokens. `pnpm infra:instance:*` runs through [`with-credentials.ts --instance`](../../apps/infra/src/with-credentials.ts), which takes them from one of two sources:

| Source | Chosen when | Reads |
| --- | --- | --- |
| `env` | No OpenBao address is set, or `SCWRAP_CREDENTIAL_SOURCE=env`. | The variables below from the command's own environment: GitHub Actions secrets, `op run`, `doppler run` or any tool that starts a command with secrets in its environment. Needs no OpenBao and no Amp. |
| `openbao` | `SCWRAP_OPENBAO_ADDR` or `PERSONAL_OPENBAO_ADDR` is set, or `SCWRAP_CREDENTIAL_SOURCE=openbao`. | The KV v2 document `<mount>/instances/<stage>` from an OpenBao or Vault server. |

Either way the wrapper checks that every required variable is present and names the missing ones without printing any value, then starts the command with them in its environment. Credentials never reach a file, a log or a shell argument.

### Variables

| Variable | Required | Is | Cloudflare permissions |
| --- | --- | --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | Yes | The account the instance lives in. | |
| `CLOUDFLARE_API_TOKEN` | Yes | The infrastructure token Alchemy uses. | Account Settings Read, Secrets Store Read/Write, Workers Containers Write, Workers R2 Storage Write, Workers Scripts Write, AI Gateway Write |
| `SCWRAP_INSTANCE_URL` | Yes | The instance's HTTPS origin ([Rules for the URL](#rules-for-the-url)). | |
| `SCWRAP_INSTANCE_ZONE_ID` | Yes | The zone of its hostname. | |
| `SCWRAP_INSTANCE_RUN_TOKEN` | Yes | The run token, a random value you generate. Its digest becomes `RUN_TOKEN_SHA256`. | |
| `SCWRAP_INSTANCE_DEPLOYER_TOKEN` | Yes | The deployer token, the `scwrap` CLI's bearer, a random value. Its digest becomes `DEPLOYER_TOKEN_SHA256`. | |
| `SCWRAP_INSTANCE_RUN_TOKENS`, `SCWRAP_INSTANCE_DEPLOYER_TOKENS` | No | [Named tokens](#named-tokens), each optionally limited to some Scrapers. | |
| `SCWRAP_INSTANCE_GRANTS` | No | The [grants table](credentials.md#grants), not secret. Becomes `GRANTS`. | |
| `SCWRAP_INSTANCE_RUNNER_TOKEN` | Yes | The Runner token, a random value. | |
| `SCWRAP_INSTANCE_DEPLOY_TOKEN` | Yes | The Cloudflare deployment token. Becomes the controller Worker's `DEPLOY_API_TOKEN`. | Workers Scripts Write, Secrets Store Edit |
| `SCWRAP_INSTANCE_TRACES_TOKEN` | Yes | The Axiom token with only ingest on `scwrap-traces-<stage>`. Becomes `TRACES_TOKEN`. | |
| `SCWRAP_INSTANCE_RELEASE_ENV` | No | The JSON object that becomes `RELEASE_ENV` on a fresh install. | The AI token inside it: Workers AI Read, AI Gateway Run |
| `SCWRAP_INSTANCE_RUNNER_ENV` | No | The JSON object that becomes `RUNNER_ENV` ([what production puts there](runner.md#environment)). | The AI token inside it: Workers AI Read, AI Gateway Run |
| `BROWSER_USE_API_KEY` | No | The Browser Use key. | |
| `SCWRAP_INSTANCE_TRACES_TOKEN_ID`, `SCWRAP_INSTANCE_AI_TOKEN_ID` | No | Token IDs kept for revoking them. No command reads them. | |

Every name is declared in `.env.schema`. Never put credentials in Amp settings, repository files or shell arguments.

### Reading them from OpenBao

These settings choose the server, the document and the login. None of them reaches the command.

| Setting | Default | Is |
| --- | --- | --- |
| `SCWRAP_OPENBAO_ADDR` | `PERSONAL_OPENBAO_ADDR` | The server's HTTPS address. |
| `SCWRAP_OPENBAO_MOUNT` | `scwrap` | The KV v2 mount that holds `instances/<stage>`. |
| `SCWRAP_OPENBAO_LOGIN` | `amp` | `amp` exchanges a short-lived Amp orb identity token for a role through the `amp` auth method and revokes the session when the command ends. `token` uses an existing token. |
| `SCWRAP_OPENBAO_ROLE` | `personal-manager` | The role of the `amp` login. |
| `SCWRAP_OPENBAO_AUDIENCE` | `urn:openbao:amp:personal:manager` | The audience of the Amp identity token. |
| `SCWRAP_OPENBAO_TOKEN` | | The token of the `token` login. |

The document's fields replace any `SCWRAP_INSTANCE_*` and `BROWSER_USE_API_KEY` values already in the environment. A missing document stops the command. Production's document is `scwrap/instances/production` (KV v2 API path `scwrap/data/instances/production`), read with the `amp` login.

### In CI

The deploy job in [`ci.yml`](../../.github/workflows/ci.yml) reads production's document through the GitHub OIDC role `scwrap-production` and revokes its token before deploying. It runs only in this repository.

A copy of the repository deploys from repository secrets instead. Add every required variable above as a secret of a GitHub environment and replace the two OpenBao steps with an `env` block on the deploy steps:

```yaml
- name: Deploy the instance
  env:
    CI: "1"
    CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
    CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
    SCWRAP_INSTANCE_URL: ${{ secrets.SCWRAP_INSTANCE_URL }}
    SCWRAP_INSTANCE_ZONE_ID: ${{ secrets.SCWRAP_INSTANCE_ZONE_ID }}
    SCWRAP_INSTANCE_RUN_TOKEN: ${{ secrets.SCWRAP_INSTANCE_RUN_TOKEN }}
    SCWRAP_INSTANCE_DEPLOYER_TOKEN: ${{ secrets.SCWRAP_INSTANCE_DEPLOYER_TOKEN }}
    SCWRAP_INSTANCE_RUNNER_TOKEN: ${{ secrets.SCWRAP_INSTANCE_RUNNER_TOKEN }}
    SCWRAP_INSTANCE_DEPLOY_TOKEN: ${{ secrets.SCWRAP_INSTANCE_DEPLOY_TOKEN }}
    SCWRAP_INSTANCE_RUNNER_ENV: ${{ secrets.SCWRAP_INSTANCE_RUNNER_ENV }}
    SCWRAP_INSTANCE_TRACES_TOKEN: ${{ secrets.SCWRAP_INSTANCE_TRACES_TOKEN }}
    BROWSER_USE_API_KEY: ${{ secrets.BROWSER_USE_API_KEY }}
  run: pnpm infra:instance:deploy --stage <stage> --no-input --yes < /dev/null
```

The job's `if:` guard names this repository's `github.repository_id`; put your repository's ID there.

A stage selects state, not credentials. Before you plan, check that the account, zone, stage, hostname and state store are the ones you mean.

## A dedicated account

Put each instance in a Cloudflare account of its own. The controller's `DEPLOY_API_TOKEN` can replace any Worker in its account and bind any Secrets Store secret, and a platform upload chooses the release Worker's bindings, so a holder of the deployer token can reach every other Worker and secret in that account.

Cloudflare cannot narrow this token today:

- Workers Scripts Write and Secrets Store Edit are account-wide permissions ([API token permissions](https://developers.cloudflare.com/fundamentals/api/reference/permissions/)). Edit is required to upload a Worker that binds a Secrets Store secret ([Secrets Store access control](https://developers.cloudflare.com/secrets-store/access-control/)).
- Cloudflare documents an "Individual Workers Editor" token scoped to one Worker ([Roles and permissions](https://developers.cloudflare.com/workers/authorization/)). Tested on 2026-11-28, such a token could still upload to and delete other Workers in the account, create new ones and bind Secrets Store secrets through the Workers Scripts API, so it does not contain the controller.

The Stack checks the account before it plans or deploys. When the account holds Workers or Secrets Store secrets that are not the stage's own or the Alchemy state store's, it stops and lists them. Set `SCWRAP_INSTANCE_SHARED_ACCOUNT=accept` to run in a shared account anyway; it then logs the same list as a warning on every plan and deploy. Production runs in a shared account with that setting.

## Setting up a new instance

The account needs the Workers Paid plan, for Durable Objects and Containers, with R2 enabled. Secrets Store and AI Gateway are available on it; Browser Run is needed only for Worker releases that use `browserRun`. Installing takes about a minute and a half, and the first Run of a Node release adds a Container start.

1. **Choose a dedicated account, a stage and a hostname** in a zone of that account ([A dedicated account](#a-dedicated-account)). The stage becomes the Worker name `scwrap-instance-<stage>`. Do not use `e2e`: stale Stack records exist for it.
2. **Create the account-owned tokens** listed under [Variables](#variables): the infrastructure token and the deployment token in Cloudflare, and in Axiom a dataset `scwrap-traces-<stage>` of kind `otel:traces:v1` with an API token that can only ingest into it. For Node releases that ask Clef, also an AI token with Workers AI Read and AI Gateway Run; its value goes into `RUNNER_ENV` as `CLOUDFLARE_AI_TOKEN`.
3. **Generate a run token, a deployer token and a Runner token.** Production uses random 256-bit values, such as `openssl rand -hex 32`.
4. **Store the credentials** in your secret manager under the [variable names above](#variables), or as an OpenBao document. Add `BROWSER_USE_API_KEY` and a `SCWRAP_INSTANCE_RUNNER_ENV` object if Node releases need them.
5. **Plan, review and deploy** with the commands above. A fresh stage plans every resource as `create`.
6. **Deploy Releases** with the [`scwrap` CLI](../deploy/cli.md): the example from this repository, and your own from your Scraper repository ([Installation](../getting-started/installation.md)). Applying the Stack again upgrades the platform and keeps every installed Release.
7. **Check it** on the real instance: an authenticated catalog read, one Run of a Worker release, one Run of a Node release, and the stored items of both.

Creating tokens, documents or roles needs the owner's approval.

### Testing a fresh install

`pnpm infra:instance:fresh --stage fresh-<name>` runs steps 3 to 7 against a stage that must not exist yet, then tears it down:

1. It generates the run, deployer and Runner tokens and applies the Stack with credentials from the environment.
2. It deploys the earthquakes example as a Worker release, runs it once and reads back its stored items.
3. It replaces it with a Node release of the same Scraper ([`fresh-instance/`](../../apps/infra/src/fresh-instance/node-catalog.ts)), runs that once and reads back its items.
4. It deletes the stage's Workers, Custom Domain, Container application, Secrets Store secrets, buckets, AI Gateway and Alchemy state, and fails if a Worker of the stage is left.

After the Node Run it rotates `RUNNER_TOKEN` with `scwrap secrets set`, checks that the old value no longer opens the Runner's runtime archive and the new one does, and runs the Node release again.

It takes the same variables as the Stack except the three generated tokens and the optional ones, and it refuses a stage name that does not start with `fresh-`. One run takes about three minutes. The [Fresh instance](../../.github/workflows/fresh-instance.yml) workflow runs it on demand and for every `v*` tag, with the variables as secrets of the GitHub environment `fresh-instance`. Set `SCWRAP_FRESH_KEEP=1` to keep the stage for inspection; remove it by hand afterwards.

### Rules for the URL

The instance URL must be an HTTPS origin without credentials, query, fragment or a path. workers.dev URLs are refused. So are cloud-backed `alchemy dev` and resource adoption.

## Rotating secrets

| Secret | Rotate it with |
| --- | --- |
| `RUNNER_TOKEN`, `BROWSER_USE_API_KEY`, `RELEASE_ENV`, `RUNNER_ENV` | `scwrap secrets set <name>`, below. |
| Run token, deployer token, `DEPLOY_API_TOKEN` | A new value under its [variable](#variables), then applying the Stack. |
| `TRACES_TOKEN` | A new value under its variable, then applying the Stack, which updates the Secrets Store secret. |

`scwrap secrets set` takes the new value on standard input and the instance and deployer token like every [`scwrap` command](../deploy/cli.md#scwrap-secrets-set):

```sh
openssl rand -hex 32 | pnpm scwrap secrets set RUNNER_TOKEN
```

The controller sets the secret through Cloudflare under its deployment lock, which creates and activates a new version of the release Worker, and records that version as its own. It refuses while a deployment is pending, and refuses when the active version is not the one it last deployed. It keeps no copy of the value. Store the new value under its variable too, so a [fresh install](#testing-a-fresh-install) of the same stage gets it.

A rotation activates a new version, so a Run in progress is treated as in any deploy ([Known gaps](known-gaps.md#runs-and-results)). Until every Cloudflare location serves the new version, usually within a minute, a Node Run can fail with `Runner returned 401`, because the location that starts it still holds the old Runner token; start it again. The Runner's name includes a digest of the three Runner secrets, so the next Node Run of each Scraper starts a new Container with the new values; the old Container stops two minutes after its last Run.

Other changes to the release Worker's secrets, such as Cloudflare's own secret command, create a version the controller did not make. Its outside-change guard then refuses the next deployment. Never clear pending state or weaken the guard to accept an unknown version.

## The Container application

The pinned Alchemy Container provider can only declare a deprecated scheduling policy. A small native-API provider in [`instance-container.ts`](../../apps/infra/src/instance-container.ts) declares the current one without changing dependencies.

- The provider verifies the application's name, policy and namespace before it accepts an existing application or deletes a recorded one.
- A lost create response is recovered by the stable generated name, without a second create.
- The image, size, network access and entrypoint are chosen by the Runner at start, not by the application declaration.
- Applications with the current policy do not support `max_instances`. The application runs one Container per Runner Durable Object, and the Worker names one Runner per Node Scraper and platform version.

## Source

- [alchemy.instance.ts](../../apps/infra/alchemy.instance.ts): the Stack
- [instance-worker.ts](../../apps/infra/src/instance-worker.ts), [instance-controller.ts](../../apps/infra/src/instance-controller.ts), [instance-docs.ts](../../apps/infra/src/instance-docs.ts), [instance-container.ts](../../apps/infra/src/instance-container.ts), [instance-secret.ts](../../apps/infra/src/instance-secret.ts): its resources
- [instance-metadata.ts](../../apps/infra/src/instance-metadata.ts): the Worker's nonsecret metadata
