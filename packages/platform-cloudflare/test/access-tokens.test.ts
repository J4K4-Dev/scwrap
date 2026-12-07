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
  requestConnection: () => Effect.die("Unexpected connection request"),
  rotate: () => Effect.die("Unexpected rotation"),
  status: () => Effect.die("Unexpected status"),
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
  "accepts the admin token on run and deployment routes alike, and never its digest",
  () =>
    Effect.gen(function* oneAdminToken() {
      const route = yield* routes({
        ACCESS: JSON.stringify({
          callers: {
            rules: [{ roles: ["run"], scrapers: ["*"] }],
            sha256: yield* digest("caller-secret"),
          },
        }),
        ADMIN_TOKEN_SHA256: yield* digest("admin-secret"),
      });

      expect(yield* route.scrapers("admin-secret")).toBe(200);
      expect(yield* route.mcp("admin-secret")).toBe(200);
      expect(yield* route.deployments("admin-secret")).toBe(200);
      expect(yield* route.scrapers("caller-secret")).toBe(200);
      expect(yield* route.scrapers("other-secret")).toBe(401);
      expect(yield* route.deployments("other-secret")).toBe(401);
      expect(yield* route.scrapers(yield* digest("admin-secret"))).toBe(401);
      expect(yield* route.deployments(yield* digest("admin-secret"))).toBe(401);
    })
);

const definition = Scraper.make("letters", {
  error: Schema.Never,
  input: Schema.Struct({}),
  output: Schema.Struct({ letter: Schema.String }),
});

const letters = (id: string) => ({
  identity: { digest: `${id}-v1`, id, revision: "v1" },
  release: { definition, stream: () => Stream.make({ letter: id }) },
});

const installed = { alpha: letters("alpha"), beta: letters("beta") };

const artifact = (id: string) => ({ artifact: { id } });

const RunRecord = Schema.Struct({
  resultId: Schema.String,
  scraper: Schema.String,
  tokenName: Schema.String,
});

