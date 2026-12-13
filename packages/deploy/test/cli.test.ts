import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import {
  ConfigProvider,
  Console,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Path,
  Predicate,
  Redacted,
  Schema,
  Sink,
  Stdio,
  Stream,
} from "effect";
import { Command } from "effect/cli";
import { HttpClient, HttpClientResponse, UrlParams } from "effect/http";
import type { HttpClientRequest } from "effect/http";
import { TestClock } from "effect/testing";
import { build } from "esbuild";

import { command } from "../src/cli.js";
import { buildSharedModule, createDeployer } from "../src/client.js";
import {
  BuildBatch,
  BuildRequest,
  InstallationRequest,
  sharedImportsOf,
} from "../src/protocol.js";

const run = Command.runWith(command, { renderErrors: false, version: "0.1.0" });

const initialGeneration = "a".repeat(64);

const alphaGeneration = "b".repeat(64);

const betaGeneration = "c".repeat(64);

const buildIn = (request: HttpClientRequest.HttpClientRequest) =>
  Predicate.isTagged(request.body, "Uint8Array")
    ? Schema.decodeEffect(Schema.fromJsonString(BuildRequest))(
        new TextDecoder().decode(request.body.body)
      ).pipe(Effect.orDie)
    : Effect.die("Expected JSON body");

const environment = ConfigProvider.fromUnknown({
  SCWRAP_INSTANCE_TOKEN: "test-only-token",
  SCWRAP_INSTANCE_URL: "https://instance.example/base/",
});

const sentUrl = (request: HttpClientRequest.HttpClientRequest) => {
  const query = UrlParams.toString(request.urlParams);

  return query === "" ? request.url : `${request.url}?${query}`;
};

const answer = (
  request: HttpClientRequest.HttpClientRequest,
  body: Schema.Json,
  status = 200
) =>
  Effect.succeed(
    HttpClientResponse.fromWeb(request, Response.json(body, { status }))
  );

const withPassingTime = Effect.fn("withPassingTime")(function* withPassingTime<
  A,
  E,
  R,
>(effect: Effect.Effect<A, E, R>) {
  const fiber = yield* Effect.forkChild(effect);

  yield* TestClock.withLive(Effect.sleep("1 millis")).pipe(
    Effect.andThen(TestClock.adjust("2 seconds")),
    Effect.repeat({ times: 30 })
  );

  return yield* Fiber.join(fiber);
});

