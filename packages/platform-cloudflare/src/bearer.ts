import { digest, instanceOwner, ownerOf, Users } from "@scwrap/deploy/protocol";
import type { Sharing } from "@scwrap/deploy/protocol";
import { Effect, Option, Schema } from "effect";

export interface AccessToken {
  readonly admin: boolean;
  readonly name: string;
  readonly sha256: string;
  readonly user: string;
}

export const bootstrapAdmin = "admin";

const decodeUsers = Schema.decodeUnknownOption(Schema.fromJsonString(Users));

const decodeLegacy = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Record(Schema.String, Schema.Struct({ sha256: Schema.String }))
  )
);

export const usersOf = (
  table: string | null | undefined
): typeof Users.Type => {
  if (table === undefined || table === null || table === "") {
    return {};
  }

  return Option.getOrElse(decodeUsers(table), () =>
    Option.match(decodeLegacy(table), {
      onNone: () => ({}),
      onSome: (legacy) =>
        Object.fromEntries(
          Object.entries(legacy).map(([name, { sha256 }]) => [
            name,
            { tokens: { default: sha256 } },
          ])
        ),
    })
  );
};

export const accessTokens = (
  root: string | undefined,
  table?: string | null
): readonly AccessToken[] => {
  const listed = Object.entries(usersOf(table)).flatMap(
    ([user, { admin, tokens }]) =>
      Object.entries(tokens).map(([label, sha256]) => ({
        admin: admin === true || sha256 === root,
        name: `${user}/${label}`,
        sha256,
        user,
      }))
  );

  return root === undefined ||
    root === "" ||
    listed.some(({ sha256 }) => sha256 === root)
    ? listed
    : [
        {
          admin: true,
          name: `${bootstrapAdmin}/default`,
          sha256: root,
          user: bootstrapAdmin,
        },
        ...listed,
      ];
};

export const isAdmin = (token: AccessToken) => token.admin;

export const may = (
  token: Pick<AccessToken, "admin" | "user">,
  role: "read" | "run" | "deploy",
  scraper: string,
  sharing: typeof Sharing.Type | undefined
) => {
  const owner = ownerOf(scraper);

  if (token.admin || owner === token.user) {
    return true;
  }

  if (role === "deploy") {
    return owner !== instanceOwner && sharing === "edit";
  }

  return owner === instanceOwner || (sharing ?? "private") !== "private";
};

export const connectionOwner = (
  scraper: string,
  sharing: typeof Sharing.Type | undefined
) => {
  const owner = ownerOf(scraper);

  return owner === instanceOwner || (sharing ?? "private") !== "private"
    ? null
    : owner;
};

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
      "scwrap.user": token.value.user,
    });
  }

  return token;
});
