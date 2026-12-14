# Browser providers

`@scwrap/browser` provides the `Browser` Capability whose port, `Browser.open` and `Browser.openIn`, lives in `@scwrap/domain`. Scrapers never import Playwright; a Release or a test picks one of these providers.

| Export | Import from | Provides | Source |
| --- | --- | --- | --- |
| `browserRun({ connection? })` | `@scwrap/browser/browser-run` | `Browser`: Cloudflare Browser Run through the instance's front desk, with `@cloudflare/playwright`. Needs a `browser-run` connection. Covers no location. | [browser-run.ts](src/browser-run.ts) |
| `browserUse({ connection?, timeoutMinutes? })` | `@scwrap/browser/browser-use` | `Browser` for every country: a Browser Use cloud session over CDP whose `proxyCountryCode` is the page's location. Gets the session through a `browser-use` connection: the instance's front desk, or `Connection.local` with `BROWSER_USE_API_KEY`; stops the session and verifies it stopped when the scope closes. | [browser-use.ts](src/browser-use.ts) |
| `oxylabsBrowser({ connection? })` | `@scwrap/browser/oxylabs-browser` | Oxylabs Agent Browser through the front desk. The browser disconnects when the page scope closes. No persistent session or profile. | [oxylabs-browser.ts](src/oxylabs-browser.ts) |
| `surfsky({ connection? })` | `@scwrap/browser/surfsky` | A one-time Surfsky browser through the front desk. The front desk explicitly stops the session when the page scope closes. | [surfsky.ts](src/surfsky.ts) |
| `nodeBrowser({ prepare? })` | `@scwrap/browser/node` | `Browser` over a local Playwright Chromium, for acceptance tests and scripts. `prepare` receives each context, for example to `route` fixture pages. Needs the optional peer `playwright`. | [node.ts](src/node.ts) |
| `playwrightBrowser({ connect, prepare?, countries?, provider? })` | `@scwrap/browser` | A provider over any Playwright connection, covering the countries it is typed with and lists in `countries`. | [playwright.ts](src/playwright.ts) |

`Browser.firstAvailable(browserUse(), browserRun())` from `@scwrap/domain` opens each page with the first provider that covers its location and opens it ([Falling back to another provider](https://scwrap.dev/browser/providing-a-browser#falling-back-to-another-provider)).

The cloud providers load `@cloudflare/playwright` only when a page opens, so Node, such as the `scwrap` CLI, can import them.

`oxylabsBrowser()` and `surfsky()` support `Browser.open()` and request DE or US for `Browser.openIn()`. Surfsky uses the account's default pool unless a location requests a residential proxy. The regional API URL selects compute, not the exit country. Local fixtures check the requests, not live provider coverage, proxy inheritance or billing.

The reference is [The Browser Capability](https://scwrap.dev/browser/browser) and [Providing a Browser](https://scwrap.dev/browser/providing-a-browser).

## Tests

```sh
pnpm --filter @scwrap/browser test
```

[front-desk.test.ts](test/front-desk.test.ts) checks how the cloud providers open and close sessions through the front desk. [node.test.ts](test/node.test.ts) drives a real Chromium through the `Page` API: navigation status, clicks, waits, the time zone option, and a page failure as `BrowserError`.
