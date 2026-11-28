import { expect, it } from "@effect/vitest";
import { Browser } from "@scwrap/browser";
import { Effect } from "effect";
import type { BrowserContext } from "playwright";

import { scopedBrowserLayer } from "../src/browser.js";

// oxlint-disable-next-line typescript/promise-function-async -- The fake implements Playwright's native Promise boundary.
const close = () => Promise.reject(new Error("Browser already disconnected"));

it.effect(
  "Browser scopes preserve their result when context and connection cleanup reject",
  () =>
    Effect.gen(function* browserScope() {
      const closing: Pick<BrowserContext, "close"> = { close };

      // oxlint-disable-next-line typescript/promise-function-async -- The fake implements Playwright's native Promise boundary.
      const layer = scopedBrowserLayer(() =>
        Promise.resolve({
          close,
          // oxlint-disable-next-line typescript/promise-function-async -- The fake implements Playwright's native Promise boundary.
          newContext: () =>
            // SAFETY: the Run only opens the context; scope cleanup calls close, the one method the fake rejects with.
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a full Playwright context is not needed to exercise cleanup.
            Promise.resolve(closing as BrowserContext),
        })
      );

      const result = yield* Effect.gen(function* useBrowser() {
        const browser = yield* Browser;
        yield* browser.open();

        return "completed Run";
      }).pipe(Effect.scoped, Effect.provide(layer));

      expect(result).toBe("completed Run");
    })
);
