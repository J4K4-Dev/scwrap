import { deepEqual, isResolved } from "alchemy/Diff";
import type { Diff } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import {
  Config,
  Effect,
  Option,
  Redacted,
  Schedule,
  Schema,
  Struct,
} from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import {
  configuredSecret,
  deleteWorker,
  InstanceInfrastructureError,
  instanceRequest as request,
  instanceResponse as decode,
} from "./instance-api.js";
import type { PlatformSource } from "./platform.js";

export interface ControllerProps {
  readonly accountId: string;
  readonly workerName: string;
  readonly releaseWorkerName: string;
  readonly builderWorkerName: string;
  readonly dashboardWorkerName: string | null;
  readonly toolchainDigest: string;
  readonly bucketName: string;
  readonly instanceUrl: string;
  readonly zoneId: string | null;
  readonly deployerTokenDigest: string;
  readonly deployTokenDigest: string;
  readonly sourceDigest: string;
  readonly removable?: true;
  readonly secrets?: {
    readonly deployerToken: Redacted.Redacted;
    readonly deployToken: Redacted.Redacted;
  };
}

type ControllerResource = Resource<
  "Scwrap.InstanceController",
  ControllerProps,
  ControllerProps
>;

export const InstanceController = Resource<ControllerResource>(
  "Scwrap.InstanceController"
);

const Domain = Schema.Struct({
  environment: Schema.String,
  hostname: Schema.String,
  service: Schema.String,
  zone_id: Schema.String,
});

const fail = (message: string) => new InstanceInfrastructureError({ message });

const script = (name: string) => `/workers/scripts/${encodeURIComponent(name)}`;

const controllerMetadata = (props: ControllerProps) => ({
  bindings: [
    {
      class_name: "DeploymentController",
      name: "DEPLOYMENTS",
      type: "durable_object_namespace",
    },
    {
      bucket_name: props.bucketName,
      name: "DeploymentArtifacts",
      type: "r2_bucket",
    },
    {
      environment: "production",
      name: "RELEASE",
      service: props.releaseWorkerName,
      type: "service",
    },
    {
      environment: "production",
      name: "BUILDER",
      service: props.builderWorkerName,
      type: "service",
    },
    ...(props.dashboardWorkerName === null
      ? []
      : [
          {
            environment: "production",
            name: "DASHBOARD",
            service: props.dashboardWorkerName,
            type: "service",
          },
        ]),
    { name: "TOOLCHAIN", text: props.toolchainDigest, type: "plain_text" },
    { name: "DEPLOY_ACCOUNT_ID", text: props.accountId, type: "plain_text" },
    {
      name: "DEPLOY_WORKER_NAME",
      text: props.releaseWorkerName,
      type: "plain_text",
    },
    {
      name: "DEPLOYER_TOKEN_SHA256",
      text: props.deployerTokenDigest,
      type: "plain_text",
    },
  ],
  compatibility_date: "2026-11-12",
  compatibility_flags: [],
  main_module: "controller.mjs",
  observability: { enabled: true },
});

