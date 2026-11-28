import { Browser, InstanceCredentials } from "@scwrap/domain";
import { Effect, Option } from "effect";

import { cloudflarePlaywright } from "./cloudflare-playwright.js";
import { frontDeskSession, outsideInstance } from "./front-desk.js";
import { openPlaywrightPage } from "./playwright.js";

export const browserRun = Browser.layer((_location, browserOptions) =>
  Effect.gen(function* browserRunPage() {
    const credentials = yield* InstanceCredentials;

    if (Option.isNone(credentials)) {
      return yield* outsideInstance("browser-run");
    }

    const { endpoint } = yield* frontDeskSession(
      credentials.value,
      "browser-run",
      {}
    );

    return yield* openPlaywrightPage(
      // @effect-diagnostics-next-line asyncFunction:off -- Playwright's launch is the Promise boundary; @cloudflare/playwright loads only when a Run opens a browser, so Node can import this provider.
      async () => {
        const { launch } = await cloudflarePlaywright();

        return await launch(endpoint);
      },
      browserOptions,
      () => Effect.void
    );
  })
);
