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
  catalog: () => Effect.succeed(catalog),
  check: () => Effect.die("Unexpected check"),
  deploy: () => Effect.die("Unexpected deploy"),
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
  readonly RUN_TOKEN_SHA256?: string;
  readonly DEPLOYER_TOKEN_SHA256?: string;
  readonly INSTANCE_TOKEN?: string;
}) {
  const tokens = accessTokens(bindings);
  const objects = yield* Ref.make(new Map<string, string>());

  const env = {
    RESULTS: resultsIn(objects),
    owners: {
      claim: () => Effect.die("Unexpected run"),
      release: () => Effect.die("Unexpected run"),
      settle: () => Effect.void,
      start: () => Effect.die("Unexpected run"),
    },
    runTokens: tokens.run,
  };

  return {
    deployments: (token: string) =>
      status(
        serveDeploymentRequest(
          service,
          bearer("/deployments", token),
          tokens.deployer
        )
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
  "accepts the run token only on run routes and the deployer token only on deployment routes",
  () =>
    Effect.gen(function* separateTokens() {
      const route = yield* routes({
        DEPLOYER_TOKEN_SHA256: yield* digest("deployer-secret"),
        RUN_TOKEN_SHA256: yield* digest("run-secret"),
      });

      expect(yield* route.scrapers("run-secret")).toBe(200);
      expect(yield* route.scrapers("deployer-secret")).toBe(401);
      expect(yield* route.mcp("deployer-secret")).toBe(401);
      expect(yield* route.deployments("deployer-secret")).toBe(200);
      expect(yield* route.deployments("run-secret")).toBe(401);
      expect(yield* route.scrapers(yield* digest("run-secret"))).toBe(401);
      expect(yield* route.deployments(yield* digest("deployer-secret"))).toBe(
        401
      );
    })
);

it.effect(
  "refuses the retired instance token on every route while the Worker still holds it",
  () =>
    Effect.gen(function* retiredToken() {
      const route = yield* routes({
        DEPLOYER_TOKEN_SHA256: yield* digest("deployer-secret"),
        INSTANCE_TOKEN: "legacy-secret",
        RUN_TOKEN_SHA256: yield* digest("run-secret"),
      });

      expect(yield* route.scrapers("legacy-secret")).toBe(401);
      expect(yield* route.mcp("legacy-secret")).toBe(401);
      expect(yield* route.deployments("legacy-secret")).toBe(401);
      expect(yield* route.scrapers("run-secret")).toBe(200);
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
  named: readonly { readonly name: string; readonly scrapers?: string[] }[]
) {
  const RESULTS = resultsIn(objects);

  const env: RuntimeEnvironment = {
    RESULTS,
    owners: (yield* ownersIn(RESULTS, installed, { immediate: true })).owners,
    runTokens: accessTokens({
      RUN_TOKENS: JSON.stringify(
        yield* Effect.all(
          named.map((token) =>
            digest(`${token.name}-secret`).pipe(
              Effect.map((sha256) => ({ ...token, sha256 }))
            )
          )
        )
      ),
      RUN_TOKEN_SHA256: yield* digest("run-secret"),
    }).run,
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

      const route = yield* namedRuns(objects, [
        { name: "alpha-team", scrapers: ["alpha"] },
        { name: "ops" },
      ]);

      const beta = yield* route.json(
        RunRecord,
        "ops-secret",
        "/scrapers/beta/run",
        "POST"
      );

      expect(beta).toMatchObject({ scraper: "beta", tokenName: "ops" });
      expect(
        yield* route.json(RunRecord, "run-secret", `/results/${beta.resultId}`)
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
      expect(yield* route.status("run-secret", "/scrapers/beta/runs")).toBe(
        200
      );
    })
);

it.effect("revokes one named run token without affecting the others", () =>
  Effect.gen(function* revokeOne() {
    const objects = yield* Ref.make(new Map<string, string>());
    const before = yield* namedRuns(objects, [{ name: "ops" }, { name: "ci" }]);

    expect(yield* before.status("ci-secret", "/scrapers")).toBe(200);

    const after = yield* namedRuns(objects, [{ name: "ops" }]);

    expect(yield* after.status("ci-secret", "/scrapers")).toBe(401);
    expect(yield* after.status("ops-secret", "/scrapers")).toBe(200);
    expect(yield* after.status("run-secret", "/scrapers")).toBe(200);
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

      const deployers = accessTokens({
        DEPLOYER_TOKENS: JSON.stringify([
          {
            name: "alpha-ci",
            scrapers: ["alpha"],
            sha256: yield* digest("alpha-ci-secret"),
          },
        ]),
        DEPLOYER_TOKEN_SHA256: yield* digest("deployer-secret"),
      }).deployer;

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
        ["/platform-deployments", { platform: {} }, "POST"],
        ["/platform-deployments", { rollbackPlatform: null }, "POST"],
        ["/platform-deployments/check", {}, "POST"],
        ["/secrets/BROWSER_USE_API_KEY", {}, "PUT"],
      ] as const) {
        expect(
          yield* send("alpha-ci-secret", path, body, method),
          `${method} ${path} ${JSON.stringify(body)}`
        ).toBe(403);
      }

      expect(yield* Ref.get(accepted)).toHaveLength(3);
      expect(
        yield* send("deployer-secret", "/platform-deployments", {
          platform: {},
        })
      ).toBe(200);
      expect(
        yield* send(
          "deployer-secret",
          "/secrets/BROWSER_USE_API_KEY",
          {},
          "PUT"
        )
      ).toBe(200);
      expect(yield* send("alpha-ci-secret", "/deployments", {}, "GET")).toBe(
        200
      );
    })
);