it.effect(
  "builds a catalog's Releases on the instance with the local files and workspace packages they import, and retries a journal with the same requests",
  () =>
    Effect.gen(function* catalogBuilds() {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const journal = `${directory}/journal`;
      const scraper = `${directory}/packages/tff`;

      yield* fs.makeDirectory(`${scraper}/src`, { recursive: true });
      yield* fs.makeDirectory(`${directory}/releases/src/lib`, {
        recursive: true,
      });
      yield* fs.makeDirectory(`${directory}/releases/node_modules/@j4k4`, {
        recursive: true,
      });
      yield* fs.writeFileString(
        `${scraper}/package.json`,
        '{"name":"@j4k4/tff","type":"module","exports":{".":{"types":"./src/index.ts","import":"./dist/index.js"}}}'
      );
      yield* fs.writeFileString(
        `${scraper}/src/index.ts`,
        'export { Tff } from "./definition.js";\n'
      );
      yield* fs.writeFileString(
        `${scraper}/src/definition.ts`,
        'import { Schema } from "effect";\nexport const Tff = Schema.String;\n'
      );
      yield* fs.symlink(
        scraper,
        `${directory}/releases/node_modules/@j4k4/tff`
      );
      yield* fs.writeFileString(
        `${directory}/releases/src/lib/revision.ts`,
        'export const revision = "v2";\n'
      );
      yield* fs.writeFileString(
        `${directory}/releases/src/tff.ts`,
        'import { Deployment } from "@scwrap/deploy";\nimport { Tff } from "@j4k4/tff";\nimport { revision } from "./lib/revision.ts";\nexport default Deployment.worker({ revision, scraper: Tff });\n'
      );
      yield* fs.writeFileString(
        `${directory}/releases/src/beta.ts`,
        "export default {};\n"
      );

      const catalog = `${directory}/releases/src/catalog.mjs`;

      yield* fs.writeFileString(
        catalog,
        `export const projectReleases = [
      { id: 'tff', revision: 'v2', module: ${JSON.stringify(`file://${directory}/releases/src/tff.ts`)} },
      { id: 'beta', revision: 'v7', module: ${JSON.stringify(`file://${directory}/releases/src/beta.ts`)} }
    ];`
      );

      const posted: (typeof BuildRequest.Type)[] = [];
      const batches: (typeof BuildBatch.Type)[] = [];
      const polled: string[] = [];
      let unavailable = true;

      const http = HttpClient.make((request) =>
        Effect.gen(function* serveBuilds() {
          expect(request.headers.authorization).toBe("Bearer test-only-token");

          if (
            sentUrl(request).endsWith("/deployments?include=isolation%2Cruns")
          ) {
            return yield* answer(request, {
              generation: initialGeneration,
              releases: [],
            });
          }

          if (request.method === "GET") {
            polled.push(request.url);

            if (request.url.endsWith("/deployments/batch-one")) {
              return yield* answer(request, {
                deploymentId: "batch-one",
                generation: betaGeneration,
                status: "active",
              });
            }

            return yield* answer(request, {
              buildId: "beta-build",
              diagnostics: "",
              scraper: { id: "beta", revision: "v7" },
              status: "passed",
            });
          }

          if (
            request.url.endsWith("/builds/batch") &&
            Predicate.isTagged(request.body, "Uint8Array")
          ) {
            batches.push(
              yield* Schema.decodeEffect(Schema.fromJsonString(BuildBatch))(
                new TextDecoder().decode(request.body.body)
              ).pipe(Effect.orDie)
            );

            return yield* answer(request, {
              deploymentId: "batch-one",
              generation: betaGeneration,
              status: "pending",
            });
          }

          expect(request.url).toBe("https://instance.example/base/builds");

          const upload = yield* buildIn(request);

          posted.push(upload);

          if (upload.entry === "beta.ts") {
            return yield* answer(
              request,
              { buildId: "beta-build", diagnostics: "", status: "running" },
              202
            );
          }

          if (unavailable) {
            unavailable = false;

            return yield* answer(request, {}, 503);
          }

          return yield* answer(request, {
            buildId: "tff-build",
            diagnostics: "",
            scraper: { id: "tff", revision: "v2" },
            status: "passed",
          });
        })
      );

      const execute = (args: readonly string[]) =>
        run(args).pipe(Effect.provideService(HttpClient.HttpClient, http));

      expect(
        yield* Effect.isFailure(
          execute([
            "deploy",
            "--catalog",
            catalog,
            "--export",
            "projectReleases",
            "--journal",
            journal,
            "--changed",
          ])
        )
      ).toBe(true);

      expect(batches).toEqual([]);
      const first = posted.find(({ entry }) => entry === "releases/src/tff.ts");
      expect(first).toEqual({
        deploy: false,
        entry: "releases/src/tff.ts",
        files: {
          "packages/tff/src/definition.ts":
            'import { Schema } from "effect";\nexport const Tff = Schema.String;\n',
          "packages/tff/src/index.ts":
            'export { Tff } from "./definition.js";\n',
          "releases/src/lib/revision.ts": 'export const revision = "v2";\n',
          "releases/src/tff.ts":
            'import { Deployment } from "@scwrap/deploy";\nimport { Tff } from "../../packages/tff/src/index.ts";\nimport { revision } from "./lib/revision.ts";\nexport default Deployment.worker({ revision, scraper: Tff });\n',
        },
      });

      yield* fs.remove(`${directory}/releases`, { recursive: true });
      yield* fs.remove(`${directory}/packages`, { recursive: true });

      posted.length = 0;
      yield* withPassingTime(execute(["retry", "--journal", journal]));

      expect(batches.map(({ buildIds }) => buildIds)).toEqual([
        ["tff-build", "beta-build"],
      ]);
      expect(posted).toEqual([
        first,
        {
          deploy: false,
          entry: "beta.ts",
          files: { "beta.ts": "export default {};\n" },
        },
      ]);
      expect(polled).toEqual([
        "https://instance.example/base/builds/beta-build",
        "https://instance.example/base/deployments/batch-one",
      ]);

      for (const file of yield* fs.readDirectory(journal)) {
        expect(yield* fs.readFileString(`${journal}/${file}`)).not.toContain(
          "test-only-token"
        );
      }

      expect(
        yield* Effect.isFailure(
          execute([
            "retry",
            "--journal",
            journal,
            "--instance",
            "https://different.example",
          ])
        )
      ).toBe(true);
      expect(posted).toHaveLength(2);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      Effect.provideService(ConfigProvider.ConfigProvider, environment)
    )
);

it.effect(
  "checks and deploys one file on the instance, printing a failed build's diagnostics and refusing a local import that is not TypeScript",
  () =>
    Effect.gen(function* oneFile() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();

      const fixture = yield* path.fromFileUrl(
        new URL("fixtures/hn-top.ts", import.meta.url)
      );

      const source = yield* fs.readFileString(fixture);
      const undeclared = path.join(directory, "undeclared.ts");
      const javascript = path.join(directory, "javascript.ts");

      yield* fs.writeFileString(undeclared, source);
      yield* fs.writeFileString(
        path.join(directory, "helper.js"),
        "export const x = 1;"
      );
      yield* fs.writeFileString(
        javascript,
        `import { x } from "./helper.js";\nexport const decoders = [x];\n${source}`
      );

      const posted: (typeof BuildRequest.Type)[] = [];
      const redeployed: unknown[] = [];

      const http = HttpClient.make((request) =>
        Effect.gen(function* serveBuilds() {
          if (request.method === "GET") {
            return yield* answer(request, {
              generation: initialGeneration,
              releases: [],
            });
          }

          if (request.url.endsWith("/builds/b1/deploy")) {
            redeployed.push(
              Predicate.isTagged(request.body, "Uint8Array")
                ? JSON.parse(new TextDecoder().decode(request.body.body))
                : request.body
            );

            return yield* answer(request, {
              buildId: "b1",
              deployment: {
                deploymentId: "build-b1",
                generation: alphaGeneration,
                status: redeployed.length === 1 ? "pending" : "active",
              },
              diagnostics: "",
              scraper: { id: "hn-top", revision: "v1" },
              status: "passed",
            });
          }

          const upload = yield* buildIn(request);

          posted.push(upload);

          if (upload.entry === "undeclared.ts") {
            return yield* answer(request, {
              buildId: "b2",
              diagnostics:
                "undeclared.ts(42,3): error TS377034: Missing errors Blocked",
              status: "failed",
            });
          }

          const passed = {
            buildId: "b1",
            diagnostics: "",
            scraper: { id: "hn-top", revision: "v1" },
            status: "passed",
          };

          const deployment = {
            deploymentId: "build-b1",
            generation: alphaGeneration,
            status: "active",
          };

          return yield* answer(
            request,
            upload.deploy === true ? { ...passed, deployment } : passed
          );
        })
      );

      const execute = (args: readonly string[]) =>
        run(args).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({
              SCWRAP_INSTANCE_TOKEN: "test-only-token",
              SCWRAP_INSTANCE_URL: "https://instance.example/base/",
              XDG_STATE_HOME: path.join(directory, "state"),
            })
          )
        );

      yield* execute(["check", fixture]);

      expect(posted).toEqual([
        { entry: "hn-top.ts", files: { "hn-top.ts": source } },
      ]);
      expect((yield* Effect.flip(execute(["check", undeclared]))).message).toBe(
        `${undeclared} failed to build:\nundeclared.ts(42,3): error TS377034: Missing errors Blocked`
      );
      expect(
        (yield* Effect.flip(execute(["check", javascript]))).message
      ).toMatch(
        /imports \.\/helper\.js, which is \S+helper\.js\. A build on the instance takes only \.ts files/u
      );
      expect(posted).toHaveLength(2);

      yield* execute(["deploy", fixture]);

      expect(posted[2]).toEqual({
        deploy: true,
        entry: "hn-top.ts",
        files: { "hn-top.ts": source },
      });

      yield* withPassingTime(execute(["builds", "deploy", "b1"]));

      expect(redeployed).toEqual([{}, {}]);
      expect(posted).toHaveLength(3);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))
    )
);

it.effect(
  "uses explicit connection flags and rejects failed or malformed deployment reads",
  () =>
    Effect.gen(function* deploymentReads() {
      const args = [
        "deployments",
        "--instance",
        "https://override.example",
        "--token",
        "override-token",
      ];

      for (const { body, status, valid } of [
        {
          body: {
            generation: initialGeneration,
            releases: [
              { digest: "d".repeat(64), id: "existing", revision: "v9" },
            ],
          },
          status: 200,
          valid: true,
        },
        { body: { generation: null, releases: [] }, status: 200, valid: true },
        {
          body: { generation: "not-a-generation", releases: [] },
          status: 200,
          valid: false,
        },
        {
          body: { generation: null, releases: [], unexpected: "field" },
          status: 200,
          valid: false,
        },
        { body: { generation: null, releases: [] }, status: 401, valid: false },
      ]) {
        const http = HttpClient.make((request) => {
          expect(request.method).toBe("GET");
          expect(sentUrl(request)).toBe(
            "https://override.example/deployments?include=isolation%2Cruns"
          );
          expect(request.headers.authorization).toBe("Bearer override-token");

          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json(body, { status }))
          );
        });

        expect(
          yield* Effect.isSuccess(
            run(args).pipe(Effect.provideService(HttpClient.HttpClient, http))
          )
        ).toBe(valid);

        if (valid) {
          expect(
            yield* createDeployer({
              instance: "https://override.example/",
              token: Redacted.make("override-token"),
            })
              .readDeployments()
              .pipe(Effect.provideService(HttpClient.HttpClient, http))
          ).toEqual(body);
        }
      }

      const unreachable = HttpClient.make(() =>
        Effect.die("Insecure instance must not be contacted")
      );

      for (const instance of [
        "http://override.example",
        "https://user:secret@override.example",
      ]) {
        expect(
          yield* Effect.isFailure(
            createDeployer({ instance, token: Redacted.make("override-token") })
              .readDeployments()
              .pipe(Effect.provideService(HttpClient.HttpClient, unreachable))
          )
        ).toBe(true);
      }
    }).pipe(
      Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      Effect.provideService(ConfigProvider.ConfigProvider, environment)
    )
);

it.effect(
  "builds a Worker release from the names scwrap-sdk.mjs shares and refuses one it does not share, naming the fix",
  () =>
    Effect.gen(function* sharedNames() {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();

      const release = Effect.fnUntraced(function* release(
        name: string,
        imported: string,
        specifier: string
      ) {
        const module = `${directory}/${name}.mjs`;

        yield* fs.writeFileString(
          module,
          `import { ${imported} } from "${specifier}";
export default { definition: {}, stream: undefined, revision: "v1", used: ${imported} };`
        );

        return yield* createDeployer({
          instance: "https://instance.example",
          token: Redacted.make("unused"),
        }).prepare({ id: name, module: `file://${module}`, revision: "v1" });
      });

      const shared = yield* release("shared", "LanguageModel", "effect/ai");

      expect(shared.artifact.code).toContain('from"scwrap-sdk.mjs"');

      const unshared = yield* Effect.flip(
        release("unshared", "Utils", "effect/rpc")
      );

      expect(String(unshared)).toContain(
        "Unsupported shared SDK import: Utils from effect/rpc. A Worker release links Effect from the instance's scwrap-sdk.mjs"
      );
      expect(String(unshared)).not.toContain("No matching export");
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)))
);

