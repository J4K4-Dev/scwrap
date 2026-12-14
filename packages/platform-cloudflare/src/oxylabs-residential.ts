import { digest } from "@scwrap/deploy/protocol";
import { OxylabsResidentialCountry } from "@scwrap/domain";
import type { ProxyRoute } from "@scwrap/domain";
import { Effect, Redacted, Schema } from "effect";

const covers = Schema.is(OxylabsResidentialCountry);

export const oxylabsResidentialEndpoint = Effect.fnUntraced(function* endpoint(
  { country, session = "run" }: ProxyRoute,
  settings: {
    readonly username: string | undefined;
    readonly password: string | undefined;
    readonly connection: string;
    readonly runId: string;
  }
) {
  const { username, password, connection, runId } = settings;

  if (
    username === undefined ||
    !/^[a-zA-Z0-9_]+$/u.test(username) ||
    password === undefined ||
    password === ""
  ) {
    return yield* Effect.fail(
      "The oxylabs-residential connection needs a proxy username and password"
    );
  }

  if (country !== undefined && !covers(country)) {
    return yield* Effect.fail(
      "Oxylabs Residential does not cover the requested country"
    );
  }

  if (session !== "shared" && session !== "run") {
    return yield* Effect.fail("Invalid Oxylabs Residential session");
  }

  const shared = session === "shared";

  const id = yield* digest(
    JSON.stringify([connection, country, session, shared ? null : runId])
  ).pipe(
    Effect.mapError(() => "Could not derive the Oxylabs Residential session")
  );

  const binding = shared ? "sessid" : "sessid_oneip";
  const location = country === undefined ? "" : `-cc-${country}`;

  return {
    password: Redacted.make(password),
    server: "https://pr.oxylabs.io:7777",
    username: `customer-${username}${location}-${binding}-${id.slice(0, 24)}-sesstime-${shared ? 1440 : 15}`,
  };
});
