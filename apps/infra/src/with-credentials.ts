import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Config, Effect, Layer, Option, Redacted, Schema } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { CommandExited } from "./command-exited.ts";
import {
  cloudflareIds,
  environmentFile,
  environmentFileValues,
  stageOf,
} from "./instance-environment.ts";

class CredentialsFailed extends Schema.TaggedError<CredentialsFailed>()(
  "CredentialsFailed",
  { cause: Schema.Defect(), step: Schema.String }
) {
  override get message() {
    return this.step;
  }
}

const failed = (step: string) => (cause: unknown) =>
  new CredentialsFailed({ cause, step });

const InstanceFields = Schema.Struct({
  CLOUDFLARE_API_TOKEN: Schema.NonEmptyString,
  SCWRAP_INSTANCE_DEPLOYER_TOKEN: Schema.NonEmptyString,
  SCWRAP_INSTANCE_DEPLOY_TOKEN: Schema.NonEmptyString,
  SCWRAP_INSTANCE_RUN_TOKEN: Schema.NonEmptyString,
  SCWRAP_INSTANCE_URL: Schema.NonEmptyString,
});

const InstanceDocument = Schema.StructWithRest(InstanceFields, [
  Schema.Record(Schema.String, Schema.String),
]);

const openBaoSettings = new Set([
  "SCWRAP_CREDENTIAL_SOURCE",
  "SCWRAP_OPENBAO_ADDR",
  "SCWRAP_OPENBAO_AUDIENCE",
  "SCWRAP_OPENBAO_LOGIN",
  "SCWRAP_OPENBAO_MOUNT",
  "SCWRAP_OPENBAO_ROLE",
  "SCWRAP_OPENBAO_TOKEN",
  "PERSONAL_OPENBAO_ROLE_ID",
  "PERSONAL_OPENBAO_SECRET_ID",
  "SCWRAP_OPENBAO_MIGRATION_TOKEN",
]);

const openBao = Effect.fn("Credentials.openBao")(function* openBao() {
  const address = (yield* Config.schema(
    Schema.String.check(
      Schema.isPattern(
        /^(?:https:\/\/\S+|http:\/\/(?:127\.0\.0\.1|localhost)[:/]\S*)$/u
      )
    ),
    "SCWRAP_OPENBAO_ADDR"
  ).pipe(
    Config.orElse(() =>
      Config.schema(
        Schema.String.check(Schema.isPattern(/^https:\/\/\S+$/u)),
        "PERSONAL_OPENBAO_ADDR"
      )
    )
  )).replace(/\/$/u, "");

  const login = yield* Config.Literals(
    ["amp", "token"],
    "SCWRAP_OPENBAO_LOGIN"
  ).pipe(Config.withDefault("amp" as const));

  const mount = yield* Config.schema(
    Schema.String.check(Schema.isPattern(/^[\w-]+(?:\/[\w-]+)*$/u)),
    "SCWRAP_OPENBAO_MOUNT"
  ).pipe(Config.withDefault("scwrap"));

  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);

  const token =
    login === "token"
      ? yield* Config.Redacted("SCWRAP_OPENBAO_TOKEN")
      : yield* Effect.gen(function* ampLogin() {
          const role = yield* Config.String("SCWRAP_OPENBAO_ROLE").pipe(
            Config.withDefault("personal-manager")
          );

          const audience = yield* Config.String("SCWRAP_OPENBAO_AUDIENCE").pipe(
            Config.withDefault("urn:openbao:amp:personal:manager")
          );

          const jwt = yield* (yield* ChildProcessSpawner.ChildProcessSpawner)
            .string(
              ChildProcess.make("amp", [
                "orb",
                "id-token",
                "--audience",
                audience,
                "--subject-scope",
                "user",
                "--ttl-seconds",
                "60",
              ])
            )
            .pipe(Effect.mapError(failed("Amp workload token")));

          const session = yield* Effect.acquireRelease(
            client
              .execute(
                HttpClientRequest.post(`${address}/v1/auth/amp/login`).pipe(
                  HttpClientRequest.bodyJsonUnsafe({ jwt: jwt.trim(), role })
                )
              )
              .pipe(
                Effect.flatMap(
                  HttpClientResponse.schemaBodyJson(
                    Schema.Struct({
                      auth: Schema.Struct({
                        client_token: Schema.RedactedFromValue(
                          Schema.NonEmptyString
                        ),
                      }),
                    })
                  )
                ),
                Effect.timeout("30 seconds"),
                Effect.mapError(failed("OpenBao Amp workload login"))
              ),
            ({ auth }) =>
              client
                .post(`${address}/v1/auth/token/revoke-self`, {
                  headers: {
                    "X-Vault-Token": Redacted.value(auth.client_token),
                  },
                })
                .pipe(Effect.timeout("5 seconds"), Effect.ignore)
          );

          return session.auth.client_token;
        });

  const read = <A extends Readonly<Record<string, string>>>(
    path: string,
    fields: Schema.Codec<A, unknown>
  ) =>
    client
      .get(`${address}/v1/${path}`, {
        headers: { "X-Vault-Token": Redacted.value(token) },
      })
      .pipe(
        Effect.flatMap(
          HttpClientResponse.schemaBodyJson(
            Schema.Struct({ data: Schema.Struct({ data: fields }) })
          )
        ),
        Effect.map(({ data }) => data.data),
        Effect.timeout("30 seconds"),
        Effect.mapError((cause) =>
          HttpClientError.isHttpClientError(cause) &&
          cause.response?.status === 404
            ? new CredentialsFailed({
                cause,
                step: `OpenBao has no document at ${path}`,
              })
            : failed(`OpenBao read of ${path}`)(cause)
        )
      );

  return { mount, read };
});

