import { digest } from "@scwrap/deploy/protocol";
import { Effect, Option, Schema } from "effect";

export const tokenName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/u)
);

const NamedToken = Schema.Struct({
  name: tokenName,
  scrapers: Schema.optionalKey(Schema.Array(Schema.String)),
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});

export type AccessToken = typeof NamedToken.Type;

export const AccessTokenList = Schema.Array(NamedToken);

export interface TokenBindings {
  readonly RUN_TOKEN_SHA256?: string | undefined;
  readonly RUN_TOKENS?: string | undefined;
  readonly DEPLOYER_TOKEN_SHA256?: string | undefined;
  readonly DEPLOYER_TOKENS?: string | undefined;
}

export interface AccessTokens {
  readonly run: readonly AccessToken[];
  readonly deployer: readonly AccessToken[];
}

const decodeList = Schema.decodeUnknownOption(
  Schema.fromJsonString(AccessTokenList)
);

const tokensOf = (
  single: string | undefined,
  named: string | undefined
): readonly AccessToken[] => [
  ...(single === undefined || single === ""
    ? []
    : [{ name: "default", sha256: single }]),
  ...(named === undefined || named === ""
    ? []
    : Option.getOrElse(decodeList(named), () => [])),
];

export const accessTokens = (env: TokenBindings): AccessTokens => ({
  deployer: tokensOf(env.DEPLOYER_TOKEN_SHA256, env.DEPLOYER_TOKENS),
  run: tokensOf(env.RUN_TOKEN_SHA256, env.RUN_TOKENS),
});

export const mayUse = (token: AccessToken, scraper: string) =>
  token.scrapers === undefined || token.scrapers.includes(scraper);

const bearerDigest = Effect.fnUntraced(function* bearerDigest(
  authorization: string | null | undefined
) {
  if (authorization?.startsWith("Bearer ") !== true) {
    return Option.none<string>();
  }

  return Option.some(
    yield* digest(authorization.slice("Bearer ".length)).pipe(Effect.orDie)
  );
});

export const authorizedToken = Effect.fnUntraced(function* authorizedToken(
  request: Request,
  tokens: readonly AccessToken[]
) {
  const supplied = yield* bearerDigest(request.headers.get("authorization"));

  const token = supplied.pipe(
    Option.flatMap((sha256) =>
      Option.fromNullishOr(tokens.find((entry) => entry.sha256 === sha256))
    )
  );

  if (Option.isSome(token)) {
    yield* Effect.annotateCurrentSpan({
      "scwrap.token.name": token.value.name,
    });
  }

  return token;
});

export const acceptsSecret = Effect.fn("acceptsSecret")(function* acceptsSecret(
  authorization: string | null | undefined,
  secret: string | undefined
) {
  if (secret === undefined || secret === "") {
    return false;
  }

  const supplied = yield* bearerDigest(authorization);

  return Option.contains(supplied, yield* digest(secret).pipe(Effect.orDie));
});
