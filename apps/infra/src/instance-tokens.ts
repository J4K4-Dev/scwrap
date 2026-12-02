import {
  AccessTokenList,
  tokenName,
} from "@scwrap/platform-cloudflare/deployments";
import { Config, Effect, Option, Redacted, Schema } from "effect";
import { Digest } from "effect/crypto";
import { Hex } from "effect/encoding";

const NamedTokens = Schema.fromJsonString(
  Schema.Record(
    Schema.String,
    Schema.Struct({
      scrapers: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
      token: Schema.String.check(Schema.isMinLength(32)),
    })
  )
);

const isTokenName = Schema.is(tokenName);

class InstanceTokensInvalid extends Schema.TaggedError<InstanceTokensInvalid>()(
  "InstanceTokensInvalid",
  { variable: Schema.String }
) {
  override get message() {
    return `${this.variable} must be a JSON object of lowercase names other than default, each with a token of at least 32 characters, a distinct token per name, and optional scrapers`;
  }
}

export const instanceTokens = Effect.fn("InstanceTokens.digests")(
  function* instanceTokens(variable: string) {
    const value = yield* Config.option(Config.Redacted(variable));

    if (Option.isNone(value) || Redacted.value(value.value) === "") {
      return "[]";
    }

    const named = yield* Schema.decodeUnknownEffect(NamedTokens)(
      Redacted.value(value.value)
    ).pipe(Effect.mapError(() => new InstanceTokensInvalid({ variable })));

    if (
      Object.keys(named).some(
        (name) => name === "default" || !isTokenName(name)
      )
    ) {
      return yield* new InstanceTokensInvalid({ variable });
    }

    const crypto = yield* Digest.Digest;

    const tokens = yield* Effect.forEach(
      Object.entries(named).toSorted(([a], [b]) => a.localeCompare(b)),
      ([name, { scrapers, token }]) =>
        crypto
          .digest(Digest.sha256, new TextEncoder().encode(token))
          .pipe(
            Effect.map((bytes) =>
              scrapers === undefined
                ? { name, sha256: Hex.encode(bytes) }
                : { name, scrapers, sha256: Hex.encode(bytes) }
            )
          )
    );

    if (new Set(tokens.map(({ sha256 }) => sha256)).size !== tokens.length) {
      return yield* new InstanceTokensInvalid({ variable });
    }

    return JSON.stringify(
      yield* Schema.encodeEffect(AccessTokenList)(tokens).pipe(Effect.orDie)
    );
  }
);
