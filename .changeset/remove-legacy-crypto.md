---
"@scwrap/deploy": minor
---

`scwrap-sdk.mjs` no longer exports `Crypto`, deprecated since 0.7.0 for Releases built against Effect 4.0; `sdk-contract.json` lists it under `removed`. Rebuild such a Release against Effect 4.2, which provides `SecureRandom` and `Digest` from `effect/crypto`.
