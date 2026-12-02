import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import {
  ConfigProvider,
  Console,
  Effect,
  FileSystem,
  Layer,
  Path,
  Predicate,
  Redacted,
  Schema,
} from "effect";
import { Command } from "effect/cli";
import { HttpClient, HttpClientResponse } from "effect/http";
import type { HttpClientRequest } from "effect/http";
import { build } from "esbuild";

import { command } from "../src/cli.js";
import { buildSharedModule, createDeployer } from "../src/client.js";
import { DeploymentCommand, sharedImportsOf } from "../src/protocol.js";
import hnTop from "./fixtures/hn-top.js";

const run = Command.runWith(command, { renderErrors: false, version: "0.1.0" });

const initialGeneration = "a".repeat(64);

const alphaGeneration = "b".repeat(64);

const betaGeneration = "c".repeat(64);

const uploadIn = (request: HttpClientRequest.HttpClientRequest) =>
  Predicate.isTagged(request.body, "Uint8Array")
    ? Schema.decodeEffect(Schema.fromJsonString(DeploymentCommand))(
        new TextDecoder().decode(request.body.body)
      ).pipe(Effect.orDie)
    : Effect.die("Expected JSON body");

const environment = ConfigProvider.fromUnknown({
  SCWRAP_INSTANCE_DEPLOYER_TOKEN: "test-only-token",
  SCWRAP_INSTANCE_URL: "https://instance.example/base/",
});

