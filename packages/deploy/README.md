# Deployment SDK

`@scwrap/deploy` is a private workspace package. Nothing is published and no registry is needed. The root entry contains runtime descriptors and catalog generation; `/client` alone contains the Node bundler and authenticated upload client. The SDK has no source-specific scraper imports.

## Compose and build

The importing application owns a module exporting one or more descriptors. [The instance composition](../../apps/infra/src/instance-scrapers.ts) imports each Scraper's release module:

- `Deployment.worker({ scraper, implementation, services, module, revision? })` provides the Implementation and its services around schema-checked execution.
- `Deployment.node({ scraper, module, runner, revision? })` retains a Worker-compatible Definition. `runner` is the import of the node entry, whose default export must be a `Deployment.runner` for the same Scraper. Its Worker module has no stream and is built without the node entry; the runtime delegates using the Node artifact digest.
- `Deployment.runner({ scraper, implementation, services })` is what a Node release runs in the Runner. `services` provides every Capability of the Implementation, checked at compile time, and is a Layer or a function from the Run's browser session `{ endpoint, headers? }` to a Layer.
- A descriptor is its module's default export, which is where the bundler imports it from. `revision` defaults to `v1`.

A node module exports `run(input, { endpoint, headers? }): AsyncIterable<unknown>` and `browser`, both taken from the node entry's `Deployment.runner`. `run` ends in native `Stream.toAsyncIterable`, so closing iteration closes the stream's resources and failures do not require collecting a whole dataset. `browser` is `false` when `services` is a plain Layer; the Runner then opens no browser session for the Run.

`createDeployer({ instance, token })` from `/client`, with `token` a `Redacted` deployer token, returns:

- `prepare(descriptor)`: an Effect producing `{ artifact, inputs, deprecated }` without uploading; `deprecated` lists the deprecated `scwrap-sdk.mjs` names the Worker module imports.
- `readDeployments()`: an Effect requiring `HttpClient`, reading authenticated `GET /deployments` and decoding the instance generation and release identities.
- `submit(command)`: an Effect requiring `HttpClient`, posting a deployment (`artifact`), removal (`remove`) or rollback (`rollback`, optional `revision`) command to `/deployments`, or a platform rollback (`rollbackPlatform`) to `/platform-deployments`, and decoding the status.
- `deploy(descriptor, { deploymentId, expectedGeneration })`: prepare and submit once, returning `{ status, inputs }`.

Keep the same prepared command when retrying an ambiguous submission. The caller owns the deployment ID and expected generation; the client neither invents them nor retries a potentially completed upload. A pending status is not activation. The hosted service owns generation values, including platform upgrades, and activation/reconciliation.

## CLI