it.effect(
  "links a Worker release that imports Browser, HttpApi and deep Effect modules against the shared module",
  () =>
    Effect.gen(function* browserRelease() {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const module = `${directory}/browser.mjs`;

      yield* fs.writeFileString(
        module,
        `import { Browser } from "@scwrap/domain";
import * as Effect from "effect/Effect";
import * as DecisionModel from "effect/ai/DecisionModel";
import * as HttpClient from "effect/http/HttpClient";
import { HttpApiClient } from "effect/http-api";
export default { definition: [Browser.key, Effect.gen, DecisionModel.DecisionModel, HttpClient.make, HttpApiClient.make], stream: undefined, revision: "v1", maxRunDuration: 90000 };`
      );

      const { artifact } = yield* createDeployer({
        instance: "https://instance.example",
        token: Redacted.make("unused"),
      }).prepare({ id: "browser", module: `file://${module}`, revision: "v1" });

      const shared = yield* buildSharedModule();

      yield* fs.writeFileString(`${directory}/scwrap-sdk.mjs`, shared.content);
      yield* fs.writeFileString(
        `${directory}/release.mjs`,
        artifact.code.replaceAll('"scwrap-sdk.mjs"', '"./scwrap-sdk.mjs"')
      );

      const linked = yield* Effect.tryPromise({
        catch: String,
        // oxlint-disable-next-line typescript/promise-function-async -- esbuild's build is a Promise I/O boundary; it rejects on an import the shared module does not export.
        try: () =>
          build({
            bundle: true,
            entryPoints: [`${directory}/release.mjs`],
            format: "esm",
            logLevel: "silent",
            write: false,
          }),
      });

      expect(linked.errors).toHaveLength(0);

      yield* fs.writeFileString(
        `${directory}/linked.mjs`,
        linked.outputFiles[0]?.text ?? ""
      );

      const loaded: unknown = yield* Effect.promise(
        // oxlint-disable-next-line typescript/promise-function-async -- import() is the module loading boundary.
        () => import(`${directory}/linked.mjs`)
      );

      const { definition, maxRunDuration } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          definition: Schema.Array(Schema.Unknown),
          maxRunDuration: Schema.Number,
        })
      )(loaded);

      expect(definition.every((value) => value !== undefined)).toBe(true);
      expect(maxRunDuration).toBe(90_000);

      const tooLong = yield* Effect.flip(
        createDeployer({
          instance: "https://instance.example",
          token: Redacted.make("unused"),
        }).prepare({
          id: "browser",
          maxRunDuration: 15 * 60_000,
          module: `file://${module}`,
          revision: "v1",
        })
      );

      expect(String(tooLong)).toContain(
        "browser: maxRunDuration must be more than 0 and at most 14 minutes"
      );

      const prepareSource = (source: string) =>
        fs.writeFileString(module, source).pipe(
          Effect.andThen(
            createDeployer({
              instance: "https://instance.example",
              token: Redacted.make("unused"),
            }).prepare({
              id: "imports",
              module: `file://${module}`,
              revision: "v1",
            })
          )
        );

      const sharedImport = yield* prepareSource(
        `import { RpcGroup } from "effect/rpc";
import { RateLimiter } from "effect/persistence";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import { LanguageModel } from "effect/ai";
export default { definition: [RpcGroup.make, RateLimiter.make, KeyValueStore.layerMemory, LanguageModel.generateText], stream: undefined, revision: "v1" };`
      );

      expect([...sharedImportsOf(sharedImport.artifact.code)]).toEqual(
        expect.arrayContaining([
          "KeyValueStore",
          "LanguageModel",
          "RateLimiter",
          "RpcGroup",
        ])
      );

      const unsharedModule = yield* Effect.flip(
        prepareSource(
          `import { Command } from "effect/cli";
export default { definition: Command.make, stream: undefined, revision: "v1" };`
        )
      );

      expect(String(unsharedModule)).toContain(
        "Unsupported shared SDK import: effect/cli. A Worker release links Effect from the instance's scwrap-sdk.mjs and cannot bundle a second copy. Import from @scwrap/domain, effect, effect/ai, effect/crypto, effect/encoding, effect/http, effect/http-api, effect/observability, effect/persistence, effect/rpc instead, or share it: add it to src/shared.ts and src/sdk-contract.json in @scwrap/deploy"
      );
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)))
);