it.effect(
  "keeps accepted commands across ambiguous failures, pending activation, and later releases",
  () =>
    Effect.gen(function* retryPreparedBatch() {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const catalog = `${directory}/catalog.mjs`;
      const journal = `${directory}/journal`;
      const alpha = `${directory}/alpha.mjs`;
      const beta = `${directory}/beta.mjs`;

      yield* fs.writeFileString(
        alpha,
        "export default { definition: {}, stream: undefined, revision: 'alpha-v2' };"
      );
      yield* fs.writeFileString(
        beta,
        "export default { definition: {}, stream: undefined, revision: 'beta-v7' };"
      );
      yield* fs.writeFileString(
        catalog,
        `export const projectReleases = [
      { id: 'alpha', revision: 'alpha-v2', module: ${JSON.stringify(`file://${alpha}`)} },
      { id: 'beta', revision: 'beta-v7', module: ${JSON.stringify(`file://${beta}`)} }
    ];`
      );

      const submitted: (typeof DeploymentCommand.Type)[] = [];
      let reads = 0;
      let alphaAttempts = 0;
      let conflict = false;

      const http = HttpClient.make((request) =>
        Effect.gen(function* serveDeployment() {
          expect(request.headers.authorization).toBe("Bearer test-only-token");

          if (request.method === "GET") {
            expect(request.url).toBe(
              "https://instance.example/base/deployments?include=isolation,runs"
            );
            reads += 1;

            return HttpClientResponse.fromWeb(
              request,
              Response.json({ generation: initialGeneration, releases: [] })
            );
          }

          expect(request.url).toBe("https://instance.example/base/deployments");

          const upload = yield* uploadIn(request);

          submitted.push(upload);
          const index = upload.artifact.id === "alpha" ? 1 : 2;

          const saved = yield* fs
            .readFileString(`${journal}/${index}.json`)
            .pipe(Effect.orDie);

          expect(JSON.parse(saved)).toEqual(upload);

          if (conflict) {
            return HttpClientResponse.fromWeb(
              request,
              Response.json(
                { error: "Stale expectedGeneration" },
                { status: 409 }
              )
            );
          }

          if (upload.artifact.id === "alpha") {
            alphaAttempts += 1;

            if (alphaAttempts === 1) {
              return HttpClientResponse.fromWeb(
                request,
                Response.json({}, { status: 503 })
              );
            }

            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                deploymentId: upload.deploymentId,
                generation:
                  alphaAttempts === 2 ? initialGeneration : alphaGeneration,
                status: alphaAttempts === 2 ? "pending" : "active",
              })
            );
          }

          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              deploymentId: upload.deploymentId,
              generation: betaGeneration,
              status: "active",
            })
          );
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
            "alpha",
            "beta",
          ])
        )
      ).toBe(true);
      expect(submitted).toHaveLength(1);
      expect(submitted[0]?.expectedGeneration).toBe(initialGeneration);

      yield* fs.remove(catalog);
      yield* fs.remove(alpha);
      yield* fs.remove(beta);
      expect(
        yield* Effect.isFailure(execute(["retry", "--journal", journal]))
      ).toBe(true);
      expect(submitted).toHaveLength(2);
      expect(yield* fs.exists(`${journal}/2.json`)).toBe(false);

      yield* execute(["retry", "--journal", journal]);
      expect(submitted).toHaveLength(4);
      expect(submitted.slice(0, 3)).toEqual([
        submitted[0],
        submitted[0],
        submitted[0],
      ]);
      expect(submitted[3]).toMatchObject({
        artifact: {
          id: "beta",
        },
        expectedGeneration: alphaGeneration,
      });
      expect(submitted[3]?.deploymentId).not.toBe(submitted[0]?.deploymentId);

      yield* execute(["retry", "--journal", journal]);
      expect(submitted.slice(4)).toEqual([submitted[0], submitted[3]]);
      expect(reads).toBe(1);
      const files = yield* fs.readDirectory(journal);

      for (const file of files) {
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
      expect(submitted).toHaveLength(6);

      conflict = true;
      expect(
        (yield* Effect.flip(execute(["retry", "--journal", journal]))).message
      ).toBe(
        'Deployment returned HTTP 409: {"error":"Stale expectedGeneration"}'
      );
      expect(submitted).toHaveLength(7);
      expect(submitted[6]).toEqual(submitted[0]);
      expect(reads).toBe(1);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      Effect.provideService(ConfigProvider.ConfigProvider, environment)
    )
);

it.effect(
  "deploys only the catalog releases whose identity the instance does not run",
  () =>
    Effect.gen(function* deployChanged() {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const catalog = `${directory}/catalog.mjs`;
      const alphaModule = `${directory}/alpha.mjs`;
      const betaModule = `${directory}/beta.mjs`;
      const journals = `${directory}/state/scwrap/journals`;

      yield* fs.writeFileString(
        alphaModule,
        "export default { definition: {}, stream: undefined, revision: 'v1' };"
      );
      yield* fs.writeFileString(
        betaModule,
        "export default { definition: {}, stream: undefined, revision: 'v1' };"
      );
      yield* fs.writeFileString(
        catalog,
        `export default [
      { id: 'alpha', revision: 'v1', module: ${JSON.stringify(`file://${alphaModule}`)} },
      { id: 'beta', revision: 'v1', module: ${JSON.stringify(`file://${betaModule}`)} }
    ];`
      );

      let installed: readonly Schema.Json[] = [];
      const submitted: (typeof DeploymentCommand.Type)[] = [];

      const http = HttpClient.make((request) =>
        Effect.gen(function* serveDeployment() {
          if (request.method === "GET") {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                generation: initialGeneration,
                releases: installed,
              })
            );
          }

          const upload = yield* uploadIn(request);

          submitted.push(upload);

          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              deploymentId: upload.deploymentId,
              generation: initialGeneration,
              status: "active",
            })
          );
        })
      );

      const deploy = (...ids: readonly string[]) =>
        run(["deploy", "--changed", ...ids]).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({
              SCWRAP_CATALOG: catalog,
              SCWRAP_INSTANCE_DEPLOYER_TOKEN: "test-only-token",
              SCWRAP_INSTANCE_URL: "https://instance.example/base/",
              XDG_STATE_HOME: `${directory}/state`,
            })
          )
        );

      yield* deploy();
      expect(submitted.map(({ artifact }) => artifact.id)).toEqual([
        "alpha",
        "beta",
      ]);

      const [firstJournal] = yield* fs.readDirectory(journals);

      expect(
        (yield* fs.readDirectory(`${journals}/${firstJournal}`)).toSorted()
      ).toEqual(["1.json", "2.json", "plan.json"]);

      const [alpha, beta] = submitted.map(({ artifact }) => artifact);

      const alphaIdentity = {
        digest: alpha?.digest ?? "",
        id: "alpha",
        revision: "v1",
      };

      const betaIdentity = {
        digest: beta?.digest ?? "",
        id: "beta",
        revision: "v1",
      };

      installed = [alphaIdentity, { ...betaIdentity, digest: "d".repeat(64) }];

      yield* deploy();
      expect(submitted.slice(2).map(({ artifact }) => artifact.id)).toEqual([
        "beta",
      ]);
      expect(yield* fs.readDirectory(journals)).toHaveLength(2);

      installed = [alphaIdentity, betaIdentity];

      yield* deploy("beta");
      expect(submitted).toHaveLength(3);
      expect(yield* fs.readDirectory(journals)).toHaveLength(2);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      Effect.provideService(ConfigProvider.ConfigProvider, environment)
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
          expect(request.url).toBe(
            "https://override.example/deployments?include=isolation,runs"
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
  "checks and deploys one file, refusing undeclared errors and imports beyond effect and the SDKs",
  () =>
    Effect.gen(function* oneFile() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();

      const fixture = yield* path.fromFileUrl(
        new URL("fixtures/hn-top.ts", import.meta.url)
      );

      const root = path.resolve(path.dirname(fixture), "..", "..");

      const { version } = yield* fs
        .readFileString(path.join(root, "package.json"))
        .pipe(
          Effect.flatMap(
            Schema.decodeEffect(
              Schema.fromJsonString(Schema.Struct({ version: Schema.String }))
            )
          )
        );

      const toolchain = path.join(
        directory,
        "cache",
        "scwrap",
        "toolchain",
        version
      );

      yield* fs.makeDirectory(path.join(toolchain, "node_modules", "@scwrap"), {
        recursive: true,
      });
      yield* fs.writeFileString(
        path.join(toolchain, "package.json"),
        '{"type":"module"}'
      );

      for (const [name, target] of [
        ["@scwrap/deploy", root],
        [
          "@scwrap/domain",
          path.join(root, "node_modules", "@scwrap", "domain"),
        ],
        ["effect", path.join(root, "node_modules", "effect")],
        ["typescript", path.join(root, "node_modules", "typescript")],
        [".bin", path.join(root, "node_modules", ".bin")],
      ] as const) {
        yield* fs.symlink(target, path.join(toolchain, "node_modules", name));
      }

      const source = yield* fs.readFileString(fixture);
      const undeclared = path.join(directory, "undeclared.ts");
      const foreign = path.join(directory, "foreign.ts");

      yield* fs.writeFileString(
        undeclared,
        source.replace("[Blocked, RateLimited, ", "[")
      );
      yield* fs.writeFileString(
        foreign,
        `import jpeg from "jpeg-js";\nexport const decoders = [jpeg];\n${source}`
      );

      const submitted: (typeof DeploymentCommand.Type)[] = [];

      const http = HttpClient.make((request) =>
        Effect.gen(function* serveDeployment() {
          if (request.method === "GET") {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ generation: initialGeneration, releases: [] })
            );
          }

          const upload = yield* uploadIn(request);

          submitted.push(upload);

          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              deploymentId: upload.deploymentId,
              generation: alphaGeneration,
              status: "active",
            })
          );
        })
      );

      const execute = (args: readonly string[]) =>
        run(args).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({
              SCWRAP_INSTANCE_DEPLOYER_TOKEN: "test-only-token",
              SCWRAP_INSTANCE_URL: "https://instance.example/base/",
              XDG_CACHE_HOME: path.join(directory, "cache"),
              XDG_STATE_HOME: path.join(directory, "state"),
            })
          )
        );

      yield* execute(["check", fixture]);

      expect(
        (yield* Effect.flip(execute(["check", undeclared]))).message
      ).toMatch(
        /does not typecheck[\s\S]*undeclared\.ts\(\d+,\d+\): error[\s\S]*Missing errors Blocked/u
      );
      expect((yield* Effect.flip(execute(["check", foreign]))).message).toMatch(
        /^\S+foreign\.ts imports jpeg-js\. A one-file Scraper imports only effect and the @scwrap SDKs/u
      );
      expect(submitted).toHaveLength(0);

      yield* execute(["deploy", fixture]);

      expect(submitted).toHaveLength(1);
      expect(submitted[0]?.artifact.id).toBe(hnTop.id);
      expect(submitted[0]?.artifact.revision).toBe(hnTop.revision);
      expect(sharedImportsOf(submitted[0]?.artifact.code ?? "")).toContain(
        "Scraper"
      );
      expect(yield* fs.readDirectory(toolchain)).toEqual([
        "node_modules",
        "package.json",
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))
    ),
  60_000
);
