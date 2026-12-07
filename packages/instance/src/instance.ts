import * as Cloudflare from "@alchemy.run/cloudflare";
import { NodeServices } from "@effect/platform-node";
import { digest } from "@scwrap/deploy/protocol";
import { Stage } from "alchemy/Stage";
import {
  Config,
  Effect,
  FileSystem,
  Layer,
  Path,
  Redacted,
  Schema,
} from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { checkDedicatedAccount } from "./instance-account.js";
import {
  instanceRequest as request,
  instanceResponse as decode,
} from "./instance-api.js";
import { Toolchains } from "./instance-build-box.js";
import InstanceBuilder from "./instance-builder.js";
import {
  InstanceContainer,
  instanceContainerProvider,
} from "./instance-container.js";
import {
  InstanceController,
  instanceControllerProvider,
} from "./instance-controller.js";
import { InstanceTokens, instanceTokensProvider } from "./instance-tokens.js";
import {
  InstanceToolchain,
  instanceToolchainDigest,
  instanceToolchainProvider,
} from "./instance-toolchain.js";
import {
  InstanceBootstrap,
  InstanceWorker,
  instanceBootstrapProvider,
  instanceSourceDigest,
  instanceWorkerProvider,
} from "./instance-worker.js";
import { prebuiltPlatform } from "./platform.js";
import { releasesProvider } from "./releases.js";

export interface InstanceProps {
  readonly domain?: string;
  readonly dashboard?: boolean;
  readonly retentionDays?: number;
  readonly browserOrigins?: readonly string[];
  readonly redirectOrigin?: string;
  readonly sharedAccount?: boolean;
  readonly deployToken?: Redacted.Redacted;
  readonly runToken?: Redacted.Redacted;
  readonly deployerToken?: Redacted.Redacted;
}

const dist = new URL("../dist/", import.meta.url);

const platform = prebuiltPlatform(new URL("platform.json", dist));

const PublishedToolchain = Schema.fromJsonString(
  Schema.Struct({
    digest: Schema.String,
    sha256: Schema.String,
    url: Schema.String,
  })
);

const toolchainSource = Effect.gen(function* toolchainSource() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = yield* path.fromFileUrl(new URL("toolchain.json", dist));

  if (!(yield* fs.exists(file))) {
    return { archive: undefined, digest: yield* instanceToolchainDigest() };
  }

  const published = yield* fs
    .readFileString(file)
    .pipe(Effect.flatMap(Schema.decodeEffect(PublishedToolchain)));

  return {
    archive: { sha256: published.sha256, url: published.url },
    digest: published.digest,
  };
}).pipe(Effect.provide(NodeServices.layer));

const Listing = Schema.Struct({
  result: Schema.Array(Schema.Struct({ id: Schema.String })),
});

const zoneOf = Effect.fn("Instance.zone")(function* zoneOf(
  accountId: string,
  hostname: string
) {
  const token = yield* Config.Redacted("CLOUDFLARE_API_TOKEN");
  const labels = hostname.split(".");

  for (let start = 0; start < labels.length - 1; start += 1) {
    const zones = yield* HttpClient.execute(
      HttpClientRequest.get(
        `https://api.cloudflare.com/client/v4/zones?name=${encodeURIComponent(labels.slice(start).join("."))}&account.id=${encodeURIComponent(accountId)}`
      ).pipe(HttpClientRequest.bearerToken(Redacted.value(token)))
    ).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Listing)));

    const [zone] = zones.result;

    if (zone !== undefined) {
      return zone.id;
    }
  }

  return yield* Effect.die(
    `No zone of account ${accountId} holds ${hostname}. Add the domain to the account, give CLOUDFLARE_API_TOKEN Zone Read, or leave domain unset to use workers.dev.`
  );
});

const workersDevSubdomain = Effect.fn("Instance.subdomain")(
  function* workersDevSubdomain(accountId: string) {
    const { subdomain } = yield* request(
      accountId,
      "GET",
      "/workers/subdomain"
    ).pipe(Effect.flatMap(decode(Schema.Struct({ subdomain: Schema.String }))));

    return subdomain;
  }
);

const origins = (values: readonly string[]) =>
  JSON.stringify(
    [...new Set(values.map((value) => new URL(value).origin))].toSorted()
  );

