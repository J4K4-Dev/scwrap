import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Effect, Layer, Redacted } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { Hex } from "effect/encoding";

export interface TokensAttributes {
  readonly runToken: Redacted.Redacted;
  readonly runTokenDigest: string;
  readonly deployerToken: Redacted.Redacted;
  readonly deployerTokenDigest: string;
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

  const digest = Hex.encode(
    yield* (yield* Digest.Digest).digest(
      Digest.sha256,
      new TextEncoder().encode(value)
    )
  );

  return { digest, value: Redacted.make(value) };
});

export const instanceTokensProvider = Provider.succeed(InstanceTokens, {
  delete: () => Effect.void,
  diff: () => Effect.succeed({ action: "noop" as const }),
  read: ({ output }) => Effect.succeed(output),
  reconcile: Effect.fn("InstanceTokens.reconcile")(
    function* reconcile({ output }) {
      if (output !== undefined) {
        return output;
      }

      const run = yield* token();
      const deployer = yield* token();

      return {
        deployerToken: deployer.value,
        deployerTokenDigest: deployer.digest,
        runToken: run.value,
        runTokenDigest: run.digest,
      };
    },
    Effect.provide(
      Layer.mergeAll(SecureRandom.layerWebCrypto, Digest.layerWebCrypto)
    )
  ),
});
