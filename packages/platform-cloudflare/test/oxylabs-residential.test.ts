import { describe, expect, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";

import { oxylabsResidentialEndpoint as endpoint } from "../src/oxylabs-residential.js";

const settings = {
  connection: "west",
  password: "p@ss:word",
  runId: "run-1",
  username: "proxy1",
};

describe("Oxylabs Residential endpoint", () => {
  it.effect(
    "binds one exit for the Run and separates otherwise similar Run IDs",
    () =>
      Effect.gen(function* runAffinity() {
        const first = yield* endpoint({ country: "DE" }, settings);

        const same = yield* endpoint(
          { country: "DE", session: "run" },
          settings
        );

        const next = yield* endpoint(
          { country: "DE" },
          { ...settings, runId: "run1" }
        );

        expect(first.server).toBe("https://pr.oxylabs.io:7777");
        expect(Redacted.value(first.password)).toBe(settings.password);
        expect(first.username).toMatch(
          /^customer-proxy1-cc-DE-sessid_oneip-[a-f0-9]{24}-sesstime-15$/u
        );
        expect(same.username).toBe(first.username);
        expect(next.username).not.toBe(first.username);
      })
  );

  it.effect(
    "shares a sticky ID across Runs only for the same connection and country",
    () =>
      Effect.gen(function* sharedAffinity() {
        const route = { session: "shared" } as const;
        const first = yield* endpoint(route, settings);
        const next = yield* endpoint(route, { ...settings, runId: "run-2" });

        const other = yield* endpoint(route, {
          ...settings,
          connection: "east",
        });

        const de = yield* endpoint({ ...route, country: "DE" }, settings);

        expect(first.username).toMatch(
          /^customer-proxy1-sessid-[a-f0-9]{24}-sesstime-1440$/u
        );
        expect(next.username).toBe(first.username);
        expect(other.username).not.toBe(first.username);
        expect(de.username.replace("-cc-DE", "")).not.toBe(first.username);
      })
  );

  it.effect(
    "refuses unsupported routes and malformed proxy users before relaying",
    () =>
      Effect.gen(function* refused() {
        expect(
          yield* Effect.flip(endpoint({ country: "AQ" }, settings))
        ).toContain("country");
        expect(
          yield* Effect.flip(
            endpoint({}, { ...settings, username: "proxy-cc-US" })
          )
        ).toContain("username");
        expect(
          yield* Effect.flip(endpoint({}, { ...settings, password: undefined }))
        ).toContain("password");
      })
  );
});
