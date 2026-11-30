import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Schema, Stream } from "effect";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { environmentFile } from "./instance-environment.ts";

const credentials = {
  CLOUDFLARE_ACCOUNT_ID: "account-from-env",
  CLOUDFLARE_API_TOKEN: "cloudflare-token-from-env",
  SCWRAP_INSTANCE_DEPLOYER_TOKEN: "deployer-token-from-env",
  SCWRAP_INSTANCE_DEPLOY_TOKEN: "deploy-token-from-env",
  SCWRAP_INSTANCE_RUN_TOKEN: "run-token-from-env",
  SCWRAP_INSTANCE_TRACES_TOKEN: "traces-token-from-env",
  SCWRAP_INSTANCE_URL: "https://scwrap.example.com",
  SCWRAP_INSTANCE_ZONE_ID: "zone-from-env",
};

const printEnvironment =
  "process.stdout.write(JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(SCWRAP_|CLOUDFLARE_|BROWSER_USE)/.test(key)))))";

const Printed = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.String)
);

const text = <E, R>(stream: Stream.Stream<Uint8Array, E, R>) =>
  stream.pipe(Stream.decodeText, Stream.mkString);

const withCredentials = Effect.fn("withCredentials")(function* withCredentials(
  environment: Readonly<Record<string, string>>,
  stage = "second-team"
) {
  const child = yield* (yield* ChildProcessSpawner.ChildProcessSpawner).spawn(
    ChildProcess.make(
      process.execPath,
      [
        // oxlint-disable-next-line scwrap-boundaries/test-data-in-fixtures -- the wrapper is the program under test, not test data
        new URL("with-credentials.ts", import.meta.url).pathname,
        "--instance",
        process.execPath,
        "-e",
        printEnvironment,
        "--",
        "--stage",
        stage,
      ],
      { env: { PATH: "/usr/bin:/bin", ...environment }, extendEnv: false }
    )
  );

  const [stdout, stderr, code] = yield* Effect.all(
    [text(child.stdout), text(child.stderr), child.exitCode],
    { concurrency: "unbounded" }
  );

  return { code, output: `${stdout}${stderr}`, stdout };
});

const openBao = Layer.mergeAll(NodeServices.layer, NodeHttpServer.layerTest);

describe("with-credentials --instance", () => {
  it.effect(
    "passes credentials supplied only as environment variables, without OpenBao or Amp",
    () =>
      Effect.gen(function* fromEnvironment() {
        const { code, stdout } = yield* withCredentials({
          ...credentials,
          BROWSER_USE_API_KEY: "browser-use-from-env",
        });

        expect(code).toBe(0);
        expect(yield* Schema.decodeEffect(Printed)(stdout)).toStrictEqual({
          ...credentials,
          BROWSER_USE_API_KEY: "browser-use-from-env",
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  );

  it.effect(
    "names every missing variable, prints no credential value and does not start the command",
    () =>
      Effect.gen(function* missing() {
        const partial = Object.fromEntries(
          Object.entries(credentials).filter(
            ([key]) =>
              key !== "SCWRAP_INSTANCE_RUN_TOKEN" &&
              key !== "CLOUDFLARE_API_TOKEN"
          )
        );

        const { code, output } = yield* withCredentials(partial);

        expect(code).not.toBe(0);
        expect(output).toContain(
          "CLOUDFLARE_API_TOKEN, SCWRAP_INSTANCE_RUN_TOKEN"
        );

        for (const value of Object.values(partial)) {
          expect(output).not.toContain(value);
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  );

  it.effect(
    "reads the stage's document from a configured OpenBao mount with an existing token, over stale environment values",
    () =>
      Effect.gen(function* fromOpenBao() {
        const requests: { path: string; token: string | undefined }[] = [];

        yield* HttpServer.serveEffect(
          Effect.gen(function* document() {
            const request = yield* HttpServerRequest.HttpServerRequest;

            requests.push({
              path: request.url,
              token: request.headers["x-vault-token"],
            });

            return request.url === "/v1/team-kv/data/instances/second-team"
              ? yield* HttpServerResponse.json({
                  data: {
                    data: {
                      ...credentials,
                      SCWRAP_INSTANCE_RUN_TOKEN: "run-token-from-openbao",
                    },
                  },
                })
              : HttpServerResponse.empty({ status: 404 });
          })
        );

        const { port } = new URL(
          yield* HttpServer.addressFormattedWith(Effect.succeed)
        );

        const { code, stdout } = yield* withCredentials({
          BROWSER_USE_API_KEY: "stale-browser-use-key",
          SCWRAP_CREDENTIAL_SOURCE: "openbao",
          SCWRAP_INSTANCE_RUN_TOKEN: "stale-run-token",
          SCWRAP_OPENBAO_ADDR: `http://127.0.0.1:${port}`,
          SCWRAP_OPENBAO_LOGIN: "token",
          SCWRAP_OPENBAO_MOUNT: "team-kv",
          SCWRAP_OPENBAO_TOKEN: "team-openbao-token",
        });

        expect(code).toBe(0);
        expect(yield* Schema.decodeEffect(Printed)(stdout)).toStrictEqual({
          ...credentials,
          SCWRAP_INSTANCE_RUN_TOKEN: "run-token-from-openbao",
        });
        expect(requests).toStrictEqual([
          {
            path: "/v1/team-kv/data/instances/second-team",
            token: "team-openbao-token",
          },
        ]);
      }).pipe(Effect.scoped, Effect.provide(openBao))
  );

  it.effect(
    "uses the stage's .env file instead of a configured OpenBao, under values set in the environment",
    () =>
      Effect.gen(function* fromFile() {
        const fs = yield* FileSystem.FileSystem;
        const stage = "with-credentials-file-test";
        const file = environmentFile(stage);

        yield* Effect.acquireRelease(
          fs.writeFileString(
            file,
            Object.entries(credentials)
              .map(([key, value]) => `${key}=${value}\n`)
              .join("")
          ),
          () => fs.remove(file).pipe(Effect.ignore)
        );

        const { code, stdout } = yield* withCredentials(
          {
            PERSONAL_OPENBAO_ADDR: "https://openbao.invalid",
            SCWRAP_INSTANCE_RUN_TOKEN: "run-token-set-in-environment",
          },
          stage
        );

        expect(code).toBe(0);
        expect(yield* Schema.decodeEffect(Printed)(stdout)).toStrictEqual({
          ...credentials,
          SCWRAP_INSTANCE_RUN_TOKEN: "run-token-set-in-environment",
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  );
});