it.effect(
  "bundles an @effect/* package that imports shared Effect modules, and refuses one that brings its own effect",
  () =>
    Effect.gen(function* vendoredEffect() {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const vendor = `${directory}/node_modules/@effect/vendor`;

      yield* fs.makeDirectory(`${vendor}/node_modules/effect`, {
        recursive: true,
      });
      yield* fs.writeFileString(
        `${vendor}/package.json`,
        '{"name":"@effect/vendor","type":"module","exports":{".":"./index.mjs","./own":"./own.mjs"}}'
      );
      yield* fs.writeFileString(
        `${vendor}/index.mjs`,
        'import * as Effect from "effect/Effect"; export const shared = Effect.void;'
      );
      yield* fs.writeFileString(
        `${vendor}/node_modules/effect/index.mjs`,
        "export const own = 1;"
      );
      yield* fs.writeFileString(
        `${vendor}/own.mjs`,
        'export { own } from "./node_modules/effect/index.mjs";'
      );

      const prepare = (entry: string) =>
        Effect.gen(function* prepareRelease() {
          yield* fs.writeFileString(
            `${directory}/release.mjs`,
            `import * as vendor from "${entry}"; export default { definition: vendor, stream: undefined, revision: "v1" };`
          );

          return yield* createDeployer({
            instance: "https://instance.example",
            token: Redacted.make("unused"),
          }).prepare({
            id: "vendor",
            module: `file://${directory}/release.mjs`,
            revision: "v1",
          });
        });

      const { artifact } = yield* prepare("@effect/vendor");

      expect(artifact.code).toContain('from"scwrap-sdk.mjs"');

      const embedded = yield* Effect.flip(prepare("@effect/vendor/own"));

      expect(String(embedded)).toContain(
        "/node_modules/@effect/vendor/node_modules/effect/index.mjs. A dependency imports its own copy of effect by path."
      );
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)))
);

