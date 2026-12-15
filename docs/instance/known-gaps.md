---
title: Known gaps
description: What an instance does not do yet, and what each gap means for the people who use it.
---

## Security

| Gap | What it means |
| --- | --- |
| The controller's `DEPLOY_API_TOKEN` has Workers Scripts Write and Secrets Store Edit for the whole account, and Cloudflare's per-Worker token scope does not limit the Workers Scripts API ([A dedicated account](infrastructure.md#a-dedicated-account)). | An admin can reach every Worker and Secrets Store secret in the account through a platform upload. Run each instance in a dedicated account, make only CI and the owner admins, and add other deployers as [users](infrastructure.md#users) who are not admins. |
| An instance installed before [`SCRAPER_SETTINGS`](credentials.md#settings) existed gives every Release the same settings, `RELEASE_ENV` without the keys the front desk holds, until its owner sets `SCRAPER_SETTINGS`. | Until then, a key put in `RELEASE_ENV` for one Scraper can be read by every Release on the instance. Set `SCRAPER_SETTINGS` with each Scraper's own entry; from then on `RELEASE_ENV` reaches only the front desk. |

## Capabilities

| Gap | What it means |
| --- | --- |
| Worker releases share one `basic` [proxy relay](credentials.md#the-proxy-relay) Container: 64 concurrent requests, one connection per request. | Cold starts add seconds. The relay buffers whole bodies. Workers RPC can't forward abort signals, so interrupted requests finish and the relay discards the response. |
| [Sandbox spans](tracing.md#spans-from-a-release-s-sandbox) use Workers RPC through the front desk every 5 seconds and at Run end. | Exports consume about 170 of 10,000 requests in 14 minutes. Cutting off the sandbox loses buffered spans. Pre-Run input and schema checks export none. |
| Runs reuse the [Release's sandbox](credentials.md#each-release-in-its-own-sandbox). | Module state persists across Runs. Keep per-Run state inside the Stream. Concurrent Runs share one isolate and can exhaust its 128 MB. |
| [Sandbox loading](credentials.md#each-release-in-its-own-sandbox) tries each artifact read three times in about 300 ms. | Retry 503 `release_unavailable` with `reason: artifact_read_failed` after an R2 outage. Nothing ran. Only the [`Runtime.release` span and Worker logs](tracing.md#finding-why-a-release-was-unavailable) show the full error. |
| Outside an instance, `browserUse` logs unconfirmed stops without failing. No [Run owner](credentials.md#browser-use-sessions-end-with-their-run) retries cleanup. | A live session keeps billing until its [timeout](../browser/providing-a-browser.md#browseruse) (default 10 minutes, range 1–240). |
| Cloudflare resets the Run owner mid-Run. | Browser Use sessions keep billing until their timeout or the watchdog marks the Run abandoned 16 minutes after start, whichever comes first. |

## Runs and results

| Gap | What it means |
| --- | --- |
| A Run lasts at most 14 minutes, because its Run owner runs it from a Durable Object alarm, which Cloudflare stops after 15 minutes ([Run duration](http-api.md#run-duration)). | Split longer work into several Runs with narrower inputs. A Release that does not stop within 30 seconds of its limit, such as one stuck in synchronous code or in a finalizer, is ended by its Run owner with `RunTimeout` without its scope closing. The Run owner then stops its Browser Use sessions; a `browserRun` browser stays open until Browser Run ends it as idle. |
| Letting Runs finish through a deploy is best effort on Cloudflare's side, which can reset a Run owner early, for example during a Workers runtime update. | Such a Run ends `failed`, saying a deploy cut it when the generation changed and that its owner stopped otherwise, and the items of its last unstored chunk are lost. Retry it. |
| A Release in its own sandbox that keeps running 30 seconds after a [forced deploy](deployment-service.md#forcing-a-deploy) asked it to stop, such as one stuck in synchronous code, is cut off from the Run owner's side, where its finalizers do not run. | Its items are stored and the Run owner stops its Browser Use sessions, but its finalizers do not run: a `browserRun` browser stays open until Browser Run ends it as idle. |
| A Release in its own sandbox that awaits a promise that never settles, with no timer or I/O pending, is cancelled by the Workers runtime after a few seconds. | The Run ends `failed` with `ReadableStream received over RPC disconnected prematurely`, and the item it was about to send is lost. Give such a wait a timeout. |
| Items are stored in chunks of up to 100 items, 4 MiB or 5 seconds, each chunk costing two R2 writes, one of them to the same `metadata` key. | A running record's `count` trails the Run, and a Run owner that dies mid-Run loses its last unstored chunk. |
| [Storage throughput](infrastructure.md#throughput-measurements) varies by instance: 50–200 small items/s. The Run owner's writes don't count against the Release's requests. | Split large jobs. Expect roughly 40,000–170,000 items in 14 minutes, fewer with requests or parsing. |
| Stay below 10,000 outgoing requests per Run by default, including retries and proxy RPCs. Raising the release Worker's `limits.subrequests` won't help: [Dynamic Workers](https://developers.cloudflare.com/dynamic-workers/usage/limits/) can only lower the plan default. | The Run fails but keeps stored items. `HttpClient` reports [`RequestLimitExceeded`](../domain/errors.md#shared-errors) even if undeclared. Direct `fetch` reports Cloudflare's error. Proxied Runs may time out first: [about 2,700–4,600 requests in 14 minutes](infrastructure.md#throughput-measurements). |
| `GET /results/<resultId>/items` reads four R2 chunks at a time, up to 100 items each. | Allow time for streaming: [about 2,500 items/s](infrastructure.md#throughput-measurements). |

For a request-limit failure, look for `failure` in the result record: `{ "_tag": "RequestLimitExceeded", "reason": "The Run reached Cloudflare's limit on outgoing requests from one Run, 10,000 by default: …" }`.

## Deploys and operations

| Gap | What it means |
| --- | --- |
| Rollback history starts with the controller that records it and keeps the last 20 replaced identities per Scraper and platforms. A platform rollback restores the platform's plain-text bindings other than `ACCESS` and `ADMIN_TOKEN_SHA256` ([Rolling back](deployment-service.md#rolling-back)). | An identity replaced before then, or more than 20 deploys ago, cannot be rolled back to. A changed `INSTANCE_URL`, result retention or trace target goes back to the restored platform's until the Stack is applied. |
| A deploy answers `active` once the release Worker serves the new generation five times in a row where the controller runs; another location can still serve the previous version for a moment, and a release Worker older than 0.14.0 cannot tell, so its deploys answer at once. A new Run owner there can start on the previous version. It waits for the new version, checking every 5 seconds for up to a minute ([Runs during a deploy](deployment-service.md#runs-during-a-deploy)). | A Run started in that window starts up to a minute late, and a `run` of a new Scraper can answer `unknown_scraper`; send it again. An owner still on the previous version after that minute ends the Run `failed`, saying its Release was replaced before the Run started, with no items; start it again. |
| The controller adds Durable Object classes but never removes or renames one, and a Worker cannot roll back across a class it added ([Durable Object classes](deployment-service.md#durable-object-classes)). | Retiring a class needs a separately approved Cloudflare migration. A platform rollback to a version from before a class change answers 409. |
| The compatibility check covers named imports from `scwrap-sdk.mjs` only. | A Release that reads a missing name through a namespace import, or relies on a name whose behaviour changed, still deploys and fails at run time. |

## What comes next

The order these are meant to close in is in the [vision](../project/vision.md#next), starting with the gaps under [Security](#security). What an instance will not do, such as scheduling Runs or calling back when one ends, is listed under the vision's [non-goals](../project/vision.md#non-goals).