const uploadController = Effect.fn("InstanceController.upload")(
  function* upload(props: ControllerProps, content: string) {
    const exists =
      (yield* request(
        props.accountId,
        "GET",
        `${script(props.workerName)}/settings`
      )).status !== 404;

    const deployToken = yield* configuredSecret(
      props.secrets?.deployToken,
      "SCWRAP_INSTANCE_DEPLOY_TOKEN"
    );

    const token = yield* Config.Redacted("CLOUDFLARE_API_TOKEN");
    const metadata = controllerMetadata(props);

    const form = new FormData();

    const withSecret = {
      ...metadata,
      bindings: [
        ...metadata.bindings,
        {
          name: "DEPLOY_API_TOKEN",
          text: Redacted.value(deployToken),
          type: "secret_text",
        },
      ],
    };

    const uploadMetadata = exists
      ? withSecret
      : {
          ...withSecret,
          migrations: {
            new_sqlite_classes: ["DeploymentController"],
            new_tag: "v1",
          },
        };

    form.append(
      "metadata",
      new Blob([JSON.stringify(uploadMetadata)], { type: "application/json" })
    );
    form.append(
      "controller.mjs",
      new Blob([content], { type: "application/javascript+module" }),
      "controller.mjs"
    );

    const response = yield* HttpClient.execute(
      HttpClientRequest.put(
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(props.accountId)}${script(props.workerName)}`
      ).pipe(
        HttpClientRequest.bearerToken(Redacted.value(token)),
        HttpClientRequest.bodyFormData(form)
      )
    );

    if (response.status < 200 || response.status >= 300) {
      const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));

      return yield* fail(
        `Uploading ${props.workerName} returned HTTP ${response.status}: ${body.slice(0, 500)}`
      );
    }

    yield* request(
      props.accountId,
      "POST",
      `${script(props.workerName)}/subdomain`,
      { enabled: props.zoneId === null, previews_enabled: false }
    );

    return props.workerName;
  }
);

const attachHostname = Effect.fn("InstanceController.hostname")(
  function* hostname(props: ControllerProps, zoneId: string) {
    const { hostname: name } = new URL(props.instanceUrl);
    const path = `/workers/domains?hostname=${encodeURIComponent(name)}`;

    const existing = yield* request(props.accountId, "GET", path).pipe(
      Effect.flatMap(decode(Schema.Array(Domain)))
    );

    if (
      existing.some(
        (entry) =>
          entry.hostname !== name ||
          entry.zone_id !== zoneId ||
          entry.environment !== "production" ||
          entry.service !== props.workerName
      )
    ) {
      return yield* fail(
        `Hostname ${name} belongs to another target. Refusing to replace an existing route.`
      );
    }

    if (existing.length > 0) {
      return name;
    }

    yield* request(
      props.accountId,
      "PUT",
      `${script(props.workerName)}/domains/records`,
      {
        origins: [{ hostname: name, zone_id: zoneId }],
        override_existing_dns_record: false,
        override_existing_origin: true,
        override_scope: true,
      }
    );

    const attached = yield* request(props.accountId, "GET", path).pipe(
      Effect.flatMap(decode(Schema.Array(Domain)))
    );

    if (attached.length !== 1 || attached[0]?.service !== props.workerName) {
      return yield* fail(
        `Hostname ${name} did not move to ${props.workerName}. Inspect the Worker domain before retrying.`
      );
    }

    return name;
  }
);

const confirmController = Effect.fn("InstanceController.confirm")(
  function* confirm(props: ControllerProps) {
    const token = yield* configuredSecret(
      props.secrets?.deployerToken,
      "SCWRAP_INSTANCE_DEPLOYER_TOKEN"
    );

    const answered = HttpClient.execute(
      HttpClientRequest.get(`${props.instanceUrl}/deployments`).pipe(
        HttpClientRequest.bearerToken(Redacted.value(token))
      )
    ).pipe(
      Effect.filterOrFail(
        (response) => response.status === 200,
        (response) =>
          fail(
            `The controller at ${props.instanceUrl}/deployments answered HTTP ${response.status}.`
          )
      ),
      Effect.retry({ schedule: Schedule.spaced("3 seconds"), times: 30 })
    );

    yield* answered;

    if (props.zoneId === null) {
      yield* answered.pipe(
        Effect.delay("2 seconds"),
        Effect.repeat({ times: 5 })
      );
    }
  }
);

const withoutSecrets = (props: ControllerProps) =>
  Struct.omit(props, ["secrets"]);

export const instanceControllerProvider = (source: PlatformSource) =>
  Provider.succeed(InstanceController, {
    delete: Effect.fn("InstanceController.delete")(function* remove({
      output,
    }) {
      if (output.removable !== true) {
        return yield* Effect.die(
          "The controller holds the instance's deployment state. Remove it only through a separately approved teardown."
        );
      }

      if (output.zoneId !== null) {
        const { hostname: name } = new URL(output.instanceUrl);

        const attached = yield* request(
          output.accountId,
          "GET",
          `/workers/domains?hostname=${encodeURIComponent(name)}`
        ).pipe(
          Effect.flatMap(
            decode(
              Schema.Array(
                Schema.Struct({ id: Schema.String, service: Schema.String })
              )
            )
          )
        );

        for (const domain of attached) {
          if (domain.service === output.workerName) {
            yield* request(
              output.accountId,
              "DELETE",
              `/workers/domains/${encodeURIComponent(domain.id)}`
            );
          }
        }
      }

      return yield* deleteWorker(output.accountId, output.workerName);
    }),
    diff: Effect.fn("InstanceController.diff")(function* diff({ news, olds }) {
      if (!isResolved(news)) {
        return yield* Effect.void;
      }

      if (
        news.accountId !== olds.accountId ||
        news.workerName !== olds.workerName ||
        news.releaseWorkerName !== olds.releaseWorkerName ||
        news.instanceUrl !== olds.instanceUrl ||
        news.zoneId !== olds.zoneId
      ) {
        return yield* Effect.die(
          "A controller's account, Workers, hostname and zone are immutable. Choose a new stage for a separate instance."
        );
      }

      return {
        action: deepEqual(withoutSecrets(news), withoutSecrets(olds))
          ? "noop"
          : "update",
      } satisfies Diff;
    }),
    read: Effect.fn("InstanceController.read")(function* read({ output }) {
      if (output === undefined) {
        return output;
      }

      const response = yield* request(
        output.accountId,
        "GET",
        `${script(output.workerName)}/settings`
      );

      return response.status === 404
        ? Option.getOrUndefined(Option.none<ControllerProps>())
        : output;
    }),
    reconcile: Effect.fn("InstanceController.reconcile")(function* reconcile({
      news,
    }) {
      const controller = yield* source.controller;

      if (controller.digest !== news.sourceDigest) {
        return yield* Effect.die(
          "Controller sources changed after planning. Rebuild and plan the instance again before applying it."
        );
      }

      yield* uploadController(news, controller.content);

      if (news.zoneId !== null) {
        yield* attachHostname(news, news.zoneId);
      }

      yield* confirmController(news);

      return news;
    }),
  });
