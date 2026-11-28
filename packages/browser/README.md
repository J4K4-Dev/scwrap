# Browser providers

`@scwrap/browser` provides the `Browser` Capability whose port, `Browser.open` and `Browser.openIn`, lives in `@scwrap/domain`. Scrapers never import Playwright; a Release or a test picks one of these providers.

| Export | Import from | Provides | Source |
| --- | --- | --- | --- |
| `browserRun` | `@scwrap/browser/browser-run` | `Browser`: Cloudflare Browser Run through the release Worker's `BROWSER` binding, with `@cloudflare/playwright`. Covers no location. | [browser-run.ts](src/browser-run.ts) |
| `browserUse`, `browserUseWith({ timeoutMinutes })` | `@scwrap/browser/browser-use` | `Browser` for every country: a Browser Use cloud session over CDP whose `proxyCountryCode` is the page's location. Reads `BROWSER_USE_API_KEY`; stops the session and verifies it stopped when the scope closes. | [browser-use.ts](src/browser-use.ts) |
| `nodeBrowser({ prepare? })` | `@scwrap/browser/node` | `Browser` over a local Playwright Chromium, for acceptance tests and scripts. `prepare` receives each context, for example to `route` fixture pages. Needs the optional peer `playwright`. | [node.ts](src/node.ts) |
| `playwrightBrowser({ connect, prepare? })` | `@scwrap/browser` | A provider over any Playwright connection, covering the countries it is typed with. | [playwright.ts](src/playwright.ts) |

`browserRun` and `browserUse` load `@cloudflare/playwright` and `cloudflare:workers` only when a page opens, so Node, such as the `scwrap` CLI, can import them.

The reference is [The Browser Capability](../../docs/browser/browser.md) and [Providing a Browser](../../docs/browser/providing-a-browser.md).

## Tests

```sh
pnpm --filter @scwrap/browser test
```

[node.test.ts](test/node.test.ts) drives a real Chromium through the `Page` API: navigation status, clicks, waits, the time zone option, and a page failure as `BrowserError`.
