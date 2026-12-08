import { NodeCrypto } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { digest } from "@scwrap/deploy/protocol";
import { Scraper } from "@scwrap/domain";
import { Effect, Ref, Schema, Stream } from "effect";

import { accessTokens } from "../src/bearer.js";
import { serveDeploymentRequest } from "../src/deployment-http.js";
import type { DeploymentService } from "../src/deployment-service.js";
import { serveInstanceMcp } from "../src/instance-mcp.js";
import { serveRuntimeRequest } from "../src/runtime.js";
import type { RuntimeEnvironment } from "../src/runtime.js";
import { ownersIn, resultsIn } from "./results.js";

const catalog = {
  aliases: {},
  generation: null,
  pendingDeploymentId: null,
  platformDigest: null,
  releases: [],
};

const service: DeploymentService = {
  access: Effect.succeed(null),
  activeRuns: Effect.succeed(null),
  catalog: () => Effect.succeed(catalog),
  check: () => Effect.die("Unexpected check"),
  completeConnection: () => Effect.die("Unexpected completion"),
  connect: () => Effect.die("Unexpected connect"),
  connectionLink: () => Effect.die("Unexpected connection link"),
  connections: Effect.succeed([]),
  deploy: () => Effect.die("Unexpected deploy"),
  disconnect: () => Effect.die("Unexpected disconnect"),
  history: Effect.die("Unexpected history"),
  issueToken: () => Effect.die("Unexpected token"),
  requestConnection: () => Effect.die("Unexpected connection request"),
  revealToken: () => Effect.die("Unexpected token link"),
  revokeToken: () => Effect.die("Unexpected revocation"),
  rotate: () => Effect.die("Unexpected rotation"),
  status: () => Effect.die("Unexpected status"),
  users: Effect.succeed({}),
};

const bearer = (path: string, token: string) =>
  new Request(`https://instance.test${path}`, {
    headers: { authorization: `Bearer ${token}` },
  });