const missingFields = (
  environment: Readonly<Record<string, string | undefined>>
) =>
  Object.keys(InstanceFields.fields).filter(
    (field) => (environment[field] ?? "") === ""
  );

NodeRuntime.runMain(
  Effect.gen(function* withCredentials() {
    const [mode, command, ...args] = process.argv.slice(2);
    const database = mode === "--database";
    const instance = mode === "--instance";

    if (!(database || instance) || command === undefined || command === "") {
      return yield* new CredentialsFailed({
        cause: new Error(
          "Usage: with-credentials.ts (--database | --instance) <command> [args...]"
        ),
        step: "arguments",
      });
    }

    const stage = stageOf(args);

    if (instance && Option.isNone(stage)) {
      return yield* new CredentialsFailed({
        cause: new Error("Instance commands need --stage <stage>"),
        step: "Instance commands need --stage <stage>",
      });
    }

    const fromFile =
      instance && Option.isSome(stage)
        ? yield* environmentFileValues(environmentFile(stage.value)).pipe(
            Effect.mapError(failed("read the stage's .env file"))
          )
        : {};

    const configured = Option.isSome(
      yield* Config.option(
        Config.NonEmptyString("SCWRAP_OPENBAO_ADDR").pipe(
          Config.orElse(() => Config.NonEmptyString("PERSONAL_OPENBAO_ADDR"))
        )
      )
    );

    const source = yield* Config.Literals(
      ["env", "openbao"],
      "SCWRAP_CREDENTIAL_SOURCE"
    ).pipe(
      Config.withDefault(
        database || (configured && Object.keys(fromFile).length === 0)
          ? "openbao"
          : "env"
      )
    );

    if (database && source === "env") {
      return yield* new CredentialsFailed({
        cause: new Error(
          "The database Stack reads its credentials from OpenBao only"
        ),
        step: "The database Stack reads its credentials from OpenBao only",
      });
    }

    const loaded: Readonly<Record<string, string>> =
      source === "env"
        ? {}
        : yield* Effect.gen(function* fromOpenBao() {
            const { mount, read } = yield* openBao();

            if (instance) {
              return yield* read(
                `${mount}/data/${Option.getOrThrow(stage)}/instance`,
                InstanceDocument
              );
            }

            return {
              ...(yield* read(
                `${mount}/data/development/deployment`,
                Schema.Struct({ CLOUDFLARE_ACCOUNT_ID: Schema.NonEmptyString })
              )),
              ...(yield* read(
                `${mount}/data/development/database`,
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
            };
          });

    const inherited = Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined &&
        entry[1] !== "" &&
        !openBaoSettings.has(entry[0]) &&
        !(
          instance &&
          source === "openbao" &&
          ((entry[0].startsWith("SCWRAP_INSTANCE_") &&
            entry[0] !== "SCWRAP_INSTANCE_SHARED_ACCOUNT") ||
            entry[0] === "BROWSER_USE_API_KEY")
        )
    );

    const supplied = { ...Object.fromEntries(inherited), ...loaded };
    const merged = source === "env" ? { ...fromFile, ...supplied } : supplied;

    const missing = instance ? missingFields(merged) : [];

    if (missing.length > 0) {
      return yield* new CredentialsFailed({
        cause: new Error(`Missing ${missing.join(", ")}`),
        step: `Instance credentials are missing ${missing.join(", ")}. Run pnpm infra:instance:setup --stage ${Option.getOrElse(stage, () => "<stage>")} to create them.`,
      });
    }

    const env = instance
      ? { ...merged, ...(yield* cloudflareIds(merged)) }
      : merged;

    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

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
