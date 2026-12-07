import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Exit } from "effect";

import { instanceBrowserOrigins } from "../src/instance-dashboard.js";

const originsOf = (value: string) =>
  instanceBrowserOrigins("SCWRAP_INSTANCE_BROWSER_ORIGINS").pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({ SCWRAP_INSTANCE_BROWSER_ORIGINS: value })
    ),
    Effect.exit
  );

describe("instanceBrowserOrigins", () => {
  it.effect(
    "binds HTTPS origins as a sorted list and refuses anything with a path or another scheme",
    () =>
      Effect.gen(function* origins() {
        expect(
          yield* originsOf(
            '["https://b.example", "https://a.example:8443", "https://b.example"]'
          )
        ).toEqual(
          Exit.succeed('["https://a.example:8443","https://b.example"]')
        );
        expect(yield* originsOf("")).toEqual(Exit.succeed(""));

        for (const refused of [
          '["http://a.example"]',
          '["https://a.example/app"]',
          '"https://a.example"',
        ]) {
          expect(Exit.isFailure(yield* originsOf(refused))).toBe(true);
        }
      })
  );
});
