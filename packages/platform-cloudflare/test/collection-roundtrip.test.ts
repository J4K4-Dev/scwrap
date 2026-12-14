import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { createClient } from "@scwrap/client";
import { Collection, Folder } from "@scwrap/deploy";
import { buildSharedModule, createDeployer } from "@scwrap/deploy/client";
import { BundlePackage, digest } from "@scwrap/deploy/protocol";
import { Effect, FileSystem, Redacted, Ref, Schema, Stream } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { serveDeploymentRequest } from "../src/deployment-http.js";
import { serveRuntimeRequest } from "../src/runtime.js";
import { harness, platform } from "./deployment-harness.js";
import club from "./fixtures/club.js";
import { ownersIn, promising, resultsIn } from "./results.js";

const plan = Folder.make("plan", [club]);

const football = Collection.make("football", [plan]);

const build = Effect.fnUntraced(function* build(
  directory: string,
  folder: string
) {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  yield* fs.writeFileString(
    `${directory}/index.ts`,
    `
    import { Collection, Folder } from "@scwrap/deploy";
    import club from "../test/fixtures/club.ts";
    export const football = Collection.make("football", [Folder.make("${folder}", [club])]);`
  );

  const handle = yield* spawner.spawn(
    ChildProcess.make(
      "node",
      ["../../deploy/bin/scwrap.mjs", "build", "--out", "sport.scwrap"],
      { cwd: directory }
    )
  );

  const output = yield* handle.all.pipe(Stream.decodeText, Stream.mkString);
  expect(yield* handle.exitCode, output).toBe(0);

  return yield* Schema.decodeEffect(Schema.fromJsonString(BundlePackage))(
    yield* fs.readFileString(`${directory}/sport.scwrap`)
  );
});

it.effect(
  "runs the CLI-built module through the selected client after a move and complete rollback",
  () =>
    Effect.gen(function* roundtrip() {
      const fs = yield* FileSystem.FileSystem;

      const directory = yield* fs.makeTempDirectoryScoped({
        directory: `${import.meta.dirname}/..`,
      });

      const first = yield* build(directory, "plan");
      const second = yield* build(directory, "league");
      const { service, artifacts } = yield* harness();

      const config = {
        instance: "https://instance.test",
        token: Redacted.make("example"),
      };

      const tokens = [
        {
          admin: true,
          name: "admin/default",
          sha256: yield* digest("example"),
          user: "admin",
        },
      ];

      const deployer = createDeployer(config);
      const sdk = yield* buildSharedModule();
      yield* service.deploy(
        JSON.stringify({
          deploymentId: "with-sdk",
          expectedGeneration: (yield* service.catalog()).generation,
          platform: {
            ...platform,
            modules: [...platform.modules.slice(0, 1), sdk],
          },
        })
      );
      yield* fs.writeFileString(`${directory}/scwrap-sdk.mjs`, sdk.content);

      const load = Effect.fnUntraced(function* load(code: string) {
        const file = `${directory}/${yield* digest(code)}.mjs`;
        yield* fs.writeFileString(
          file,
          code.replaceAll('"scwrap-sdk.mjs"', '"./scwrap-sdk.mjs"')
        );

        return yield* Effect.promise<
          Pick<typeof club, "definition" | "stream" | "revision">
        >(
          // oxlint-disable-next-line typescript/promise-function-async -- import() loads the emitted module.
          () => import(file)
        );
      });

      const run = yield* promising();

      const transport = HttpClient.make((request) =>
        HttpClientRequest.toWeb(request).pipe(
          Effect.flatMap((web) =>
            // oxlint-disable-next-line typescript/promise-function-async -- The sandbox binding returns a Promise.
            serveDeploymentRequest(service, web, tokens, (code) =>
              run(
                load(code).pipe(
                  Effect.map(({ definition, revision }) => ({
                    id: definition.requests.keys().next().value ?? null,
                    maxRunDuration: null,
                    revision,
                  }))
                )
              )
            )
          ),
          Effect.map((response) =>
            HttpClientResponse.fromWeb(request, response)
          ),
          Effect.orDie
        )
      );

      const install = Effect.fnUntraced(
        function* install(
          deploymentId: string,
          pkg?: typeof BundlePackage.Type
        ) {
          const { generation } = yield* deployer.readDeployments();

          const command = {
            deploymentId,
            expectedGeneration: generation,
            installation: "sport",
          };

          const status = yield* deployer.install(
            pkg === undefined
              ? { ...command, rollbackInstallation: true }
              : { ...command, package: pkg }
          );

          expect(status.status).toBe("active");

          return yield* deployer.readDeployments();
        },
        Effect.provideService(HttpClient.HttpClient, transport)
      );

      expect(
        (yield* install("first", first)).releases.map(({ id }) => id)
      ).toEqual(["football/plan/club"]);
      expect(
        (yield* install("move", second)).releases.map(({ id }) => id)
      ).toEqual(["football/league/club"]);
      const restored = yield* install("restore");
      const [identity] = restored.releases;

      if (identity === undefined) {
        return yield* Effect.die("Missing restored release");
      }

      expect(identity.id).toBe("football/plan/club");

      const code = yield* Schema.decodeUnknownEffect(Schema.String)(
        artifacts.get(`releases/${identity.digest}.mjs`)
      );

      expect(code).toEqual(first.bundles[0]?.artifact.code);

      const installed = {
        [identity.id]: { identity, release: yield* load(code) },
      };

      const results = resultsIn(yield* Ref.make(new Map<string, string>()));

      const { owners, sandbox } = yield* ownersIn(results, installed, {
        immediate: true,
      });

      const client = yield* createClient(config, {
        schedule: [football, plan],
      });

      const runtime = HttpClient.make((request) =>
        HttpClientRequest.toWeb(request).pipe(
          Effect.flatMap((web) =>
            serveRuntimeRequest(installed, restored.generation, web, {
              RESULTS: results,
              owners,
              runTokens: tokens,
              sandbox,
            })
          ),
          Effect.provide(NodeCrypto.layer),
          Effect.map((response) =>
            HttpClientResponse.fromWeb(request, response)
          ),
          Effect.orDie
        )
      );

      const rows = yield* client.schedule.club
        .stream({ season: 2026 })
        .pipe(
          Stream.runCollect,
          Effect.provideService(HttpClient.HttpClient, runtime)
        );

      expect(rows).toEqual([{ title: "Season 2026" }]);

      return yield* Effect.void;
    }).pipe(Effect.provide(NodeServices.layer)),
  30_000
);