it.effect(
  "rolls back a Release to a named revision and the platform to the previous one under new deployment IDs, saying how many Runs are active and stopping them only when forced",
  () =>
    Effect.gen(function* rollbackCommands() {
      const sent: { url: string; body: Schema.Json }[] = [];
      const errors: string[] = [];

      const http = HttpClient.make((request) =>
        Effect.gen(function* serveRollback() {
          if (request.method === "GET") {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                activeRuns: [
                  { count: 2, scraper: "earthquakes" },
                  { count: 1, scraper: "quotes" },
                ],
                generation: initialGeneration,
                releases: [],
              })
            );
          }

          const body = yield* Schema.decodeEffect(
            Schema.fromJsonString(Schema.Json)
          )(
            Predicate.isTagged(request.body, "Uint8Array")
              ? new TextDecoder().decode(request.body.body)
              : "null"
          ).pipe(Effect.orDie);

          sent.push({ body, url: request.url });

          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              deploymentId: "accepted",
              generation: alphaGeneration,
              status: sent.length === 3 ? "pending" : "active",
            })
          );
        })
      );

      const execute = (args: readonly string[]) =>
        run(args).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            error: (...parts: readonly unknown[]) => {
              errors.push(parts.map(String).join(" "));
            },
          })
        );

      yield* execute(["rollback", "earthquakes", "v1"]);

      expect(errors).toEqual([
        "3 Runs are active (earthquakes: 2, quotes: 1). They finish on the version they started on, for up to 15 minutes after the deploy. Pass --force to stop them now instead.",
      ]);

      yield* execute(["platform", "rollback"]);

      const pending = yield* Effect.flip(
        execute(["rollback", "earthquakes", "--deployment-id", "again"])
      );

      const generated = sent
        .slice(0, 2)
        .map(({ body }) =>
          Predicate.isObject(body) && "deploymentId" in body
            ? String(body.deploymentId)
            : ""
        );

      for (const id of generated) {
        expect(id).toMatch(/^[a-f0-9-]{36}$/u);
      }

      expect(sent).toEqual([
        {
          body: {
            deploymentId: generated[0],
            expectedGeneration: initialGeneration,
            revision: "v1",
            rollback: "earthquakes",
          },
          url: "https://instance.example/base/deployments",
        },
        {
          body: {
            deploymentId: generated[1],
            expectedGeneration: initialGeneration,
            rollbackPlatform: null,
          },
          url: "https://instance.example/base/platform-deployments",
        },
        {
          body: {
            deploymentId: "again",
            expectedGeneration: initialGeneration,
            rollback: "earthquakes",
          },
          url: "https://instance.example/base/deployments",
        },
      ]);
      expect(pending.message).toContain(
        "scwrap rollback earthquakes --deployment-id again"
      );

      yield* execute(["remove", "earthquakes", "--force"]);

      expect(sent[3]?.body).toMatchObject({
        force: true,
        remove: "earthquakes",
      });
      expect(errors.at(-1)).toMatch(
        /^3 Runs are active \(earthquakes: 2, quotes: 1\)\. Stopping them before the deploy/u
      );
    }).pipe(
      Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      Effect.provideService(ConfigProvider.ConfigProvider, environment)
    )
);

