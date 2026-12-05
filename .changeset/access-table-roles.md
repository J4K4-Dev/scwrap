---
"@scwrap/deploy": minor
---

Replace named run and deployer tokens with one access table applied at runtime. Each entry is one token's digest with rules giving `read`, `run` or `deploy` on Scraper IDs or prefixes such as `anna-*`. `scwrap access token`, `scwrap access apply` and `scwrap access show` manage it with the `default` deployer token, and the deployment routes show a token only the Scrapers it may deploy. `SCWRAP_INSTANCE_RUN_TOKENS` and `SCWRAP_INSTANCE_DEPLOYER_TOKENS` are gone: move each entry into an access table with `scwrap access token`, give it `run` or `deploy` on its old `scrapers` (or `*`), and apply it before upgrading the platform, or those tokens stop working.
