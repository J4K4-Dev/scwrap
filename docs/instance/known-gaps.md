---
title: Known gaps
description: What an instance does not do yet, and what each gap means for the people who use it.
---

An instance is young. This page lists what it does not do yet, so nobody finds out by surprise. It is the one place for caveats: other pages link here instead of repeating them.

## Security

| Gap | What it means |
| --- | --- |
| The controller's `DEPLOY_API_TOKEN` has Workers Scripts Write and Secrets Store Edit for the whole account. Cloudflare cannot limit either to one Worker, and it requires Edit to upload a Worker that binds `TRACES_TOKEN`. A platform upload chooses the release Worker's bindings. | Release code cannot reach the token, but a holder of the deployer token can reach it indirectly through a platform upload. That upload could bind any secret in the account's Secrets Store, including other projects' secrets and the Alchemy state stores' tokens, and its code could read the value. The token can also replace any Worker in the account, including the Alchemy state store Workers. Give the deployer token only to CI and the owner. |
| Releases share the release Worker's isolate and secrets: `RUNNER_TOKEN`, `BROWSER_USE_API_KEY` and `RUNNER_ENV`, and every Node container gets all of `RUNNER_ENV`. | Deploy only code you trust. |
| Every caller shares one run token, and every deployer one deployer token. | There are no per-user or per-Scraper tokens. |
| The docs pages rely on Cloudflare Access alone. | The Worker serves `docs/` to any request that reaches it. Deleting the Access application makes the docs public. |

## Capabilities

| Gap | What it means |
| --- | --- |
| No `ProxiedHttpClient` for Worker releases. | A Worker release cannot send requests through a proxy route. A Node release can: its node entry provides `apifyProxy`, or `cdpBrowserLayer` routes its browser context through Apify Proxy. |
| `scwrap-sdk.mjs` shares only `@scwrap/domain`, `Browser`, `effect`, `effect/http`, `effect/encoding`, four `effect/ai` names and `OtlpSerialization` and `OtlpTracer` from `effect/observability`. | A Worker release that imports another Effect subpath, or another `effect/ai` or `effect/observability` name such as the `DecisionModel` behind `TextCaptchaSolver.fromDecisionModel`, fails to build. |
| Browser Use sessions have fixed settings, French egress and a five-minute timeout, for every Node release that chooses Browser Use. Browser Run sessions egress from Cloudflare's network and accept no proxy. | A Node release chooses a provider, not its browser's region or lifetime. |
| The SDKs are not on npm yet. | A Scraper repository vendors the tarballs that `pnpm sdk:pack` builds in the Scwrap repository and maps the packages to them with pnpm overrides ([Installation](../getting-started/installation.md#get-the-sdks)). It must build and vendor them again when the instance's `sdkVersion` or `effect` changes. |

## Runs and results

| Gap | What it means |
| --- | --- |
| Up to four Runs of one Node Scraper share its `lite` Container, 256 MiB and 1/16 vCPU. | Four heavy Runs at once can run out of memory and fail together. Further Runs wait in the Runner, with no timeout of their own. |
| A cold Container start can be slow. The first start after a deploy took about 57 seconds on 2026-11-22, where earlier starts took about 5. | A Run that starts the Container waits that long before it scrapes. Watch `Runner.start` spans with `scwrap.runner.cold` ([Tracing](tracing.md#finding-slow-container-starts)). |
| A deploy during a Run resets its owner and ends the Run as `failed`, abandoned. | Retry the Run after the deploy. |
| A finished Run is not pushed to anyone. | Callers poll the result record; MCP `run_scraper` waits at most 20 seconds. |
| A result record does not link to its trace. | Find a Run's trace in Axiom by its `resultId` ([Tracing](tracing.md#finding-a-runs-trace)). |
| Results expire 30 days after they were written. | Read or copy a result within 30 days. |
| Items are stored in chunks of up to 100 items, 4 MiB or 5 seconds, each chunk costing two R2 writes, one of them to the same `metadata` key. | A running record's `count` trails the Run, and a Run owner that dies mid-Run loses its last unstored chunk. Storage shares the Run's subrequest budget, 10,000 by default, with the Scraper's own requests: about 500,000 items in full chunks, or about 10,000 for a Worker release that fetches once per item (not tested). |
| No triggers or schedules. | Something outside the instance must start every Run. |

## Deploys and operations

| Gap | What it means |
| --- | --- |
| `pnpm infra:instance:*` loads an instance's credentials only from an OpenBao KV document, logging in with an Amp orb identity as the role `personal-manager` ([`with-openbao.ts`](../../apps/infra/src/with-openbao.ts)). | Another owner needs an OpenBao with that login, or must change the wrapper, before planning or deploying an instance. |
| CI's deploy job reads `scwrap/instances/production` from the maintainer's OpenBao through the GitHub OIDC role `scwrap-production`. | A copy of the repository keeps the check and test jobs, but its deploy job needs its own credential source. |
| The docs' Access application admits `SCWRAP_OPERATOR_EMAIL` and every `@heimspiel.de` address, written into [`alchemy.instance.ts`](../../apps/infra/alchemy.instance.ts). | Another instance edits that policy before deploying. |
| Setting up a new instance with the controller Worker is untested. | The controller is uploaded with a service binding to a release Worker that does not exist yet; Cloudflare may refuse that. Production moved to the controller with both Workers in place. |
| The release Worker's secrets cannot be rotated, it gets no new Durable Object classes after its first install, and there is no rollback. | A rotated Runner token, Browser Use key or `RUNNER_ENV`, or a bad platform version, needs a manual Cloudflare procedure. The controller's `DEPLOY_API_TOKEN` and the run and deployer tokens rotate by applying the Stack. |
| A platform upgrade keeps the installed Releases, and CI upgrades the platform before it deploys Releases. | Removing an export from `scwrap-sdk.mjs` that an installed Release still imports fails the upgrade. Deploy the rebuilt Releases by hand first, then let CI upgrade the platform. |

## What comes next

The order these are meant to close in is in the [vision](../project/vision.md#next): secret rotation through the controller, Runner secrets scoped per Release, then a `ProxiedHttpClient` for Worker releases once one needs a proxy.
