import { NodeCrypto } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import {
  digest,
  RemovalCommand,
  RollbackCommand,
} from "@scwrap/deploy/protocol";
import { Effect, Ref, Schema } from "effect";

import { serveControllerMcp } from "../src/controller-mcp.js";
import { serveDeploymentRequest } from "../src/deployment-http.js";
import type { DeploymentService } from "../src/deployment-service.js";
import { McpFailure, serveInstanceMcp } from "../src/instance-mcp.js";
import type { RuntimeEnvironment } from "../src/runtime.js";
import { unusedSources } from "./deployment-harness.js";
import { expectDocumented, ListedTools } from "./documented.js";
import { ownersIn, promising, resultsIn } from "./results.js";

const generation = "a".repeat(64);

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

const instance = Effect.fn("instance")(function* instance() {
  const Command = Schema.Union([RemovalCommand, RollbackCommand]);

  const deployed: (typeof Command.Type)[] = [];

  const service: DeploymentService = {
    access: Effect.succeed(null),
    activeRuns: Effect.succeed(null),
    catalog: () =>
      Effect.succeed({
        generation,
        pendingDeploymentId: null,
        platformDigest: null,
        releases: [
          {
            digest: generation,
            id: "hn-top",
            revision: "v1",
          },
        ],
      }),
    check: () => Effect.die("Unexpected check"),
    completeConnection: () => Effect.die("Unexpected completion"),
    connect: () => Effect.die("Unexpected connect"),
    connectionLink: () => Effect.die("Unexpected connection link"),
    connections: Effect.succeed([]),
    deploy: (body) =>
      Schema.decodeEffect(Schema.fromJsonString(Command))(body).pipe(
        Effect.orDie,
        Effect.map((command) => {
          deployed.push(command);

          return activeIntent(command.deploymentId);
        })
      ),
    disconnect: () => Effect.die("Unexpected disconnect"),
    history: Effect.succeed({
      platforms: ["c".repeat(64)],
      releases: {},
    }),
    installation: () => Effect.die("Unexpected installation"),
    issueToken: () => Effect.die("Unexpected token"),
    requestConnection: () => Effect.die("Unexpected connection request"),
    revealToken: () => Effect.die("Unexpected token link"),
    revokeToken: () => Effect.die("Unexpected revocation"),
    rotate: () => Effect.die("Unexpected rotation"),
    sourceMapForRun: () => Effect.die("Unexpected source map lookup"),
    sources: unusedSources,
    status: (id) =>
      Effect.succeed(
        deployed.some((command) => command.deploymentId === id)
          ? activeIntent(id)
          : undefined
      ),
    users: Effect.succeed({}),
  };

  const both = {
    admin: false,
    name: "anna/default",
    sha256: yield* digest("both-secret"),
    user: "anna",
  };

  const deployers = [
    {
      admin: true,
      name: "jakob/ci",
      sha256: yield* digest("ci-secret"),
      user: "jakob",
    },
    {
      admin: false,
      name: "other/default",
      sha256: yield* digest("other-secret"),
      user: "other",
    },
    both,
  ];

  const run = yield* promising();

  const results = resultsIn(yield* Ref.make(new Map<string, string>()));
  const owned = yield* ownersIn(results, {}, { immediate: true });

  const runtime: RuntimeEnvironment = {
    RESULTS: results,
    owners: owned.owners,
    runTokens: [
      {
        admin: true,
        name: "admin/default",
        sha256: yield* digest("run-secret"),
        user: "admin",
      },
      both,
    ],
    sandbox: owned.sandbox,
  };

  const route = {
    // oxlint-disable-next-line typescript/promise-function-async -- the fake controller answers like a Durable Object stub.
    controller: (request: Request) =>
      run(serveDeploymentRequest(service, request, deployers)),
    deployers,
    // oxlint-disable-next-line typescript/promise-function-async -- the fake release Worker answers like a service binding.
    release: (request: Request) =>
      run(
        serveInstanceMcp({}, "generation-one", request, runtime).pipe(
          Effect.provide(NodeCrypto.layer)
        )
      ),
  };

  const mcp = (
    token: string,
    method: string,
    params: { readonly arguments?: Schema.Json; readonly name?: string },
    path = "/mcp"
  ) =>
    serveControllerMcp(
      route,
      new Request(`https://instance.test${path}`, {
        body: JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method,
          params: {
            ...params,
            _meta: {
              "io.modelcontextprotocol/clientCapabilities": {},
              "io.modelcontextprotocol/clientInfo": {
                name: "test",
                version: "1",
              },
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            },
          },
        }),
        headers: {
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "mcp-method": method,
          "mcp-name": params.name ?? "",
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

  const tool = (token: string, name: string, args: Schema.Json) =>
    mcp(token, "tools/call", { arguments: args, name });

  const failure = (token: string, name: string, args: Schema.Json) =>
    tool(token, name, args).pipe(
      Effect.flatMap(({ text }) =>
        Schema.decodeUnknownEffect(
          Schema.fromJsonString(
            Schema.Struct({
              result: Schema.Struct({
                content: Schema.Tuple([
                  Schema.Struct({ text: Schema.fromJsonString(McpFailure) }),
                ]),
                isError: Schema.Literal(true),
              }),
            })
          )
        )(
          text
            .split("\n")
            .find((line) => line.startsWith("data: "))
            ?.slice(6) ?? text
        )
      ),
      Effect.orDie,
      Effect.map(({ result }) => result.content[0].text)
    );

  return {
    deployed,
    failure,
    mcp,
    tool,
  };
});

const names = (tools: typeof ListedTools.Type.tools) =>
  tools.map(({ name }) => name).toSorted();

describe("serveControllerMcp", () => {
  it.effect(
    "reads deployment state through the deploy tools of /mcp from the controller's routes",
    () =>
      Effect.gen(function* readDeployments() {
        const { deployed, failure, tool } = yield* instance();

        const listed = yield* tool("other-secret", "list_deployments", {});
        expect(listed.status).toBe(200);
        expect(listed.text).toContain(`"generation":"${generation}"`);

        expect(
          (yield* tool("ci-secret", "deployment_history", {})).text
        ).toContain(`"platforms":["${"c".repeat(64)}"]`);

        yield* tool("ci-secret", "remove_scraper", {
          scraperId: "hn-top",
        });
        expect(
          (yield* tool("ci-secret", "get_deployment", {
            deploymentId: deployed[0]?.deploymentId ?? "",
          })).text
        ).toContain('"status":"active"');
        expect(
          yield* failure("ci-secret", "get_deployment", {
            deploymentId: "unknown",
          })
        ).toEqual(
          new McpFailure({
            code: "not_found",
            reason: "Not found",
            status: 404,
          })
        );

        expect(
          (yield* tool("run-secret", "list_deployments", {})).text
        ).toContain("Tool 'list_deployments' not found");
      })
  );

  it.effect(
    "removes and rolls back a Release through the deploy tools of /mcp once per deploymentId, deriving a valid one from an <owner>/<name> ID, and refuses a user a forced removal",
    () =>
      Effect.gen(function* removeScraper() {
        const { deployed, failure, tool } = yield* instance();

        expect(
          yield* failure("other-secret", "remove_scraper", {
            force: true,
            scraperId: "jakob/hn-top",
          })
        ).toMatchObject({ code: "out_of_scope", status: 403 });

        for (const attempt of [1, 2]) {
          expect(
            (yield* tool("ci-secret", "remove_scraper", {
              deploymentId: "remove-once",
              scraperId: "jakob/hn-top",
            })).text,
            String(attempt)
          ).toContain('\\"status\\":\\"active\\"');
        }

        yield* tool("ci-secret", "rollback_scraper", {
          revision: "v1",
          scraperId: "jakob/hn-top",
        });

        expect(deployed).toEqual([
          {
            deploymentId: "remove-once",
            expectedGeneration: generation,
            remove: "jakob/hn-top",
          },
          {
            deploymentId: `rollback-jakob_hn-top-${generation.slice(0, 16)}`,
            expectedGeneration: generation,
            revision: "v1",
            rollback: "jakob/hn-top",
          },
        ]);
      })
  );

  it.effect(
    "shows each token the tools of its roles on one /mcp and serves every documented route's tool",
    () =>
      Effect.gen(function* documentedTools() {
        const { mcp, tool } = yield* instance();

        const listed = Effect.fnUntraced(function* listed(token: string) {
          const { text } = yield* mcp(token, "tools/list", {});

          return yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(Schema.Struct({ result: ListedTools }))
          )(
            text
              .split("\n")
              .find((line) => line.startsWith("data: "))
              ?.slice(6) ?? text
          ).pipe(Effect.map(({ result }) => result.tools));
        });

        const runTools = {
          "GET /results/<resultId>": ["get_run"],
          "GET /results/<resultId>/items": ["get_run_items"],
          "GET /scrapers": ["list_scrapers"],
          "GET /scrapers/<id>": ["get_scraper"],
          "GET /scrapers/<id>/runs": ["list_runs"],
          "POST /scrapers/<id>/run": ["run_scraper"],
        } satisfies Readonly<Record<string, readonly string[]>>;

        const deployTools = {
          "/mcp": ["get_authoring_guide"],
          "DELETE /connections/<provider>/<name>": ["remove_connection"],
          "DELETE /secrets/<name>": [],
          "DELETE /tokens/<user>/<name>": ["revoke_token"],
          "GET /connect/<requestId>": [],
          "GET /connections": ["list_connections"],
          "GET /connections/requests/<requestId>": ["get_connection_request"],
          "GET /deployments": ["list_deployments"],
          "GET /deployments/<deploymentId>": ["get_deployment"],
          "GET /deployments/history": ["deployment_history"],
          "GET /platform-deployments/access": [],
          "GET /t/<requestId>": [],
          "GET /users": ["list_users"],
          "POST /connections": [],
          "POST /connections/requests": ["create_connection"],
          "POST /deployments": ["remove_scraper", "rollback_scraper"],
          "POST /platform-deployments": [],
          "POST /platform-deployments/check": [],
          "POST /tokens": ["create_token"],
          "POST /users": ["add_user"],
          "PUT /secrets/<name>": [],
        } satisfies Readonly<Record<string, readonly string[]>>;

        expect(names(yield* listed("run-secret"))).toEqual(
          Object.values(runTools).flat().toSorted()
        );
        expect(names(yield* listed("ci-secret"))).toEqual(
          Object.values(deployTools).flat().toSorted()
        );

        const all = yield* listed("both-secret");

        expect(
          all.find(({ name }) => name === "run_scraper")?.annotations
            .readOnlyHint
        ).toBe(false);
        expect(
          (yield* tool("both-secret", "list_scrapers", {})).text
        ).toContain('\\"generation\\":\\"generation-one\\"');
        expect(
          (yield* tool("both-secret", "run_scraper", {
            input: {},
            scraperId: "hn-top",
          })).text
        ).toContain("unknown_scraper");

        yield* expectDocumented(
          ["http-api.md", "deployment-service.md"],
          { ...runTools, ...deployTools },
          all
        );
      })
  );
});