it.effect(
  "connects a provider with the piped key after Browser Use accepts it, stores nothing when it refuses, and never prints the key",
  () =>
    Effect.gen(function* connectCommand() {
      const key = "bu-test-key-never-printed";
      const printed: string[] = [];
      const stored: Schema.Json[] = [];
      let browserUseStatus = 401;

      const http = HttpClient.make((request) =>
        Effect.gen(function* serveConnect() {
          if (request.url.startsWith("https://api.browser-use.com/")) {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({}, { status: browserUseStatus })
            );
          }

          if (request.method === "GET") {
            return yield* answer(request, { connections: [], token: "ci" });
          }

          stored.push(
            yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(
              Predicate.isTagged(request.body, "Uint8Array")
                ? new TextDecoder().decode(request.body.body)
                : "null"
            ).pipe(Effect.orDie)
          );

          return yield* answer(request, {
            name: "eu",
            owner: "ci",
            provider: "browser-use",
            shared: false,
          });
        })
      );

      const print = (...parts: readonly unknown[]) => {
        printed.push(parts.map(String).join(" "));
      };

      const execute = run(["connect", "browser-use", "--name", "eu"]).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          error: print,
          log: print,
        }),
        Effect.provide(
          Stdio.layerTest({
            stdin: Stream.make(new TextEncoder().encode(`${key}\n`)),
          })
        )
      );

      const refused = yield* Effect.flip(execute);

      expect(refused.message).toContain(
        "browser-use refused the key (HTTP 401)"
      );
      expect(stored).toEqual([]);

      browserUseStatus = 200;

      yield* execute;

      expect(stored).toEqual([
        { name: "eu", provider: "browser-use", secret: { key } },
      ]);
      expect(printed.join("\n")).not.toContain(key);
      expect(refused.message).not.toContain(key);
    }).pipe(
      Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      Effect.provideService(ConfigProvider.ConfigProvider, environment)
    )
);

