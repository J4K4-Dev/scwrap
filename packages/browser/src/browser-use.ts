import { Browser, Connection } from "@scwrap/domain";
import type { CountryCode } from "@scwrap/domain";
import { Effect } from "effect";

import { cloudflarePlaywright } from "./cloudflare-playwright.js";
import { connectionSession } from "./front-desk.js";
import { openPlaywrightPage } from "./playwright.js";

type Code = typeof CountryCode.Type;

export const browserUse = <const Name extends string = "default">(
  options: {
    readonly connection?: Name;
    readonly timeoutMinutes?: number;
  } = {}
) =>
  Connection.layer("browser-use", options.connection, (connection) =>
    Browser.layer<Code>(
      (location, browserOptions) =>
        connectionSession(
          "browser-use",
          // oxlint-disable-next-line typescript/promise-function-async -- opening through a connection is a Promise boundary.
          () =>
            connection.open({
              country: location,
              timeoutMinutes: options.timeoutMinutes ?? 10,
            })
        ).pipe(
          Effect.flatMap(({ endpoint, id }) =>
            openPlaywrightPage(
              // @effect-diagnostics-next-line asyncFunction:off -- connect is the Promise boundary; @cloudflare/playwright loads only when a Run opens a browser, so Node can import this provider.
              async () => {
                const { connect } = await cloudflarePlaywright();

                return await connect(endpoint, id);
              },
              browserOptions,
              () => Effect.void
            )
          )
        ),
      {
        countries: "all",
        provider: `browser-use/${options.connection ?? "default"}`,
      }
    )
  );
