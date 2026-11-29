---
title: Known gaps
description: What an instance does not do yet, and what each gap means for the people who use it.
---

An instance is young. This page lists what it does not do yet, so nobody finds out by surprise. It is the one place for caveats: other pages link here instead of repeating them.

## Security

| Gap | What it means |
| --- | --- |
| The controller's `DEPLOY_API_TOKEN` has Workers Scripts Write and Secrets Store Edit for the whole account, and Cloudflare's per-Worker token scope does not limit the Workers Scripts API ([A dedicated account](infrastructure.md#a-dedicated-account)). | A holder of an unlimited deployer token can reach every Worker and Secrets Store secret in the account through a platform upload. Run each instance in a dedicated account, give unlimited deployer tokens only to CI and the owner, and other deployers a [named token](infrastructure.md#named-tokens) limited to their Scrapers. |
| Worker releases deployed with the 0.2 deploy protocol or installed before the instance ran sandboxes, and every Node release, still share the release Worker's isolate, its `BROWSER` binding and its secrets: `RUNNER_TOKEN`, `BROWSER_USE_API_KEY`, `RELEASE_ENV` and `RUNNER_ENV`. Such a Worker Run gets `RELEASE_ENV` as its `Config`, without the Apify Proxy settings the [front desk](credentials.md) keeps, and every Node container gets all of `RUNNER_ENV`. `GET /deployments?include=isolation` and `scwrap deployments` mark these Releases `"isolation": "shared"` ([Each Release in its own sandbox](credentials.md#each-release-in-its-own-sandbox)). | Their code can read every secret and every Scraper's results. A deployer can still choose the shared isolate by deploying with a 0.2 CLI, so a deployer token limited to some Scrapers does not yet limit what their code reads. An installed Release moves into its own sandbox only when it is deployed again with a 0.3.0 CLI; `scwrap deploy --changed` does that for its catalog. The 0.2 protocol is deprecated and is refused once every production Release is on 0.3.0. Deploy only code you trust until then. |

## Capabilities

| Gap | What it means |
| --- | --- |
| A Worker release's proxied requests go through one shared proxy relay Container, `basic` size, up to 64 at a time, over a new connection per request ([Credentials](credentials.md#the-proxy-relay)). | A cold relay start adds seconds to a Run's first proxied request, request bodies are buffered whole, and many Scrapers proxying at once share one Container. Workers RPC cannot carry an abort signal, so interrupting a Run does not cancel its proxied request in flight; the relay finishes it and the answer is dropped. |
| A Release in its own sandbox exports no spans of its own; the Run owner's spans cover its Run ([Each Release in its own sandbox](credentials.md#each-release-in-its-own-sandbox)). | A trace shows when the sandbox started and how the Run ended, not the Scraper's own steps inside it. |
| Each Run of a Release in its own sandbox loads a fresh Dynamic Worker, reading the Release and `scwrap-sdk.mjs` from the bucket. | Every Run pays a cold load before it scrapes; state at module level does not carry over between Runs. |
| `scwrap-sdk.mjs` shares only `@scwrap/domain`, `effect`, `effect/http`, `effect/http-api`, `effect/encoding`, seven `effect/ai` names and `OtlpSerialization` and `OtlpTracer` from `effect/observability` ([How Releases are built](../deploy/how-releases-are-built.md#unsupported-effect-imports-fail-the-build)). | A Worker release that imports another Effect subpath, such as `effect/rpc` or `effect/persistence`, or another `effect/ai` or `effect/observability` name, cannot run on an instance. |
| `browserUse` logs a Browser Use session it cannot verify as stopped instead of failing the Run. | A leaked session keeps running, and costing, until its Browser Use timeout: 10 minutes for `browserUse`. |
| The Runner's Browser Use sessions have fixed settings, French egress and a five-minute timeout, for every Node release that chooses Browser Use. | A Node release chooses a provider, not its browser's region or lifetime. In a Worker release the Scraper's `location` and `browserUseWith` choose them. |

## Runs and results

| Gap | What it means |
| --- | --- |
| Up to four Runs of one Node Scraper share its `lite` Container, 256 MiB and 1/16 vCPU. | Four heavy Runs at once can run out of memory and fail together. Further Runs wait in the Runner, with no timeout of their own. |
| A cold Container start can be slow. The first start after a deploy took about 57 seconds on 2026-11-22, where earlier starts took about 5. | A Run that starts the Container waits that long before it scrapes. Watch `Runner.start` spans with `scwrap.runner.cold` ([Tracing](tracing.md#finding-slow-container-starts)). |
| A deploy or a secret rotation during a Run resets its owner and ends the Run as `failed`, abandoned. For about a minute after a rotation, a Node Run can also fail with `Runner returned 401`. | Retry the Run after the deploy or rotation. |
| A finished Run is not pushed to anyone. | Callers poll the result record; MCP `run_scraper` waits at most 20 seconds. |
| A result record does not link to its trace. | Find a Run's trace in Axiom by its `resultId` ([Tracing](tracing.md#finding-a-runs-trace)). |
| Results expire 30 days after they were written. | Read or copy a result within 30 days. |
| Items are stored in chunks of up to 100 items, 4 MiB or 5 seconds, each chunk costing two R2 writes, one of them to the same `metadata` key. | A running record's `count` trails the Run, and a Run owner that dies mid-Run loses its last unstored chunk. Storage shares the Run's subrequest budget, 10,000 by default, with the Scraper's own requests: about 500,000 items in full chunks, or about 10,000 for a Worker release that fetches once per item (not tested). |
| No triggers or schedules. | Something outside the instance must start every Run. |

## Deploys and operations

| Gap | What it means |
| --- | --- |
| A rollback lasts until the next deploy of the same Release or platform, and CI deploys `main` on every push ([Rolling back](deployment-service.md#rolling-back)). | After `scwrap rollback` or `scwrap platform rollback`, revert or fix the change on `main` too, or the next push installs it again. |
| Rollback history starts with the controller that records it, keeps the last 20 replaced identities per Scraper and platforms, and a platform rollback restores that platform's plain-text bindings. | An identity replaced before then, or more than 20 deploys ago, cannot be rolled back to. A run token rotated or revoked after the restored platform was installed works again until the Stack is applied. |
| The controller adds Durable Object classes but never removes or renames one, and a Worker cannot roll back across a class it added ([Durable Object classes](deployment-service.md#durable-object-classes)). | Retiring a class needs a separately approved Cloudflare migration. A platform rollback to a version from before a class change answers 409. |
| The compatibility check covers named imports from `scwrap-sdk.mjs` only. | A Release that reads a missing name through a namespace import, or relies on a name whose behaviour changed, still deploys and fails at run time. |
| CI upgrades the platform before it deploys Releases. | A platform that drops a name an installed Release imports stops at the compatibility check with that Release named. Deploy the rebuilt Release first, or deprecate the name for one version ([The shared module is a versioned contract](../deploy/how-releases-are-built.md#the-shared-module-is-a-versioned-contract)). |

## What comes next

The order these are meant to close in is in the [vision](../project/vision.md#next): secrets scoped per Release, for `RELEASE_ENV` as for the Runner's secrets.
