import { NodeCrypto } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { AccessTokenList } from "@scwrap/platform-cloudflare/deployments";
import { ConfigProvider, Effect, Schema } from "effect";

import { instanceTokens } from "./instance-tokens.ts";

const team = "t".repeat(40);

const other = "o".repeat(40);

const digestsOf = (value?: string) =>
  instanceTokens("SCWRAP_INSTANCE_RUN_TOKENS").pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown(
        value === undefined ? {} : { SCWRAP_INSTANCE_RUN_TOKENS: value }
      )
    ),
    Effect.provide(NodeCrypto.layer)
  );

describe("instanceTokens", () => {
  it.effect("binds each named token as its digest, keeping its scope", () =>
    Effect.gen(function* bindsDigests() {
      const bound = yield* digestsOf(
        JSON.stringify({
          team: { scrapers: ["earthquakes"], token: team },
          zeta: { token: other },
        })
      );

      expect(bound).not.toContain(team);
      expect(
        (yield* Schema.decodeEffect(Schema.fromJsonString(AccessTokenList))(
          bound
        )).map(({ name, scrapers }) => ({ name, scrapers }))
      ).toEqual([
        { name: "team", scrapers: ["earthquakes"] },
        { name: "zeta", scrapers: undefined },
      ]);
      expect(yield* digestsOf()).toBe("[]");
    })
  );

  it.effect(
    "refuses default, short or shared tokens without naming a token value",
    () =>
      Effect.gen(function* refuses() {
        for (const value of [
          JSON.stringify({ default: { token: team } }),
          JSON.stringify({ Team: { token: team } }),
          JSON.stringify({ team: { token: "short" } }),
          JSON.stringify({ a: { token: team }, b: { token: team } }),
          `{"team": {"token": "${team}"`,
        ]) {
          const failure = yield* Effect.flip(digestsOf(value));

          expect(failure._tag, value).toBe("InstanceTokensInvalid");
          expect(failure.message).not.toContain(team);
        }
      })
  );
});
