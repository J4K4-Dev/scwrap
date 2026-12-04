---
"@scwrap/ai-cloudflare": minor
---

`@scwrap/ai-cloudflare` re-exports `@effect/ai-cloudflare`'s `CloudflareDecisionModel`, so a Release gets a Workers AI `DecisionModel` such as Clef with `CloudflareDecisionModel.layer({ model: "clef" })` while importing only `effect` and the Scwrap SDKs, as instance builds require.