const namedRuns = Effect.fn("namedRuns")(function* namedRuns(
  objects: Ref.Ref<Map<string, string>>,
  named: Readonly<
    Record<
      string,
      readonly {
        readonly roles: readonly ("read" | "run" | "deploy")[];
        readonly scrapers: readonly string[];
      }[]
    >
  >
) {
  const RESULTS = resultsIn(objects);
  const owned = yield* ownersIn(RESULTS, installed, { immediate: true });

  const env: RuntimeEnvironment = {
    RESULTS,
    owners: owned.owners,
    runTokens: accessTokens(
      yield* digest("admin-secret"),
      JSON.stringify(
        Object.fromEntries(
          yield* Effect.forEach(Object.entries(named), ([name, rules]) =>
            digest(`${name}-secret`).pipe(
              Effect.map((sha256) => [name, { rules, sha256 }] as const)
            )
          )
        )
      )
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
  "limits a named run token to its Scrapers on every run route and names it on the record",
  () =>
    Effect.gen(function* scopedRuns() {
      const objects = yield* Ref.make(new Map<string, string>());

      const route = yield* namedRuns(objects, {
        "alpha-team": [{ roles: ["run"], scrapers: ["alpha"] }],
        ops: [{ roles: ["run"], scrapers: ["*"] }],
      });

      const beta = yield* route.json(
        RunRecord,
        "ops-secret",
        "/scrapers/beta/run",
        "POST"
      );

      expect(beta).toMatchObject({ scraper: "beta", tokenName: "ops" });
      expect(
        yield* route.json(
          RunRecord,
          "admin-secret",
          `/results/${beta.resultId}`
        )
      ).toMatchObject({ tokenName: "ops" });

      expect(
        yield* route.json(
          Schema.Struct({
            scrapers: Schema.Array(Schema.Struct({ id: Schema.String })),
          }),
          "alpha-team-secret",
          "/scrapers"
        )
      ).toEqual({ scrapers: [{ id: "alpha" }] });

      for (const [path, method] of [
        ["/scrapers/beta/run", "POST"],
        ["/scrapers/beta/runs", "GET"],
        [`/results/${beta.resultId}`, "GET"],
        [`/results/${beta.resultId}/items`, "GET"],
      ] as const) {
        expect(
          yield* route.status("alpha-team-secret", path, method),
          path
        ).toBe(404);
      }

      expect(
        yield* route.json(
          RunRecord,
          "alpha-team-secret",
          "/scrapers/alpha/run",
          "POST"
        )
      ).toMatchObject({ scraper: "alpha", tokenName: "alpha-team" });
      expect(
        yield* route.status("alpha-team-secret", "/scrapers/alpha/runs")
      ).toBe(200);
      expect(yield* route.status("admin-secret", "/scrapers/beta/runs")).toBe(
        200
      );
    })
);

it.effect("revokes one named run token without affecting the others", () =>
  Effect.gen(function* revokeOne() {
    const objects = yield* Ref.make(new Map<string, string>());
    const everything = [{ roles: ["run" as const], scrapers: ["*"] }];

    const before = yield* namedRuns(objects, {
      ci: everything,
      ops: everything,
    });

    expect(yield* before.status("ci-secret", "/scrapers")).toBe(200);

    const after = yield* namedRuns(objects, { ops: everything });

    expect(yield* after.status("ci-secret", "/scrapers")).toBe(401);
    expect(yield* after.status("ops-secret", "/scrapers")).toBe(200);
    expect(yield* after.status("admin-secret", "/scrapers")).toBe(200);
  })
);

it.effect(
  "lets a scoped deployer token change only its own Scrapers, and never the platform or secrets",
  () =>
    Effect.gen(function* scopedDeployer() {
      const accepted = yield* Ref.make<string[]>([]);

      const recording: DeploymentService = {
        ...service,
        deploy: (body) =>
          Ref.update(accepted, (bodies) => [...bodies, body]).pipe(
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
        JSON.stringify({
          "alpha-ci": {
            rules: [
              { roles: ["deploy"], scrapers: ["alpha"] },
              { roles: ["run"], scrapers: ["beta"] },
            ],
            sha256: yield* digest("alpha-ci-secret"),
          },
        })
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
        yield* send("alpha-ci-secret", "/deployments", artifact("alpha"))
      ).toBe(200);
      expect(
        yield* send("alpha-ci-secret", "/deployments", { remove: "alpha" })
      ).toBe(200);
      expect(
        yield* send("alpha-ci-secret", "/deployments", { rollback: "alpha" })
      ).toBe(200);

      for (const [path, body, method] of [
        ["/deployments", artifact("beta"), "POST"],
        ["/deployments", { remove: "beta" }, "POST"],
        ["/deployments", { ...artifact("alpha"), remove: "beta" }, "POST"],
        ["/deployments", { ...artifact("alpha"), platform: {} }, "POST"],
        ["/deployments", { rollback: "beta" }, "POST"],
        ["/deployments", { ...artifact("alpha"), force: true }, "POST"],
        ["/platform-deployments", { platform: {} }, "POST"],
        ["/platform-deployments", { rollbackPlatform: null }, "POST"],
        ["/platform-deployments/check", {}, "POST"],
        ["/platform-deployments", { access: {} }, "POST"],
        ["/platform-deployments/access", {}, "GET"],
        ["/secrets/BROWSER_USE_API_KEY", {}, "PUT"],
      ] as const) {
        expect(
          yield* send("alpha-ci-secret", path, body, method),
          `${method} ${path} ${JSON.stringify(body)}`
        ).toBe(403);
      }

      expect(yield* Ref.get(accepted)).toHaveLength(3);
      expect(
        yield* send("admin-secret", "/platform-deployments", {
          platform: {},
        })
      ).toBe(200);
      expect(
        yield* send("admin-secret", "/secrets/BROWSER_USE_API_KEY", {}, "PUT")
      ).toBe(200);
      expect(yield* send("alpha-ci-secret", "/deployments", {}, "GET")).toBe(
        200
      );
    })
);

it.effect(
  "gives each role its own reach: read sees without running, run runs, a prefix covers every Scraper it starts, and deploy alone reads nothing",
  () =>
    Effect.gen(function* roles() {
      const objects = yield* Ref.make(new Map<string, string>());

      const route = yield* namedRuns(objects, {
        ci: [{ roles: ["deploy"], scrapers: ["*"] }],
        reader: [{ roles: ["read"], scrapers: ["al*"] }],
        runner: [
          { roles: ["run"], scrapers: ["alpha"] },
          { roles: ["read"], scrapers: ["beta"] },
        ],
      });

      const beta = yield* route.json(
        RunRecord,
        "admin-secret",
        "/scrapers/beta/run",
        "POST"
      );

      const listed = Schema.Struct({
        scrapers: Schema.Array(Schema.Struct({ id: Schema.String })),
      });

      expect(yield* route.json(listed, "reader-secret", "/scrapers")).toEqual({
        scrapers: [{ id: "alpha" }],
      });
      expect(yield* route.status("reader-secret", "/scrapers/alpha/runs")).toBe(
        200
      );
      expect(
        yield* route.status("reader-secret", "/scrapers/alpha/run", "POST")
      ).toBe(403);
      expect(
        yield* route.status("reader-secret", `/results/${beta.resultId}`)
      ).toBe(404);

      expect(yield* route.json(listed, "runner-secret", "/scrapers")).toEqual({
        scrapers: [{ id: "alpha" }, { id: "beta" }],
      });
      expect(
        yield* route.status("runner-secret", `/results/${beta.resultId}`)
      ).toBe(200);
      expect(
        yield* route.status("runner-secret", "/scrapers/beta/run", "POST")
      ).toBe(403);
      expect(
        yield* route.json(
          RunRecord,
          "runner-secret",
          "/scrapers/alpha/run",
          "POST"
        )
      ).toMatchObject({ scraper: "alpha", tokenName: "runner" });

      expect(yield* route.json(listed, "ci-secret", "/scrapers")).toEqual({
        scrapers: [],
      });
      expect(
        yield* route.status("ci-secret", "/scrapers/alpha/run", "POST")
      ).toBe(404);
    })
);

it.effect(
  "shows a token only the Scrapers it may deploy in the deployment state and history",
  () =>
    Effect.gen(function* deployView() {
      const releases = ["alpha", "alpine", "beta"].map((id) => ({
        digest: "d".repeat(64),
        id,
        revision: "r1",
      }));

      const listing: DeploymentService = {
        ...service,
        activeRuns: Effect.succeed([
          { count: 1, scraper: "alpha" },
          { count: 2, scraper: "beta" },
        ]),
        catalog: () => Effect.succeed({ ...catalog, releases }),
        history: Effect.succeed({
          platforms: [],
          releases: Object.fromEntries(releases.map(({ id }) => [id, []])),
        }),
      };

      const deployers = accessTokens(
        yield* digest("admin-secret"),
        JSON.stringify({
          al: {
            rules: [
              { roles: ["deploy"], scrapers: ["al*"] },
              { roles: ["run"], scrapers: ["beta"] },
            ],
            sha256: yield* digest("al-secret"),
          },
        })
      );

      const read = (token: string, path: string) =>
        serveDeploymentRequest(listing, bearer(path, token), deployers).pipe(
          Effect.flatMap((response) =>
            Effect.promise(response.json.bind(response))
          ),
          Effect.orDie
        );

      expect(
        yield* read("al-secret", "/deployments?include=runs")
      ).toMatchObject({
        activeRuns: [{ count: 1, scraper: "alpha" }],
        releases: [{ id: "alpha" }, { id: "alpine" }],
      });
      expect(yield* read("al-secret", "/deployments/history")).toEqual({
        platforms: [],
        releases: { alpha: [], alpine: [] },
      });
      expect(
        yield* read("admin-secret", "/deployments?include=runs")
      ).toMatchObject({ releases: [{}, {}, {}] });
    })
);
