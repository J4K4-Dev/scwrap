# @scwrap/instance

A [Scwrap](https://scwrap.dev) instance as [Alchemy](https://alchemy.run) resources. Declare it next to your Scrapers and deploy both with `alchemy deploy`:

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

    yield* Scwrap.Releases("Scrapers", {
      from: new URL("./scrapers/", import.meta.url),
      instance: scwrap,
    });

    return { url: scwrap.url };
  })
);
```

```sh
CLOUDFLARE_ACCOUNT_ID=… CLOUDFLARE_API_TOKEN=… alchemy deploy --stage acme
```

Start from [scwrap-template](https://github.com/J4K4-Dev/scwrap-template) and read [Installation](https://scwrap.dev/getting-started/installation) for the token, the options and upgrades.

The package ships the instance's platform prebuilt and names the build toolchain its instances download from the Scwrap repository's GitHub Release of the same version. Upgrade it together with the other `@scwrap/*` packages.
