import { BrowserError } from "@scwrap/domain";
import type { FrontDeskBrowser } from "@scwrap/domain";
import { Effect } from "effect";

const failed = (cause: unknown) =>
  new BrowserError({
    operation: "open",
    reason: cause instanceof Error ? cause.message : String(cause),
  });

export const connectionSession = (
  provider: string,
  open: () => Promise<FrontDeskBrowser>
) =>
  Effect.acquireRelease(
    Effect.tryPromise({ catch: failed, try: open }),
    (opened) =>
      // oxlint-disable-next-line typescript/promise-function-async -- close is the connection session's RPC method, a Promise boundary.
      Effect.tryPromise(() => opened.session.close()).pipe(
        Effect.tapError(() =>
          Effect.logError(
            `The connection could not close a ${provider} session; its timeout remains active`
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
