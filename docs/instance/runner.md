---
title: Runner
description: A Runner is a Container for one Node Scraper. It runs that Scraper's Node Runs, several at a time, gives a Run a browser when its Release asks for one and streams the items back to the Worker.
---

A **Runner** is the part of an instance that runs Node: a Cloudflare Container, started by a Durable Object in the instance's Worker. Each Node Scraper has its own. Browser Scrapers do not need it: a Worker release opens its browser with [`browserRun` or `browserUse`](../browser/providing-a-browser.md).

It runs [Node releases](../deploy/releases.md#deployment-node). Worker releases never touch it.

## A Node Run, step by step

1. The Worker receives the Run and loads the Release's node module from R2.
2. It calls that Scraper's Runner with the input, the node module's code and its digest.
3. The Runner starts its Container if it is not running, and waits until it is ready.
4. Inside the Container, the Runner server checks the digest, writes the module to disk and imports it.
5. If the module says it needs a browser, the Runner obtains a browser endpoint (see [Browsers](#browsers)). Then it calls the module's `run(input, browser)`.
6. Each item `run` yields goes back to the Worker as one line of a stream.
7. The Worker checks every item against the Definition and stores it.

The Scraper's code executes in the Container. The Worker never trusts it: an item that does not match the output schema fails the Run exactly as it would for a Worker release.

## One Container per Scraper

The Worker addresses the Runner Durable Object named `runtime-<runtime digest>-<secrets digest>-<scraper ID>`, where the secrets digest is a short SHA-256 digest of `RUNNER_TOKEN`, `BROWSER_USE_API_KEY` and `RUNNER_ENV`. Each Node Scraper, such as the browser `quotes` release from [Adding a browser](../getting-started/adding-a-browser.md), has its own Runner and its own Container, so Runs of different Scrapers never share a process.

Runs of the same Scraper share its Container, also when they overlap. The first Run starts the Container and later Runs wait for it to be ready; none of them is turned away. Each Run imports the same node module and calls `run` with its own input, and each Run that needs a browser gets its own session.

The Container stops two minutes after its last Run ended. While any Run is in progress it stays up.

At most four Runs of a Scraper run at once in its Container. A fifth Run waits, with its caller connected, until one of the four ends; it is not turned away. The limit is `runsPerContainer` in [runner-lifecycle.ts](../../packages/platform-cloudflare/src/runner-lifecycle.ts), one value for every Scraper.

The four Runs share the Container's memory and CPU. A deploy during a Node Run can end it. Both are [known gaps](known-gaps.md).

### Starting the Container

The `Runner.start` span of a Run covers waiting for a free place, starting the Container if it was not running, and waiting until it answers. Its `scwrap.runner.cold` attribute is `true` when this Run started the Container and `false` when it found it running; `scwrap.runner.runs_before` counts the Runs already in progress. [Tracing](tracing.md#finding-slow-container-starts) has the query for slow starts.

## The Container

| Property | Value |
| --- | --- |
| Image | `cloudflare/debian-trixie` |
| Size | `lite` |
| Network | Internet access enabled |
| Starts | On the first Run of its Scraper after it stopped |
| Stops | Two minutes after its Scraper's last Run ended |

The Container holds no Scraper code of its own. On start it downloads the **runtime archive** from the instance, verified by digest: the Runner server and the pinned `effect`, `effect-playwright` and `playwright` packages. Node modules of Releases arrive with each Run.

Because the Runner's name holds the archive's digest and the secrets digest, a new platform version or a [rotated secret](infrastructure.md#rotating-secrets) starts fresh Runners.

## Browsers

A node module exports `run`, `browser` and `scraper`, all built from the node entry's [`Deployment.runner`](../deploy/releases.md#deployment-runner). `browser` is `false` when the entry's `services` is a plain Layer. When `services` is a function of the browser session, `browser` is the entry's browser provider: `"browser-use"` (the default) or `"browser-run"`.

A Run of a module with `browser: false` gets no browser, and the Runner opens no session for it. Every other Run gets a browser endpoint, a Chrome DevTools Protocol URL the node entry connects to, from the provider its release chose.

| `browser` | Each Run gets | Needs |
| --- | --- | --- |
| `"browser-use"` | A new [Browser Use](https://browser-use.com) Chromium session, used only by this Run, with French egress. | `BROWSER_USE_API_KEY` |
| `"browser-run"` | A new [Cloudflare Browser Run](https://developers.cloudflare.com/browser-run/) Chromium session, used only by this Run, egressing from Cloudflare's network. | `BROWSER_RUN_TOKEN` and `BROWSER_RUN_ACCOUNT_ID` |

A Run whose provider is not configured fails before it starts.

### Browser Use sessions

A session is created when the Run starts and stopped when the Run's item stream completes, fails or is closed early.

- Creating a session is never retried. A failed creation fails the Run.
- Stopping is verified: the Runner asks Browser Use to stop the session and then reads back that it is `stopped`, retrying twice.
- If a stop cannot be verified, the Run fails. A possibly leaked paid session is never hidden behind a successful result.
- Every session has a five-minute timeout at Browser Use as a last resort.

Sessions request French egress and that five-minute timeout for every Node release with a browser. The settings are fixed: they were tuned for one French-egress Scraper that the production instance at `scwrap.j4k4.dev` runs, deployed with the maintainer's other Scrapers from another repository, and a release cannot change them, a [known gap](known-gaps.md).

### Browser Run sessions

The endpoint is the account's Browser Run CDP URL with the token as a bearer header. Connecting starts the session and closing the connection ends it, so the node entry's browser closes it when the Run's scope ends. A session that loses its connection closes after Browser Run's 60-second idle timeout.

Browser Run sends requests from Cloudflare's IP ranges with headers that identify it as a bot, and it refuses a per-context proxy. A node entry that opens a context with a proxy therefore fails on Browser Run; choose it only for sites that accept that traffic without a country.

Both providers supply only Chromium. Playwright and the Scraper run in the Container.

## Environment

A Node release reads configuration from the Container's environment.

| Source | Reaches the Container as |
| --- | --- |
| The `RUNNER_ENV` secret, a JSON object of strings | One environment variable per key. |
| `BROWSER_USE_API_KEY` | `BROWSER_USE_API_KEY` |
| The instance itself | `ORIGIN`, `RUNNER_TOKEN`, `RUNTIME_DIGEST` |
| The `TRACES_TOKEN` binding and the traces settings | `TRACES_TOKEN`, `TRACES_URL`, `TRACES_DATASET` ([Tracing](tracing.md)) |

The instance's own variables win over `RUNNER_ENV`. Each Run also reads `SCWRAP_RUN_ID`, its result ID, which names its own Apify Proxy session. It is set for that Run only, not in the Container's environment. Typical `RUNNER_ENV` keys are the [Apify Proxy](../providers/apify-proxy.md) settings (`APIFY_PROXY_PASSWORD`, `SCWRAP_PROXY_GROUPS`, and `ACTOR_RUN_ID` for routes with a shared session) and the [Workers AI](../providers/workers-ai.md) settings for Clef (`CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_AI_TOKEN` from the instance's own `scwrap-instance-<stage>-ai` token with Workers AI Read and AI Gateway Run, and `SCWRAP_CAPTCHA_GATEWAY_ID`).

Credentials reach a Run only through the environment. They are never part of the Run's input or of a Release's code.

## Authentication

The Worker and the Runner authenticate each other with the Runner token, a secret separate from the run and deployer tokens. A caller with either token cannot call the Runner directly.

## Source

- [runner-server.ts](../../packages/platform-cloudflare/src/runner-server.ts): the server inside the Container
- [browser-use.ts](../../packages/platform-cloudflare/src/browser-use.ts): session creation and verified stop
- [runtime-entry.ts](../../packages/platform-cloudflare/src/runtime-entry.ts): the `Runner` Durable Object
- [runner-lifecycle.ts](../../packages/platform-cloudflare/src/runner-lifecycle.ts): starting the Container once, counting Runs and stopping it when idle
