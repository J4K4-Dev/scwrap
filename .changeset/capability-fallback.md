---
"@scwrap/domain": minor
"@scwrap/browser": minor
"@scwrap/platform-apify": patch
---

Fall back between providers of one Capability. `Browser.firstAvailable(browserUse(), browserRun())` opens each page with the first provider that covers its location and opens it, and `ProxiedHttpClient.firstAvailable(...)` sends a route's requests through the next provider when one cannot carry them. Only a failed open or a transport failure falls back, never a site's answer, and each fallback logs a warning in the Run's trace.

`Browser.layer`, `ProxiedHttpClient.layer` and `playwrightBrowser` take a `countries` list that repeats the countries in their type, required for a provider of some countries (and `"all"` for a Browser of every country), so a fallback never opens a page or routes a request through a provider that ignores its country. They also take an optional `provider` name for traces.
