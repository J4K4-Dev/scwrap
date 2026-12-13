---
"@scwrap/client": minor
"@scwrap/deploy": minor
---

Use plain Scraper names everywhere. The instance no longer resolves `owner/name` aliases or serves their HTTP routes, and the CLI no longer has `aliases clear`. Move any run history indexed under the old names before upgrading.
