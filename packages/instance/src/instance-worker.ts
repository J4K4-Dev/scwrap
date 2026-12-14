import {
  bootstrapInstance,
  installInstance,
} from "@scwrap/platform-cloudflare/deployments";
import { deepEqual, isResolved } from "alchemy/Diff";
import type { Diff } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Config, Effect, Option, Redacted, Schema, Struct } from "effect";
import { Digest } from "effect/crypto";
import { Hex } from "effect/encoding";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import {
  configuredSecret,
  deleteWorker,
  isLegacyTokenState,
} from "./instance-api.js";
import { instanceMetadata } from "./instance-metadata.js";
import type {
  CaptchaTarget,
  InstanceTraceTarget,
} from "./instance-metadata.js";
import type { PlatformSource } from "./platform.js";

export interface BootstrapProps {
  readonly accountId: string;
  readonly workerName: string;
  readonly bucketName: string;
  readonly resultsBucketName: string;
  readonly resultRetentionDays: number;
  readonly instanceUrl: string;
  readonly redirectOrigin: string;
  readonly browserOrigins: string;
  readonly sourceDigest: string;
  readonly adminTokenDigest: string;
  readonly traces: InstanceTraceTarget | null;
  readonly adminToken?: Redacted.Redacted;
  readonly removable?: true;
}

export interface WorkerProps extends BootstrapProps {
  readonly captchaTarget?: CaptchaTarget;
  readonly controllerName: string;
}

export interface WorkerAttributes extends WorkerProps {
  readonly platformDigest: string;
  readonly versionId: string | null;
}

type WorkerResource = Resource<
  "Scwrap.InstanceWorker",
  WorkerProps,
  WorkerAttributes
>;

export const InstanceWorker = Resource<WorkerResource>("Scwrap.InstanceWorker");

type BootstrapResource = Resource<
  "Scwrap.InstanceBootstrap",
  BootstrapProps,
  BootstrapProps
>;

export const InstanceBootstrap = Resource<BootstrapResource>(
  "Scwrap.InstanceBootstrap"
);

const DeploymentState = Schema.Struct({
  pendingDeploymentId: Schema.NullOr(Schema.String),
  platformDigest: Schema.NullOr(Schema.String),
});

export const instanceSourceDigest = Effect.fn("InstanceWorker.sourceDigest")(
  function* sourceDigest(platform: Effect.Success<PlatformSource["platform"]>) {
    const crypto = yield* Digest.Digest;

    const bytes = yield* crypto.digest(
      Digest.sha256,
      new TextEncoder().encode(
        JSON.stringify({
          instance: instanceMetadata({
            adminTokenDigest: "",
            browserOrigins: "",
            bucketName: "",
            instanceUrl: "",
            redirectOrigin: "",
            resultRetentionDays: 0,
            resultsBucketName: "",
            traces: null,
          }),
          metadata: platform.metadata,
          modules: platform.modules,
        })
      )
    );

    return Hex.encode(bytes);
  }
);

const platformFor = Effect.fn("InstanceWorker.platform")(function* platformFor(
  source: PlatformSource,
  news: BootstrapProps
) {
  const platform = yield* source.platform;

  if ((yield* instanceSourceDigest(platform)) !== news.sourceDigest) {
    return yield* Effect.die(
      "Platform sources changed after planning. Rebuild and plan the instance again before applying it."
    );
  }

  const metadata = yield* Schema.decodeEffect(
    Schema.Record(Schema.String, Schema.Json)
  )(platform.metadata);

  return {
    bootstrapSecrets: {
      SCRAPER_SETTINGS: yield* Config.Redacted(
        "SCWRAP_INSTANCE_SCRAPER_SETTINGS"
      ).pipe(Config.withDefault(Redacted.make("{}"))),
    },
    platform: {
      metadata: { ...metadata, ...instanceMetadata(news) },
      modules: platform.modules,
    },
    token: yield* Config.Redacted("CLOUDFLARE_API_TOKEN"),
  };
});

const withoutSecret = (props: WorkerProps) =>
  Struct.omit(props, ["adminToken"]);

