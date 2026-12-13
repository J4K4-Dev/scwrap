# Deployment SDK

`@scwrap/deploy` exports `Collection`, `Folder` and `Deployment`. The Node bundler and authenticated upload client live in `/client`. The SDK has no source-specific scraper imports.

Export Collections from `index.ts` and run `scwrap build --out sport.scwrap`, then `scwrap install ./sport.scwrap`. Each leaf is a `Deployment.worker` default export. Installation replaces all paths in `sport` together. Restore its previous package with `scwrap install --rollback sport`. See [Collections and bundles](https://scwrap.dev/deploy/cli#collections-and-bundles) for GitHub sources and private repositories. Cloud Build (`check`, `deploy` and `builds`) is deprecated but still available.

## Compose and build

The importing application owns a module exporting one or more descriptors. [The instance composition](../../apps/infra/src/instance-scrapers.ts) imports each Scraper's release module:

- `Deployment.worker({ scraper, implementation, services, module, revision? })` provides the Implementation and its services around schema-checked execution.
- A descriptor is its module's default export, which is where the bundler imports it from. `revision` defaults to `v1`.

`createDeployer({ instance, token })` from `/client`, with `token` a `Redacted` instance token, returns:

- `prepare(descriptor)`: an Effect producing `{ artifact, inputs, deprecated }` without uploading; `deprecated` lists the deprecated `scwrap-sdk.mjs` names the Worker module imports.
- `readDeployments()`: an Effect requiring `HttpClient`, reading authenticated `GET /deployments` and decoding the instance generation and release identities.
- `build(request)`: an Effect requiring `HttpClient`, sending a `BuildRequest` (`files`, optional `entry`, `deploy`, `force`; `collectSource(module)` reads one) to `POST /builds`, where the instance typechecks, bundles and, with `deploy: true`, deploys it, and waiting for the final `BuildStatus`.
- `submit(command)`: an Effect requiring `HttpClient`, posting a removal (`remove`) or rollback (`rollback`, optional `revision`) command to `/deployments`, or a platform rollback (`rollbackPlatform`) to `/platform-deployments`, and decoding the status.

Keep the same prepared command when retrying an ambiguous submission. The caller owns the deployment ID and expected generation; the client neither invents them nor retries a potentially completed upload. A pending status is not activation. The hosted service owns generation values, including platform upgrades, and activation/reconciliation.

## CLI

The `scwrap` executable uses **`effect/cli` bundled with Effect 4.2.0**, not the separate Effect 3 `@effect/cli` package. Build it with `pnpm turbo run build --filter=@scwrap/deploy`; inside this workspace use `pnpm scwrap` (or the package's `scwrap` binary from a consuming workspace).

Supply `--instance` and `--token`, or set `SCWRAP_INSTANCE_URL` and `SCWRAP_INSTANCE_TOKEN` (a user's token, or the instance's admin token, which `pnpm infra:instance:setup` writes to `.env.<stage>`) in the process environment. Flags override environment values. Build the workspace packages the catalog imports first, for the instance catalog `pnpm turbo run build --filter='@scwrap/infra^...'`. Prefer the environment for the token so it does not enter shell history or process arguments. The CLI does not read dotenv, repository configuration, or credential files. Do not put credentials in the catalog. Instance URLs must be HTTPS, without embedded credentials, query strings, or fragments; `createDeployer` refuses other URLs before sending the token and fails on redirects instead of following them.

```sh
pnpm scwrap deployments [history | get <deployment-id>]
pnpm scwrap check hn-top.ts
pnpm scwrap builds [log <build-id> | deploy <build-id>]
pnpm scwrap deploy hn-top.ts
pnpm scwrap run <scraper-id> --input '{}' | results <result-id>
pnpm scwrap deploy earthquakes
pnpm scwrap retry --journal <the journal directory deploy printed>
pnpm scwrap remove <scraper-id>
pnpm scwrap rollback <scraper-id> [revision]
pnpm scwrap platform rollback [platform-digest]
pnpm scwrap users list | add <name> [--admin] | apply <file>
pnpm scwrap tokens create | revoke <name>
```

`check` and `deploy` build on the instance. The CLI sends each Release's source and local TypeScript imports to `POST /builds` and polls `GET /builds/<buildId>` until the build ends. The CLI installs no toolchain. `check <file.ts>` and `deploy <file.ts>` take a Release file directly. A Release is installed under its plain name, one list per instance that every token may update ([One-file Scrapers](https://scwrap.dev/deploy/one-file), [What the CLI sends](https://scwrap.dev/deploy/cli#what-the-cli-sends)).

`rollback` reinstalls the most recent identity of a Release that a deploy replaced, or the most recent with the given revision; `platform rollback` reinstalls the platform the last upgrade replaced, or a retained one by digest, and needs an admin's token. Both, like `remove`, take `--deployment-id` to resubmit a pending command.

`--catalog` imports a trusted project module exporting an explicit descriptor array: its default export, or the export named with `--export`. Without the flag the CLI reads the module path from `SCWRAP_CATALOG`, which the root `pnpm scwrap` script of this repository sets to `apps/infra/src/instance-scrapers.ts` unless it is already set; a Scraper repository's own `scwrap` script points it at that repository's catalog. The array is the one passed to `Deployment.catalog`, not the resulting schema catalog Effect. Each descriptor is the default export of its own `module`; there is no discovery of descriptors beyond the array. Keep releases in separate leaf modules to preserve the current bundler's isolation. Loading a catalog executes local project code; only use trusted modules. TypeScript modules use Node's native type stripping and must use supported syntax and resolvable import extensions, as the instance composition does.

`--changed` without scraper IDs selects the whole catalog; the instance skips every Release it already runs with the same `id` and `digest`. All selected sources are collected before the first build. `--journal` names a new directory whose parent exists; without it `deploy` creates one under `$XDG_STATE_HOME/scwrap/journals` (or `$HOME/.local/state/scwrap/journals`) and prints its path on standard error. The CLI saves the instance URL and the build requests in `plan.json` (mode 0600, directory 0700) and prints one JSON line per Release with its build status and deployment. Keep the journal outside the repository: it contains source, though never connection tokens. An existing journal is never overwritten by `deploy`.

Multiple Releases deploy **together in one Worker version**. Upgrade the instance first. Pass catalog IDs or files together (`scwrap deploy scrapers/*.ts`). The CLI checks up to four at once, then sends the passed build IDs to `POST /builds/batch`. If a build fails, nothing in the batch goes live. `retry` needs only the journal and connection flags/environment. It reuses the batch ID so an interrupted deployment can finish without installing it twice.

## One shared Effect module

Pinning a version is not enough when separate bundles duplicate Effect's runtime internals. Worker release builds externalize `@scwrap/domain`, `effect`, `effect/http`, `effect/http-api`, `effect/encoding` and the shared names of `effect/ai` (`AiError`, `DecisionModel`, `McpProtocol`, `McpServer`, `Model`, `Tool`, `Toolkit`) and `effect/observability` (`OtlpSerialization`, `OtlpTracer`) to **`scwrap-sdk.mjs`**. Deep imports of those modules, such as `effect/Effect`, `effect/http/HttpClient` and `effect/ai/DecisionModel`, link against the same shared module. `buildSharedModule()` builds that module once from `/shared`; the generic Worker must use the exported `sharedImports` esbuild plugin too. Unsupported Effect imports and unshared names do not embed a second copy. Worker release builds resolve the `workerd`, `worker` and `browser` conditions and leave `cloudflare:*` and `node:*` external; the release Worker runs with `nodejs_compat`. Domain internals, including RPC, are compiled into the shared module; callers access them through `Scraper`.

The names `scwrap-sdk.mjs` exports are the SDK contract, listed in `src/sdk-contract.json` and checked against the built module by `test/sdk-contract.test.ts`. A name is listed under `deprecated` with the package version that deprecated it, still exported, for at least one version before it moves to `removed`. `scwrap deploy` warns about Releases that import a deprecated name.

Every generated release exports `definition`, `stream` and `revision`. Build/upload client code and credentials do not enter release modules.

## Wire contract

`/protocol` exports `Artifact`, `DeploymentCommand`, `RemovalCommand`, `RollbackCommand`, `PlatformRollbackCommand`, `Incompatibility`, `sharedImportsOf`, `sharedExportsOf`, `missingSharedImports`, `DeploymentStatus`, `DeploymentState`, `ReleaseIdentity`, `DeploymentFailure`, `digest`, and the `sdkVersion`, `effectVersion`, `sharedModule` constants. Decode uploads with `{ onExcessProperty: "error" }`; this rejects unknown fields. SHA-256 digests cover exact UTF-8 module bytes. Generation is an opaque service-owned 64-character hexadecimal value, not something clients compute from releases alone.

The deployment service, generic runtime, storage and Cloudflare resources are separate consumers of this SDK. These packages do not create or change existing cloud resources.
