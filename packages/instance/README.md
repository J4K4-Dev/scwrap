# @scwrap/instance

Provision a [Scwrap](https://scwrap.dev) instance with [Alchemy](https://alchemy.run). Skip this step if you already have an instance. The [template](https://github.com/J4K4-Dev/scwrap-template) keeps infrastructure in `alchemy.run.ts` and Collections in `index.ts`:

```ts
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Scwrap from "@scwrap/instance";
import * as Alchemy from "alchemy";
import { Effect, Layer } from "effect";

export default Alchemy.Stack(
  "Scrapers",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), Scwrap.providers()),
    state: Cloudflare.state(),
  },
  Effect.gen(function* scrapers() {
    const scwrap = yield* Scwrap.Instance("Scwrap");

    return { url: scwrap.url };
  })
);
```

```sh
pnpm run provision --stage acme
```

Follow [Installation](https://scwrap.dev/getting-started/installation#requirements) for Cloudflare credentials and upgrades. [Deploy the Collection](https://scwrap.dev/getting-started/installation#deploy) separately through the template workflow.

The package ships the platform prebuilt. Upgrade the `@scwrap/*` packages together. If your stack used `Scwrap.Releases`, remove that declaration and any references to `instance.toolchain` **in the same upgrade**. Keep `Scwrap.providers()` so Alchemy can retire the old state without uninstalling Scrapers. Applying the removal with the old package would uninstall them.
