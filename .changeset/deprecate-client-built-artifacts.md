---
"@scwrap/deploy": minor
---

Deprecate uploading a client-built artifact: `createDeployer().deploy`, and `submit` with an `artifact`, are marked `@deprecated` and 0.11.0 removes them. Deploy from source with `createDeployer().build({ ...source, deploy: true })`, as `scwrap deploy` does; the instance typechecks and builds it. Until 0.11.0 the instance still installs an uploaded artifact and answers it with a `Deprecation` header. `submit` with a removal or rollback is unchanged.
