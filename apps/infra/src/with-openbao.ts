import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Config, Effect, Layer, Record, Redacted, Schema } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { CommandExited } from "./command-exited.ts";

class OpenBaoFailed extends Schema.TaggedError<OpenBaoFailed>()(
  "OpenBaoFailed",
  { cause: Schema.Defect(), step: Schema.String }
) {
  override get message() {
    return this.step;
  }
}

const failed = (step: string) => (cause: unknown) =>
  new OpenBaoFailed({ cause, step });

NodeRuntime.runMain(
  Effect.gen(function* withOpenBao() {
    const [mode, command, ...args] = process.argv.slice(2);
    const database = mode === "--database";
    const instance = mode === "--instance";

    if (!(database || instance) || command === undefined || command === "") {
      return yield* new OpenBaoFailed({
        cause: new Error(
          "Usage: with-openbao.ts (--database | --instance) <command> [args...]"
        ),
        step: "arguments",
      });
    }

    const stageIndex = args.findLastIndex(
      (arg) => arg === "--stage" || arg.startsWith("--stage=")
    );

    const stage =
      args[stageIndex]?.startsWith("--stage=") === true
        ? args[stageIndex].slice("--stage=".length)
        : args[stageIndex + 1];

    if (
      instance &&
      (stageIndex === -1 || stage === undefined || !/^[a-z0-9-]+$/u.test(stage))
    ) {
      return yield* new OpenBaoFailed({
        cause: new Error(
          "Instance commands need --stage <stage>; it selects the OpenBao document scwrap/instances/<stage>"
        ),
        step: "arguments",
      });
    }

    const connection = yield* Config.schema(
      Schema.String.check(Schema.isPattern(/^https:\/\/[^\s]+$/u)),
      "PERSONAL_OPENBAO_ADDR"
    );

    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const jwt = yield* spawner
      .string(
        ChildProcess.make("amp", [
          "orb",
          "id-token",
          "--audience",
          "urn:openbao:amp:personal:manager",
          "--subject-scope",
          "user",
          "--ttl-seconds",
          "60",
        ])
      )
      .pipe(Effect.mapError(failed("Amp project workload token")));

    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.filterStatusOk
    );

    const address = connection.replace(/\/$/u, "");

    const login = yield* Effect.acquireRelease(
      client
        .execute(
          HttpClientRequest.post(`${address}/v1/auth/amp/login`).pipe(
            HttpClientRequest.bodyJsonUnsafe({
              jwt: jwt.trim(),
              role: "personal-manager",
            })
          )
        )
        .pipe(
          Effect.flatMap(
            HttpClientResponse.schemaBodyJson(
              Schema.Struct({
                auth: Schema.Struct({
                  client_token: Schema.RedactedFromValue(Schema.NonEmptyString),
                }),
              })
            )
          ),
          Effect.timeout("30 seconds"),
          Effect.mapError(failed("OpenBao Amp workload login"))
        ),
      (session) =>
        client
          .post(`${address}/v1/auth/token/revoke-self`, {
            headers: {
              "X-Vault-Token": Redacted.value(session.auth.client_token),
            },
          })
          .pipe(Effect.timeout("5 seconds"), Effect.ignore)
    );

    const read = <A extends Readonly<Record<string, string>>>(
      path: string,
      fields: Schema.Codec<A, unknown>
    ) =>
      client
        .get(`${address}/v1/${path}`, {
          headers: {
            "X-Vault-Token": Redacted.value(login.auth.client_token),
          },
        })
        .pipe(
          Effect.flatMap(
            HttpClientResponse.schemaBodyJson(
              Schema.Struct({
                data: Schema.Struct({ data: fields }),
              })
            )
          ),
          Effect.map(({ data }) => data.data),
          Effect.timeout("30 seconds"),
          Effect.mapError((cause) =>
            HttpClientError.isHttpClientError(cause) &&
            cause.response?.status === 404
              ? new OpenBaoFailed({
                  cause,
                  step: `OpenBao has no document at ${path}`,
                })
              : failed(`OpenBao read of ${path}`)(cause)
          )
        );

    const document = instance
      ? yield* read(
          `scwrap/data/instances/${stage}`,
          Schema.StructWithRest(
            Schema.Struct({
              CLOUDFLARE_ACCOUNT_ID: Schema.NonEmptyString,
              CLOUDFLARE_API_TOKEN: Schema.NonEmptyString,
              SCWRAP_INSTANCE_BROWSER_RUN_TOKEN: Schema.NonEmptyString,
              SCWRAP_INSTANCE_DEPLOYER_TOKEN: Schema.NonEmptyString,
              SCWRAP_INSTANCE_DEPLOY_TOKEN: Schema.NonEmptyString,
              SCWRAP_INSTANCE_RUNNER_TOKEN: Schema.NonEmptyString,
              SCWRAP_INSTANCE_RUN_TOKEN: Schema.NonEmptyString,
              SCWRAP_INSTANCE_TRACES_TOKEN: Schema.NonEmptyString,
              SCWRAP_INSTANCE_URL: Schema.NonEmptyString,
              SCWRAP_INSTANCE_ZONE_ID: Schema.NonEmptyString,
            }),
            [Schema.Record(Schema.String, Schema.String)]
          )
        )
      : yield* read(
          "scwrap/data/dev/deployment",
          Schema.Struct({ CLOUDFLARE_ACCOUNT_ID: Schema.NonEmptyString })
        );

    const databaseSecrets = database
      ? {
          ...(yield* read(
            "scwrap/data/dev/database",
            Schema.Struct({
              CLOUDFLARE_API_TOKEN: Schema.NonEmptyString,
              SCWRAP_DATABASE_PASSWORD: Schema.NonEmptyString,
            })
          )),
          RAILWAY_API_TOKEN: (yield* read(
            "personal/data/railway",
            Schema.Struct({ RAILWAY_API_TOKEN: Schema.NonEmptyString })
          )).RAILWAY_API_TOKEN,
          ...(yield* read(
            "personal/data/planetscale",
            Schema.Struct({
              PLANETSCALE_API_TOKEN: Schema.NonEmptyString,
              PLANETSCALE_API_TOKEN_ID: Schema.NonEmptyString,
              PLANETSCALE_ORGANIZATION: Schema.NonEmptyString,
            })
          )),
        }
      : {};

    const inherited: Readonly<Record<string, string | undefined>> = {
      ...(instance
        ? Object.fromEntries(
            Object.entries(process.env).filter(
              ([key]) =>
                !key.startsWith("SCWRAP_INSTANCE_") &&
                key !== "BROWSER_USE_API_KEY"
            )
          )
        : process.env),
      ...document,
      ...databaseSecrets,
    };

    const env = Record.remove(
      Record.remove(
        Record.remove(inherited, "PERSONAL_OPENBAO_ROLE_ID"),
        "PERSONAL_OPENBAO_SECRET_ID"
      ),
      "SCWRAP_OPENBAO_MIGRATION_TOKEN"
    );

    const child = yield* spawner
      .spawn(
        ChildProcess.make(command, args, {
          env,
          extendEnv: false,
          stderr: "inherit",
          stdin: "inherit",
          stdout: "inherit",
        })
      )
      .pipe(Effect.mapError(failed("start command")));

    const code = yield* child.exitCode.pipe(
      Effect.mapError(failed("command exit status"))
    );

    if (code !== 0) {
      return yield* new CommandExited({ code });
    }

    return yield* Effect.void;
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer))
  )
);
