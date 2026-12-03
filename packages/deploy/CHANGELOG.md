# @scwrap/deploy

## 0.8.0

### Minor Changes

- 39ce9f6: The SDKs and the instance now share `effect` 4.2.0 instead of 4.0.5: move your `effect`, `@effect/*` and `@effect/platform-node-shared` override to 4.2.0, `@effect/tsgo` to 0.74.1 and the `playwright-core` override to 1.65.2. `scwrap-sdk.mjs` now also shares `Digest` and `SecureRandom` from `effect/crypto`, which replaced Effect's `Crypto` module in 4.1; it still exports `Crypto` for Releases built against Effect 4.0, deprecated and removed in a later version. `TextCaptchaSolver.fromDecisionModel` sends the captcha as a `Decision.Image` input field, as `effect/ai` 4.1 requires.

### Patch Changes

- Updated dependencies [39ce9f6]
  - @scwrap/domain@0.8.0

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
