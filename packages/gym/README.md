# @scwrap/gym

A test site for scrapers. Each hurdle reproduces one generic anti-scraping technique, such as a font that swaps digits, a next link that loops or a country block, and serves the same made-up products as an open control page. A test picks the hurdles a real source uses, runs its scraper against them and gets one score per hurdle for data quality, access behaviour and effort.

```ts
import { serve } from "@scwrap/gym/server";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";

const result =
  yield *
  serve().pipe(
    Effect.flatMap((gym) => gym.run(scrape, ["dynamic-font", "rate-limit"]))
  );
```

`serve()` starts the gym on a free local port for the test's Scope. `connect(url)` runs against a deployed gym such as https://gym.scwrap.dev, whose dashboard lists every hurdle and the latest results.

Docs: https://scwrap.dev/gym/overview
