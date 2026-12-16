import type { PlatformRelease } from "@scwrap/deploy/protocol";
import { Effect, Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import { DeploymentError } from "./deployment-service.js";
import type { DeploymentCloud } from "./deployment-service.js";

export interface DeploymentTarget {
  readonly accountId: string;
  readonly workerName: string;
  readonly token: Redacted.Redacted;
}

const Version = Schema.Struct({
  annotations: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  id: Schema.String,
});

const VersionList = Schema.Struct({
  result: Schema.Struct({ items: Schema.Array(Version) }),
});

const VersionResult = Schema.Struct({ result: Version });

const ScriptList = Schema.Struct({
  result: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      migration_tag: Schema.optionalKey(Schema.NullOr(Schema.String)),
    })
  ),
});

const bootstrapTag = "v1";

const Deployments = Schema.Struct({
  result: Schema.Struct({
    deployments: Schema.Array(
      Schema.Struct({
        versions: Schema.Array(
          Schema.Struct({
            percentage: Schema.Finite,
            version_id: Schema.String,
          })
        ),
      })
    ),
  }),
});

const drainSeconds = 15 * 60;

const drained = { max_delay: drainSeconds, mode: "deferred" };

const SecretList = Schema.Struct({
  result: Schema.Array(
    Schema.Struct({ name: Schema.String, type: Schema.String })
  ),
});

interface SecretChange {
  readonly bindings: readonly Schema.Json[];
  readonly inherited: readonly string[];
  readonly name: string;
  readonly value: string | null;
}

const failure = (message: string, status = 503) =>
  new DeploymentError({ message, status });

const bindingsOf = (platform: typeof PlatformRelease.Type) =>
  Schema.decodeUnknownEffect(Schema.Array(Schema.Json))(
    platform.metadata.bindings ?? []
  ).pipe(Effect.mapError(() => failure("Invalid Worker bindings", 400)));

const workerMultipart = (
  platform: typeof PlatformRelease.Type,
  modules: readonly { readonly name: string; readonly content: string }[],
  tag: string,
  bootstrapBindings?: readonly Schema.Json[],
  migration?: Schema.Json,
  secret?: SecretChange
) => {
  const form = new FormData();

  const metadata = {
    ...platform.metadata,
    annotations: { "workers/tag": tag },
    main_module: "main.mjs",
  };

  if (secret !== undefined) {
    Reflect.deleteProperty(metadata, "migrations");
    Reflect.deleteProperty(metadata, "keep_bindings");

    Object.assign(metadata, {
      bindings: [
        ...secret.bindings,
        ...secret.inherited.map((name) => ({ name, type: "inherit" })),
        ...(secret.value === null
          ? []
          : [{ name: secret.name, text: secret.value, type: "secret_text" }]),
      ],
    });
  } else if (bootstrapBindings === undefined) {
    Reflect.deleteProperty(metadata, "migrations");
    Object.assign(metadata, { keep_bindings: ["secret_text"] });

    if (migration !== undefined) {
      Object.assign(metadata, {
        code_update_strategy: drained,
        migrations: migration,
      });
    }
  } else {
    Object.assign(metadata, { bindings: bootstrapBindings });
  }

  form.append(
    "metadata",
    new Blob([JSON.stringify(metadata)], { type: "application/json" })
  );

  for (const module of modules) {
    form.append(
      module.name,
      new Blob([module.content], { type: "application/javascript+module" }),
      module.name
    );
  }

  return form;
};

