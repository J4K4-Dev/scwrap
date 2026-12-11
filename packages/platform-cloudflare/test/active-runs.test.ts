import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";

import { activeRuns } from "../src/run-owner.js";
import type { ResultBucket } from "../src/runtime.js";

it.effect(
  "keeps scraper and page order and stops at the first expired Run",
  () =>
    Effect.gen(function* paginatedRuns() {
      const lifetime = 16 * 60 * 1000;
      yield* TestClock.setTime(lifetime + 1);

      const results: ResultBucket = {
        get: () => Effect.succeed('{"status":"running"}'),
        list: (prefix, { cursor, limit }) => {
          const key = (startedAt: number, id: string) =>
            `${prefix}${9_999_999_999_999 - startedAt}-${id}`;

          expect(limit).toBe(100);

          if (prefix === "index/other/") {
            return Effect.succeed({ cursor: null, keys: [key(2, "last")] });
          }

          if (cursor === undefined) {
            return Effect.succeed({ cursor: "next", keys: [key(2, "first")] });
          }

          expect(cursor).toBe("next");

          return Effect.succeed({
            cursor: "past-cutoff",
            keys: [key(1, "boundary"), key(0, "expired")],
          });
        },
        put: () => Effect.die("Unexpected write"),
      };

      expect(yield* activeRuns(results, ["catalog", "other"])).toEqual([
        { resultId: "first", scraper: "catalog" },
        { resultId: "boundary", scraper: "catalog" },
        { resultId: "last", scraper: "other" },
      ]);
    })
);
