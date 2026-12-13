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
          Browser.layer<"FR">(
            (location) => {
              locations.push(location);

              return Effect.succeed(page);
            },
            { countries: ["FR"] }
          )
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
      Effect.provide(
        Browser.layer<"FR" | "US">(() => Effect.succeed(page), {
          countries: ["FR", "US"],
        })
      )
    );

    expectTypeOf<Effect.Services<typeof covered>>().toEqualTypeOf<never>();
  });
});

const failedOpen = new BrowserError({ operation: "open", reason: "down" });

describe("Browser.firstAvailable", () => {
  it.effect("opens with the next provider when one fails to open", () =>
    Effect.gen(function* fallsBack() {
      const opened: string[] = [];

      yield* Effect.scoped(Browser.openIn({ location: "FR" })).pipe(
        Effect.provide(
          Browser.firstAvailable(
            Browser.layer<"FR">(
              (location) => {
                opened.push(`first:${location}`);

                return Effect.fail(failedOpen);
              },
              { countries: ["FR"], provider: "first" }
            ),
            Browser.layer<"FR" | "US">(
              (location) => {
                opened.push(`second:${location}`);

                return Effect.succeed(page);
              },
              { countries: ["FR", "US"], provider: "second" }
            )
          )
        )
      );

      expect(opened).toStrictEqual(["first:FR", "second:FR"]);
    })
  );

  it.effect(
    "never opens a located page with a provider that does not cover it",
    () =>
      Effect.gen(function* skips() {
        const opened: string[] = [];

        const providers = Browser.firstAvailable(
          Browser.layer<"FR">(
            (location) => {
              opened.push(`located:${location}`);

              return Effect.fail(failedOpen);
            },
            { countries: ["FR"], provider: "located" }
          ),
          Browser.layer(
            (location) => {
              opened.push(`anywhere:${location ?? "any"}`);

              return Effect.succeed(page);
            },
            { provider: "anywhere" }
          )
        );

        const error = yield* Effect.scoped(
          Browser.openIn({ location: "FR" })
        ).pipe(Effect.provide(providers), Effect.flip);

        yield* Effect.scoped(Browser.open()).pipe(Effect.provide(providers));

        expect(error.reason).toBe("located: down");
        expect(opened).toStrictEqual([
          "located:FR",
          "located:undefined",
          "anywhere:any",
        ]);
      })
  );

  it("covers every country one of its providers covers", () => {
    const anywhereOnly = Browser.layer(() => Effect.succeed(page));

    const withFrance = anywhereAndFrance.pipe(
      Effect.provide(
        Browser.firstAvailable(
          anywhereOnly,
          Browser.layer<"FR">(() => Effect.succeed(page), {
            countries: ["FR"],
          })
        )
      )
    );

    const withoutFrance = anywhereAndFrance.pipe(
      Effect.provide(Browser.firstAvailable(anywhereOnly, anywhereOnly))
    );

    expectTypeOf<Effect.Services<typeof withFrance>>().toEqualTypeOf<never>();

    expectTypeOf<Effect.Services<typeof withoutFrance>>().toEqualTypeOf<
      Browser<"FR">
    >();
  });
});
