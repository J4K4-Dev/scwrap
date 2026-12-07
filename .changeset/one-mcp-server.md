---
"@scwrap/instance": minor
---

The instance serves one MCP server at `/mcp`. The tools a client sees follow its token's roles: the run tools for run access, the deploy and connection tools for deploy access, every tool for a token with both. The server's instructions name the tools the token lacks only when it lacks them. Each `default` token holds one role; to run and deploy through one connection, give the agent an access table entry with both roles. `/deploy-mcp` still works as a deprecated alias and is removed in 0.15.0; point MCP clients at `/mcp` with the same token.
