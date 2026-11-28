import { describe, expect, it } from "@effect/vitest";
import { Arbitrary, Effect, Exit, Ref, Schema, Stream } from "effect";

import { Blocked, Scraper, UpstreamDown } from "../src/index.js";

const Price = Schema.Struct({
  cents: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  sku: Schema.NonEmptyString,
});

const Prices = Scraper.make("Prices", {
  error: Blocked,
  input: Schema.Struct({ count: Schema.FiniteFromString }),
  output: Price,
});

const pricesWith = (
  emit: (count: number) => Stream.Stream<typeof Price.Type, Blocked>
) =>
  Prices.toLayer({
    Prices: ({ count }) => emit(count),
  });

describe("Scraper.run", () => {
  it.effect.prop(
    "decodes input and emits each item encoded through the output schema",
    {
      cents: Arbitrary.schema(
        Schema.Array(
          Schema.Int.check(Schema.isBetween({ maximum: 10_000, minimum: 0 }))
        )
      ),
    },
    ({ cents }) =>
      Effect.gen(function* encodesItems() {
        const expected = cents.map((value, index) => ({
          cents: value,
          sku: `sku-${index}`,
        }));

        const items = yield* Stream.runCollect(
          Scraper.run(Prices, { count: String(cents.length) })
        );

        expect(items).toEqual(expected);
      }).pipe(
        Effect.provide(
          pricesWith((count) =>
            Stream.fromIterable(
              cents
                .slice(0, count)
                .map((value, index) => ({ cents: value, sku: `sku-${index}` }))
            )
          )
        )
      )
  );

  it.effect(
    "rejects input that fails the Definition before the Implementation runs",
    () =>
      Effect.gen(function* rejectsInput() {
        const calls = yield* Ref.make(0);

        const error = yield* Stream.runCollect(
          Scraper.run(Prices, { count: "three" })
        ).pipe(
          Effect.flip,
          Effect.provide(
            pricesWith(() =>
              Stream.fromEffect(Ref.updateAndGet(calls, (n) => n + 1)).pipe(
                Stream.as({ cents: 1, sku: "never" })
              )
            )
          )
        );

        expect(error._tag).toBe("InvalidInput");
        expect(yield* Ref.get(calls)).toBe(0);
      })
  );

  it.effect(
    "stops with SchemaDrift at the first item that breaks the output schema, keeping earlier items",
    () =>
      Effect.gen(function* drifts() {
        const delivered = yield* Ref.make<readonly unknown[]>([]);

        const exit = yield* Scraper.run(Prices, { count: "3" }).pipe(
          Stream.runForEach((item) =>
            Ref.update(delivered, (items) => [...items, item])
          ),
          Effect.exit,
          Effect.provide(
            pricesWith(() =>
              Stream.make(
                { cents: 5, sku: "a" },
                { cents: -1, sku: "b" },
                { cents: 7, sku: "c" }
              )
            )
          )
        );

        expect(yield* Ref.get(delivered)).toEqual([{ cents: 5, sku: "a" }]);
        expect(Exit.isFailure(exit) && exit.cause.toString()).toContain(
          "SchemaDrift"
        );
      })
  );

  it.effect("passes declared errors through unchanged", () =>
    Effect.gen(function* declared() {
      const error = yield* Stream.runCollect(
        Scraper.run(Prices, { count: "1" })
      ).pipe(
        Effect.flip,
        Effect.provide(
          pricesWith(() => Stream.fail(new Blocked({ reason: "captcha" })))
        )
      );

      expect(error).toEqual(new Blocked({ reason: "captcha" }));
    })
  );

  it("rejects an Implementation that fails with an undeclared error at compile time", () => {
    const undeclared = () =>
      Prices.toLayer({
        // @ts-expect-error -- UpstreamDown is not in the Prices error union
        // @effect-diagnostics-next-line missingEffectError:off -- the undeclared error is the point of this compile-time check
        Prices: () => Stream.fail(new UpstreamDown({ reason: "undeclared" })),
      });

    expect(undeclared).toBeTypeOf("function");
  });
});