export const instanceBootstrapProvider = (source: PlatformSource) =>
  Provider.succeed(InstanceBootstrap, {
    delete: ({ output }) =>
      output.removable === true
        ? deleteWorker(output.accountId, output.workerName)
        : Effect.die(
            "Instance Workers retain their releases and results. Remove an instance only through a separately approved teardown."
          ),
    diff: Effect.fn("InstanceBootstrap.diff")(function* diff({ news, olds }) {
      if (!isResolved(news)) {
        return yield* Effect.void;
      }

      if (
        news.accountId !== olds.accountId ||
        news.workerName !== olds.workerName
      ) {
        return yield* Effect.die(
          "An instance target is immutable. Choose a new stage for a separate instance."
        );
      }

      return {
        action: news.removable === olds.removable ? "noop" : "update",
      } satisfies Diff;
    }),
    reconcile: Effect.fn("InstanceBootstrap.reconcile")(function* reconcile({
      news,
    }) {
      const { bootstrapSecrets, platform, token } = yield* platformFor(
        source,
        news
      );

      yield* bootstrapInstance({
        accountId: news.accountId,
        bootstrapSecrets,
        platform,
        token,
        workerName: news.workerName,
      });

      return news;
    }),
  });

export const instanceWorkerProvider = (source: PlatformSource) =>
  Provider.succeed(InstanceWorker, {
    delete: ({ output }) =>
      output.removable === true
        ? Effect.void
        : Effect.die(
            "Instance Workers retain their releases and results. Remove an instance only through a separately approved teardown."
          ),
    diff: Effect.fn("InstanceWorker.diff")(function* diff({
      news,
      olds,
      output,
    }) {
      if (!isResolved(news)) {
        return yield* Effect.void;
      }

      if (
        news.accountId !== olds.accountId ||
        news.workerName !== olds.workerName ||
        news.bucketName !== olds.bucketName ||
        news.instanceUrl !== olds.instanceUrl
      ) {
        return yield* Effect.die(
          "An instance target and its result bucket are immutable. Choose a new stage for a separate instance; migrate an existing instance only with explicit approval."
        );
      }

      return {
        action:
          !deepEqual(withoutSecret(news), withoutSecret(olds)) ||
          output?.sourceDigest !== news.sourceDigest
            ? "update"
            : "noop",
      } satisfies Diff;
    }),
    read: Effect.fn("InstanceWorker.read")(function* read({ output }) {
      if (output === undefined) {
        return output;
      }

      const token = yield* configuredSecret(
        isLegacyTokenState(output) ? output.deployerToken : output.adminToken,
        "SCWRAP_INSTANCE_TOKEN"
      );

      const response = yield* HttpClient.execute(
        HttpClientRequest.get(`${output.instanceUrl}/deployments`).pipe(
          HttpClientRequest.bearerToken(Redacted.value(token))
        )
      );

      if (response.status === 404) {
        return Option.getOrUndefined(Option.none<WorkerAttributes>());
      }

      if (response.status !== 200) {
        return yield* Effect.die(
          `Instance deployment status returned HTTP ${response.status}. Verify the target and instance credential before changing it.`
        );
      }

      const state =
        yield* HttpClientResponse.schemaBodyJson(DeploymentState)(response);

      return {
        ...output,
        sourceDigest:
          state.pendingDeploymentId === null &&
          state.platformDigest === output.platformDigest
            ? output.sourceDigest
            : "",
      };
    }),
    reconcile: Effect.fn("InstanceWorker.reconcile")(function* reconcile({
      news,
    }) {
      const { bootstrapSecrets, platform, token } = yield* platformFor(
        source,
        news
      );

      const adminToken = yield* configuredSecret(
        news.adminToken,
        "SCWRAP_INSTANCE_TOKEN"
      );

      const installed = yield* installInstance({
        accountId: news.accountId,
        adminToken,
        bootstrapSecrets,
        instanceUrl: news.instanceUrl,
        platform,
        token,
        workerName: news.workerName,
      });

      return {
        ...news,
        platformDigest: installed.platformDigest,
        versionId: installed.versionId,
      };
    }),
  });
