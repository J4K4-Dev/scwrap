# @scwrap/instance

## 0.13.0

### Minor Changes

- 8a22b1d: Add `@scwrap/instance`: declare a Scwrap instance in your own Alchemy Stack next to your Scrapers, and deploy both with `alchemy deploy`. `Instance` creates everything the instance needs from one Cloudflare token, generates the run and deployer tokens unless you pass your own, and serves on workers.dev unless you give it a `domain`. `Releases` deploys every Release module in a directory through the instance's builds and removes the ones you delete.

### Patch Changes

- Updated dependencies [bd84d89]
  - @scwrap/deploy@0.13.0