export const Instance = Effect.fn("Instance")(function* Instance(
  id: string,
  props: InstanceProps = {}
) {
  const stage = yield* Stage;
  const workerName = `scwrap-instance-${stage}`;

  if (!/^scwrap-instance-[a-z0-9-]+$/u.test(workerName)) {
    return yield* Effect.die(
      "Instance stages must contain only lowercase letters, digits and hyphens."
    );
  }

  const accountId = yield* Config.String("CLOUDFLARE_ACCOUNT_ID");

  yield* checkDedicatedAccount(
    accountId,
    workerName,
    props.sharedAccount === true
  ).pipe(Effect.orDie);

  const zoneId =
    props.domain === undefined
      ? null
      : yield* zoneOf(accountId, props.domain).pipe(Effect.orDie);

  const instanceUrl =
    props.domain === undefined
      ? `https://${workerName}-controller.${yield* workersDevSubdomain(accountId).pipe(Effect.orDie)}.workers.dev`
      : `https://${props.domain}`;

  const retentionDays = props.retentionDays ?? 30;

  if (
    !Number.isInteger(retentionDays) ||
    retentionDays < 1 ||
    retentionDays > 3650
  ) {
    return yield* Effect.die(
      "retentionDays must be a whole number from 1 to 3650."
    );
  }

  const generated = yield* InstanceTokens(`${id}Tokens`, {});

  const tokens = {
    deployerToken: props.deployerToken ?? generated.deployerToken,
    deployerTokenDigest:
      props.deployerToken === undefined
        ? generated.deployerTokenDigest
        : yield* digest(Redacted.value(props.deployerToken)),
    runToken: props.runToken ?? generated.runToken,
    runTokenDigest:
      props.runToken === undefined
        ? generated.runTokenDigest
        : yield* digest(Redacted.value(props.runToken)),
  };

  const results = yield* Cloudflare.R2.Bucket("Results", {
    forceDestroy: true,
  });

  const runResults = yield* Cloudflare.R2.Bucket("RunResults", {
    forceDestroy: true,
    lifecycleRules: [
      {
        deleteObjectsTransition: {
          condition: { maxAge: retentionDays * 24 * 60 * 60, type: "Age" },
        },
        id: "delete-expired-results",
      },
    ],
  });

  const releaseTarget = {
    accountId,
    browserOrigins:
      props.browserOrigins === undefined ? "" : origins(props.browserOrigins),
    bucketName: results.bucketName,
    deployerToken: tokens.deployerToken,
    instanceUrl,
    redirectOrigin: props.redirectOrigin ?? "",
    removable: true as const,
    resultRetentionDays: retentionDays,
    resultsBucketName: runResults.bucketName,
    runTokenDigest: tokens.runTokenDigest,
    sourceDigest: yield* instanceSourceDigest(yield* platform.platform),
    traces: null,
    workerName,
  };

  const bootstrap = yield* InstanceBootstrap("ReleaseBootstrap", releaseTarget);

  const toolchains = yield* Toolchains;
  const source = yield* toolchainSource.pipe(Effect.orDie);

  const toolchain = yield* InstanceToolchain("Toolchain", {
    accountId,
    archive: source.archive,
    bucketName: toolchains.bucketName,
    digest: source.digest,
  });

  const builder = yield* InstanceBuilder;

  const dashboard =
    props.dashboard === true
      ? yield* Cloudflare.Worker("Dashboard", {
          compatibility: { date: "2026-11-12" },
          main: yield* Path.Path.pipe(
            Effect.flatMap((path) =>
              path.fromFileUrl(new URL("dashboard.mjs", dist))
            ),
            Effect.provide(NodeServices.layer),
            Effect.orDie
          ),
          name: `${workerName}-dashboard`,
          workersDev: false,
        })
      : null;

  const deployToken =
    props.deployToken === undefined
      ? yield* Cloudflare.ApiToken.AccountApiToken("DeployToken", {
          accountId,
          name: `${workerName}-deploy`,
          policies: [
            {
              effect: "allow",
              permissionGroups: [
                "Workers Scripts Write",
                "Secrets Store Write",
              ],
              resources: { [`com.cloudflare.api.account.${accountId}`]: "*" },
            },
          ],
        }).pipe(
          Effect.map((token) => ({ digest: token.tokenId, value: token.value }))
        )
      : {
          digest: yield* digest(Redacted.value(props.deployToken)),
          value: props.deployToken,
        };

  const controller = yield* InstanceController("Controller", {
    accountId,
    bucketName: results.bucketName,
    builderWorkerName: builder.workerName,
    dashboardWorkerName: dashboard === null ? null : dashboard.workerName,
    deployTokenDigest: deployToken.digest,
    deployerTokenDigest: tokens.deployerTokenDigest,
    instanceUrl,
    releaseWorkerName: bootstrap.workerName,
    removable: true,
    secrets: {
      deployToken: deployToken.value,
      deployerToken: tokens.deployerToken,
    },
    sourceDigest: (yield* platform.controller).digest,
    toolchainDigest: toolchain.digest,
    workerName: `${workerName}-controller`,
    zoneId,
  });

  const worker = yield* InstanceWorker("SharedWorker", {
    ...releaseTarget,
    controllerName: controller.workerName,
  });

  yield* InstanceContainer("ProxyRelay", {
    accountId,
    className: "ProxyRelay",
    workerName: worker.workerName,
  });

  yield* Cloudflare.AI.Gateway("CaptchaGateway", {
    authentication: true,
    cacheTtl: null,
    collectLogs: true,
    id: `scwrap-captcha-${stage}`,
  });

  return {
    deployerToken: tokens.deployerToken,
    runToken: tokens.runToken,
    toolchain: toolchain.digest,
    url: worker.instanceUrl,
  };
}, Effect.orDie);

export const providers = () =>
  Layer.mergeAll(
    instanceBootstrapProvider(platform),
    instanceContainerProvider,
    instanceControllerProvider(platform),
    instanceToolchainProvider,
    instanceTokensProvider,
    instanceWorkerProvider(platform),
    releasesProvider
  );
