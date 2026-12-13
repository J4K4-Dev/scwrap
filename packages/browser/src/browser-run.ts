import { Browser, Connection } from "@scwrap/domain";
import { Effect } from "effect";

import { cloudflarePlaywright } from "./cloudflare-playwright.js";
import { connectionSession } from "./front-desk.js";
import { openPlaywrightPage } from "./playwright.js";

export const browserRun = <const Name extends string = "default">(
  options: { readonly connection?: Name } = {}
) =>
  Connection.layer("browser-run", options.connection, (connection) =>
    Browser.layer(
      (_location, browserOptions) =>
        Effect.gen(function* browserRunPage() {
          const { endpoint } = yield* connectionSession(
            "browser-run",
            // oxlint-disable-next-line typescript/promise-function-async -- opening through a connection is a Promise boundary.
            () => connection.open({})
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
        }),
      { provider: `browser-run/${options.connection ?? "default"}` }
    )
  );
