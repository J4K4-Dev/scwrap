---
"@scwrap/firecrawl": minor
"@scwrap/domain": minor
---

Add `@scwrap/firecrawl`: the `Firecrawl` service with `scrape` and `map`, provided by `firecrawlCloud` (grant `firecrawl:cloud`, `FIRECRAWL_API_KEY`) or `firecrawlSelfHosted` (grant `firecrawl:self-hosted`, `FIRECRAWL_SELF_HOSTED_URL` and `FIRECRAWL_SELF_HOSTED_TOKEN`). On an instance both go through the front desk's new `firecrawlFetch`, which `InstanceCredentialsService` now declares.
