---
"@scwrap/instance": minor
"@scwrap/deploy": minor
"@scwrap/client": minor
---

An instance now has users. Each person gets their own tokens, and each Scraper belongs to a user and is private until its owner shares it. This replaces the access table.

- Breaking: Scraper IDs are `<owner>/<name>`. A deploy goes under the deploying user's prefix, or under `--owner` / `SCWRAP_OWNER` / the `owner` MCP parameter. Instance Scrapers use the fixed prefix `scwrap/`; everyone runs them and only admins change them. Run URLs become `/scrapers/<owner>/<name>/run`.
- Admins add a person with `scwrap users add <name>` or the `/mcp` tool `add_user`, which answers a one-time link to their first token, `<name>/default`. Users make and revoke their own tokens with `scwrap tokens create|revoke` or `create_token` / `revoke_token`. `scwrap users list` / `list_users` shows who a token is.
- `scwrap share <id> private|run|edit` and `share_scraper` set who may run or also deploy a Scraper. A shared Scraper, like every `scwrap/` Scraper, uses only shared connections, so sharing one whose connection has no shared counterpart fails with `no_shared_connection`. Only admins share connections.
- Breaking: `scwrap access token|show|apply` and the access table are gone. `scwrap users apply <file>` replaces the users table. An instance upgraded from an access table reads each entry as a user with the token `<entry>/default`.
- Upgrading renames every installed Scraper to `scwrap/<id>` with sharing `run` and keeps its rollback history. The old bare IDs keep resolving until an admin runs `scwrap aliases clear`.
- Breaking: `@scwrap/client`'s `client.scraper(definition, { owner })` calls `<owner>/<tag>`, `scwrap` unless given.
