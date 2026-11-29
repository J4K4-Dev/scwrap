import { Effect, Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import { DeploymentError } from "./deployment-service.js";
import type { DeploymentCloud, PlatformRelease } from "./deployment-service.js";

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

const failure = (message: string, status = 503) =>
  new DeploymentError({ message, status });

const workerMultipart = (
  platform: typeof PlatformRelease.Type,
  modules: readonly { readonly name: string; readonly content: string }[],
  tag: string,
  bootstrapSecrets?: Readonly<Record<string, Redacted.Redacted>>,
  migration?: Schema.Json
) => {
  const form = new FormData();

  const metadata = {
    ...platform.metadata,
    annotations: { "workers/tag": tag },
    main_module: "main.mjs",
  };

  if (bootstrapSecrets === undefined) {
    Reflect.deleteProperty(metadata, "migrations");
    Object.assign(metadata, { keep_bindings: ["secret_text"] });

    if (migration !== undefined) {
      Object.assign(metadata, { migrations: migration });
    }
  } else {
    const bindings = Schema.decodeUnknownSync(Schema.Array(Schema.Json))(
      platform.metadata.bindings ?? []
    );

    Object.assign(metadata, {
      bindings: [
        ...bindings,
        ...Object.entries(bootstrapSecrets).map(([name, text]) => ({
          name,
          text: Redacted.value(text),
          type: "secret_text",
        })),
      ],
    });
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
                codeUpdate === "immediate"
                  ? { mode: "immediate" }
                  : { max_delay: drainSeconds, mode: "deferred" },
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
      putSecret: (name, value) =>
        request(
          value === null
            ? HttpClientRequest.delete(
                `${base}/secrets/${encodeURIComponent(name)}`
              )
            : HttpClientRequest.put(`${base}/secrets`).pipe(
                HttpClientRequest.bodyJsonUnsafe({
                  name,
                  text: value,
                  type: "secret_text",
                })
              )
        ).pipe(Effect.asVoid),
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
    };

    return {
      ...cloud,
      bootstrap: (
        platform: typeof PlatformRelease.Type,
        modules: readonly { readonly name: string; readonly content: string }[],
        tag: string,
        secrets: Readonly<Record<string, Redacted.Redacted>>
      ) =>
        request(
          HttpClientRequest.put(base).pipe(
            HttpClientRequest.bodyFormData(
              workerMultipart(platform, modules, tag, secrets)
            )
          )
        ).pipe(Effect.asVoid),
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
