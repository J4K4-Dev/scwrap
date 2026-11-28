import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect } from "effect";

import { instanceGrants } from "./instance-grants.ts";

const tableOf = (value?: string) =>
  instanceGrants("SCWRAP_INSTANCE_GRANTS").pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown(
        value === undefined ? {} : { SCWRAP_INSTANCE_GRANTS: value }
      )
    )
  );

describe("instanceGrants", () => {
  it.effect("binds the owner's grants as a canonical table", () =>
    Effect.gen(function* binds() {
      expect(
        yield* tableOf(
          JSON.stringify({
            "cbf-bid-publications": [
              "proxy:apify",
              "ai:workers-ai",
              "proxy:apify",
            ],
            "dbu-schedule": [],
            "fff-schedule": ["browser:browser-use"],
            flashscore: ["browser:browser-run"],
          })
        )
      ).toBe(
        '{"cbf-bid-publications":["ai:workers-ai","proxy:apify"],"dbu-schedule":[],"fff-schedule":["browser:browser-use"],"flashscore":["browser:browser-run"]}'
      );
      expect(yield* tableOf()).toBe("{}");
    })
  );

  it.effect("refuses unknown capabilities and malformed tables", () =>
    Effect.gen(function* refuses() {
      for (const value of [
        JSON.stringify({ "cbf-bid-publications": ["proxy:brightdata"] }),
        JSON.stringify({ "fff-schedule": ["browser:playwright"] }),
        JSON.stringify({ "cbf-bid-publications": "proxy:apify" }),
        JSON.stringify(["proxy:apify"]),
        '{"cbf-bid-publications": ["proxy:apify"]',
      ]) {
        const failure = yield* Effect.flip(tableOf(value));

        expect(failure._tag, value).toBe("InstanceGrantsInvalid");
      }
    })
  );
});