it.effect(
  "asks again after retry-after while the instance answers not_served_yet, and still fails on another 503",
  () =>
    Effect.gen(function* notServedYet() {
      const removal = {
        deploymentId: "remove-alpha",
        expectedGeneration: initialGeneration,
        remove: "alpha",
      };

      const instanceAnswering = (refusals: number, retryAfter?: string) => {
        const asked = { count: 0 };

        const http = HttpClient.make((request) => {
          asked.count += 1;

          return asked.count <= refusals
            ? Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json(
                    { code: "not_served_yet", error: "not served yet" },
                    {
                      headers:
                        retryAfter === undefined
                          ? {}
                          : { "retry-after": retryAfter },
                      status: 503,
                    }
                  )
                )
              )
            : answer(request, {
                deploymentId: "remove-alpha",
                generation: alphaGeneration,
                status: "active",
              });
        });

        return { asked, http };
      };

      const deployer = createDeployer({
        instance: "https://instance.example",
        token: Redacted.make("test-only-token"),
      });

      const served = instanceAnswering(3, "5");

      expect(
        yield* withPassingTime(
          deployer
            .submit(removal)
            .pipe(Effect.provideService(HttpClient.HttpClient, served.http))
        )
      ).toMatchObject({ status: "active" });
      expect(served.asked.count).toBe(4);

      for (const delay of [undefined, "0", "1e1", "0x10"]) {
        const unavailable = instanceAnswering(1, delay);

        expect(
          String(
            yield* Effect.flip(
              deployer
                .submit(removal)
                .pipe(
                  Effect.provideService(HttpClient.HttpClient, unavailable.http)
                )
            )
          )
        ).toContain("HTTP 503");
        expect(unavailable.asked.count).toBe(1);
      }
    })
);

it.effect(
  "writes a Release's kept source into a new directory and refuses an existing one",
  () =>
    Effect.gen(function* sourceCommand() {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const out = `${directory}/hn-top`;
      const urls: string[] = [];
      const printed: string[] = [];
      const kept = "d".repeat(64);

      const http = HttpClient.make((request) => {
        urls.push(sentUrl(request));

        return answer(request, {
          buildId: "b1",
          deployedBy: "anna",
          digest: kept,
          entry: "releases/hn-top.ts",
          files: {
            "lib/parse.ts": "export const parse = 1;\n",
            "releases/hn-top.ts": 'import { parse } from "../lib/parse.ts";\n',
          },
          id: "hn-top",
          installed: false,
          releases: [
            { digest: kept, installed: false, revision: "v1", storedAt: 1 },
          ],
          revision: "v1",
          storedAt: 1,
        });
      });

      const execute = (args: readonly string[]) =>
        run(args).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            error: (...parts: readonly unknown[]) => {
              printed.push(parts.map(String).join(" "));
            },
            log: (...parts: readonly unknown[]) => {
              printed.push(parts.map(String).join(" "));
            },
          })
        );

      yield* execute(["source", "hn-top", "--digest", kept, "--out", out]);

      expect(urls).toEqual([
        `https://instance.example/base/scrapers/hn-top/source?digest=${kept}`,
      ]);
      expect(yield* fs.readFileString(`${out}/releases/hn-top.ts`)).toBe(
        'import { parse } from "../lib/parse.ts";\n'
      );
      expect(yield* fs.readFileString(`${out}/lib/parse.ts`)).toBe(
        "export const parse = 1;\n"
      );
      expect(printed.at(-1)).toBe(
        `Wrote 2 files of hn-top v1 to ${out}; check a change with \`scwrap check ${out}/releases/hn-top.ts\``
      );

      const again = yield* Effect.flip(
        execute(["source", "hn-top", "--out", out])
      );

      expect(again.message).toContain("already exists");
    }).pipe(
      Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      Effect.provideService(ConfigProvider.ConfigProvider, environment)
    )
);

it.effect(
  "installs files and commits without requiring the rollback flag",
  () =>
    Effect.gen(function* installationCommands() {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const file = `${directory}/sport.scwrap`;
      const pkg = { bundles: [], collections: ["football"], version: 1 };
      yield* fs.writeFileString(file, JSON.stringify(pkg));
      const posted: (typeof InstallationRequest.Type)[] = [];

      const http = HttpClient.make((request) =>
        Effect.gen(function* respond() {
          if (request.method === "GET") {
            return yield* answer(request, {
              generation: initialGeneration,
              releases: [],
            });
          }

          expect(request.url).toBe(
            "https://instance.example/base/installations"
          );

          if (!Predicate.isTagged(request.body, "Uint8Array")) {
            return yield* Effect.die("Missing installation body");
          }

          const installation = yield* Schema.decodeEffect(
            Schema.fromJsonString(InstallationRequest)
          )(new TextDecoder().decode(request.body.body)).pipe(Effect.orDie);

          posted.push(installation);

          return yield* answer(request, {
            deploymentId: installation.deploymentId,
            generation: alphaGeneration,
            status: "active",
          });
        })
      );

      const commit = "c".repeat(40);

      for (const args of [
        [file],
        [`sport@${commit}`],
        ["--rollback", "sport"],
      ]) {
        yield* run(["install", ...args]).pipe(
          Effect.provideService(HttpClient.HttpClient, http)
        );
      }

      const target = {
        expectedGeneration: initialGeneration,
        installation: "sport",
      };

      expect(posted).toMatchObject([
        { ...target, package: pkg },
        { ...target, commit },
        { ...target, rollbackInstallation: true },
      ]);
    }).pipe(
      Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      Effect.provideService(ConfigProvider.ConfigProvider, environment)
    )
);

