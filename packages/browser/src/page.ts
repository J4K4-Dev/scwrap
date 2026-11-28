import { httpStatusFailure } from "@scwrap/domain";
import { Effect } from "effect";
import type { Playwright } from "effect-playwright";

export const navigate = Effect.fn("Browser.navigate")(function* navigate(
  page: Playwright.Page,
  url: string,
  source: string
) {
  const response = yield* page.use(
    // oxlint-disable-next-line typescript/promise-function-async -- effect-playwright's goto drops the response; its status decides the failure.
    (raw) => raw.goto(url, { timeout: 30_000 })
  );

  const status = response?.status() ?? 0;

  if (status >= 200 && status < 300) {
    return status;
  }

  return yield* httpStatusFailure(status, `${source} answered ${status}`);
});

export const clickUntilChanged = Effect.fn("Browser.clickUntilChanged")(
  function* clickUntilChanged<E>(
    page: Playwright.Page,
    selector: string,
    signature: () => string,
    onStall: () => E
  ) {
    const before = yield* page.evaluate(signature);

    yield* page.locator(selector).click();

    yield* page
      .use(
        // oxlint-disable-next-line typescript/promise-function-async -- effect-playwright's waitForFunction takes a function; the caller's signature is composed into one page expression with the signature read before the click.
        (raw) =>
          raw.waitForFunction(
            `(${String(signature)})() !== ${JSON.stringify(before)}`
          )
      )
      .pipe(Effect.mapError(onStall));
  }
);
