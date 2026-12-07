import { AccessTable, digest } from "@scwrap/deploy/protocol";
import { Effect, Option, Schema } from "effect";

type AccessRole =
  (typeof AccessTable.Type)[string]["rules"][number]["roles"][number];

interface AccessRule {
  readonly roles: readonly AccessRole[];
  readonly scrapers: readonly string[];
}

export interface AccessToken {
  readonly name: string;
  readonly rules?: readonly AccessRule[];
  readonly sha256: string;
}

const decodeTable = Schema.decodeUnknownOption(
  Schema.fromJsonString(AccessTable)
);

export const accessTokens = (
  root: string | undefined,
  access?: string
): readonly AccessToken[] => [
  ...(root === undefined || root === ""
    ? []
    : [{ name: "default", sha256: root }]),
  ...(access === undefined || access === ""
    ? []
    : Option.match(decodeTable(access), {
        onNone: () => [],
        onSome: (table) =>
          Object.entries(table).map(([name, { rules, sha256 }]) => ({
            name,
            rules,
            sha256,
          })),
      })),
];

export const isAdmin = (token: AccessToken) => token.rules === undefined;

const matches = (pattern: string, scraper: string) =>
  pattern.endsWith("*")
    ? scraper.startsWith(pattern.slice(0, -1))
    : pattern === scraper;

export const deploysAny = (token: AccessToken) =>
  token.rules === undefined ||
  token.rules.some(({ roles }) => roles.includes("deploy"));

export const readsAny = (token: AccessToken) =>
  token.rules === undefined ||
  token.rules.some(
    ({ roles }) => roles.includes("read") || roles.includes("run")
  );

export const may = (token: AccessToken, role: AccessRole, scraper: string) =>
  token.rules === undefined ||
  token.rules.some(
    ({ roles, scrapers }) =>
      (roles.includes(role) || (role === "read" && roles.includes("run"))) &&
      scrapers.some((pattern) => matches(pattern, scraper))
  );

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