it.effect(
  "runs a bare alias against an instance returning a partial record",
  () =>
    Effect.gen(function* alias() {
      const client = createDeployer({
        instance: "https://instance.example/base",
        token: Redacted.make("test"),
      });

      const record = { resultId: "old", status: "running" };

      const http = HttpClient.make((request) => {
        expect(sentUrl(request)).toBe(
          "https://instance.example/base/scrapers/catalog/run"
        );
        expect(request.method).toBe("POST");

        return answer(request, record, 202);
      });

      expect(
        yield* client
          .startRun("catalog", {})
          .pipe(Effect.provideService(HttpClient.HttpClient, http))
      ).toEqual({ ...record, record });
    })
);

const runRecord = (resultId: string, status: string) => ({
  count: 2,
  digest: "d".repeat(64),
  endedAt: status === "running" ? null : 2,
  error: status === "failed" ? "Blocked: no" : null,
  implementationDigest: "d".repeat(64),
  input: { limit: 2 },
  resultId,
  revision: "v1",
  scraper: "hn-top",
  startedAt: 1,
  status,
});

it.effect(
  "runs a Scraper with the given input, waits for its result, prints the record and the items, and fails on a failed Run",
  () =>
    Effect.gen(function* runCommand() {
      const requests: string[] = [];
      const out: string[] = [];
      const err: string[] = [];
      let reads = 0;

      const http = HttpClient.make((request) => {
        const body = Predicate.isTagged(request.body, "Uint8Array")
          ? new TextDecoder().decode(request.body.body)
          : "";

        requests.push(
          `${request.method} ${sentUrl(request)} ${body}`.trimEnd()
        );

        if (request.url.endsWith("/run")) {
          return answer(
            request,
            runRecord(body.includes("bad") ? "r2" : "r1", "running"),
            202
          );
        }

        if (request.url.endsWith("/items")) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response('{"title":"a"}\n{"title":"b"}\n')
            )
          );
        }

        reads += 1;

        return answer(
          request,
          request.url.endsWith("/r2")
            ? runRecord("r2", "failed")
            : runRecord("r1", reads < 3 ? "running" : "completed")
        );
      });

      const execute = (args: readonly string[]) =>
        run(args).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            error: (...parts: readonly unknown[]) => {
              err.push(parts.map(String).join(" "));
            },
          }),
          Effect.provide(
            Stdio.layerTest({
              stdout: () =>
                Sink.forEachArray((chunks: readonly (string | Uint8Array)[]) =>
                  Effect.sync(() => {
                    for (const chunk of chunks) {
                      out.push(
                        Predicate.isString(chunk)
                          ? chunk
                          : new TextDecoder().decode(chunk)
                      );
                    }
                  })
                ),
            })
          )
        );

      yield* withPassingTime(
        execute(["run", "hn-top", "--input", '{"limit":2}'])
      );

      expect(requests).toEqual([
        'POST https://instance.example/base/scrapers/hn-top/run {"limit":2}',
        "GET https://instance.example/base/results/r1",
        "GET https://instance.example/base/results/r1",
        "GET https://instance.example/base/results/r1",
        "GET https://instance.example/base/results/r1/items",
      ]);
      expect(out.join("")).toBe('{"title":"a"}\n{"title":"b"}\n');
      expect(JSON.parse(err.at(-1) ?? "")).toMatchObject({
        resultId: "r1",
        status: "completed",
      });

      const failed = yield* Effect.flip(
        execute(["run", "hn-top", "--input", '{"bad":true}'])
      );

      expect(failed.message).toBe("Run r2 failed; its record above says why");
      expect(out.join("")).toBe('{"title":"a"}\n{"title":"b"}\n'.repeat(2));
      expect(err.at(-1)).toContain("Blocked: no");
      expect(
        (yield* Effect.flip(execute(["run", "hn-top", "--input", "{"]))).message
      ).toBe("--input must be JSON");
    }).pipe(
      Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      Effect.provideService(ConfigProvider.ConfigProvider, environment)
    )
);
