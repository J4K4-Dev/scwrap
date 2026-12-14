# Deployment SDK

`@scwrap/deploy` exports `Collection`, `Folder` and `Deployment`. The Node bundler and authenticated upload client live in `/client`. The SDK has no source-specific scraper imports.

Export Collections from `index.ts` and run `scwrap build --out sport.scwrap`, then `scwrap install ./sport.scwrap`. Each leaf is a `Deployment.worker` default export. Installation replaces all paths in `sport` together. Restore its previous package with `scwrap install --rollback sport`. See [Collections and bundles](https://scwrap.dev/deploy/cli#collections-and-bundles) for GitHub sources and private repositories.

## Compose and build

`scwrap build` loads `index.ts` locally and bundles each Worker in the exported Collections. Run your project's typecheck first. Loading the modules executes project code, so only build trusted projects.

- `Deployment.worker({ scraper, implementation, services, module, revision? })` provides the Implementation and its services around schema-checked execution.
- A descriptor is its module's default export, which is where the bundler imports it from. `revision` defaults to `v1`.

`createDeployer({ instance, token })` from `/client`, with `token` a `Redacted` instance token, returns:

- `prepare(descriptor)`: an Effect producing `{ artifact, inputs, deprecated }` without uploading; `deprecated` lists the deprecated `scwrap-sdk.mjs` names the Worker module imports.
- `readDeployments()`: an Effect requiring `HttpClient`, reading authenticated `GET /deployments` and decoding the instance generation and release identities.
- `install(command)`: an Effect requiring `HttpClient`, installing a prebuilt package from a file or GitHub Release, or restoring the previous installation.
- `submit(command)`: an Effect requiring `HttpClient`, posting a removal (`remove`) or rollback (`rollback`, optional `revision`) command to `/deployments`, or a platform rollback (`rollbackPlatform`) to `/platform-deployments`, and decoding the status.

Keep the same prepared command when retrying an ambiguous submission. The caller owns the deployment ID and expected generation; the client neither invents them nor retries a potentially completed upload. A pending status is not activation. The hosted service owns generation values, including platform upgrades, and activation/reconciliation.

## CLI

The `scwrap` executable uses **`effect/cli` bundled with Effect 4.2.0**, not the separate Effect 3 `@effect/cli` package. Build it with `pnpm turbo run build --filter=@scwrap/deploy`; inside this workspace use `pnpm scwrap` (or the package's `scwrap` binary from a consuming workspace).

Local builds need no instance credentials. For instance commands, supply `--instance` and `--token`, or set `SCWRAP_INSTANCE_URL` and `SCWRAP_INSTANCE_TOKEN` (a user's token or the instance's admin token). Flags override environment values. Prefer the environment for the token so it does not enter shell history or process arguments. The CLI does not read dotenv, repository configuration, or credential files. Instance URLs must be HTTPS, without embedded credentials, query strings, or fragments; `createDeployer` refuses other URLs before sending the token and fails on redirects instead of following them.

```sh
pnpm scwrap build --out sport.scwrap
pnpm scwrap install ./sport.scwrap
pnpm scwrap install <source>@<full-commit-sha>
pnpm scwrap install --rollback sport
pnpm scwrap deployments [history | get <deployment-id>]
pnpm scwrap run <scraper-id> --input '{}' | results <result-id>
pnpm scwrap remove <scraper-id>
pnpm scwrap rollback <scraper-id> [revision]
pnpm scwrap platform rollback [platform-digest]
pnpm scwrap users list | add <name> [--admin] | apply <file>
pnpm scwrap tokens create | revoke <name>
```

`rollback` reinstalls the most recent identity of a Release that a deploy replaced, or the most recent with the given revision; `platform rollback` reinstalls the platform the last upgrade replaced, or a retained one by digest, and needs an admin's token. Both, like `remove`, take `--deployment-id` to resubmit a pending command.

## One shared Effect module

Pinning a version is not enough when separate bundles duplicate Effect's runtime internals. Worker release builds externalize `@scwrap/domain`, `effect`, `effect/http`, `effect/http-api`, `effect/encoding` and the shared names of `effect/ai` (`AiError`, `DecisionModel`, `McpProtocol`, `McpServer`, `Model`, `Tool`, `Toolkit`) and `effect/observability` (`OtlpSerialization`, `OtlpTracer`) to **`scwrap-sdk.mjs`**. Deep imports of those modules, such as `effect/Effect`, `effect/http/HttpClient` and `effect/ai/DecisionModel`, link against the same shared module. `buildSharedModule()` builds that module once from `/shared`; the generic Worker must use the exported `sharedImports` esbuild plugin too. Unsupported Effect imports and unshared names do not embed a second copy. Worker release builds resolve the `workerd`, `worker` and `browser` conditions and leave `cloudflare:*` and `node:*` external; the release Worker runs with `nodejs_compat`. Domain internals, including RPC, are compiled into the shared module; callers access them through `Scraper`.

The names `scwrap-sdk.mjs` exports are the SDK contract, listed in `src/sdk-contract.json` and checked against the built module by `test/sdk-contract.test.ts`. A name is listed under `deprecated` with the package version that deprecated it, still exported, for at least one version before it moves to `removed`.

Every generated release exports `definition`, `stream` and `revision`. Build/upload client code and credentials do not enter release modules.

## Wire contract

`/protocol` exports `Artifact`, `DeploymentCommand`, `RemovalCommand`, `RollbackCommand`, `PlatformRollbackCommand`, `Incompatibility`, `sharedImportsOf`, `sharedExportsOf`, `missingSharedImports`, `DeploymentStatus`, `DeploymentState`, `ReleaseIdentity`, `DeploymentFailure`, `digest`, and the `sdkVersion`, `effectVersion`, `sharedModule` constants. Decode uploads with `{ onExcessProperty: "error" }`; this rejects unknown fields. SHA-256 digests cover exact UTF-8 module bytes. Generation is an opaque service-owned 64-character hexadecimal value, not something clients compute from releases alone.

The deployment service, generic runtime, storage and Cloudflare resources are separate consumers of this SDK. These packages do not create or change existing cloud resources.
