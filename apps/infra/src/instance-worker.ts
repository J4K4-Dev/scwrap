import {
  bootstrapInstance,
  installInstance,
} from "@scwrap/platform-cloudflare/deployments";
import { buildPlatform } from "@scwrap/platform-cloudflare/platform-build";
import { deepEqual, isResolved } from "alchemy/Diff";
import type { Diff } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Config, Crypto, Effect, Option, Redacted, Schema } from "effect";
import { Hex } from "effect/encoding";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { instanceMetadata } from "./instance-metadata.js";

interface BootstrapProps {
  readonly accountId: string;
  readonly workerName: string;
  readonly bucketName: string;
  readonly resultsBucketName: string;
  readonly instanceUrl: string;
  readonly sourceDigest: string;
  readonly runTokenDigest: string;
  readonly runTokens: string;
  readonly traces: {
    readonly dataset: string;
    readonly url: string;
    readonly storeId: string;
    readonly secretName: string;
  };
  readonly browserRun: {
    readonly storeId: string;
    readonly secretName: string;
  };
}

interface WorkerProps extends BootstrapProps {
  readonly controllerName: string;
}

interface WorkerAttributes extends WorkerProps {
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
  function* sourceDigest(
    platform: Effect.Success<ReturnType<typeof buildPlatform>>
  ) {
    const crypto = yield* Crypto.Crypto;

    const bytes = yield* crypto.digest(
      "SHA-256",
      new TextEncoder().encode(
        JSON.stringify({
          assets: platform.assets.map((asset) => asset.digest),
          instance: instanceMetadata({
            accountId: "",
            browserRun: { secretName: "", storeId: "" },
            bucketName: "",
            instanceUrl: "",
            resultsBucketName: "",
            runTokenDigest: "",
            runTokens: "",
            traces: { dataset: "", secretName: "", storeId: "", url: "" },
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
  news: BootstrapProps
) {
  const platform = yield* buildPlatform();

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
      BROWSER_USE_API_KEY: yield* Config.Redacted("BROWSER_USE_API_KEY").pipe(
        Config.withDefault(Redacted.make(""))
      ),
      RELEASE_ENV: yield* Config.Redacted("SCWRAP_INSTANCE_RELEASE_ENV").pipe(
        Config.withDefault(Redacted.make("{}"))
      ),
      RUNNER_ENV: yield* Config.Redacted("SCWRAP_INSTANCE_RUNNER_ENV").pipe(
        Config.withDefault(Redacted.make("{}"))
      ),
      RUNNER_TOKEN: yield* Config.Redacted("SCWRAP_INSTANCE_RUNNER_TOKEN"),
    },
    platform: {
      assets: platform.assets,
      metadata: { ...metadata, ...instanceMetadata(news) },
      modules: platform.modules,
    },
    token: yield* Config.Redacted("CLOUDFLARE_API_TOKEN"),
  };
});

export const instanceBootstrapProvider = Provider.succeed(InstanceBootstrap, {
  delete: () =>
    Effect.die(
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

    return { action: "noop" } satisfies Diff;
  }),
  reconcile: Effect.fn("InstanceBootstrap.reconcile")(function* reconcile({
    news,
  }) {
    const { bootstrapSecrets, platform, token } = yield* platformFor(news);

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

export const instanceWorkerProvider = Provider.succeed(InstanceWorker, {
  delete: () =>
    Effect.die(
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
        !deepEqual(news, olds) || output?.sourceDigest !== news.sourceDigest
          ? "update"
          : "noop",
    } satisfies Diff;
  }),
  read: Effect.fn("InstanceWorker.read")(function* read({ output }) {
    if (output === undefined) {
      return output;
    }

    const token = yield* Config.Redacted("SCWRAP_INSTANCE_DEPLOYER_TOKEN");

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
    const { bootstrapSecrets, platform, token } = yield* platformFor(news);

    const deployerToken = yield* Config.Redacted(
      "SCWRAP_INSTANCE_DEPLOYER_TOKEN"
    );

    const installed = yield* installInstance({
      accountId: news.accountId,
      bootstrapSecrets,
      deployerToken,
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
