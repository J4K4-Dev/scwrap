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

The package ships the instance's platform prebuilt and names the build toolchain its instances download from the Scwrap repository's GitHub Release of the same version. Upgrade it together with the other `@scwrap/*` packages.
