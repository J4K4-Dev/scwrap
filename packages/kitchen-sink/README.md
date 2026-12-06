# Kitchen-sink Scraper

`@scwrap/kitchen-sink` checks every Capability the SDKs offer in one Run. Each check becomes one item that says whether that Capability works on the instance, so a failing one shows without failing the Run.

| Part | Value |
| --- | --- |
| Definition | `KitchenSink` in [definition.ts](src/definition.ts) |
| Input (`KitchenSinkInput`) | `checks`: the checks to run. Optional; without it every check but `browser-use` and `firecrawl`, which are billed, runs. |
| Output (`CheckReport`) | `check`, `capability`, `status` (`passed`, `failed` or `skipped`), `detail`, `durationMs` |
| Errors | `RunTimeout` |
| Implementation | `KitchenSinkLive({ browserRun, browserUse, decisionModel, firecrawl })` in [kitchen-sink.ts](src/kitchen-sink.ts). Requires `HttpClient` and `ProxiedHttpClient`. |
| Release | `kitchen-sink`, a Worker release in [instance-kitchen-sink.ts](../../apps/infra/src/instance-kitchen-sink.ts) |

The checks are `settings`, `http`, `proxy`, `captcha-templates`, `workers-ai`, `browser-run`, `browser-use` and `firecrawl`. What each one does, and the grants and settings an instance gives the Scraper, are in [Example Scrapers](../../docs/catalog/scrapers.md#kitchen-sink).

Each item looks like this:

```json
{
  "capability": "ProxiedHttpClient through apifyProxy (proxy:apify)",
  "check": "proxy",
  "detail": "egress from 203.0.113.7 instead of 192.0.2.1",
  "durationMs": 812,
  "status": "passed"
}
```

## Verification

```sh
pnpm --filter @scwrap/kitchen-sink test
```

The test runs the Scraper with fake sites and providers that fail, and checks that every check reports its own status, that a failed Capability does not stop the Run, and that the proxy check fails when the proxy leaves from the direct address.
