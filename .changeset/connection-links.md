---
"@scwrap/deploy": minor
---

`connectionKeyCheck(provider, secret)` in `@scwrap/deploy/protocol` names the request that checks a connection's key with its provider; `scwrap connect` and the instance's connection form share it. The deployer MCP adds `create_connection`, which answers a link where a person enters the key so it never passes through the agent, `get_connection_request` and `remove_connection`.
