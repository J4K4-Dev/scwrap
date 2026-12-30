import { digest } from "@scwrap/deploy/protocol";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Effect, Redacted } from "effect";
import { SecureRandom } from "effect/crypto";
import { Hex } from "effect/encoding";

import { isLegacyTokenState } from "./instance-api.js";

export interface TokensAttributes {
  readonly adminToken: Redacted.Redacted;
  readonly adminTokenDigest: string;
}

type TokensResource = Resource<
  "Scwrap.InstanceTokens",
  Record<string, never>,
  TokensAttributes
>;

export const InstanceTokens = Resource<TokensResource>("Scwrap.InstanceTokens");

const token = Effect.fn("InstanceTokens.token")(function* token() {
  const value = Hex.encode(
    yield* (yield* SecureRandom.SecureRandom).randomBytes(32)
  );

  return { digest: yield* digest(value), value: Redacted.make(value) };
});

const legacyTokens = (saved: TokensAttributes) =>
  isLegacyTokenState(saved) && saved.deployerTokenDigest !== undefined
    ? {
        adminToken: saved.deployerToken,
        adminTokenDigest: saved.deployerTokenDigest,
      }
    : undefined;

export const instanceTokensProvider = Provider.succeed(InstanceTokens, {
  delete: () => Effect.void,
  diff: ({ output }) =>
    Effect.succeed({
      action:
        output !== undefined && legacyTokens(output) !== undefined
          ? ("update" as const)
          : ("noop" as const),
    }),
  read: ({ output }) => Effect.succeed(output),
  reconcile: Effect.fn("InstanceTokens.reconcile")(function* reconcile({
    output,
  }) {
    if (output !== undefined) {
      return legacyTokens(output) ?? output;
    }

    const admin = yield* token();

    return { adminToken: admin.value, adminTokenDigest: admin.digest };
  }, Effect.provide(SecureRandom.layerWebCrypto)),
});
