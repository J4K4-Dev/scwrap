---
title: Deploying from code
description: createDeployer builds and deploys Releases on the instance from your own program, and @scwrap/deploy/protocol holds the schemas of the deployment API.
---

The [`scwrap` CLI](cli.md) is the usual way to deploy. It is a thin layer over `createDeployer`, which you can call yourself when a deploy is part of a larger program.

`@scwrap/deploy` has three entry points:

| Import | Contains |
| --- | --- |
| `@scwrap/deploy` | `Deployment.worker`. Safe to import anywhere. |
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
| `submit(command)` | Sends one removal or rollback command and returns its status. | `HttpClient` |
| `listBuilds(limit?)` | Reads [`GET /builds`](../instance/deployment-service.md#reading-builds): the token's recent builds as a `BuildList`. What `scwrap builds` uses. | `HttpClient` |
| `readBuildLog(buildId)` | Reads [`GET /builds/<buildId>/log`](../instance/deployment-service.md#reading-builds) as a `BuildLog`. What `scwrap builds log` uses. | `HttpClient` |
| `deployBuild(buildId, { force?, owner? })` | Sends [`POST /builds/<buildId>/deploy`](../instance/deployment-service.md#routes) every 2 seconds, for up to 10 minutes, until the build ended and any deployment is `active`; returns the last `BuildStatus`. What `scwrap builds deploy` uses. | `HttpClient` |
| `readDeployment(deploymentId)` | Reads [`GET /deployments/<deploymentId>`](../instance/deployment-service.md#routes) as a `DeploymentStatus`. What `scwrap deployments get` uses. | `HttpClient` |
| `startRun(id, input)` | Sends [`POST /scrapers/<id>/run`](../instance/http-api.md#post-scrapers-lt-id-gt-run) and returns `{ resultId, status, record }`. What `scwrap run` uses. | `HttpClient` |
| `readResult(resultId)`, `readItems(resultId)` | Read [`GET /results/<resultId>`](../instance/http-api.md#get-results-lt-resultid-gt) like `startRun`, and its items as NDJSON text. | `HttpClient` |
| `streamItems(resultId)` | Stream the NDJSON bytes without collecting the entire result in memory. What `scwrap run` and `scwrap results` use. | `HttpClient` |
| `readHistory()` | Reads [`GET /deployments/history`](../instance/deployment-service.md#routes): the targets of a rollback. What `scwrap deployments history` uses. | `HttpClient` |
| `build(request)` | Sends a `BuildRequest` to the instance's [`POST /builds`](../instance/deployment-service.md#builds) and reads `GET /builds/<buildId>` every 2 seconds, for up to 10 minutes, until the build ended and any deployment is `active`; returns the last `BuildStatus`. What `scwrap check` and `scwrap deploy` use. | `HttpClient` |

`collectSource(module)`, also from `@scwrap/deploy/client`, reads a Release module and the local `.ts` files it imports into `{ entry, files }` for a `BuildRequest` ([What the CLI sends](cli.md#what-the-cli-sends)).

`bundleRelease(module)`, also exported from `@scwrap/deploy/client`, is the bundling step of `prepare` on its own: it bundles the module whose default export is a Release against `scwrap-sdk.mjs` and returns `{ code, inputs }`. The instance's [builds](../instance/deployment-service.md#builds) bundle with it.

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

## Deploying from source

The instance installs only what it built and typechecked itself; it refuses an artifact your machine built ([Builds](../instance/deployment-service.md#builds)). Deploy the source with `build`. `collectSource` reads a Release module and the local files it imports:

```ts
const source = yield* collectSource("./quotes.ts");
const status = yield* deployer.build({ ...source, deploy: true });
```

`build` fails only when the instance cannot be reached or refuses the request; check `status.status`, which is `failed` with the compiler's output in `diagnostics` when the source does not typecheck.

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

The CLI's journal exists to keep these two promises across process restarts. If you deploy from code, persist each command before you send it.

## The protocol

`@scwrap/deploy/protocol` exports the schemas both sides decode with.

| Schema | Describes |
| --- | --- |
| `Artifact` | A built Release: `id`, `revision`, `code`, `digest`, the SDK and Effect versions. |
| `DeploymentCommand` | `artifact`, `deploymentId`, `expectedGeneration`, an optional `force` and an optional `owner`, the user whose prefix the Release goes under. |
| `RemovalCommand` | `remove`, the Scraper ID, plus `deploymentId`, `expectedGeneration` and an optional `force`. |
| `RollbackCommand` | `rollback`, the Scraper ID, an optional `revision`, plus `deploymentId`, `expectedGeneration` and an optional `force` ([scwrap rollback](cli.md#scwrap-rollback)). |
| `ShareCommand` | `share`, the Scraper ID, and `sharing`, `private`, `run` or `edit`, plus `deploymentId` and `expectedGeneration` ([scwrap share](cli.md#scwrap-share)). |
| `UsersCommand`, `ClearAliasesCommand` | `users`, a whole `Users` table, or `clearAliases: true`, plus `deploymentId` and `expectedGeneration`. Sent to `/platform-deployments` ([scwrap users](cli.md#scwrap-users)). |
| `Users`, `UserList`, `TokenLink` | The users table, what `GET /users` answers, and the one-time link `POST /users` and `POST /tokens` answer. |
| `PlatformRollbackCommand` | `rollbackPlatform`, a platform digest or `null` for the previous platform, plus `deploymentId`, `expectedGeneration` and an optional `force`. Sent to `/platform-deployments`. |
| `Incompatibility` | A Release a platform would break: `id`, `revision`, `digest` and the `missing` names. |
| `BuildRequest` | What `POST /builds` takes: `files`, an optional `entry`, `deploy`, `force` and `owner`. |
| `BuildStatus` | What a build answers: `buildId`, `status`, `diagnostics`, and optional `scraper` and `deployment`. |
| `BuildSummary`, `BuildList` | One recent build, and what `GET /builds` answers, `{ builds }`. |
| `BuildLog` | What `GET /builds/<buildId>/log` answers: `buildId`, `status`, `log` and `diagnostics`. |
| `DeploymentStatus` | `deploymentId`, `status` (`pending` or `active`), `generation`, optional `versionId`. |
| `DeploymentState` | What `GET /deployments?include=isolation,runs` answers: `activeRuns`, one `{ scraper, count }` per Scraper with running Runs, `generation`, `releases` with each one's `isolation`, `platformDigest`, `pendingDeploymentId`. |
| `ReleaseIdentity` | `id`, `<owner>/<name>`, `revision`, `digest`, and an optional `isolation` and `sharing`. |
| `DeploymentFailure` | The error every deployer method fails with. |

It also exports `digest`, the SHA-256 function used for artifacts; `sharedImportsOf`, `sharedExportsOf` and `missingSharedImports`, which read the names a built module imports from and exports to `scwrap-sdk.mjs`; and the constants `sdkVersion`, `effectVersion` and `sharedModule`.

Decode uploads with `{ onExcessProperty: "error" }`. Unknown fields are rejected, and so is a Node artifact with code but no digest.

A generation is an opaque 64-character hexadecimal value the instance computes. Clients compare it and never calculate it.

## Safety

`createDeployer` refuses to send the token anywhere it should not go:

- The token is a `Redacted` value, so it does not print in logs or errors.
- The instance must be an HTTPS URL without credentials, query string or fragment.
- Redirects are errors, not followed.
- The token is sent only to `<instance>/deployments`, `<instance>/platform-deployments` for a platform rollback, `<instance>/builds` and `<instance>/secrets/<name>`.

## Source

- [client.ts](../../packages/deploy/src/client.ts): `createDeployer`
- [protocol.ts](../../packages/deploy/src/protocol.ts): the schemas
- [Deployment service](../instance/deployment-service.md): the other side of this API