const mcpCall = (token: string) =>
  new Request("https://instance.test/mcp", {
    body: "{}",
    headers: {
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    method: "POST",
  });

const status = <E>(response: Effect.Effect<Response, E>) =>
  response.pipe(
    Effect.map((value) => value.status),
    Effect.orDie
  );

const usersTable = Effect.fn("usersTable")(function* usersTable(
  users: Readonly<
    Record<
      string,
      { readonly admin?: true; readonly tokens: readonly string[] }
    >
  >
) {
  return JSON.stringify(
    Object.fromEntries(
      yield* Effect.forEach(
        Object.entries(users),
        Effect.fnUntraced(function* entry([user, { admin, tokens }]) {
          return [
            user,
            {
              admin: admin === true,
              tokens: Object.fromEntries(
                yield* Effect.all(
                  tokens.map((label) =>
                    digest(`${user}-${label}-secret`).pipe(
                      Effect.map((sha256) => [label, sha256] as const)
                    )
                  )
                )
              ),
            },
          ] as const;
        })
      )
    )
  );
});

const routes = Effect.fn("routes")(function* routes(bindings: {
  readonly ADMIN_TOKEN_SHA256?: string;
  readonly ACCESS?: string;
}) {
  const tokens = accessTokens(bindings.ADMIN_TOKEN_SHA256, bindings.ACCESS);

  const objects = yield* Ref.make(new Map<string, string>());

  const env = {
    RESULTS: resultsIn(objects),
    owners: {
      claim: () => Effect.die("Unexpected run"),
      release: () => Effect.die("Unexpected run"),
      settle: () => Effect.void,
      start: () => Effect.die("Unexpected run"),
    },
    runTokens: tokens,
  };

  return {
    deployments: (token: string) =>
      status(
        serveDeploymentRequest(service, bearer("/deployments", token), tokens)
      ),
    mcp: (token: string) =>
      status(
        serveInstanceMcp({}, null, mcpCall(token), env).pipe(
          Effect.scoped,
          Effect.provide(NodeCrypto.layer)
        )
      ),
    scrapers: (token: string) =>
      status(
        serveRuntimeRequest({}, null, bearer("/scrapers", token), env).pipe(
          Effect.provide(NodeCrypto.layer)
        )
      ),
  };
});

it.effect(
  "accepts the admin token and every user's tokens on run and deployment routes alike, and never a digest",
  () =>
    Effect.gen(function* tokens() {
      const route = yield* routes({
        ACCESS: yield* usersTable({ anna: { tokens: ["default", "ci"] } }),
        ADMIN_TOKEN_SHA256: yield* digest("admin-secret"),
      });

      expect(yield* route.scrapers("admin-secret")).toBe(200);
      expect(yield* route.mcp("admin-secret")).toBe(200);
      expect(yield* route.deployments("admin-secret")).toBe(200);
      expect(yield* route.scrapers("anna-ci-secret")).toBe(200);
      expect(yield* route.deployments("anna-default-secret")).toBe(200);
      expect(yield* route.scrapers("other-secret")).toBe(401);
      expect(yield* route.deployments("other-secret")).toBe(401);
      expect(yield* route.scrapers(yield* digest("admin-secret"))).toBe(401);
      expect(yield* route.deployments(yield* digest("admin-secret"))).toBe(401);
    })
);

it.effect(
  "names each token <user>/<label>, makes the user holding the admin digest the admin, and reads a legacy access table as one non-admin user per entry",
  () =>
    Effect.gen(function* names() {
      const root = yield* digest("admin-secret");
      const anna = yield* digest("anna-secret");

      expect(
        accessTokens(
          root,
          JSON.stringify({ anna: { tokens: { laptop: anna } } })
        )
      ).toEqual([
        { admin: true, name: "admin/default", sha256: root, user: "admin" },
        { admin: false, name: "anna/laptop", sha256: anna, user: "anna" },
      ]);
      expect(
        accessTokens(
          root,
          JSON.stringify({
            anna: { tokens: { laptop: anna } },
            jakob: { tokens: { default: root } },
          })
        )
      ).toEqual([
        { admin: false, name: "anna/laptop", sha256: anna, user: "anna" },
        { admin: true, name: "jakob/default", sha256: root, user: "jakob" },
      ]);
      expect(
        accessTokens(
          root,
          JSON.stringify({
            anna: {
              rules: [{ roles: ["run"], scrapers: ["*"] }],
              sha256: anna,
            },
          })
        )
      ).toEqual([
        { admin: true, name: "admin/default", sha256: root, user: "admin" },
        { admin: false, name: "anna/default", sha256: anna, user: "anna" },
      ]);
    })
);

const definition = Scraper.make("letters", {
  error: Schema.Never,
  input: Schema.Struct({}),
  output: Schema.Struct({ letter: Schema.String }),
});

const letters = (id: string, sharing: "private" | "run" | "edit") => ({
  identity: { digest: `${id.replace("/", "-")}-v1`, id, revision: "v1" },
  release: { definition, stream: () => Stream.make({ letter: id }) },
  sharing,
});

const installed = {
  "anna/private": letters("anna/private", "private"),
  "anna/shared": letters("anna/shared", "run"),
  "scwrap/letters": letters("scwrap/letters", "run"),
};

const RunRecord = Schema.Struct({
  resultId: Schema.String,
  scraper: Schema.String,
  tokenName: Schema.String,
});

const Listed = Schema.Struct({
  scrapers: Schema.Array(Schema.Struct({ id: Schema.String })),
});

const runRoutes = Effect.fn("runRoutes")(function* runRoutes(
  users: Parameters<typeof usersTable>[0],
  aliases?: Readonly<Record<string, string>>
) {
  const objects = yield* Ref.make(new Map<string, string>());
  const RESULTS = resultsIn(objects);
  const owned = yield* ownersIn(RESULTS, installed, { immediate: true });

  const env: RuntimeEnvironment = {
    RESULTS,
    aliases,
    owners: owned.owners,
    runTokens: accessTokens(
      yield* digest("admin-secret"),
      yield* usersTable(users)
    ),
    sandbox: owned.sandbox,
  };

  const send = (token: string, path: string, method = "GET") =>
    serveRuntimeRequest(
      installed,
      null,
      method === "POST"
        ? new Request(`https://instance.test${path}`, {
            body: "{}",
            headers: { authorization: `Bearer ${token}` },
            method: "POST",
          })
        : bearer(path, token),
      env
    ).pipe(Effect.provide(NodeCrypto.layer));

  const json = <S extends Schema.Top & { readonly DecodingServices: never }>(
    schema: S,
    token: string,
    path: string,
    method?: string
  ) =>
    send(token, path, method).pipe(
      Effect.flatMap((response) =>
        Effect.promise(response.json.bind(response))
      ),
      Effect.flatMap(Schema.decodeUnknownEffect(schema)),
      Effect.orDie
    );

  return {
    json,
    status: (token: string, path: string, method?: string) =>
      status(send(token, path, method)),
  };
});

it.effect(
  "keeps a private Scraper to its owner and admins on every run route, lets everyone run a shared or scwrap/ one, and names the token on the record",
  () =>
    Effect.gen(function* privateScrapers() {
      const route = yield* runRoutes({
        anna: { tokens: ["default"] },
        bob: { tokens: ["default"] },
      });

      const own = yield* route.json(
        RunRecord,
        "anna-default-secret",
        "/scrapers/anna/private/run",
        "POST"
      );

      expect(own).toMatchObject({
        scraper: "anna/private",
        tokenName: "anna/default",
      });
      expect(
        yield* route.json(RunRecord, "admin-secret", `/results/${own.resultId}`)
      ).toMatchObject({ tokenName: "anna/default" });
      expect(
        yield* route.status("admin-secret", "/scrapers/anna/private")
      ).toBe(200);

      const everything = {
        scrapers: [
          { id: "anna/private" },
          { id: "anna/shared" },
          { id: "scwrap/letters" },
        ],
      };

      expect(
        yield* route.json(Listed, "anna-default-secret", "/scrapers")
      ).toMatchObject(everything);
      expect(
        yield* route.json(Listed, "admin-secret", "/scrapers")
      ).toMatchObject(everything);
      expect(
        yield* route.json(Listed, "bob-default-secret", "/scrapers")
      ).toMatchObject({
        scrapers: [{ id: "anna/shared" }, { id: "scwrap/letters" }],
      });

      for (const [path, method] of [
        ["/scrapers/anna/private", "GET"],
        ["/scrapers/anna/private/run", "POST"],
        ["/scrapers/anna/private/runs", "GET"],
        [`/results/${own.resultId}`, "GET"],
        [`/results/${own.resultId}/items`, "GET"],
      ] as const) {
        expect(
          yield* route.status("bob-default-secret", path, method),
          path
        ).toBe(404);
      }

      for (const id of ["anna/shared", "scwrap/letters"]) {
        expect(
          yield* route.json(
            RunRecord,
            "bob-default-secret",
            `/scrapers/${id}/run`,
            "POST"
          )
        ).toMatchObject({ scraper: id, tokenName: "bob/default" });
      }
    })
);

it.effect(
  "runs a migrated Release under its old bare ID, recorded under its scwrap/ ID",
  () =>
    Effect.gen(function* bareId() {
      const route = yield* runRoutes(
        { bob: { tokens: ["default"] } },
        { letters: "scwrap/letters" }
      );

      expect(
        yield* route.json(
          RunRecord,
          "bob-default-secret",
          "/scrapers/letters/run",
          "POST"
        )
      ).toMatchObject({ scraper: "scwrap/letters", tokenName: "bob/default" });
      expect(
        yield* route.json(
          Schema.Struct({ id: Schema.String }),
          "bob-default-secret",
          "/scrapers/letters"
        )
      ).toEqual({ id: "scwrap/letters" });
      expect(
        yield* route.status("bob-default-secret", "/scrapers/letters/runs")
      ).toBe(200);
    })
);

it.effect("revokes one token of a user without affecting their others", () =>
  Effect.gen(function* revokeOne() {
    const before = yield* runRoutes({ anna: { tokens: ["ci", "laptop"] } });

    expect(yield* before.status("anna-ci-secret", "/scrapers")).toBe(200);

    const after = yield* runRoutes({ anna: { tokens: ["laptop"] } });

    expect(yield* after.status("anna-ci-secret", "/scrapers")).toBe(401);
    expect(yield* after.status("anna-laptop-secret", "/scrapers")).toBe(200);
    expect(yield* after.status("admin-secret", "/scrapers")).toBe(200);
  })
);

it.effect(
  "passes a user's Scraper commands on as theirs, and keeps them from forcing a deploy, the platform, the users and secrets",
  () =>
    Effect.gen(function* userDeployer() {
      const accepted = yield* Ref.make<unknown[]>([]);

      const recording: DeploymentService = {
        ...service,
        deploy: (body, caller) =>
          Ref.update(accepted, (calls) => [
            ...calls,
            {
              body: Schema.decodeUnknownSync(
                Schema.fromJsonString(Schema.Json)
              )(body),
              caller,
            },
          ]).pipe(
            Effect.as({
              deploymentId: "accepted",
              fingerprint: "",
              manifest: {
                generation: null,
                platformKey: "",
                releases: [],
                versionId: null,
              },
              phase: "active" as const,
            })
          ),
        rotate: (name) =>
          Effect.succeed({ generation: null, name, versionId: "rotated" }),
      };

      const deployers = accessTokens(
        yield* digest("admin-secret"),
        yield* usersTable({ anna: { tokens: ["ci"] } })
      );

      const send = (
        token: string,
        path: string,
        body: Schema.Json,
        method = "POST"
      ) =>
        status(
          serveDeploymentRequest(
            recording,
            method === "GET"
              ? bearer(path, token)
              : new Request(`https://instance.test${path}`, {
                  body: JSON.stringify(body),
                  headers: { authorization: `Bearer ${token}` },
                  method: method === "PUT" ? "PUT" : "POST",
                }),
            deployers
          )
        );

      expect(
        yield* send("anna-ci-secret", "/deployments", {
          share: "anna/quotes",
          sharing: "run",
        })
      ).toBe(200);
      expect(yield* Ref.get(accepted)).toEqual([
        {
          body: { share: "anna/quotes", sharing: "run" },
          caller: { admin: false, name: "anna/ci", user: "anna" },
        },
      ]);

      for (const [path, body, method] of [
        ["/deployments", { force: true, remove: "anna/quotes" }, "POST"],
        ["/platform-deployments", { platform: {} }, "POST"],
        ["/platform-deployments", { rollbackPlatform: null }, "POST"],
        ["/platform-deployments", { users: {} }, "POST"],
        ["/platform-deployments/check", {}, "POST"],
        ["/platform-deployments/access", {}, "GET"],
        ["/secrets/BROWSER_USE_API_KEY", {}, "PUT"],
      ] as const) {
        expect(
          yield* send("anna-ci-secret", path, body, method),
          `${method} ${path} ${JSON.stringify(body)}`
        ).toBe(403);
      }

      expect(yield* Ref.get(accepted)).toHaveLength(1);
      expect(
        yield* send("admin-secret", "/platform-deployments", { platform: {} })
      ).toBe(200);
      expect(
        yield* send("admin-secret", "/secrets/BROWSER_USE_API_KEY", {}, "PUT")
      ).toBe(200);
    })
);
