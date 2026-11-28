import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { Effect } from "effect";

import { Browser, BrowserError } from "../src/index.js";
import type { Page } from "../src/index.js";

const page: Page = {
  click: () => Effect.void,
  evaluate: () => Effect.die("unused"),
  goto: () => Effect.succeed(200),
  waitFor: () => Effect.void,
};

const anywhereAndFrance = Effect.scoped(
  Effect.gen(function* anywhereAndFrance() {
    yield* Browser.open();
    yield* Browser.openIn({ location: "FR" });
  })
);

describe("Browser", () => {
  it.effect("opens each page in the location its call names", () =>
    Effect.gen(function* opens() {
      const locations: (string | undefined)[] = [];

      yield* anywhereAndFrance.pipe(
        Effect.provide(
          Browser.layer<"FR">((location) => {
            locations.push(location);

            return Effect.succeed(page);
          })
        )
      );

      expect(locations).toStrictEqual([undefined, "FR"]);
    })
  );

  it.effect("passes a failed open to the caller", () =>
    Effect.gen(function* failed() {
      const error = yield* Effect.scoped(Browser.open()).pipe(
        Effect.provide(
          Browser.layer(() =>
            Effect.fail(new BrowserError({ operation: "open", reason: "down" }))
          )
        ),
        Effect.flip
      );

      expect(error.reason).toBe("down");
    })
  );

  it("leaves a location the provider does not cover as a requirement", () => {
    const anywhereOnly = Browser.layer(() => Effect.succeed(page));

    const uncovered = anywhereAndFrance.pipe(Effect.provide(anywhereOnly));

    expectTypeOf<Effect.Services<typeof uncovered>>().toEqualTypeOf<
      Browser<"FR">
    >();

    const covered = anywhereAndFrance.pipe(
      Effect.provide(Browser.layer<"FR" | "US">(() => Effect.succeed(page)))
    );

    expectTypeOf<Effect.Services<typeof covered>>().toEqualTypeOf<never>();
  });
});
