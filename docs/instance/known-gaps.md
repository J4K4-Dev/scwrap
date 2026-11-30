---
title: Known gaps
description: What an instance does not do yet, and what each gap means for the people who use it.
---

An instance is young. This page lists what it does not do yet, so nobody finds out by surprise. It is the one place for caveats: other pages link here instead of repeating them.

## Security

| Gap | What it means |
| --- | --- |
| The controller's `DEPLOY_API_TOKEN` has Workers Scripts Write and Secrets Store Edit for the whole account, and Cloudflare's per-Worker token scope does not limit the Workers Scripts API ([A dedicated account](infrastructure.md#a-dedicated-account)). | A holder of an unlimited deployer token can reach every Worker and Secrets Store secret in the account through a platform upload. Run each instance in a dedicated account, give unlimited deployer tokens only to CI and the owner, and other deployers a [named token](infrastructure.md#named-tokens) limited to their Scrapers. |
| Every Release in its own sandbox gets the same `CONFIG`: `RELEASE_ENV` without the Apify Proxy settings, `BROWSER_USE_API_KEY` and `CLOUDFLARE_AI_TOKEN` ([Each Release in its own sandbox](credentials.md#each-release-in-its-own-sandbox)). | A key put in `RELEASE_ENV` for one Scraper can be read by every Release on the instance. Keep vendor keys behind the front desk, and put only settings every Release may read in `RELEASE_ENV`. |
| Worker releases an instance installed before it ran sandboxes still share the release Worker's isolate, its `BROWSER` binding and its secrets, `BROWSER_USE_API_KEY` and `RELEASE_ENV`. Such a Run gets `RELEASE_ENV` as its `Config`, without the Apify Proxy settings the [front desk](credentials.md) keeps. `GET /deployments?include=isolation` and `scwrap deployments` mark these Releases `"isolation": "shared"` ([Each Release in its own sandbox](credentials.md#each-release-in-its-own-sandbox)). | Their code can read every secret and every Scraper's results, so a deployer token limited to some Scrapers does not limit what such a Release's code reads. A Worker release installed before sandboxes moves into its own when it is deployed again; `scwrap deploy --changed` does that for its catalog. |

## Capabilities

| Gap | What it means |
| --- | --- |
| A Worker release's proxied requests go through one shared proxy relay Container, `basic` size, up to 64 at a time, over a new connection per request ([Credentials](credentials.md#the-proxy-relay)). | A cold relay start adds seconds to a Run's first proxied request, request bodies are buffered whole, and many Scrapers proxying at once share one Container. Workers RPC cannot carry an abort signal, so interrupting a Run does not cancel its proxied request in flight; the relay finishes it and the answer is dropped. |
| The trace exporter sends OTLP/HTTP JSON with a bearer token and fixed headers ([Choosing a backend](tracing.md#choosing-a-backend)). | A backend that wants protobuf, gRPC, or a credential in a header other than `authorization: Bearer`, such as Honeycomb's `x-honeycomb-team` or Grafana Cloud's basic auth, needs that credential in `SCWRAP_INSTANCE_TRACES_HEADERS`, which the Stack keeps as a plain-text binding, or an OTLP collector in front of it. |
| A Release in its own sandbox exports no spans of its own; the Run owner's spans cover its Run ([Each Release in its own sandbox](credentials.md#each-release-in-its-own-sandbox)). | A trace shows when the sandbox started and how the Run ended, not the Scraper's own steps inside it. |
| Each Run of a Release in its own sandbox loads a fresh Dynamic Worker, reading the Release and `scwrap-sdk.mjs` from the bucket. | Every Run pays a cold load before it scrapes; state at module level does not carry over between Runs. |
| Loading a Release's sandbox reads its artifacts from the bucket once, without a retry, and the caller's 503 `release_unavailable` body does not say why it failed. | An R2 read error or a failed sandbox load answers 503 `release_unavailable` for that request; nothing ran, so retry it. The reason is only on the `Runtime.release` span and in the Worker's logs ([Finding why a Release was unavailable](tracing.md#finding-why-a-release-was-unavailable)). |
| `scwrap-sdk.mjs` shares only `@scwrap/domain`, `effect`, `effect/http`, `effect/http-api`, `effect/encoding`, seven `effect/ai` names and `OtlpSerialization` and `OtlpTracer` from `effect/observability` ([How Releases are built](../deploy/how-releases-are-built.md#unsupported-effect-imports-fail-the-build)). | A Worker release that imports another Effect subpath, such as `effect/rpc` or `effect/persistence`, or another `effect/ai` or `effect/observability` name, cannot run on an instance. |
| An MCP session on protocol `2025-11-25` is not stored on the instance: its `Mcp-Session-Id` carries the client's `initialize` parameters ([MCP server](mcp.md#how-it-is-built)). | `GET /mcp` and `DELETE /mcp` answer 405, so the server sends no notifications outside a request's own answer and a session cannot be ended; a session ID never expires, and every request still needs a valid run token. |
| `browserUse` logs a Browser Use session it cannot verify as stopped instead of failing the Run. | A leaked session keeps running, and costing, until its Browser Use timeout: 10 minutes for `browserUse`, 1 to 240 minutes for `browserUseWith` ([browserUse](../browser/providing-a-browser.md#browseruse)). |

## Runs and results

| Gap | What it means |
| --- | --- |
| A Run lasts at most 14 minutes, because its Run owner runs it from a Durable Object alarm, which Cloudflare stops after 15 minutes ([Run duration](http-api.md#run-duration)). | Split longer work into several Runs with narrower inputs. A Release that does not stop within 30 seconds of its limit, such as one stuck in synchronous code or in a finalizer, is ended by its Run owner with `RunTimeout` without its scope closing: a Browser Use session it holds runs on until its Browser Use timeout. |
| Letting Runs finish through a deploy is best effort on Cloudflare's side, which can reset a Run owner early, for example during a Workers runtime update. | Such a Run ends `failed`, saying a deploy cut it when the generation changed and that its owner stopped otherwise, and the items of its last unstored chunk are lost. Retry it. |
| A Release in its own sandbox that keeps running 30 seconds after a [forced deploy](deployment-service.md#forcing-a-deploy) asked it to stop, such as one stuck in synchronous code, is cut off from the Run owner's side, where its finalizers do not run. | Its items are stored, but its browser is not closed: a Browser Use session keeps running, and costing, until its Browser Use timeout. |
| A Release in its own sandbox that awaits a promise that never settles, with no timer or I/O pending, is cancelled by the Workers runtime after a few seconds. | The Run ends `failed` with `ReadableStream received over RPC disconnected prematurely`, and the item it was about to send is lost. Give such a wait a timeout. |
| A finished Run is not pushed to anyone. | Callers poll the result record; MCP `run_scraper` waits at most 20 seconds. |
| Results expire when the instance's retention runs out, `SCWRAP_INSTANCE_RESULT_RETENTION_DAYS` days after they were written (30 by default, at most 3650). The instance keeps no archive. | [Export results](http-api.md#exporting-results) before then. Changing the setting changes the lifecycle rule for objects already stored too. |
| Items are stored in chunks of up to 100 items, 4 MiB or 5 seconds, each chunk costing two R2 writes, one of them to the same `metadata` key. | A running record's `count` trails the Run, and a Run owner that dies mid-Run loses its last unstored chunk. Storage shares the Run's subrequest budget, 10,000 by default, with the Scraper's own requests: about 500,000 items in full chunks, or about 10,000 for a Worker release that fetches once per item (not tested). |

## Deploys and operations

| Gap | What it means |
| --- | --- |
| `@scwrap/deploy` still exports `Deployment.node` and `Deployment.runner`, and its protocol still allows an artifact's `nodeCode` and `nodeDigest` and a Release identity's `nodeDigest`. All are marked `@deprecated` in 0.4.0 and go in 0.5.0. | An instance runs only Worker releases. `POST /deployments` refuses an artifact with `nodeCode` or `nodeDigest` with 400, `Node releases are retired; deploy the Scraper as a Worker release`, and a rollback never picks a recorded identity with a `nodeDigest`. Declare every Release with `Deployment.worker` ([Releases](../deploy/releases.md)). |
| A Node release still installed on an instance has no `stream` in its Worker module, which is all the instance runs of it. | Each of its Runs fails. Deploy its Scraper as a Worker release under the same ID, or remove it with [`scwrap remove`](../deploy/cli.md#scwrap-remove). |
| A rollback lasts until the next deploy of the same Release or platform, and CI deploys `main` on every push ([Rolling back](deployment-service.md#rolling-back)). | After `scwrap rollback` or `scwrap platform rollback`, revert or fix the change on `main` too, or the next push installs it again. |
| Rollback history starts with the controller that records it, keeps the last 20 replaced identities per Scraper and platforms, and a platform rollback restores that platform's plain-text bindings. | An identity replaced before then, or more than 20 deploys ago, cannot be rolled back to. A run token rotated or revoked after the restored platform was installed works again until the Stack is applied. |
| The controller adds Durable Object classes but never removes or renames one, and a Worker cannot roll back across a class it added ([Durable Object classes](deployment-service.md#durable-object-classes)). | Retiring a class needs a separately approved Cloudflare migration. A platform rollback to a version from before a class change answers 409. |
| The compatibility check covers named imports from `scwrap-sdk.mjs` only. | A Release that reads a missing name through a namespace import, or relies on a name whose behaviour changed, still deploys and fails at run time. |
| CI upgrades the platform before it deploys Releases. | A platform that drops a name an installed Release imports stops at the compatibility check with that Release named. Deploy the rebuilt Release first, or deprecate the name for one version ([The shared module is a versioned contract](../deploy/how-releases-are-built.md#the-shared-module-is-a-versioned-contract)). |

## What comes next

The order these are meant to close in is in the [vision](../project/vision.md#next), starting with secrets scoped per Release. What an instance will not do, such as scheduling Runs, is listed under the vision's [non-goals](../project/vision.md#non-goals).
