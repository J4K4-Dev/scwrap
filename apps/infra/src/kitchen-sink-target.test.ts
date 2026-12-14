import { expect, it } from "@effect/vitest";
import { ConfigProvider, Effect } from "effect";

import { kitchenSinkTarget } from "./kitchen-sink-target.js";

const id = "scwrap/kitchen-sink";

const settings = {
  CLOUDFLARE_ACCOUNT_ID: "account",
  SCWRAP_CAPTCHA_GATEWAY_ID: "scwrap-captcha-production",
};

const target = (stage: string, table: Record<string, Record<string, string>>) =>
  kitchenSinkTarget(stage, "account").pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        SCWRAP_INSTANCE_SCRAPER_SETTINGS: JSON.stringify(table),
      })
    )
  );

it.effect(
  "binds only the two verified production IDs at the Collection path",
  () =>
    Effect.gen(function* check() {
      const table = {
        [id]: { ...settings, SITE_KEY: "private" },
        other: { SITE_KEY: "other" },
      };

      expect(yield* target("production", table)).toStrictEqual({
        captchaTarget: { id, settings },
      });
      expect(yield* target("fresh-1", table)).toStrictEqual({});
      expect(
        yield* target("production", { "kitchen-sink": settings }).pipe(
          Effect.flip
        )
      ).toBeInstanceOf(Error);
      expect(
        yield* target("production", {
          [id]: { ...settings, CLOUDFLARE_ACCOUNT_ID: "wrong" },
        }).pipe(Effect.flip)
      ).toBeInstanceOf(Error);
    })
);
