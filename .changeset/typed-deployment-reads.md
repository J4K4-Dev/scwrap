---
"@scwrap/instance": patch
---

`list_deployments` and `deployment_history` on `/mcp` now publish the shape of their answer as an output schema, the same schemas as `GET /deployments` and `GET /deployments/history`, instead of a bare object. Their answers are unchanged.
