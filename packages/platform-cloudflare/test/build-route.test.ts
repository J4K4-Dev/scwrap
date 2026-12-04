import { describe, expect, it } from "@effect/vitest";
import { DeploymentCommand, digest } from "@scwrap/deploy/protocol";
import { Effect, Schema } from "effect";

import { accessTokens } from "../src/bearer.js";
import { serveBuildRequest } from "../src/build-route.js";
import { serveDeployMcp } from "../src/deploy-mcp.js";
import { serveDeploymentRequest } from "../src/deployment-http.js";
import type { DeploymentService } from "../src/deployment-service.js";
import { promising } from "./results.js";

const generation = "a".repeat(64);

const code = "export const definition = {};";

const activeIntent = (deploymentId: string) => ({
  deploymentId,
  fingerprint: "f".repeat(64),
  manifest: {
    generation: "b".repeat(64),
    platformKey: "platform",
    releases: [],
    versionId: "version",
  },
  phase: "active" as const,
});

const instance = Effect.fn("instance")(function* instance(options: {
  readonly deploy: boolean;
  readonly identity?: {
    readonly id: string | null;
    readonly revision: string | null;
  };
}) {
  const deployed: (typeof DeploymentCommand.Type)[] = [];
  const built: string[] = [];

  const service: DeploymentService = {
    activeRuns: Effect.succeed(null),
    catalog: () =>
      Effect.succeed({
        generation,
        pendingDeploymentId: null,
        platformDigest: null,
        releases: [],
      }),
    check: () => Effect.die("Unexpected check"),
    deploy: (body) =>
      Schema.decodeEffect(Schema.fromJsonString(DeploymentCommand))(body).pipe(
        Effect.orDie,
        Effect.map((command) => {
          deployed.push(command);

          return activeIntent(command.deploymentId);
        })
      ),
    history: Effect.die("Unexpected history"),
    rotate: () => Effect.die("Unexpected rotation"),
    status: (id) =>
      Effect.succeed(
        deployed.some((command) => command.deploymentId === id)
          ? activeIntent(id)
          : undefined
      ),
  };

  const deployers = accessTokens({
    DEPLOYER_TOKENS: JSON.stringify([
      { name: "ci", sha256: yield* digest("ci-secret") },
      {
        name: "other",
        scrapers: ["other"],
        sha256: yield* digest("other-secret"),
      },
    ]),
  }).deployer;

  const run = yield* promising();

  const route = {
    // oxlint-disable-next-line typescript/promise-function-async -- the fake builder answers like a service binding.
    builder: (request: Request) =>
      request.text().then((body) => {
        built.push(body);

        return Response.json({
          buildId: "b1",
          code,
          deploy: options.deploy,
          diagnostics: "",
          force: body.includes('"force":true'),
          status: "passed",
        });
      }),
    // oxlint-disable-next-line typescript/promise-function-async -- the fake controller answers like a Durable Object stub.
    controller: (request: Request) =>
      run(serveDeploymentRequest(service, request, deployers)),
    deployers,
    // oxlint-disable-next-line typescript/promise-function-async -- the fake sandbox answers like a Worker RPC.
    identify: () =>
      Promise.resolve({
        maxRunDuration: null,
        ...(options.identity ?? { id: "hn-top", revision: "v2" }),
      }),
    toolchain: "c".repeat(64),
  };

  const send = (token: string) =>
    serveBuildRequest(
      route,
      new Request("https://instance.test/builds/b1", {
        headers: { authorization: `Bearer ${token}` },
      })
    ).pipe(
      Effect.flatMap((response) =>
        Effect.promise(response.json.bind(response)).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
          Effect.orDie,
          Effect.map((body) => ({ body, status: response.status }))
        )
      )
    );

  const tool = (token: string, name: string, args: Schema.Json) =>
    serveDeployMcp(
      route,
      new Request("https://instance.test/deploy-mcp", {
        body: JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method: "tools/call",
          params: {
            _meta: {
              "io.modelcontextprotocol/clientCapabilities": {},
              "io.modelcontextprotocol/clientInfo": {
                name: "test",
                version: "1",
              },
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            },
            arguments: args,
            name,
          },
        }),
        headers: {
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "mcp-method": "tools/call",
          "mcp-name": name,
          "mcp-protocol-version": "2026-07-28",
        },
        method: "POST",
      })
    ).pipe(
      Effect.flatMap((response) =>
        Effect.promise(response.text.bind(response)).pipe(
          Effect.map((text) => ({ status: response.status, text }))
        )
      )
    );

  return { built, deployed, send, tool };
});

