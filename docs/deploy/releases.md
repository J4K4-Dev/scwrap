---
title: Releases
description: A Release is one deployable build of one Scraper. Deployment.worker and Deployment.node declare it, and a catalog array lists what an instance gets.
---

`@scwrap/deploy` is the deployment SDK. It turns a Scraper into something an instance can install: a **Release**.

A Release is immutable. It is identified by its Scraper ID, a revision label and the SHA-256 digest of its built code. Deploying a Release with an ID that is already installed replaces the installed one.

| Function | Declares |
| --- | --- |
| [`Deployment.worker`](#deployment-worker) | A Release that runs in the instance's Worker. |
| [`Deployment.node`](#deployment-node) | A Release that runs in the instance's Runner Container. |
| [`Deployment.runner`](#deployment-runner) | What a Node release runs in the Runner: its Implementation and services. |

A Scraper package never imports this SDK. Releases are declared by the repository that deploys them: in a Scraper repository in its `releases` package ([Installation](../getting-started/installation.md#the-layout)), in the Scwrap repository under `apps/infra/src/`.

## Deployment.worker

Use a Worker release for every new Release. Its Capabilities come from Layers that run in a Cloudflare Worker: `FetchHttpClient.layer` for `fetch`, [`apifyProxy`](../providers/apify-proxy.md) for a proxy route, and [`browserRun` or `browserUse`](../browser/providing-a-browser.md) for a browser.

**Example** (`apps/infra/src/instance-earthquakes.ts`)

```ts
import { Deployment } from "@scwrap/deploy";
import { Earthquakes, UsgsFeedLive } from "@scwrap/earthquakes";
import { FetchHttpClient } from "effect/http";

export default Deployment.worker({
  implementation: UsgsFeedLive,
  module: import.meta.url,
  scraper: Earthquakes,
  services: FetchHttpClient.layer,
});
```

A Release is its module's default export. The bundler imports it from there.

| Option | Meaning |
| --- | --- |
| `scraper` | The Definition. Its ID is the Release's ID. |
| `implementation` | The Implementation Layer to run. |
| `services` | A Layer that provides every Capability the Implementation requires, plus any services its schemas need. |
| `module` | Always `import.meta.url`. The bundler starts from this module. |
| `revision` | Optional. A label you choose. Defaults to `v1`. The digest of the built code, not the label, tells two builds apart. |

The Release wraps `Scraper.run` around the Implementation and its services. On the instance, that Stream is what a Run executes.

### The instance supplies nothing

`services` must satisfy the Implementation completely. Its type is a Layer that provides the Implementation's requirements and itself requires nothing, so a missing Capability is a compile error on the Release:

```text
Type 'HttpClient' is not assignable to type 'never'.
Missing 'HttpClient' in the expected Layer context. effect(missingLayerContext)
```

To provide more than one Capability, merge Layers with `Layer.mergeAll` and pass the result.

**Example** (A browser Scraper on Cloudflare Browser Run, from [Adding a browser](../getting-started/adding-a-browser.md))

```ts
import { browserRun } from "@scwrap/browser/browser-run";
import { Deployment } from "@scwrap/deploy";
import { Quotes, QuotesBrowserLive } from "@scwrap/quotes";

export default Deployment.worker({
  implementation: QuotesBrowserLive,
  module: import.meta.url,
  scraper: Quotes,
  services: browserRun,
});
```

A provider that does not cover a country the Implementation opens its page in, or routes to, fails the same check at the `implementation:` line ([The location is part of the type](../browser/browser.md#the-location-is-part-of-the-type)).

## Deployment.node

A Node release runs its code in the instance's Runner Container, for code that needs Node itself. Browsers and proxy routes do not: give them a Worker release.

A Node release has two modules. The Release module stays small, because the Worker loads it. The node entry carries the real code and runs in the Runner.

**Example** (`releases/src/quotes-node.ts`)

```ts
import { Deployment } from "@scwrap/deploy";
import { Quotes } from "@scwrap/quotes/schema";

export default Deployment.node({
  module: import.meta.url,
  runner: import("./quotes-node-entry.ts"),
  scraper: Quotes,
});
```

`runner` is the import of the node entry. The entry's default export must be a `Deployment.runner` for the same Scraper, or the Release does not compile. The Worker module is built without the entry, so it stays free of the Scraper's code.

Import the Definition from the Scraper's `./schema` entry point. The Worker needs the Definition to check input and items, and must not bundle the Scraper's code.

### Deployment.runner

The node entry's default export is a `Deployment.runner`. It takes the same `scraper`, `implementation` and `services` as `Deployment.worker`, with the same check: `services` must provide every Capability the Implementation needs.

**Example** (`releases/src/quotes-node-entry.ts`, a node entry for `QuotesProxiedLive` from [Adding a proxy](../getting-started/adding-a-proxy.md), without a browser)

```ts
import { Deployment } from "@scwrap/deploy";
import { apifyProxy } from "@scwrap/platform-apify/node";
import { Quotes, QuotesProxiedLive } from "@scwrap/quotes";

export default Deployment.runner({
  implementation: QuotesProxiedLive,
  scraper: Quotes,
  services: apifyProxy,
});
```

An Implementation that needs several Capabilities, such as a proxy route and a `TextCaptchaSolver`, gets them from one `Layer.mergeAll`.

`services` decides whether a Run gets a browser:

| `services` is | The Runner |
| --- | --- |
| A Layer | Runs the Scraper without a browser. It opens no browser session for the Run. |
| A function from the Run's browser session to a Layer | Opens a browser for the Run and calls the function with `{ endpoint, headers? }`. |

`endpoint` is a Chrome DevTools Protocol URL for this Run's browser, and `headers` are optional headers for that connection. With a function, the optional `browser` chooses the provider: `"browser-use"`, the default, or `"browser-run"` for Cloudflare Browser Run ([Runner](../instance/runner.md#browsers)). A new browser Scraper is a [Worker release](#deployment-worker) with `browserRun` or `browserUse` instead.

Items leave the Runner as they are produced, so a large result is never held in memory. When the Runner stops reading, the Scraper's Stream closes and releases its resources.

The Worker checks every item the Runner returns against the Definition before storing it. A Node release cannot bypass the output schema.

## The catalog

A repository deploys the Releases listed in one array, the default export of its catalog module.

**Example** (`apps/infra/src/instance-scrapers.ts`, the Scwrap repository's catalog)

```ts
import EarthquakesRelease from "./instance-earthquakes.ts";

const instanceScrapers = [EarthquakesRelease];

export default instanceScrapers;
```

A Scraper repository's catalog, `releases/src/catalog.ts`, has the same shape with its own Releases.

The array is the module's default export, which is what the [`scwrap` CLI](cli.md) reads from a catalog module.

Rules for the array:

- **One Release per Scraper ID.** The CLI refuses a catalog with duplicate IDs.
- **One module per Release.** Each Release is the default export of its own file, so one Release's bundle never pulls in another's code.
- **No credentials.** The catalog is code. Secrets reach a Release through the instance, never through the catalog.
- **One catalog per repository, several per instance.** Several repositories can deploy their catalogs to one instance. A deploy replaces only the Releases it names, so Releases from other catalogs stay installed. Scraper IDs must not collide across them: a Release with an installed ID replaces the installed one.

## Choosing a revision

`revision` is a label for people. It does not have to change when the code changes, because the digest already identifies the bytes. Change it when you want callers to see that a Release is a new edition, for example after changing the output schema.

Every result record names the Release that produced it by `scraper`, `revision` and `digest`.

## Source

- [index.ts](../../packages/deploy/src/index.ts): `Deployment.worker`, `Deployment.node`, `Deployment.runner`
- [instance-scrapers.ts](../../apps/infra/src/instance-scrapers.ts): the Scwrap repository's catalog
