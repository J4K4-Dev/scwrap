# @scwrap/deploy

## 0.6.0

### Patch Changes

- 34e6966: `scwrap deployments` and `scwrap deploy --changed` no longer warn about Worker releases in the release Worker's shared isolate, and `--changed` no longer deploys them again: an instance now runs every Worker release in its own sandbox.
- Updated dependencies [62fe26f]
  - @scwrap/domain@0.6.0
