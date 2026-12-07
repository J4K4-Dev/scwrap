---
"@scwrap/instance": minor
---

The instance serves one MCP server at `/mcp`. The tools a client sees follow its token's roles: the run tools for run access, the deploy and connection tools for deploy access, every tool for a token with both. `/deploy-mcp` still works as a deprecated alias and is removed in 0.15.0; point MCP clients at `/mcp` with the same token.
