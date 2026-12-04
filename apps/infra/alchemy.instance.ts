import * as Cloudflare from "@alchemy.run/cloudflare";
import { checkPlatformCompatibility } from "@scwrap/platform-cloudflare/deployments";
import {
  buildController,
  buildPlatform,
} from "@scwrap/platform-cloudflare/platform-build";
import * as Alchemy from "alchemy";
import { AlchemyContext } from "alchemy/AlchemyContext";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import { Stage } from "alchemy/Stage";
import { Config, Effect, Layer, Option, Schema } from "effect";

import { checkDedicatedAccount } from "./src/instance-account.js";
import { instanceRequest } from "./src/instance-api.js";
import { Toolchains } from "./src/instance-build-box.js";
import InstanceBuilder from "./src/instance-builder.js";
import {
  InstanceContainer,
  instanceContainerProvider,
} from "./src/instance-container.js";
import {
  InstanceController,
  instanceControllerProvider,
} from "./src/instance-controller.js";
import {
  instanceBrowserOrigins,
  instanceDashboard,
} from "./src/instance-dashboard.js";
import { instanceDocsProvider } from "./src/instance-docs.js";
import { instanceGrants } from "./src/instance-grants.js";
import { instanceRedirectOrigin } from "./src/instance-redirect.js";
import { instanceRetentionDays } from "./src/instance-retention.js";
import {
  InstanceSecret,
  instanceSecretDigest,
  instanceSecretProvider,
} from "./src/instance-secret.js";
import { instanceTokens } from "./src/instance-tokens.js";
import {
  InstanceToolchain,
  instanceToolchainDigest,
  instanceToolchainProvider,
} from "./src/instance-toolchain.js";
import { instanceTraces } from "./src/instance-traces.js";
import {
  InstanceBootstrap,
  InstanceWorker,
  instanceBootstrapProvider,
  instanceSourceDigest,
  instanceWorkerProvider,
} from "./src/instance-worker.js";

