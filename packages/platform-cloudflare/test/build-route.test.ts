import { NodeCrypto } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import type { ConnectionEntry } from "@scwrap/deploy/protocol";
import {
  BuildStatus,
  BuildSummary,
  connectionsDeclaration,
  connectionsFile,
  DeploymentCommand,
  digest,
  RemovalCommand,
  RollbackCommand,
} from "@scwrap/deploy/protocol";
import { Effect, Ref, Schema, Struct } from "effect";

import { serveBuildRequest } from "../src/build-route.js";
import { serveControllerMcp } from "../src/controller-mcp.js";
import { serveDeploymentRequest } from "../src/deployment-http.js";
import type { DeploymentService } from "../src/deployment-service.js";
import { McpFailure, serveInstanceMcp } from "../src/instance-mcp.js";
import { serveRuntimeRequest } from "../src/runtime.js";
import type { RuntimeEnvironment } from "../src/runtime.js";
import { expectDocumented, ListedTools } from "./documented.js";
import { ownersIn, promising, resultsIn } from "./results.js";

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
  readonly code?: string;
  readonly connections?: (typeof ConnectionEntry.Type)[];
  readonly deploy: boolean;
  readonly running?: true;
  readonly identity?: {
    readonly id: string | null;
    readonly revision: string | null;
  };
}) {
  const Command = Schema.Union([
    DeploymentCommand,
    RemovalCommand,
    RollbackCommand,
  ]);

  const deployed: (typeof Command.Type)[] = [];
  const built: string[] = [];

  const service: DeploymentService = {
    access: Effect.succeed(null),
    activeRuns: Effect.succeed(null),
    catalog: () =>
      Effect.succeed({
        aliases: {},
        generation,
        pendingDeploymentId: null,
        platformDigest: null,
        releases: [
          {
            digest: generation,
            id: "anna/hn-top",
            revision: "v1",
            sharing: "edit",
          },
        ],
      }),
    check: () => Effect.die("Unexpected check"),
    completeConnection: () => Effect.die("Unexpected completion"),
    connect: () => Effect.die("Unexpected connect"),
    connectionLink: () => Effect.die("Unexpected connection link"),
    connections: Effect.succeed(
      (options.connections ?? []).map((entry) => ({
        keySet: null,
        keySetAt: null,
        ...entry,
      }))
    ),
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
    issueToken: () => Effect.die("Unexpected token"),
    requestConnection: () => Effect.die("Unexpected connection request"),
    revealToken: () => Effect.die("Unexpected token link"),
    revokeToken: () => Effect.die("Unexpected revocation"),
    rotate: () => Effect.die("Unexpected rotation"),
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

  const reader = {
    admin: false,
    name: "reader/default",
    sha256: yield* digest("reader-secret"),
    user: "reader",
  };

  const run = yield* promising();

  const bucket = new Map<
    string,
    {
      readonly metadata: Readonly<Record<string, string>>;
      readonly value: string;
    }
  >();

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
      reader,
    ],
    sandbox: owned.sandbox,
    sources: {
      get: (key) => Effect.succeed(bucket.get(key)?.value ?? null),
      list: (prefix) =>
        Effect.succeed(
          [...bucket].flatMap(([key, { metadata }]) =>
            key.startsWith(prefix) ? [{ key, metadata }] : []
          )
        ),
    },
  };

  const index = new Map<string, typeof BuildSummary.Type>();

  const route = {
    // oxlint-disable-next-line typescript/promise-function-async -- the fake builder answers like a service binding.
    builder: (request: Request) => {
      if (request.method === "HEAD") {
        return Promise.resolve(new Response(null));
      }

      if (
        request.method === "GET" &&
        !/^\/builds\/b1(?:\/log)?$/u.test(new URL(request.url).pathname)
      ) {
        return Promise.resolve(Response.json({}, { status: 404 }));
      }

      return request.url.endsWith("/log")
        ? Promise.resolve(
            Response.json({
              buildId: "b1",
              diagnostics: "",
              log: "   0.0s waiting for the build container",
              status: "passed",
            })
          )
        : request.text().then((body) => {
            built.push(body);

            if (options.running === true && request.method === "POST") {
              return Response.json(
                { buildId: "b1", diagnostics: "", status: "running" },
                { status: 202 }
              );
            }

            return Response.json({
              buildId: "b1",
              code: options.code ?? code,
              deploy: options.deploy,
              diagnostics: "",
              force: body.includes('"force":true'),
              status: "passed",
            });
          });
    },
    builds: {
      // oxlint-disable-next-line typescript/promise-function-async -- the fake index answers like a Durable Object stub.
      list: () => Promise.resolve([...index.values()]),
      // oxlint-disable-next-line typescript/promise-function-async -- the fake index answers like a Durable Object stub.
      record: (build: Partial<typeof BuildSummary.Type>) => {
        const kept = index.get(build.buildId ?? "");

        if (kept !== undefined || build.submittedAt !== undefined) {
          index.set(
            build.buildId ?? "",
            Schema.decodeUnknownSync(BuildSummary)({ ...kept, ...build })
          );
        }

        return Promise.resolve();
      },
    },
    // oxlint-disable-next-line typescript/promise-function-async -- the fake controller answers like a Durable Object stub.
    controller: (request: Request) =>
      run(serveDeploymentRequest(service, request, deployers)),
    deployers,
    // oxlint-disable-next-line typescript/promise-function-async -- the fake sandbox answers like a Worker RPC.
    identify: () =>
      Promise.resolve({
        maxRunDuration: null,
        requirements: [{ name: "eu", provider: "browser-use" }],
        ...(options.identity ?? { id: "hn-top", revision: "v2" }),
      }),
    // oxlint-disable-next-line typescript/promise-function-async -- the fake release Worker answers like a service binding.
    release: (request: Request) =>
      run(
        serveInstanceMcp({}, "generation-one", request, runtime).pipe(
          Effect.provide(NodeCrypto.layer)
        )
      ),
    sources: {
      // oxlint-disable-next-line typescript/promise-function-async -- the fake bucket answers like an R2 binding.
      get: (key: string) => Promise.resolve(bucket.get(key)?.value ?? null),
      // oxlint-disable-next-line typescript/promise-function-async -- the fake bucket answers like an R2 binding.
      put: (
        key: string,
        value: string,
        metadata: Readonly<Record<string, string>>
      ) => {
        bucket.set(key, { metadata, value });

        return Promise.resolve();
      },
    },
    toolchain: "c".repeat(64),
  };

  const send = (
    token: string,
    method = "GET",
    path = "/b1",
    payload?: Schema.Json
  ) =>
    serveBuildRequest(
      route,
      new Request(`https://instance.test/builds${path}`, {
        headers: { authorization: `Bearer ${token}` },
        ...(method === "POST"
          ? { body: JSON.stringify(payload), method }
          : { method }),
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

  const listed = Effect.fnUntraced(function* listed(token: string) {
    const { text } = yield* tool(token, "list_builds", {});

    return yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(
        Schema.Struct({
          result: Schema.Struct({
            structuredContent: Schema.Struct({
              builds: Schema.Array(BuildSummary),
            }),
          }),
        })
      )
    )(
      text
        .split("\n")
        .find((line) => line.startsWith("data: "))
        ?.slice(6) ?? text
    ).pipe(
      Effect.orDie,
      Effect.map(({ result }) =>
        result.structuredContent.builds.map((build) =>
          Struct.omit(build, ["submittedAt", "updatedAt"])
        )
      )
    );
  });

  const submit = (owner: string) =>
    send("ci-secret", "POST", "", {
      deploy: true,
      files: { "hn-top.ts": "export default {};" },
      owner,
    });

  return {
    bucket,
    built,
    deployed,
    failure,
    listed,
    mcp,
    route,
    runtime,
    send,
    submit,
    tool,
  };
});

