---
"@scwrap/deploy": minor
---

Remove uploading a client-built artifact, deprecated since 0.10.0: `createDeployer().deploy` is gone and `submit` takes only removal and rollback commands. An instance on this version refuses a `POST /deployments` with an `artifact` from outside with 400 `invalid_request`. Deploy from source with `createDeployer().build({ ...source, deploy: true })` or `scwrap deploy`; the instance typechecks and builds it.
