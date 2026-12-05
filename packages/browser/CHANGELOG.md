# @scwrap/browser

## 0.11.0

### Patch Changes

- @scwrap/domain@0.11.0

## 0.10.0

### Patch Changes

- 3c75c77: `browserRun` and `browserUse` typecheck when a project resolves `@scwrap/browser` from source with `moduleResolution: "Bundler"`, where `@cloudflare/playwright`'s own declarations resolve and no longer match its narrowed type.
- @scwrap/domain@0.10.0

## 0.9.0

### Patch Changes

- 282c31e: Point the docs links at https://scwrap.dev: every package's npm `homepage`, the package READMEs, and the `scwrap` CLI messages that name a docs page.
- Updated dependencies [282c31e]
  - @scwrap/domain@0.9.0

## 0.8.0

### Minor Changes

- 39ce9f6: The SDKs and the instance now share `effect` 4.2.0 instead of 4.0.5: move your `effect`, `@effect/*` and `@effect/platform-node-shared` override to 4.2.0, `@effect/tsgo` to 0.74.1 and the `playwright-core` override to 1.65.2. `scwrap-sdk.mjs` now also shares `Digest` and `SecureRandom` from `effect/crypto`, which replaced Effect's `Crypto` module in 4.1; it still exports `Crypto` for Releases built against Effect 4.0, deprecated and removed in a later version. `TextCaptchaSolver.fromDecisionModel` sends the captcha as a `Decision.Image` input field, as `effect/ai` 4.1 requires.

### Patch Changes

- Updated dependencies [39ce9f6]
  - @scwrap/domain@0.8.0

## 0.7.0

### Patch Changes

- @scwrap/domain@0.7.0

## 0.6.0

### Minor Changes

- 62fe26f: `page.goto` and `navigate` take an optional `NavigationOptions` whose `waitUntil` takes Playwright's values (`load`, `domcontentloaded`, `networkidle`, `commit`). `{ waitUntil: "domcontentloaded" }` returns once the document is parsed instead of waiting for the `load` event, for a site whose ads and trackers delay `load` past the page's `timeout`; the Scraper must then wait for its content with `page.waitFor`. The default still waits for `load`.

### Patch Changes

- Updated dependencies [62fe26f]
  - @scwrap/domain@0.6.0
