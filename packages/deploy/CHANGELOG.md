# @scwrap/deploy

## 0.7.0

### Minor Changes

- 7705869: `scwrap check <file.ts>` typechecks a one-file Scraper and `scwrap deploy <file.ts>` deploys the Release it exports by default, without a project: the CLI installs a toolchain once per version under `$XDG_CACHE_HOME/scwrap/toolchain` and refuses imports other than `effect` and the `@scwrap` SDKs. The CLI now depends on `@effect/platform-node-shared` 4.0.5 instead of `@effect/platform-node`, so `pnpm dlx @scwrap/deploy` runs without a workspace override, and `check` needs no instance URL or token.

### Patch Changes

- @scwrap/domain@0.7.0

## 0.6.0

### Patch Changes

- 34e6966: `scwrap deployments` and `scwrap deploy --changed` no longer warn about Worker releases in the release Worker's shared isolate, and `--changed` no longer deploys them again: an instance now runs every Worker release in its own sandbox.
- Updated dependencies [62fe26f]
  - @scwrap/domain@0.6.0
