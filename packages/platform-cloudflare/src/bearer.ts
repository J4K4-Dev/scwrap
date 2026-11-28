import { digest } from "@scwrap/deploy/protocol";
import { Effect } from "effect";

export interface TokenBindings {
  readonly RUN_TOKEN_SHA256?: string | undefined;
  readonly DEPLOYER_TOKEN_SHA256?: string | undefined;
}

export interface AccessTokens {
  readonly run: readonly string[];
  readonly deployer: readonly string[];
}

const present = (value: string | undefined) =>
  value === undefined || value === "" ? [] : [value];

export const accessTokens = (env: TokenBindings): AccessTokens => ({
  deployer: present(env.DEPLOYER_TOKEN_SHA256),
  run: present(env.RUN_TOKEN_SHA256),
});

const matchesBearer = Effect.fnUntraced(function* matchesBearer(
  authorization: string | null | undefined,
  tokenDigests: readonly string[]
) {
  if (authorization?.startsWith("Bearer ") !== true) {
    return false;
  }

  const supplied = yield* digest(authorization.slice("Bearer ".length)).pipe(
    Effect.orDie
  );

  return tokenDigests.includes(supplied);
});

export const acceptsBearer = Effect.fn("acceptsBearer")(function* acceptsBearer(
  request: Request,
  tokenDigests: readonly string[]
) {
  return yield* matchesBearer(
    request.headers.get("authorization"),
    tokenDigests
  );
});

export const acceptsSecret = Effect.fn("acceptsSecret")(function* acceptsSecret(
  authorization: string | null | undefined,
  secret: string | undefined
) {
  if (secret === undefined || secret === "") {
    return false;
  }

  return yield* matchesBearer(authorization, [
    yield* digest(secret).pipe(Effect.orDie),
  ]);
});