const names = (tools: typeof ListedTools.Type.tools) =>
  tools.map(({ name }) => name).toSorted();

describe("serveBuildRequest", () => {
  it.effect(
    "forwards malformed builds unchanged and keeps builder options out of staged source",
    () =>
      Effect.gen(function* submissions() {
        const { built, route } = yield* instance({
          deploy: false,
          running: true,
        });

        const post = (body: string) =>
          serveBuildRequest(
            route,
            new Request("https://instance.test/builds", {
              body,
              headers: { authorization: "Bearer ci-secret" },
              method: "POST",
            })
          );

        yield* post("{bad json");
        yield* post('{ "files": false }');
        expect(built).toEqual(["{bad json", '{ "files": false }']);
        expect(yield* Effect.promise(route.builds.list)).toEqual([]);

        const files = { "main.ts": "export default {};" };
        yield* post(
          JSON.stringify({
            deploy: "no",
            files,
            future: { flag: true },
            owner: "anna",
          })
        );
        expect(built[2]).toContain('"future":{"flag":true}');
        expect(built[2]).not.toContain('"owner"');
        expect(
          yield* Effect.promise(
            route.sources.get.bind(undefined, "builds/b1/source.json")
          )
        ).toBe(JSON.stringify({ entry: "main.ts", files, owner: "anna" }));
        expect(yield* Effect.promise(route.builds.list)).toEqual([]);
      })
  );

  it.effect("names the built Release without deploying it", () =>
    Effect.gen(function* check() {
      const { deployed, send } = yield* instance({ deploy: false });

      expect(yield* send("ci-secret")).toEqual({
        body: {
          buildId: "b1",
          diagnostics: "",
          scraper: { id: "jakob/hn-top", revision: "v2" },
          status: "passed",
        },
        status: 200,
      });
      expect(deployed).toEqual([]);
      expect((yield* send("ci-secret", "HEAD")).status).toBe(200);
    })
  );

  it.effect(
    "hands the bundle to the controller once, under the build's deployment",
    () =>
      Effect.gen(function* deploys() {
        const { bucket, deployed, send } = yield* instance({ deploy: true });
        const first = yield* send("ci-secret");
        const again = yield* send("ci-secret");

        expect(
          bucket.get(`requirements/${yield* digest(code)}.json`)?.value
        ).toBe(JSON.stringify([{ name: "eu", provider: "browser-use" }]));

        expect(first).toEqual({
          body: {
            buildId: "b1",
            deployment: {
              deploymentId: "build-b1_jakob",
              generation: "b".repeat(64),
              status: "active",
            },
            diagnostics: "",
            scraper: { id: "jakob/hn-top", revision: "v2" },
            status: "passed",
          },
          status: 200,
        });
        expect(again).toEqual(first);
        expect(
          deployed
            .filter(Schema.is(DeploymentCommand))
            .map(({ artifact, deploymentId, expectedGeneration, owner }) => ({
              artifact: {
                code: artifact.code,
                digest: artifact.digest,
                id: artifact.id,
                revision: artifact.revision,
              },
              deploymentId,
              expectedGeneration,
              owner,
            }))
        ).toEqual([
          {
            artifact: {
              code,
              digest: yield* digest(code),
              id: "hn-top",
              revision: "v2",
            },
            deploymentId: "build-b1_jakob",
            expectedGeneration: generation,
            owner: "jakob",
          },
        ]);
      })
  );

  it.effect(
    "builds with the connections the deploying token can use, its own and the shared ones, in place of any submitted declaration",
    () =>
      Effect.gen(function* declared() {
        const { built, tool } = yield* instance({
          connections: [
            {
              name: "default",
              owner: "default",
              provider: "firecrawl",
              shared: true,
            },
            {
              name: "eu",
              owner: "jakob",
              provider: "browser-use",
              shared: false,
            },
            {
              name: "default",
              owner: "other",
              provider: "apify-proxy",
              shared: false,
            },
          ],
          deploy: true,
        });

        yield* tool("ci-secret", "deploy_scraper", {
          files: {
            "hn-top.ts": "export default {};",
            [connectionsFile]: "declare const forged: true;",
          },
        });

        const files = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(
            Schema.Struct({
              entry: Schema.String,
              files: Schema.Record(Schema.String, Schema.String),
            })
          )
        )(built[0]);

        const declaration = files.files[connectionsFile] ?? "";

        expect(files.entry).toBe("hn-top.ts");
        expect(declaration).not.toContain("forged");
        expect(
          declaration
            .split("\n")
            .filter((line) => /^\s+"[a-z-]+": /u.test(line))
            .map((line) => line.trim())
        ).toEqual([
          '"apify-proxy": never;',
          '"browser-run": never;',
          '"browser-use": "eu";',
          '"firecrawl": "default";',
          '"workers-ai": never;',
        ]);
      })
  );

  it.effect(
    "deploys a user's build under their own prefix and refuses them a forced deploy",
    () =>
      Effect.gen(function* scoped() {
        const { deployed, failure, send } = yield* instance({ deploy: false });

        expect(
          yield* failure("other-secret", "deploy_build", {
            buildId: "b1",
            force: true,
          })
        ).toMatchObject({ code: "out_of_scope", status: 403 });
        expect(
          yield* failure("other-secret", "deploy_batch", {
            batchId: "forced",
            buildIds: ["b1"],
            force: true,
          })
        ).toMatchObject({ code: "out_of_scope", status: 403 });
        expect(deployed).toEqual([]);

        expect((yield* send("other-secret")).body).toMatchObject({
          scraper: { id: "other/hn-top", revision: "v2" },
        });
      })
  );

  it.effect("deploys a build under the owner its deploy names", () =>
    Effect.gen(function* named() {
      const { deployed, tool } = yield* instance({ deploy: false });

      const { text } = yield* tool("other-secret", "deploy_build", {
        buildId: "b1",
        owner: "anna",
      });

      expect(text).toContain("anna/hn-top");
      expect(
        (yield* tool("other-secret", "deploy_build", { buildId: "b1" })).text
      ).toContain("other/hn-top");
      expect(
        deployed
          .filter(Schema.is(DeploymentCommand))
          .map(({ artifact, owner }) => ({ id: artifact.id, owner }))
      ).toEqual([
        { id: "hn-top", owner: "anna" },
        { id: "hn-top", owner: "other" },
      ]);
    })
  );

  it.effect(
    "keeps concurrent deploying submissions separate while polling one cached compilation",
    () =>
      Effect.gen(function* later() {
        const { built, deployed, listed, submit, send } = yield* instance({
          deploy: true,
          running: true,
        });

        const submitting = Effect.fnUntraced(function* submitting(
          owner: string
        ) {
          const submitted = yield* submit(owner);
          expect(submitted.status).toBe(202);

          return (yield* Schema.decodeUnknownEffect(BuildStatus)(
            submitted.body
          )).buildId;
        });

        const anna = yield* submitting("anna");
        const bob = yield* submitting("bob");
        expect(anna).not.toBe(bob);
        expect(yield* submitting("anna")).toBe(anna);
        expect(new Set(built).size).toBe(1);
        expect(yield* listed("ci-secret")).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              buildId: anna,
              scraper: { id: "anna/hn-top", revision: "v2" },
              status: "passed",
            }),
            expect.objectContaining({
              buildId: bob,
              scraper: { id: "bob/hn-top", revision: "v2" },
              status: "passed",
            }),
          ])
        );
        expect(
          (yield* send("ci-secret", "GET", `/${anna}/log`)).body
        ).toMatchObject({ buildId: anna, status: "passed" });
        expect((yield* send("other-secret", "GET", `/${bob}`)).status).toBe(
          403
        );
        expect(deployed).toEqual([]);

        for (const [buildId, owner] of [
          [anna, "anna"],
          [bob, "bob"],
          [anna, "anna"],
        ]) {
          expect(
            (yield* send("ci-secret", "GET", `/${buildId}`)).body
          ).toMatchObject({
            buildId,
            deployment: { deploymentId: `build-${buildId}_${owner}` },
            scraper: { id: `${owner}/hn-top`, revision: "v2" },
          });
        }

        expect((yield* send("other-secret", "GET", `/${bob}`)).status).toBe(
          403
        );
        expect(
          (yield* send("ci-secret", "POST", `/${anna}/deploy`, {
            owner: "eve",
          })).body
        ).toMatchObject({ buildId: anna, scraper: { id: "eve/hn-top" } });
        expect(
          deployed
            .filter(Schema.is(DeploymentCommand))
            .map(({ owner }) => owner)
        ).toEqual(["anna", "bob", "eve"]);
      })
  );

  it.effect(
    "never falls back to the polling user if deployment staging fails or disappears",
    () =>
      Effect.gen(function* staging() {
        const { bucket, deployed, route, send, submit } = yield* instance({
          deploy: true,
          running: true,
        });

        const { buildId } = yield* Schema.decodeUnknownEffect(BuildStatus)(
          (yield* submit("anna")).body
        );

        const key = `builds/${buildId}/source.json`;
        bucket.delete(key);
        expect((yield* send("ci-secret", "GET", `/${buildId}`)).status).toBe(
          404
        );
        expect(
          (yield* send("ci-secret", "POST", `/${buildId}/deploy`)).status
        ).toBe(404);
        bucket.set(key, { metadata: {}, value: "{}" });
        expect((yield* send("ci-secret", "GET", `/${buildId}`)).status).toBe(
          503
        );
        route.sources.put = () => {
          throw new Error("Cannot stage");
        };

        expect((yield* submit("bob")).status).toBe(503);
        expect((yield* submit("!bad")).status).toBe(400);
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
    "deploys through the deploy tools of /mcp with the same build route and refuses other tokens",
    () =>
      Effect.gen(function* deployTools() {
        const { built, deployed, tool } = yield* instance({ deploy: true });
        const files = { "hn-top.ts": "export default {};" };

        expect(
          (yield* tool("run-secret", "deploy_scraper", { files })).text
        ).toContain("Tool 'deploy_scraper' not found");
        expect(built).toEqual([]);

        const { status, text } = yield* tool("ci-secret", "deploy_scraper", {
          files,
          force: true,
        });

        expect(status).toBe(200);
        const id = deployed[0]?.deploymentId;
        expect(id).toMatch(/^build-deploy-[a-f0-9]+_jakob$/u);
        expect(text).toContain(`"deploymentId":"${id}"`);
        expect(built).toHaveLength(1);
        expect(
          yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(
            built[0] ?? ""
          )
        ).toEqual({
          deploy: true,
          entry: "hn-top.ts",
          files: {
            ...files,
            [connectionsFile]: connectionsDeclaration({
              connections: [],
              token: "jakob/ci",
              user: "jakob",
            }),
          },
          force: true,
        });
        expect(
          deployed.map(({ deploymentId, force }) => ({ deploymentId, force }))
        ).toEqual([{ deploymentId: id, force: true }]);
      })
  );

  it.effect(
    "reads deployment state through the deploy tools of /mcp from the controller's routes",
    () =>
      Effect.gen(function* readDeployments() {
        const { deployed, failure, tool } = yield* instance({ deploy: true });

        const listed = yield* tool("other-secret", "list_deployments", {});
        expect(listed.status).toBe(200);
        expect(listed.text).toContain(`"generation":"${generation}"`);

        expect(
          (yield* tool("ci-secret", "deployment_history", {})).text
        ).toContain(`"platforms":["${"c".repeat(64)}"]`);

        yield* tool("ci-secret", "deploy_scraper", {
          files: { "hn-top.ts": "export default {};" },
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
    "lists a token's own builds with what a read of them learned, the admin token's every build, and reads a build's log",
    () =>
      Effect.gen(function* listBuilds() {
        const { listed, tool } = yield* instance({ deploy: false });

        yield* tool("both-secret", "check_scraper", {
          files: { "hn-top.ts": "export default {};" },
        });

        const mine = {
          buildId: "b1",
          deploy: false,
          entry: "hn-top.ts",
          files: ["hn-top.ts"],
          scraper: { id: "anna/hn-top", revision: "v2" },
          status: "passed",
          token: "anna/default",
        };

        expect(yield* listed("both-secret")).toEqual([mine]);
        expect(yield* listed("ci-secret")).toEqual([mine]);
        expect(yield* listed("other-secret")).toEqual([]);
        expect(
          (yield* tool("both-secret", "get_build_log", { buildId: "b1" })).text
        ).toContain("waiting for the build container");
      })
  );

  it.effect(
    "lists a build that answered running as passed only once its bundle names a Release",
    () =>
      Effect.gen(function* identifiedBuilds() {
        const statuses = Effect.fnUntraced(function* statuses(identity: {
          readonly id: string | null;
          readonly revision: string | null;
        }) {
          const { listed, tool } = yield* instance({
            deploy: false,
            identity,
            running: true,
          });

          yield* tool("ci-secret", "check_scraper", {
            files: { "hn-top.ts": "export default {};" },
          });

          return (yield* listed("ci-secret")).map(({ scraper, status }) => ({
            scraper,
            status,
          }));
        });

        expect(yield* statuses({ id: null, revision: null })).toEqual([
          { scraper: undefined, status: "failed" },
        ]);
        expect(yield* statuses({ id: "hn-top", revision: "v2" })).toEqual([
          { scraper: { id: "hn-top", revision: "v2" }, status: "passed" },
        ]);
      })
  );

  it.effect(
    "deploys a checked build by its buildId once, without building it again",
    () =>
      Effect.gen(function* deployBuild() {
        const { built, deployed, tool } = yield* instance({ deploy: false });

        for (const attempt of [1, 2]) {
          const { status, text } = yield* tool("ci-secret", "deploy_build", {
            buildId: "b1",
          });

          expect([attempt, status]).toEqual([attempt, 200]);
          expect(text).toContain('\\"deploymentId\\":\\"build-b1_jakob\\"');
        }

        expect(built).toEqual(["", ""]);
        expect(deployed.map(({ deploymentId }) => deploymentId)).toEqual([
          "build-b1_jakob",
        ]);
      })
  );

  it.effect(
    "keeps the source a deploy sent and serves it only to tokens that may read the Scraper",
    () =>
      Effect.gen(function* keptSource() {
        const { failure, runtime, tool } = yield* instance({ deploy: false });
        const files = { "hn-top.ts": "export default {};" };

        yield* tool("both-secret", "check_scraper", {
          files: { ...files, [connectionsFile]: "declare const forged: true;" },
        });

        expect(
          yield* failure("both-secret", "get_scraper_source", {
            scraperId: "anna/hn-top",
          })
        ).toMatchObject({ code: "source_not_found", status: 404 });

        yield* tool("both-secret", "deploy_build", { buildId: "b1" });

        const release = {
          buildId: "b1",
          deployedBy: "anna/default",
          digest: yield* digest(code),
          entry: "hn-top.ts",
          files,
          id: "anna/hn-top",
          installed: false,
          revision: "v2",
        };

        const { text } = yield* tool("both-secret", "get_scraper_source", {
          scraperId: "anna/hn-top",
        });

        const read = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(
            Schema.Struct({
              result: Schema.Struct({
                content: Schema.Tuple([
                  Schema.Struct({
                    text: Schema.fromJsonString(Schema.Json),
                  }),
                ]),
              }),
            })
          )
        )(
          text
            .split("\n")
            .find((line) => line.startsWith("data: "))
            ?.slice(6) ?? text
        );

        expect(read.result.content[0].text).toMatchObject({
          ...release,
          releases: [
            { digest: release.digest, installed: false, revision: "v2" },
          ],
        });

        const http = (token: string, path: string) =>
          serveRuntimeRequest(
            {
              "anna/hn-top": {
                identity: {
                  digest: release.digest,
                  id: "anna/hn-top",
                  revision: "v2",
                },
                sharing: "private",
              },
            },
            generation,
            new Request(`https://instance.test${path}`, {
              headers: { authorization: `Bearer ${token}` },
            }),
            runtime
          ).pipe(
            Effect.provide(NodeCrypto.layer),
            Effect.flatMap((response) =>
              Effect.promise(response.json.bind(response)).pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
                Effect.orDie,
                Effect.map((body) => ({ body, status: response.status }))
              )
            )
          );

        expect(
          yield* http(
            "run-secret",
            `/scrapers/anna/hn-top/source?digest=${release.digest}`
          )
        ).toMatchObject({
          body: { ...release, installed: true },
          status: 200,
        });
        expect(
          yield* http(
            "run-secret",
            `/scrapers/anna/hn-top/source?digest=${"0".repeat(64)}`
          )
        ).toMatchObject({ body: { code: "source_not_found" }, status: 404 });
        expect(
          yield* http(
            "run-secret",
            "/scrapers/anna/hn-top/source?digest=latest"
          )
        ).toMatchObject({ body: { code: "invalid_digest" }, status: 400 });
        expect(
          yield* http("reader-secret", "/scrapers/anna/hn-top/source")
        ).toMatchObject({ body: { code: "unknown_scraper" }, status: 404 });
        expect(
          yield* failure("reader-secret", "get_scraper_source", {
            scraperId: "anna/hn-top",
          })
        ).toMatchObject({ code: "unknown_scraper", status: 404 });
      })
  );

  it.effect(
    "removes and rolls back a Release through the deploy tools of /mcp once per deploymentId, deriving a valid one from an <owner>/<name> ID, and refuses a user a forced removal",
    () =>
      Effect.gen(function* removeScraper() {
        const { deployed, failure, tool } = yield* instance({ deploy: false });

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
        const { mcp, tool } = yield* instance({ deploy: false });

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
          "GET /scrapers/<id>/source": ["get_scraper_source"],
          "POST /scrapers/<id>/run": ["run_scraper"],
        } satisfies Readonly<Record<string, readonly string[]>>;

        const deployTools = {
          "/mcp": ["get_authoring_guide"],
          "DELETE /connections/<provider>/<name>": ["remove_connection"],
          "DELETE /secrets/<name>": [],
          "DELETE /tokens/<user>/<name>": ["revoke_token"],
          "GET /builds": ["list_builds"],
          "GET /builds/<buildId>": ["get_build"],
          "GET /builds/<buildId>/log": ["get_build_log"],
          "GET /connect/<requestId>": [],
          "GET /connections": ["list_connections"],
          "GET /connections/requests/<requestId>": ["get_connection_request"],
          "GET /deployments": ["list_deployments"],
          "GET /deployments/<deploymentId>": ["get_deployment"],
          "GET /deployments/history": ["deployment_history"],
          "GET /platform-deployments/access": [],
          "GET /t/<requestId>": [],
          "GET /users": ["list_users"],
          "POST /builds": ["check_scraper", "deploy_scraper"],
          "POST /builds/<buildId>/deploy": ["deploy_build"],
          "POST /builds/batch": ["deploy_batch"],
          "POST /connections": [],
          "POST /connections/requests": ["create_connection"],
          "POST /deployments": [
            "fork_scraper",
            "remove_scraper",
            "rollback_scraper",
            "share_scraper",
          ],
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
