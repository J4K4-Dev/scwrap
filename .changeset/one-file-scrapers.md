---
"@scwrap/deploy": minor
---

`scwrap check <file.ts>` typechecks a one-file Scraper and `scwrap deploy <file.ts>` deploys the Release it exports by default, without a project: the CLI installs a toolchain once per version under `$XDG_CACHE_HOME/scwrap/toolchain` and refuses imports other than `effect` and the `@scwrap` SDKs. The CLI now depends on `@effect/platform-node-shared` 4.0.5 instead of `@effect/platform-node`, so `pnpm dlx @scwrap/deploy` runs without a workspace override, and `check` needs no instance URL or token.
