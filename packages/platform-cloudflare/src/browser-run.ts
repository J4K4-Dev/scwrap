import { Config, Effect, Redacted } from "effect";

import { RunnerFailure } from "./runner-protocol.js";

export const browserRunSession = Effect.fn("BrowserRun.session")(
  function* browserRunSession() {
    const { accountId, token } = yield* Config.all({
      accountId: Config.String("BROWSER_RUN_ACCOUNT_ID"),
      token: Config.Redacted("BROWSER_RUN_TOKEN"),
    }).pipe(
      Effect.mapError(
        () => new RunnerFailure({ reason: "Browser Run is not configured" })
      )
    );

    return {
      endpoint: `wss://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/browser-run/devtools/browser`,
      headers: { authorization: `Bearer ${Redacted.value(token)}` },
    };
  }
);
