import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Result } from "effect";

import { instanceRetentionDays } from "../src/instance-retention.js";

const daysOf = (value?: string) =>
  instanceRetentionDays("SCWRAP_INSTANCE_RESULT_RETENTION_DAYS").pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown(
        value === undefined
          ? {}
          : { SCWRAP_INSTANCE_RESULT_RETENTION_DAYS: value }
      )
    ),
    Effect.result
  );

describe("instanceRetentionDays", () => {
  it.effect("defaults to 30 days and accepts 1 to 3650", () =>
    Effect.gen(function* accepts() {
      expect(yield* daysOf()).toStrictEqual(Result.succeed(30));
      expect(yield* daysOf(" ")).toStrictEqual(Result.succeed(30));
      expect(yield* daysOf("1")).toStrictEqual(Result.succeed(1));
      expect(yield* daysOf(" 90 ")).toStrictEqual(Result.succeed(90));
      expect(yield* daysOf("3650")).toStrictEqual(Result.succeed(3650));
    })
  );

  it.effect("refuses zero, fractions, out-of-range and non-numbers", () =>
    Effect.gen(function* refuses() {
      for (const value of ["0", "-5", "1.5", "3651", "30d", "NaN"]) {
        const days = yield* daysOf(value);

        expect(Result.isFailure(days)).toBe(true);
      }
    })
  );
});
