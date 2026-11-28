import { Browser, BrowserError } from "@scwrap/domain";
import type { CountryCode } from "@scwrap/domain";
import { Config, Effect, Redacted, Schedule, Schema } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import { cloudflarePlaywright } from "./cloudflare-playwright.js";
import { openPlaywrightPage } from "./playwright.js";

type Code = typeof CountryCode.Type;

const Session = Schema.Struct({
  cdpUrl: Schema.NonEmptyString,
  id: Schema.String,
});

const proxyCountry = (location: Code | undefined) => {
  if (location === undefined) {
    return null;
  }

  return location === "GB" ? "uk" : location.toLowerCase();
};

const failed = (reason: string) =>
  new BrowserError({ operation: "open", reason });

const session = Effect.fn("BrowserUse.session")(function* session(
  location: Code | undefined,
  timeoutMinutes: number
) {
  const key = yield* Config.Redacted("BROWSER_USE_API_KEY").pipe(
    Effect.mapError(() => failed("Browser Use is not configured"))
  );

  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(
      HttpClientRequest.prependUrl("https://api.browser-use.com/api/v4")
    ),
    HttpClient.mapRequest(
      HttpClientRequest.setHeader("X-Browser-Use-API-Key", Redacted.value(key))
    ),
    HttpClient.filterStatusOk
  );

  const opened = yield* Effect.acquireRelease(
    client
      .execute(
        HttpClientRequest.post("/browsers").pipe(
          HttpClientRequest.bodyJsonUnsafe({
            proxyCountryCode: proxyCountry(location),
            timeout: timeoutMinutes,
          })
        )
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Session)),
        Effect.timeout("30 seconds"),
        Effect.mapError(() => failed("Browser Use session creation failed"))
      ),
    ({ id }) =>
      client
        .execute(
          HttpClientRequest.patch(`/browsers/${id}`).pipe(
            HttpClientRequest.bodyJsonUnsafe({ action: "stop" })
          )
        )
        .pipe(
          Effect.andThen(() => client.get(`/browsers/${id}`)),
          Effect.flatMap(
            HttpClientResponse.schemaBodyJson(
              Schema.Struct({ status: Schema.Literal("stopped") })
            )
          ),
          Effect.timeout("10 seconds"),
          Effect.retry({ schedule: Schedule.spaced("1 second"), times: 2 }),
          Effect.tapError(() =>
            Effect.logError(
              `Browser Use session ${id} could not be stopped; its timeout remains active`
            )
          ),
          Effect.ignore
        )
  );

  yield* Effect.annotateCurrentSpan({
    "browserUse.location": location ?? "any",
    "browserUse.session.id": opened.id,
  });

  return opened;
});

const webSocketOf = (url: string) => ({
  // oxlint-disable-next-line typescript/promise-function-async -- @cloudflare/playwright calls this Fetcher-shaped object.
  fetch: () =>
    // @effect-diagnostics-next-line globalFetch:off -- a CDP WebSocket upgrade, handed to @cloudflare/playwright, is not an HTTP request.
    fetch(url.replace(/^ws/u, "http"), { headers: { Upgrade: "websocket" } }),
});

export const browserUseWith = (options: { readonly timeoutMinutes: number }) =>
  Browser.layer<Code>((location, browserOptions) =>
    session(location, options.timeoutMinutes).pipe(
      Effect.flatMap(({ cdpUrl, id }) =>
        openPlaywrightPage(
          // @effect-diagnostics-next-line asyncFunction:off -- connect is the Promise boundary; @cloudflare/playwright loads only when a Run opens a browser, so Node can import this provider.
          async () => {
            const { connect } = await cloudflarePlaywright();

            return await connect(webSocketOf(cdpUrl), id);
          },
          browserOptions,
          () => Effect.void
        )
      ),
      Effect.provide(FetchHttpClient.layer)
    )
  );

export const browserUse = browserUseWith({ timeoutMinutes: 10 });
