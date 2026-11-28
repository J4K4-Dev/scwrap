import { NodeCrypto } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { digest } from "@scwrap/deploy/protocol";
import { Effect, Ref } from "effect";

import { accessTokens } from "../src/bearer.js";
import { serveDeploymentRequest } from "../src/deployment-http.js";
import type { DeploymentService } from "../src/deployment-service.js";
import { serveInstanceMcp } from "../src/instance-mcp.js";
import { serveRuntimeRequest } from "../src/runtime.js";
import { resultsIn } from "./results.js";

const catalog = {
  generation: null,
  pendingDeploymentId: null,
  platformDigest: null,
  releases: [],
};

const service: DeploymentService = {
  catalog: () => Effect.succeed(catalog),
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
      settle: () => Effect.void,
      start: () => Effect.die("Unexpected run"),
    },
    runTokenDigests: tokens.run,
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