describe("serveBuildRequest", () => {
  it.effect("names the built Release without deploying it", () =>
    Effect.gen(function* check() {
      const { deployed, send } = yield* instance({ deploy: false });

      expect(yield* send("ci-secret")).toEqual({
        body: {
          buildId: "b1",
          diagnostics: "",
          scraper: { id: "hn-top", revision: "v2" },
          status: "passed",
        },
        status: 200,
      });
      expect(deployed).toEqual([]);
    })
  );

  it.effect(
    "hands the bundle to the controller once, under the build's deployment",
    () =>
      Effect.gen(function* deploys() {
        const { deployed, send } = yield* instance({ deploy: true });
        const first = yield* send("ci-secret");
        const again = yield* send("ci-secret");

        expect(first).toEqual({
          body: {
            buildId: "b1",
            deployment: {
              deploymentId: "build-b1",
              generation: "b".repeat(64),
              status: "active",
            },
            diagnostics: "",
            scraper: { id: "hn-top", revision: "v2" },
            status: "passed",
          },
          status: 200,
        });
        expect(again).toEqual(first);
        expect(
          deployed.map(({ artifact, deploymentId, expectedGeneration }) => ({
            artifact: {
              code: artifact.code,
              digest: artifact.digest,
              id: artifact.id,
              revision: artifact.revision,
            },
            deploymentId,
            expectedGeneration,
          }))
        ).toEqual([
          {
            artifact: {
              code,
              digest: yield* digest(code),
              id: "hn-top",
              revision: "v2",
            },
            deploymentId: "build-b1",
            expectedGeneration: generation,
          },
        ]);
      })
  );

  it.effect("keeps a named deployer token to its own Scrapers", () =>
    Effect.gen(function* scoped() {
      const { deployed, send } = yield* instance({ deploy: true });

      expect((yield* send("other-secret")).status).toBe(403);
      expect(deployed).toEqual([]);
    })
  );

  it.effect("fails a build whose entry exports no Release", () =>
    Effect.gen(function* noRelease() {
      const { deployed, send } = yield* instance({
        deploy: true,
        identity: { id: null, revision: null },
      });

      expect(yield* send("ci-secret")).toEqual({
        body: {
          buildId: "b1",
          diagnostics:
            "The entry must export one Release as its default export: export default Deployment.worker({ ... })",
          status: "failed",
        },
        status: 200,
      });
      expect(deployed).toEqual([]);
    })
  );

  it.effect(
    "deploys through the deployer MCP with the same build route and refuses other tokens",
    () =>
      Effect.gen(function* deployMcp() {
        const { built, deployed, tool } = yield* instance({ deploy: true });
        const files = { "hn-top.ts": "export default {};" };

        expect(
          (yield* tool("run-secret", "deploy_scraper", { files })).status
        ).toBe(401);
        expect(built).toEqual([]);

        const { status, text } = yield* tool("ci-secret", "deploy_scraper", {
          files,
          force: true,
        });

        expect(status).toBe(200);
        expect(text).toContain('"deploymentId":"build-b1"');
        expect(built).toEqual([
          JSON.stringify({ deploy: true, files, force: true }),
        ]);
        expect(
          deployed.map(({ deploymentId, force }) => ({ deploymentId, force }))
        ).toEqual([{ deploymentId: "build-b1", force: true }]);
      })
  );
});
