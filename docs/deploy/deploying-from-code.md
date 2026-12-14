---
title: Deploying from code
description: Install prebuilt Collections with createDeployer and use the schemas in @scwrap/deploy/protocol.
---

Use the [CLI](cli.md#collections-and-bundles) to build Collections locally. Your program can install the resulting package with an admin token. The instance does not compile source or accept individual artifacts at `POST /deployments`.

Relevant entry points:

| Import | Contains |
| --- | --- |
| `@scwrap/deploy` | `Collection`, `Folder` and `Deployment.worker`. |
| `@scwrap/deploy/client` | `createDeployer` and the bundler. Node only. |
| `@scwrap/deploy/protocol` | The schemas of the deployment API. Depends only on `effect`. |

## createDeployer

```ts
import { createDeployer } from "@scwrap/deploy/client";
import { Redacted } from "effect";

const deployer = createDeployer({
  instance: "https://scwrap.example.com",
  token: Redacted.make(token),
});
```

| Method | Does | Needs |
| --- | --- | --- |
| `prepare(release)` | Builds the artifact and returns `{ artifact, inputs, deprecated }`, where `deprecated` lists the [deprecated](how-releases-are-built.md#the-shared-module-is-a-versioned-contract) `scwrap-sdk.mjs` names it imports. Uploads nothing. | Nothing |
| `readDeployments()` | Reads the instance's generation and installed Releases. | `HttpClient` |
| `install(request)` | Sends a package, registered source commit or installation rollback to `POST /installations`. | `HttpClient` |
| `submit(command)` | Sends one removal or rollback command and returns its status. | `HttpClient` |
| `readDeployment(deploymentId)` | Reads [`GET /deployments/<deploymentId>`](../instance/deployment-service.md#routes) as a `DeploymentStatus`. What `scwrap deployments get` uses. | `HttpClient` |
| `startRun(id, input)` | Sends [`POST /scrapers/<id>/run`](../instance/http-api.md#post-scrapers-lt-id-gt-run) and returns `{ resultId, status, record }`. What `scwrap run` uses. | `HttpClient` |
| `readResult(resultId)`, `readItems(resultId)` | Read [`GET /results/<resultId>`](../instance/http-api.md#get-results-lt-resultid-gt) like `startRun`, and its items as NDJSON text. | `HttpClient` |
| `streamItems(resultId)` | Stream the NDJSON bytes without collecting the entire result in memory. What `scwrap run` and `scwrap results` use. | `HttpClient` |
| `readHistory()` | Reads [`GET /deployments/history`](../instance/deployment-service.md#routes): the targets of a rollback. What `scwrap deployments history` uses. | `HttpClient` |

`bundleRelease(module)`, also exported from `@scwrap/deploy/client`, is the bundling step of `prepare` on its own: it bundles the module whose default export is a Release against `scwrap-sdk.mjs` and returns `{ code, inputs }`.

**Example** (Building a Release without deploying it)

```ts
import { createDeployer } from "@scwrap/deploy/client";
import { Console, Effect, Redacted } from "effect";

import QuotesRelease from "./quotes.ts";

const deployer = createDeployer({
  instance: "https://scwrap.example.com",
  token: Redacted.make("unused"),
});

const program = Effect.gen(function* inspect() {
  const { artifact, inputs } = yield* deployer.prepare(QuotesRelease);

  yield* Console.log(artifact.id, artifact.digest, artifact.code.length);
  yield* Console.log(inputs);
});
```

`inputs` lists every file that went into the bundle. It is the quickest way to see why a Release grew, or which dependency pulled in something unexpected.

## Install a package

After `scwrap build --out bundle.scwrap`, decode the parsed JSON as `BundlePackage`. Inside an `Effect.gen` program with an `HttpClient`, use a unique `deploymentId` and the intended installation name:

```ts
const { generation } = yield* deployer.readDeployments();
const status = yield* deployer.install({
  deploymentId,
  expectedGeneration: generation,
  installation: "my-source",
  package: bundle,
});
```

The package replaces the entire installation. For a [published package](cli.md#in-ci), use `commit` with the full lowercase commit SHA instead of `package` and name the registered source as `installation`. To restore the previous package use `rollbackInstallation: true` instead. If `status.status` is `pending`, follow `readDeployment(status.deploymentId)` until activation.

## You own the command

A removal or rollback command has three parts, and an optional fourth.

| Field | Meaning |
| --- | --- |
| `remove`, `rollback` or `rollbackPlatform` | What to remove or roll back. |
| `deploymentId` | An ID you generate for this deployment. |
| `expectedGeneration` | The generation the instance must be at, from `readDeployments()`. `null` for an instance with nothing installed. |
| `force` | Optional, `true` only. Stop the instance's active Runs before activating instead of letting them finish ([Forcing a deploy](../instance/deployment-service.md#forcing-a-deploy)). |

The deployer invents neither the ID nor the generation, and it never retries. That is on purpose: only the caller knows whether a second attempt is the same deployment or a new one.

Two rules follow:

- **Repeat the same command when the outcome is unknown.** The instance recognises the ID and answers with the saved result. A new ID would be a second deployment.
- **`pending` is not `active`.** Send the same command again until the status is `active`.

Persist each command before you send it so you can recover after a restart.

## The protocol

`@scwrap/deploy/protocol` exports the schemas both sides decode with.

| Schema | Describes |
| --- | --- |
| `Artifact` | A built Release: `id`, `revision`, `code`, `digest`, the SDK and Effect versions. |
| `BundlePackage`, `InstallationRequest` | The complete Collection package and the request that installs or rolls it back. |
| `RemovalCommand` | `remove`, the Scraper ID, plus `deploymentId`, `expectedGeneration` and an optional `force`. |
| `RollbackCommand` | `rollback`, the Scraper ID, an optional `revision`, plus `deploymentId`, `expectedGeneration` and an optional `force` ([scwrap rollback](cli.md#scwrap-rollback)). |
| `UsersCommand` | `users`, a whole `Users` table, plus `deploymentId` and `expectedGeneration`. Sent to `/platform-deployments` ([scwrap users](cli.md#scwrap-users)). |
| `Users`, `UserList`, `TokenLink` | The users table, what `GET /users` answers, and the one-time link `POST /users` and `POST /tokens` answer. |
| `PlatformRollbackCommand` | `rollbackPlatform`, a platform digest or `null` for the previous platform, plus `deploymentId`, `expectedGeneration` and an optional `force`. Sent to `/platform-deployments`. |
| `Incompatibility` | A Release a platform would break: `id`, `revision`, `digest` and the `missing` names. |
| `DeploymentStatus` | `deploymentId`, `status` (`pending` or `active`), `generation`, optional `versionId`. |
| `DeploymentState` | What `GET /deployments?include=isolation,runs` answers: `activeRuns`, one `{ scraper, count }` per Scraper with running Runs, `generation`, `releases` with each one's `isolation`, `platformDigest`, `pendingDeploymentId`. |
| `ReleaseIdentity` | `id` (installed path or standalone name), `revision`, `digest`, and an optional `isolation`. |
| `DeploymentFailure` | The error every deployer method fails with. |

It also exports `digest`, the SHA-256 function used for artifacts; `sharedImportsOf`, `sharedExportsOf` and `missingSharedImports`, which read the names a built module imports from and exports to `scwrap-sdk.mjs`; and the constants `sdkVersion`, `effectVersion` and `sharedModule`.

Decode uploads with `{ onExcessProperty: "error" }`. Unknown fields are rejected, and so is a Node artifact with code but no digest.

A generation is an opaque 64-character hexadecimal value the instance computes. Clients compare it and never calculate it.

## Safety

`createDeployer` refuses to send the token anywhere it should not go:

- The token is a `Redacted` value, so it does not print in logs or errors.
- The instance must be an HTTPS URL without credentials, query string or fragment.
- Redirects are errors, not followed.

## Source

- [client.ts](../../packages/deploy/src/client.ts): `createDeployer`
- [protocol.ts](../../packages/deploy/src/protocol.ts): the schemas
- [Deployment service](../instance/deployment-service.md): the other side of this API
