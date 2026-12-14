// @effect-diagnostics asyncFunction:off -- Cloudflare Playwright and the Worker socket use Promises.
import { Browser, Connection } from "@scwrap/domain";
import type { FrontDeskBrowserSession } from "@scwrap/domain";
import { Effect, Exit, Scope } from "effect";
import type { Tracer } from "effect";

import { cloudflarePlaywright } from "./cloudflare-playwright.js";
import { connectionSession } from "./front-desk.js";
import { openPlaywrightPage } from "./playwright.js";

const attach = async (
  endpoint: FrontDeskBrowserSession,
  provider: string,
  span: Tracer.Span
) => {
  const { connect } = await cloudflarePlaywright();
  let socket: WebSocket | undefined;
  let code: number | undefined;

  try {
    return await connect(
      {
        fetch: async (url, init) => {
          const response: Response & { webSocket?: WebSocket } =
            await endpoint.fetch(url, init);

          ({ webSocket: socket } = response);
          socket?.addEventListener("close", ({ code: closeCode }) => {
            code = closeCode;
            span.attribute("browser.closeCode", closeCode);
          });

          return response;
        },
      },
      provider
    );
  } catch (error) {
    socket?.close();

    if (code !== undefined) {
      throw new Error(`Browser socket closed with code ${code}`, {
        cause: error,
      });
    }

    throw error;
  }
};

export const remoteBrowser =
  <P extends "oxylabs-browser" | "surfsky">(provider: P) =>
  <const Name extends string = "default">(
    options: { readonly connection?: Name } = {}
  ) =>
    Connection.layer(provider, options.connection, (connection) =>
      Browser.layer<"DE" | "US">(
        (country, browserOptions) =>
          Effect.gen(function* openRemotePage() {
            const attempt = yield* Scope.fork(yield* Effect.scope);

            const span = yield* Effect.makeSpanScoped("Browser.session", {
              attributes: { "browser.provider": provider },
            }).pipe(Scope.provide(attempt));

            return yield* connectionSession(
              provider,
              connection.open.bind(connection, { country })
            ).pipe(
              Effect.flatMap(({ endpoint }) =>
                openPlaywrightPage(
                  attach.bind(undefined, endpoint, provider, span),
                  browserOptions,
                  () => Effect.void
                )
              ),
              Scope.provide(attempt),
              Effect.onError((cause) =>
                Scope.close(attempt, Exit.failCause(cause))
              )
            );
          }),
        {
          countries: ["DE", "US"],
          provider: `${provider}/${options.connection ?? "default"}`,
        }
      )
    );
