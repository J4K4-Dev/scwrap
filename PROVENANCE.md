# Provenance

Scwrap is licensed under the MIT License in [LICENSE](./LICENSE). Code comments are banned here (see AGENTS.md), so credit for borrowed code lives in this file. Borrowed code keeps its own MIT notice: [rat-stack](./LICENSES/rat-stack-MIT.txt), [Ultracite](./LICENSES/ultracite-MIT.txt), [Kit Langton's skills](./LICENSES/kitlangton-skills-MIT.txt), and the `LICENSE` files under `packages/oxlint-rules/src/anti-slop/`.

| Code | Origin | Notes |
| --- | --- | --- |
| `tsconfig.base.json`, `tsconfig.json`, `lefthook.yml`, `.nvmrc` | [joelhooks/rat-stack](https://github.com/joelhooks/rat-stack) at `d064749`, MIT ([notice](./LICENSES/rat-stack-MIT.txt)) | Copied. |
| `oxfmt.config.ts`, the rule settings in `packages/oxlint-rules/src/index.ts` | [haydenbleasel/ultracite](https://github.com/haydenbleasel/ultracite) 7.12.0, MIT ([notice](./LICENSES/ultracite-MIT.txt)) | Ultracite's `oxfmt` and `oxlint/core` settings written out: the formatter options without Tailwind class sorting, the rules `oxlint/core` turns off or configures unless that is already the default, and its test-file override. `oxfmt.config.ts` adds a `docs/**` ignore. |
| `scripts/vcs-command-policy.js`, `scripts/vcs-command-policy.d.ts`, `scripts/hooks/block-git-no-verify.mjs`, `.claude/settings.json`, `.cursor/hooks.json` | rat-stack at `d064749`, MIT | Copied; the two policy files no longer return a rewritten command. `.amp/plugins/block-git-no-verify.ts` is ours and reuses the same policy. |
| `packages/oxlint-rules/src/no-comments.ts` | rat-stack at `d064749`, MIT | Copied unchanged. |
| `packages/oxlint-rules/src/effect-tests.ts` | rat-stack at `d064749`, MIT, adapted there from [t3code](https://github.com/pingdotgg/t3code), MIT | Copied with local changes. |
| `packages/oxlint-rules/src/boundaries.ts` | rat-stack `scripts/oxlint-plugin-boundaries.ts` and `scripts/oxlint-plugin-patterns.ts` at `d064749`, MIT | Rewritten for scwrap's paths: `no-core-adapters`, `no-cross-layer-imports`, `no-module-level-mutable-state`. |
| `scripts/vendor-agent-sources.sh` | rat-stack at `d064749`, MIT | Trimmed to Effect, effect-solutions, Alchemy, and rat-stack itself. |
| `packages/oxlint-rules/src/anti-slop/` | [dmmulroy/anti-slop](https://github.com/dmmulroy/anti-slop) at `c44ef22`, MIT, via rat-stack at `d064749` | Vendored with rat-stack's local changes; see `UPSTREAM.md` there. |
| `packages/oxlint-rules/src/anti-slop/vendor/eslint-stylistic/` | [ESLint Stylistic](https://github.com/eslint-stylistic/eslint-stylistic) at `435c3ea`, MIT, via anti-slop | Its `LICENSE` is kept verbatim beside it. |
| `.agents/skills/effect/` | [kitlangton/skills](https://github.com/kitlangton/skills) `skills/effect` at `71195e3`, MIT ([notice](./LICENSES/kitlangton-skills-MIT.txt)) | Copied and formatted with oxfmt, with a Scwrap Conventions section added to `SKILL.md`. |
| `.agents/` (except `skills/`), root `package.json`, `pnpm-workspace.yaml`, `turbo.json`, `oxlint.config.ts` | Shaped after rat-stack's root files | Pins match rat-stack's `pins.md` as of 2026-10-02, except Effect `4.0.0` and Alchemy `2.0.0-beta.80`. |