export default Alchemy.Stack(
  "ScwrapInstance",
  {
    providers: Layer.mergeAll(
      Cloudflare.providers(),
      instanceBootstrapProvider,
      instanceContainerProvider,
      instanceControllerProvider,
      instanceDocsProvider,
      instanceSecretProvider,
      instanceToolchainProvider,
      instanceWorkerProvider
    ),
    state: Cloudflare.state(),
  },
  Effect.gen(function* instance() {
    const context = yield* AlchemyContext;

    if (context.dev || context.adopt) {
      return yield* Effect.die(
        "Instance infrastructure does not support cloud-backed dev or resource adoption. Use an explicitly approved new instance and stage."
      );
    }

    const stage = yield* Stage;
    const workerName = `scwrap-instance-${stage}`;

    if (!/^scwrap-instance-[a-z0-9-]+$/u.test(workerName)) {
      return yield* Effect.die(
        "Instance stages must contain only lowercase letters, digits and hyphens."
      );
    }

    const address = yield* Config.schema(
      Schema.URLFromString,
      "SCWRAP_INSTANCE_URL"
    );

    if (
      address.protocol !== "https:" ||
      address.username !== "" ||
      address.password !== "" ||
      address.search !== "" ||
      address.hash !== "" ||
      address.pathname !== "/" ||
      address.hostname.endsWith(".") ||
      address.hostname.endsWith(".workers.dev")
    ) {
      return yield* Effect.die(
        "Set SCWRAP_INSTANCE_URL to an approved HTTPS custom-domain origin, not a workers.dev route."
      );
    }

    if ((yield* Config.String("ALCHEMY_STAGE")) !== stage) {
      return yield* Effect.die(
        "Set ALCHEMY_STAGE to the stage you deploy; the builder Worker takes its name from it. pnpm infra:instance:* sets it."
      );
    }

    const accountId = yield* Config.String("CLOUDFLARE_ACCOUNT_ID");
    const zoneId = yield* Config.String("SCWRAP_INSTANCE_ZONE_ID");

    yield* checkDedicatedAccount(accountId, workerName).pipe(Effect.orDie);

    const platform = yield* buildPlatform().pipe(Effect.orDie);

    const sourceDigest = yield* instanceSourceDigest(platform).pipe(
      Effect.orDie
    );

    const installed =
      (yield* instanceRequest(
        accountId,
        "GET",
        `/workers/scripts/${workerName}-controller/settings`
      ).pipe(Effect.orDie)).status !== 404;

    const compatibility = installed
      ? yield* checkPlatformCompatibility({
          deployerToken: yield* Config.Redacted(
            "SCWRAP_INSTANCE_DEPLOYER_TOKEN"
          ),
          instanceUrl: address.origin,
          platform,
        }).pipe(Effect.catch((error) => Effect.die(error.message)))
      : "compatible";

    if (compatibility !== "compatible") {
      yield* Effect.logWarning(
        `Skipped the installed Release compatibility check (${compatibility}); the controller still refuses an incompatible platform`
      );
    }

    const results = yield* Cloudflare.R2.Bucket("Results", {
      forceDestroy: false,
    }).pipe(RemovalPolicy.retain());

    const resultRetentionDays = yield* instanceRetentionDays(
      "SCWRAP_INSTANCE_RESULT_RETENTION_DAYS"
    ).pipe(Effect.orDie);

    const runResults = yield* Cloudflare.R2.Bucket("RunResults", {
      forceDestroy: false,
      lifecycleRules: [
        {
          deleteObjectsTransition: {
            condition: {
              maxAge: resultRetentionDays * 24 * 60 * 60,
              type: "Age",
            },
          },
          id: "delete-expired-results",
        },
      ],
    }).pipe(RemovalPolicy.retain());

    const traceSettings = yield* instanceTraces().pipe(Effect.orDie);

    const traces = Option.isNone(traceSettings)
      ? null
      : {
          headers: traceSettings.value.headers
            ? yield* InstanceSecret("TracesHeaders", {
                accountId,
                digest: yield* instanceSecretDigest(
                  "SCWRAP_INSTANCE_TRACES_HEADERS"
                ).pipe(Effect.orDie),
                secretName: `${workerName}-traces-headers`,
                variable: "SCWRAP_INSTANCE_TRACES_HEADERS",
              })
            : null,
          link: traceSettings.value.link,
          protocol: traceSettings.value.protocol,
          token: traceSettings.value.token
            ? yield* InstanceSecret("TracesToken", {
                accountId,
                digest: yield* instanceSecretDigest(
                  "SCWRAP_INSTANCE_TRACES_TOKEN"
                ).pipe(Effect.orDie),
                secretName: `${workerName}-traces-token`,
                variable: "SCWRAP_INSTANCE_TRACES_TOKEN",
              })
            : null,
          url: traceSettings.value.url,
        };

    const releaseTarget = {
      accountId,
      browserOrigins: yield* instanceBrowserOrigins(
        "SCWRAP_INSTANCE_BROWSER_ORIGINS"
      ).pipe(Effect.orDie),
      bucketName: results.bucketName,
      grants: yield* instanceGrants("SCWRAP_INSTANCE_GRANTS").pipe(
        Effect.orDie
      ),
      instanceUrl: address.origin,
      redirectOrigin: yield* instanceRedirectOrigin(
        "SCWRAP_INSTANCE_REDIRECT_ORIGIN"
      ).pipe(Effect.orDie),
      resultRetentionDays,
      resultsBucketName: runResults.bucketName,
      runTokenDigest: yield* instanceSecretDigest(
        "SCWRAP_INSTANCE_RUN_TOKEN"
      ).pipe(Effect.orDie),
      runTokens: yield* instanceTokens("SCWRAP_INSTANCE_RUN_TOKENS").pipe(
        Effect.orDie
      ),
      sourceDigest,
      traces,
      workerName,
    };

    const bootstrap = yield* InstanceBootstrap(
      "ReleaseBootstrap",
      releaseTarget
    ).pipe(RemovalPolicy.retain());

    const toolchains = yield* Toolchains;

    const toolchain = yield* InstanceToolchain("Toolchain", {
      accountId,
      bucketName: toolchains.bucketName,
      digest: yield* instanceToolchainDigest().pipe(Effect.orDie),
    });

    const builder = yield* InstanceBuilder;

    const dashboard = yield* instanceDashboard(
      "SCWRAP_INSTANCE_DASHBOARD",
      `${workerName}-dashboard`
    ).pipe(Effect.orDie);

    const controller = yield* InstanceController("Controller", {
      accountId,
      bucketName: results.bucketName,
      builderWorkerName: builder.workerName,
      dashboardWorkerName: dashboard,
      deployTokenDigest: yield* instanceSecretDigest(
        "SCWRAP_INSTANCE_DEPLOY_TOKEN"
      ).pipe(Effect.orDie),
      deployerTokenDigest: yield* instanceSecretDigest(
        "SCWRAP_INSTANCE_DEPLOYER_TOKEN"
      ).pipe(Effect.orDie),
      deployerTokens: yield* instanceTokens(
        "SCWRAP_INSTANCE_DEPLOYER_TOKENS"
      ).pipe(Effect.orDie),
      instanceUrl: address.origin,
      releaseWorkerName: bootstrap.workerName,
      sourceDigest: (yield* buildController().pipe(Effect.orDie)).digest,
      toolchainDigest: toolchain.digest,
      workerName: `${workerName}-controller`,
      zoneId,
    }).pipe(RemovalPolicy.retain());

    const worker = yield* InstanceWorker("SharedWorker", {
      ...releaseTarget,
      controllerName: controller.workerName,
    }).pipe(RemovalPolicy.retain());

    const proxyRelay = yield* InstanceContainer("ProxyRelay", {
      accountId,
      className: "ProxyRelay",
      workerName: worker.workerName,
    });

    const captchaGateway = yield* Cloudflare.AI.Gateway("CaptchaGateway", {
      authentication: true,
      cacheTtl: null,
      collectLogs: true,
      id: `scwrap-captcha-${stage}`,
    });

    return {
      artifactsBucket: results.bucketName,
      captchaGatewayId: captchaGateway.gatewayId,
      instanceUrl: worker.instanceUrl,
      proxyRelayApplicationId: proxyRelay.applicationId,
      resultsBucket: runResults.bucketName,
      workerName: worker.workerName,
    };
  })
);