export const deploymentCloud = Effect.fn("deploymentCloud")(
  function* deploymentCloud(target: DeploymentTarget) {
    const http = yield* HttpClient.HttpClient;
    const base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(target.accountId)}/workers/scripts/${encodeURIComponent(target.workerName)}`;

    const request = (input: HttpClientRequest.HttpClientRequest) =>
      http
        .execute(input.pipe(HttpClientRequest.bearerToken(target.token)))
        .pipe(
          Effect.mapError(() => failure("Cloudflare request outcome unknown")),
          Effect.flatMap((response) =>
            response.status >= 200 && response.status < 300
              ? Effect.succeed(response)
              : Effect.fail(
                  failure(
                    `Cloudflare returned ${response.status}`,
                    response.status >= 400 && response.status < 500
                      ? response.status
                      : 503
                  )
                )
          )
        );

    const json = <S extends Schema.Top & { readonly DecodingServices: never }>(
      request_: HttpClientRequest.HttpClientRequest,
      schema: S
    ) =>
      request(request_).pipe(
        Effect.flatMap((response) =>
          response.json.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(schema)),
            Effect.mapError(() =>
              failure("Cloudflare response could not be confirmed")
            )
          )
        )
      );

    const cloud: DeploymentCloud = {
      activate: (versionId, codeUpdate) =>
        request(
          HttpClientRequest.post(`${base}/deployments`).pipe(
            HttpClientRequest.bodyJsonUnsafe({
              code_update_strategy:
                codeUpdate === "immediate" ? { mode: "immediate" } : drained,
              strategy: "percentage",
              versions: [{ percentage: 100, version_id: versionId }],
            })
          )
        ).pipe(Effect.asVoid),
      current: json(
        HttpClientRequest.get(`${base}/deployments`),
        Deployments
      ).pipe(
        Effect.flatMap(({ result }) => {
          const versions = result.deployments[0]?.versions ?? [];

          if (versions.length === 0) {
            return Effect.succeed(null);
          }

          if (versions.length !== 1 || versions[0]?.percentage !== 100) {
            return Effect.fail(
              failure("Split deployments are not managed by this service", 409)
            );
          }

          return Effect.succeed(versions[0].version_id);
        })
      ),
      find: (tag) =>
        json(
          HttpClientRequest.get(`${base}/versions?per_page=100`),
          VersionList
        ).pipe(
          Effect.map(
            ({ result }) =>
              result.items.find(
                (version) => version.annotations?.["workers/tag"] === tag
              )?.id ?? null
          )
        ),
      migrate: (platform, modules, tag, migration) =>
        json(
          HttpClientRequest.get(
            `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(target.accountId)}/workers/scripts`
          ),
          ScriptList
        ).pipe(
          Effect.map(
            ({ result }) =>
              result.find((script) => script.id === target.workerName)
                ?.migration_tag ?? null
          ),
          Effect.map((applied) => {
            if (migration.old_tag !== bootstrapTag || applied !== null) {
              return migration;
            }

            const { old_tag: _untagged, ...fromUntagged } = migration;

            return fromUntagged;
          }),
          Effect.flatMap((precondition) =>
            request(
              HttpClientRequest.put(base).pipe(
                HttpClientRequest.bodyFormData(
                  workerMultipart(
                    platform,
                    modules,
                    tag,
                    undefined,
                    precondition
                  )
                )
              )
            )
          ),
          Effect.asVoid
        ),
      upload: (platform, modules, tag) =>
        json(
          HttpClientRequest.post(
            `${base}/versions?bindings_inherit=strict`
          ).pipe(
            HttpClientRequest.bodyFormData(
              workerMultipart(platform, modules, tag)
            )
          ),
          VersionResult
        ).pipe(Effect.map(({ result }) => result.id)),
      uploadSecret: (platform, modules, tag, name, value) =>
        Effect.gen(function* uploadSecret() {
          const bindings = yield* bindingsOf(platform);

          const { result } = yield* json(
            HttpClientRequest.get(`${base}/secrets`),
            SecretList
          );

          const inherited = result
            .filter(
              (secret) => secret.type === "secret_text" && secret.name !== name
            )
            .map((secret) => secret.name);

          const version = yield* json(
            HttpClientRequest.post(
              `${base}/versions?bindings_inherit=strict`
            ).pipe(
              HttpClientRequest.bodyFormData(
                workerMultipart(platform, modules, tag, undefined, undefined, {
                  bindings,
                  inherited,
                  name,
                  value,
                })
              )
            ),
            VersionResult
          );

          return version.result.id;
        }),
    };

    return {
      ...cloud,
      bootstrap: (
        platform: typeof PlatformRelease.Type,
        modules: readonly { readonly name: string; readonly content: string }[],
        tag: string,
        secrets: Readonly<Record<string, Redacted.Redacted>>
      ) =>
        Effect.gen(function* bootstrap() {
          const bindings = yield* bindingsOf(platform);

          const secretsToAdd = Object.entries(secrets).map(([name, text]) => ({
            name,
            text: Redacted.value(text),
            type: "secret_text",
          }));

          yield* request(
            HttpClientRequest.put(base).pipe(
              HttpClientRequest.bodyFormData(
                workerMultipart(platform, modules, tag, [
                  ...bindings,
                  ...secretsToAdd,
                ])
              )
            )
          );
        }),
      exists: request(HttpClientRequest.get(`${base}/settings`)).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => error.status === 404,
          () => Effect.succeed(false)
        )
      ),
      hidePublicUrls: request(
        HttpClientRequest.post(`${base}/subdomain`).pipe(
          HttpClientRequest.bodyJsonUnsafe({
            enabled: false,
            previews_enabled: false,
          })
        )
      ).pipe(Effect.asVoid),
    };
  }
);