The `scwrap` executable uses **`effect/cli` bundled with Effect 4.0.5**, not the separate Effect 3 `@effect/cli` package. Build it with `pnpm turbo run build --filter=@scwrap/deploy`; inside this workspace use `pnpm scwrap` (or the package's `scwrap` binary from a consuming workspace).

Supply `--instance` and `--token`, or set `SCWRAP_INSTANCE_URL` and `SCWRAP_INSTANCE_DEPLOYER_TOKEN` (the instance's deployer token, as stored in its OpenBao document; the run token is refused) in the process environment. Flags override environment values. Build the workspace packages the catalog imports first, for the instance catalog `pnpm turbo run build --filter='@scwrap/infra^...'`. Prefer the environment for the token so it does not enter shell history or process arguments. The CLI does not read dotenv, repository configuration, or credential files. Do not put credentials in the catalog. Instance URLs must be HTTPS, without embedded credentials, query strings, or fragments; `createDeployer` refuses other URLs before sending the token and fails on redirects instead of following them.

```sh
pnpm scwrap deployments
pnpm scwrap deploy earthquakes
pnpm scwrap retry --journal <the journal directory deploy printed>
pnpm scwrap remove <scraper-id>
pnpm scwrap rollback <scraper-id> [revision]
pnpm scwrap platform rollback [platform-digest]
```

`rollback` reinstalls the most recent identity of a Release that a deploy replaced, or the most recent with the given revision; `platform rollback` reinstalls the platform the last upgrade replaced, or a retained one by digest, and needs an unlimited deployer token. Both, like `remove`, take `--deployment-id` to resubmit a pending command.

`--catalog` imports a trusted project module exporting an explicit descriptor array: its default export, or the export named with `--export`. Without the flag the CLI reads the module path from `SCWRAP_CATALOG`, which the root `pnpm scwrap` script of this repository sets to `apps/infra/src/instance-scrapers.ts` unless it is already set; a Scraper repository's own `scwrap` script points it at that repository's catalog. The array is the one passed to `Deployment.catalog`, not the resulting schema catalog Effect. Each descriptor is the default export of its own `module`; there is no discovery of descriptors beyond the array. Keep releases in separate leaf modules to preserve the current bundler's isolation. Loading a catalog executes local project code; only use trusted modules. TypeScript modules use Node's native type stripping and must use supported syntax and resolvable import extensions, as the instance composition does.

`--changed` drops every selected release whose `id`, `revision`, `digest` and `nodeDigest` the instance already reports; without scraper IDs it selects the whole catalog. When nothing is left it prints that and writes no journal. All selected releases are built before the first upload. `--journal` names a new directory whose parent exists; without it `deploy` creates one under `$XDG_STATE_HOME/scwrap/journals` (or `$HOME/.local/state/scwrap/journals`) and prints its path on standard error. Each submitted release prints one JSON line with its `id`, `revision`, `digest`, `nodeDigest` and status. The CLI saves the instance URL and prepared Worker/Node artifacts in `plan.json`, reads the current generation, generates a UUID deployment ID, and exclusively writes and syncs each numbered command before submitting it. Keep the journal outside the repository: it contains executable code, though never connection tokens. Files are mode 0600 and the directory is mode 0700. An existing journal is never overwritten by `deploy`.

Multiple releases are **sequential, not atomic**. Each active receipt supplies the next command's expected generation. A pending response stops the batch, is printed as pending, and exits unsuccessfully with the `retry` command to run. Run it to reconcile and continue. A failed request or HTTP 409 exits unsuccessfully without automatic retry or rebasing; the saved command remains unchanged. Inspect `deployments` before intentionally starting a new journal after a conflict.

`retry` needs only the journal and connection flags/environment, not the catalog or source files. It verifies that the target matches, replays the original commands and obtains the service's retained receipts. It never rebuilds artifacts, replaces IDs, or refreshes a saved expected generation. Later commands are only created after the prior command is active. Preserve the complete journal until all outcomes are known. Do not edit or delete numbered command files to bypass conflicts. An interrupted/corrupt local write fails closed; inspect it before recovery, rather than creating a new deployment ID for an unknown outcome.

## One shared Effect module

Pinning a version is not enough when separate bundles duplicate Effect's runtime internals. Worker release builds externalize `@scwrap/domain`, `effect`, `effect/http`, `effect/http-api`, `effect/encoding` and the shared names of `effect/ai` (`AiError`, `DecisionModel`, `McpProtocol`, `McpServer`, `Model`, `Tool`, `Toolkit`) and `effect/observability` (`OtlpSerialization`, `OtlpTracer`) to **`scwrap-sdk.mjs`**. Deep imports of those modules, such as `effect/Effect`, `effect/http/HttpClient` and `effect/ai/DecisionModel`, link against the same shared module. `buildSharedModule()` builds that module once from `/shared`; the generic Worker must use the exported `sharedImports` esbuild plugin too. Unsupported Effect imports and unshared names do not embed a second copy. Worker release builds resolve the `workerd`, `worker` and `browser` conditions and leave `cloudflare:*` and `node:*` external; the release Worker runs with `nodejs_compat`. Domain internals, including RPC, are compiled into the shared module; callers access them through `Scraper`.

The names `scwrap-sdk.mjs` exports are the SDK contract, listed in `src/sdk-contract.json` and checked against the built module by `test/sdk-contract.test.ts`. A name is listed under `deprecated` with the package version that deprecated it, still exported, for at least one version before it moves to `removed`. `scwrap deploy` warns about Releases that import a deprecated name.

Every generated release exports `definition`, `stream` and `revision`. Node builds instead externalize `effect`, its subpaths, `effect-playwright` and `playwright`; the Container must install those exact workspace pins together, including Playwright's own dependencies. Domain and browser ports are bundled against that single installed Effect copy. Build/upload client code and credentials do not enter release modules.

## Wire contract

`/protocol` exports `Artifact`, `DeploymentCommand`, `RemovalCommand`, `RollbackCommand`, `PlatformRollbackCommand`, `Incompatibility`, `sharedImportsOf`, `sharedExportsOf`, `missingSharedImports`, `DeploymentStatus`, `DeploymentState`, `ReleaseIdentity`, `DeploymentFailure`, `digest`, and the `sdkVersion`, `effectVersion`, `sharedModule` constants. Decode uploads with `{ onExcessProperty: "error" }`; this rejects incomplete Node byte/digest pairs and unknown fields. SHA-256 digests cover exact UTF-8 module bytes. Generation is an opaque service-owned 64-character hexadecimal value, not something clients compute from releases alone.

The deployment service, generic runtime, storage and Cloudflare resources are separate consumers of this SDK. These packages do not create or change existing cloud resources.
