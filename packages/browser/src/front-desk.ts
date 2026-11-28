import { BrowserError } from "@scwrap/domain";
import type {
  FrontDeskBrowserProvider,
  InstanceCredentialsService,
} from "@scwrap/domain";
import { Effect } from "effect";

const failed = (cause: unknown) =>
  new BrowserError({
    operation: "open",
    reason: cause instanceof Error ? cause.message : String(cause),
  });

export const outsideInstance = (provider: FrontDeskBrowserProvider) =>
  failed(
    `${provider} for Workers runs only inside a Scwrap instance, whose front desk holds the browser`
  );

export const frontDeskSession = (
  credentials: InstanceCredentialsService,
  provider: FrontDeskBrowserProvider,
  options: Parameters<InstanceCredentialsService["browserOpen"]>[1]
) =>
  Effect.acquireRelease(
    Effect.tryPromise({
      catch: failed,
      // oxlint-disable-next-line typescript/promise-function-async -- browserOpen is the front desk's RPC method, a Promise boundary.
      try: () => credentials.browserOpen(provider, options),
    }),
    (opened) =>
      // oxlint-disable-next-line typescript/promise-function-async -- close is the front desk session's RPC method, a Promise boundary.
      Effect.tryPromise(() => opened.session.close()).pipe(
        Effect.tapError(() =>
          Effect.logError(
            `The front desk could not close a ${provider} session; its timeout remains active`
          )
        ),
        Effect.ignore
      )
  ).pipe(
    Effect.map(({ session, sessionId }) => ({
      endpoint: session,
      id: sessionId ?? "",
    }))
  );
