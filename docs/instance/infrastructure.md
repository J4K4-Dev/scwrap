---
title: Infrastructure
description: The ScwrapInstance Stack declares an instance's two Workers, Runner Container, buckets, hostname and Access rules. Each instance has its own credentials.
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

Both require `--stage` and load that instance's credentials (see [Credentials](#credentials)). Both build the docs site and the platform first.

When you run them by hand:

- Never pass `--yes`.
- Never approve the creation or upgrade of Alchemy's state store as a side effect.
- Never adopt existing resources.

## What the Stack creates

The Stack creates resources in this order.

1. **The R2 buckets.** Both private, with no public domain, and retained when the Stack is destroyed. `Results` holds Release artifacts, runtime archives and the docs, with no lifecycle rule; its name predates the split. `RunResults` holds Run records and items, with one lifecycle rule, `delete-results-after-30-days`, that deletes every object 30 days after it was written.
2. **The controller Worker.** The `Controller` resource uploads `scwrap-instance-<stage>-controller` with the Cloudflare API, `DEPLOY_API_TOKEN` included, and attaches the instance hostname to it as its Custom Domain. It refuses a hostname that another Worker serves, then waits for the controller to answer `GET /deployments`. workers.dev and preview routes are disabled. Both are retained on teardown.
3. **The release Worker.** The `SharedWorker` resource builds the platform and calls [`installInstance`](deployment-service.md#installing-and-upgrading-the-platform), which uploads it through the controller. It has no route of its own: the controller forwards every request that is not a deployment request to it through a service binding. `installInstance` turns off its workers.dev and preview URLs on every apply.
4. **The docs.** The VitePress build in `apps/docs/.vitepress/dist` is uploaded to the `Results` bucket under `docs/`. A changed build is uploaded again and stale files are deleted.
5. **Access.** One Cloudflare Access application for the hostname admits `SCWRAP_OPERATOR_EMAIL` and every `@heimspiel.de` address. Bypass applications for `/scrapers`, `/results`, `/mcp`, `/deployments`, `/platform-deployments` and `/internal` leave those paths to their bearer tokens.
6. **The AI Gateway.** `scwrap-captcha-<stage>`, authenticated, with logs and no cache, which Clef captcha calls from Node releases go through with the AI token ([Workers AI](../providers/workers-ai.md)).
7. **The Container application.** Created with `scheduling_policy: "durable_object"` and attached to the Worker's `Runner` class.

The Runner is a Durable Object class of the release Worker. The deployment controller is a Durable Object class of the controller Worker, which release code cannot reach: it shares no isolate with the release Worker, and the release Worker has no binding to it.

### One owner of Worker uploads

Alchemy never uploads the release Worker on its own. Installing, upgrading and repairing all go through `installInstance` and the instance's [deployment service](deployment-service.md), so a platform upgrade keeps the installed Releases. The controller Worker is small and holds no Releases, so the Stack uploads it directly.

The Stack's state holds identifiers and digests. It holds no module bodies, no archive bytes and no secret values. An unchanged platform is a no-op, and deploying a Scraper does not change the platform digest.

### Things that cannot be changed in place

A Worker's name, hostname, zone and bucket cannot be moved to another instance. Use a new stage for a separate instance. A change to the Container application's account, Worker or class replaces it.

## Bindings

The release Worker is configured through these bindings.

| Binding | Value |
| --- | --- |
| `RUNNER` | The `Runner` Durable Object class, attached to the Container application. |
| `RESULTS` | The `RunResults` bucket: Run records, items and the run index. |
| `ARTIFACTS` | The `Results` bucket, read for Node release modules, the Runner's runtime archive and the docs. |
| `INSTANCE_URL` | The instance's public HTTPS origin. |
| `RUN_TOKEN_SHA256` | The SHA-256 digest of the run token ([Tokens](#tokens)). Plain text: the Worker stores no copy of the token. |
| `INSTANCE_TOKEN` | Secret, production only. A retired bearer from the first install. No route accepts it, and new instances do not get it. |
| `RUNNER_TOKEN` | Secret. Authenticates the Worker and the Runner to each other. |
| `BROWSER_USE_API_KEY` | Optional secret. Gives each Run of a Node release that chooses Browser Use its own session. |
| `RUNNER_ENV` | Optional secret. A JSON object of extra environment strings for the Runner. |
| `TRACES_TOKEN` | Secrets Store secret `scwrap-instance-<stage>-traces-token`, the ingest-only Axiom token. Unlike the secrets above, applying the Stack updates it. |
| `BROWSER_RUN_TOKEN` | Secrets Store secret `scwrap-instance-<stage>-browser-run-token`, a Cloudflare token with only Browser Run Write. Applying the Stack updates it. |
| `BROWSER_RUN_ACCOUNT_ID` | The account whose Browser Run serves Node releases that choose it. |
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
| `DEPLOY_API_TOKEN` | Secret. The instance's own Cloudflare token with Workers Scripts Write and Secrets Store Edit. The Stack uploads it with every controller upload, so applying the Stack rotates it. |

Both Workers use compatibility date `2026-11-12`, without compatibility flags.

The release Worker's secrets are installed once, when it is first created. Later uploads keep them. Applying the Stack again is therefore not a way to rotate them. See [known gaps](known-gaps.md). The run and deployer tokens are not secrets of either Worker, so applying the Stack does rotate them.

## Tokens

Callers and deployers hold different bearer tokens. Each route group checks only its own.

| Token | OpenBao field | Accepted on | Held by |
| --- | --- | --- | --- |
| Run token | `SCWRAP_INSTANCE_RUN_TOKEN` | `/scrapers`, `/results`, `/mcp` | `@scwrap/client` callers, MCP clients, raw HTTP |
| Deployer token | `SCWRAP_INSTANCE_DEPLOYER_TOKEN` | `/deployments`, `/platform-deployments` | CI, the `scwrap` CLI and the Stack's installer |

Each token on the other group's routes answers 401, and so does any other bearer. The release Worker checks the run routes and the controller Worker the deployment routes; each compares the SHA-256 digest of the bearer with the digest it binds, so a leaked digest does not authenticate. The Runner token is separate from both.

To rotate the run or deployer token, write a new random value into the instance's OpenBao document and apply the Stack. The platform upgrade binds the new digest and the old value stops working.

## Credentials

Each instance has its own document in personal OpenBao and its own Cloudflare tokens. Only the vendor accounts for Browser Use and Apify Proxy are shared between instances.

Production's document is `scwrap/instances/production` (KV v2 API path `scwrap/data/instances/production`).

| Field | Is |
| --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | The account the instance lives in. |
| `CLOUDFLARE_API_TOKEN` | The infrastructure token Alchemy uses. |
| `SCWRAP_INSTANCE_URL` | The instance's HTTPS origin. |
| `SCWRAP_INSTANCE_ZONE_ID` | The zone of its hostname. |
| `SCWRAP_INSTANCE_RUN_TOKEN` | The run token. Its digest becomes `RUN_TOKEN_SHA256`. |
| `SCWRAP_INSTANCE_DEPLOYER_TOKEN` | The deployer token, the `scwrap` CLI's bearer. Its digest becomes `DEPLOYER_TOKEN_SHA256`. |
| `SCWRAP_INSTANCE_RUNNER_TOKEN` | The Runner token. |
| `SCWRAP_INSTANCE_DEPLOY_TOKEN` | The Cloudflare deployment token. Becomes the controller Worker's `DEPLOY_API_TOKEN`. |
| `SCWRAP_INSTANCE_RUNNER_ENV` | Optional. The JSON object that becomes `RUNNER_ENV` ([what production puts there](runner.md)). |
| `SCWRAP_INSTANCE_TRACES_TOKEN` | The ingest-only Axiom token for `scwrap-traces-<stage>`. Becomes `TRACES_TOKEN`. |
| `SCWRAP_INSTANCE_TRACES_TOKEN_ID` | Its Axiom token ID, for revoking it. |
| `SCWRAP_INSTANCE_BROWSER_RUN_TOKEN` | The Cloudflare token with only Browser Run Write. Becomes `BROWSER_RUN_TOKEN`. |
| `SCWRAP_INSTANCE_BROWSER_RUN_TOKEN_ID` | Its Cloudflare token ID, for revoking it. |
| `SCWRAP_INSTANCE_AI_TOKEN_ID` | The ID of the AI token inside `RUNNER_ENV`, for revoking it. |
| `BROWSER_USE_API_KEY` | Optional. The Browser Use key. |
| `SCWRAP_OPERATOR_EMAIL` | The owner, who may read the docs through Access alongside `@heimspiel.de` addresses. |

Every name is declared in `.env.schema`.

Store credentials only in that document. Never put them in Amp settings, repository files or shell arguments.

### How commands get them

In an Amp orb, `pnpm infra:instance:*` runs through [`with-openbao.ts --instance`](../../apps/infra/src/with-openbao.ts):

1. It exchanges a short-lived Amp identity token for the OpenBao role `personal-manager`.
2. It reads the document `scwrap/instances/<stage>`.
3. It starts the command with the document's fields in its environment, and revokes its OpenBao session when the command ends.

The document's fields replace any `SCWRAP_INSTANCE_*` and `BROWSER_USE_API_KEY` values already in the environment. Nothing else is loaded. A missing document stops the command, and a document without the required fields fails to decode.

In CI, the deploy job reads the same document through the GitHub OIDC role `scwrap-production` and revokes its token before deploying.

A stage selects state, not credentials. Before you plan, check that the account, zone, stage, hostname and state store are the ones you mean.

## Setting up a new instance

1. **Choose a stage and a hostname** in a zone you control. The stage becomes the Worker name `scwrap-instance-<stage>`. Do not use `e2e`: stale Stack records exist for it.
2. **Create the account-owned Cloudflare tokens.**
   - Infrastructure token: Account Settings Read, Secrets Store Read/Write, Workers Containers Write, Workers R2 Storage Write, Workers Scripts Write, Access: Apps and Policies Write (account and zone), and AI Gateway Write.
   - Deployment token: Workers Scripts Write and Secrets Store Edit (Cloudflare requires Edit to upload a Worker that binds a Secrets Store secret).
   - In Axiom, a dataset `scwrap-traces-<stage>` of kind `otel:traces:v1` and an API token with only ingest on that dataset.
   - Browser Run token: only Browser Run Write, for Node releases that choose Browser Run.
   - For Node releases that ask Clef, an AI token with Workers AI Read and AI Gateway Run; its value goes into `RUNNER_ENV` as `CLOUDFLARE_AI_TOKEN`.
3. **Generate a run token, a deployer token and a Runner token.** Production uses random 256-bit values.
4. **Write the instance's OpenBao document** with the fields above. Add `BROWSER_USE_API_KEY` and a `SCWRAP_INSTANCE_RUNNER_ENV` object if Node releases need them.
5. **Plan, review, get approval and deploy** with the commands above.
6. **Deploy Releases** with the [`scwrap` CLI](../deploy/cli.md): the example from this repository, and your own from your Scraper repository ([Installation](../getting-started/installation.md)). Applying the Stack again upgrades the platform and keeps every installed Release.
7. **Check it** on the real instance: an authenticated catalog read, one Run of a Worker release, one Run of a Node release, and the stored items of both.

Creating tokens, documents or roles needs the owner's approval.

### Rules for the URL

The instance URL must be an HTTPS origin without credentials, query, fragment or a path. workers.dev URLs are refused. So are cloud-backed `alchemy dev` and resource adoption.

## Changing a secret on a running instance

Adding or changing a secret binding after installation is an explicit, owner-approved change. Platform uploads keep existing secrets and do not rotate them.

Cloudflare's own secret update creates and activates a Worker version outside the deployment controller. The controller's outside-change guard then stops the next platform activation. Recover only after verifying that the uploaded version's tag matches the pending deployment's fingerprint: activate that verified version, reconcile the same deployment ID, then apply the Stack again.

Never clear pending state or weaken the guard to accept an unknown version.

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
