import { ErrorBody } from "@scwrap/client/protocol";
import {
  BuildRequest,
  BuildStatus,
  ConnectionEntry,
  ConnectionList,
  ConnectionName,
  ConnectionProvider,
  DeploymentState,
  DeploymentStatus,
} from "@scwrap/deploy/protocol";
import { Effect, Layer, Option, Schema } from "effect";
import { McpServer, Tool, Toolkit } from "effect/ai";

import { authorizedToken, deploysAny } from "./bearer.js";
import { serveBuildRequest } from "./build-route.js";
import type { BuildRoute } from "./build-route.js";
import { notInitialized, unauthorized } from "./error-body.js";
import { McpFailure, serveMcp } from "./instance-mcp.js";
import { scraperGuide } from "./scraper-guide.js";

const answers = { failure: McpFailure, failureMode: "return" } as const;

const source = {
  entry: BuildRequest.fields.entry,
  files: BuildRequest.fields.files,
};

const ConnectionLink = Schema.Struct({
  connection: Schema.NullOr(ConnectionEntry),
  expiresAt: Schema.Number,
  name: Schema.NullOr(Schema.String),
  owner: Schema.String,
  provider: ConnectionProvider,
  requestId: Schema.String,
  settings: Schema.Record(Schema.String, Schema.String),
  shared: Schema.Boolean,
  status: Schema.Literals(["pending", "connected", "expired"]),
  url: Schema.NullOr(Schema.String),
});

const buildId = Schema.String.check(Schema.isPattern(/^[\w-]{1,128}$/u));

const deploymentId = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9_-]{1,100}$/u)
);

const scraperId = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u)
);

const buildTimes =
  "A warm build takes about 10 seconds and a cold one up to a minute, so a cold build still answers status running after the 20-second wait: call get_build with its buildId about every 10 seconds.";

const command = {
  deploymentId: Schema.optionalKey(
    deploymentId.annotate({
      description:
        "Optional. Your own ID for this command: calling again with the same deploymentId returns that deployment instead of submitting the command again. Without it, a repeated call after a lost answer may run the command twice.",
    })
  ),
  force: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Stop the instance's active Runs first instead of letting them finish. Needs the default deployer token.",
    })
  ),
  scraperId,
};

const commandNote =
  "The answer is the deployment's status; while it is pending, poll get_deployment with its deploymentId.";

const tools = Toolkit.make(
  Tool.make("get_authoring_guide", {
    description:
      "Read how to write a Scraper this instance builds: Scraper.make, Scraper.layer, Download, Deployment.worker with its revision and maxRunDuration, the proxy, browser, AI and Firecrawl Capabilities with the connection each needs, the imports a file may use, how long builds take, and a complete one-file example. Read it before writing a Scraper's source.",
    success: Schema.String,
  }).annotate(Tool.Readonly, true),
  Tool.make("check_scraper", {
    ...answers,
    description: `Typecheck and bundle a Scraper on the instance without deploying it. files maps relative .ts paths to their source: the Release file, whose default export is Deployment.worker({ ... }), plus every local file it imports by relative path. Name the Release file as entry when there is more than one file. get_authoring_guide lists the imports a file may use. A passed build names the Release's scraper id and revision, and deploy_build deploys it by its buildId; a failed one carries the TypeScript diagnostics. ${buildTimes}`,
    parameters: Schema.Struct(source),
    success: BuildStatus,
  }).annotate(Tool.Readonly, true),
  Tool.make("deploy_build", {
    ...answers,
    description: `Deploy the Release a passed check_scraper or deploy_scraper build bundled, by its buildId, without uploading or building the source again, replacing the installed Release with the same scraper id. A build still running answers status running: call deploy_build again with the same buildId once get_build shows it passed. A failed build deploys nothing. Calling again with the same buildId never deploys it twice. ${commandNote}`,
    parameters: Schema.Struct({ buildId, force: command.force }),
    success: BuildStatus,
  })
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.Destructive, true),
  Tool.make("deploy_scraper", {
    ...answers,
    description: `Build a Scraper like check_scraper and deploy the Release it built, replacing the installed Release with the same scraper id. Status running, or a deployment whose status is pending, means poll get_build with its buildId until the build failed or its deployment is active: a running build deploys on the first get_build that sees it pass. Calling again with the same files returns the same build and never deploys it twice. ${buildTimes}`,
    parameters: Schema.Struct({ ...source, force: command.force }),
    success: BuildStatus,
  })
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.Destructive, true),
  Tool.make("get_build", {
    ...answers,
    description:
      "Read a build by buildId: running, passed or failed with its diagnostics, the Release's scraper id and revision, and for a deploying build its deployment. Polling a passed deploying build hands it to the deployment controller if it has not been yet.",
    parameters: Schema.Struct({ buildId }),
    success: BuildStatus,
  }).annotate(Tool.Readonly, true),
  Tool.make("remove_scraper", {
    ...answers,
    description: `Remove an installed Release from the instance by its scraper id. Its stored results stay. ${commandNote}`,
    parameters: Schema.Struct(command),
    success: DeploymentStatus,
  }).annotate(Tool.Destructive, true),
  Tool.make("rollback_scraper", {
    ...answers,
    description: `Reinstall a Release that a later deploy replaced: the latest one, or the latest with the given revision. deployment_history lists the targets. ${commandNote}`,
    parameters: Schema.Struct({
      ...command,
      revision: Schema.optionalKey(Schema.NonEmptyString),
    }),
    success: DeploymentStatus,
  }).annotate(Tool.Destructive, true),
  Tool.make("list_deployments", {
    ...answers,
    description:
      "Read the instance's deployment state: the generation, the platformDigest, a pendingDeploymentId, every installed Release with its id, revision, digest, deployedAt (epoch milliseconds), deploymentId and deployedBy (null when unrecorded), and activeRuns, the active Runs per Scraper (null when the release Worker does not answer).",
    success: Schema.JsonObject,
  }).annotate(Tool.Readonly, true),
  Tool.make("get_deployment", {
    ...answers,
    description:
      "Read a deployment by deploymentId, such as the one a deploying build names: pending or active, the generation it installs and its Worker versionId. Reading reconciles a pending deployment with Cloudflare.",
    parameters: Schema.Struct({ deploymentId }),
    success: DeploymentStatus,
  }).annotate(Tool.Readonly, true),
  Tool.make("list_connections", {
    ...answers,
    description:
      'Read the connections this token\'s Releases can use: each provider\'s key the instance holds, with provider, name, owner and shared. A Run uses the personal connection of whoever deployed its Release, else the shared one with the requested name. A Layer such as browserUse({ connection: "name" }) asks for a name, "default" unless given; a name this token cannot reach fails the build\'s typecheck. create_connection adds or changes one.',
    success: ConnectionList,
  }).annotate(Tool.Readonly, true),
  Tool.make("create_connection", {
    ...answers,
    description:
      "Add a connection, or change one by naming an existing one, which replaces its key and settings. The key never passes through this call: the answer carries a url, valid for 30 minutes and usable once, where the person who holds the key enters it. Give them the url, then call get_connection_request with the requestId until status is connected or expired. A provider without a key, browser-run, connects at once with status connected. settings are the provider's other values: url for a self-hosted Firecrawl, account (required) for workers-ai, groups, hostname or port for apify-proxy. shared: true lets every token's Releases use it and needs the default deployer token.",
    parameters: Schema.Struct({
      name: Schema.optionalKey(
        ConnectionName.annotate({
          description:
            "The connection's name; without it default, then default-2, default-3 and so on. Naming an existing connection of this token replaces it once the key is entered.",
        })
      ),
      provider: ConnectionProvider,
      settings: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      shared: Schema.optionalKey(Schema.Boolean),
    }),
    success: ConnectionLink,
  }),
  Tool.make("get_connection_request", {
    ...answers,
    description:
      "Read a create_connection request by requestId: pending with its url while the person has not entered the key, connected with the stored connection, or expired.",
    parameters: Schema.Struct({ requestId: Schema.NonEmptyString }),
    success: ConnectionLink,
  }).annotate(Tool.Readonly, true),
  Tool.make("remove_connection", {
    ...answers,
    description:
      "Remove a connection and its key by provider and name. Releases that used it switch on their next call, to the shared connection of that name or to none. owner removes another token's connection, which only the default deployer token may.",
    parameters: Schema.Struct({
      name: ConnectionName,
      owner: Schema.optionalKey(Schema.NonEmptyString),
      provider: ConnectionProvider,
    }),
    success: ConnectionEntry,
  }).annotate(Tool.Destructive, true),
  Tool.make("deployment_history", {
    ...answers,
    description:
      "Read the retained deployments, newest first: platforms, the platform digests, and releases, from each Scraper id to its retained Releases with revision, digest, deployedAt, deploymentId and deployedBy. These are the targets rollback_scraper chooses from.",
    success: Schema.JsonObject,
  }).annotate(Tool.Readonly, true)
);

const instructions =
  "Builds, deploys, removes and rolls back Scrapers on this private instance from their TypeScript source. Read get_authoring_guide before writing a Scraper. check_scraper typechecks and bundles, and deploy_build deploys a passed build by its buildId; deploy_scraper does both in one call. Builds answer a buildId to poll with get_build while the status is running. remove_scraper and rollback_scraper change the installed Releases; list_deployments, get_deployment and deployment_history read them, list_connections reads the provider connections a Release can use; create_connection answers a link where the person enters a provider key, get_connection_request tells when they did, and remove_connection removes one. deploy_build, deploy_scraper, remove_scraper and rollback_scraper change production. Running Scrapers is not part of this server: use /mcp with a run token.";

export const serveDeployMcp = Effect.fn("Instance.deployMcp")(
  function* serveDeployMcp(
    route: BuildRoute,
    request: Request
  ): Effect.fn.Return<Response, Error> {
    if (route.deployers.length === 0) {
      return notInitialized();
    }

    const token = yield* authorizedToken(request, route.deployers);

    if (Option.isNone(token) || !deploysAny(token.value)) {
      return unauthorized();
    }

    const authorization = request.headers.get("authorization") ?? "";

    const send = <S extends Schema.Top & { readonly DecodingServices: never }>(
      path: string,
      body: string | null,
      success: S,
      method: "DELETE" | "GET" = "GET"
    ) => {
      const headers = { authorization, "content-type": "application/json" };
      const { href } = new URL(path, request.url);

      const forwarded =
        body === null
          ? new Request(href, { headers, method })
          : new Request(href, { body, headers, method: "POST" });

      return (
        path.startsWith("/builds")
          ? serveBuildRequest(route, forwarded)
          : Effect.tryPromise({
              catch: () =>
                new McpFailure({
                  code: "unavailable",
                  reason: "The deployment controller did not answer",
                  status: 503,
                }),
              // oxlint-disable-next-line typescript/promise-function-async -- the controller is a Durable Object stub, a Promise boundary.
              try: () => route.controller(forwarded),
            })
      ).pipe(
        Effect.flatMap((response) =>
          Effect.tryPromise({
            catch: () =>
              new McpFailure({
                code: "instance_failure",
                reason: "The instance answered unreadable JSON",
                status: 502,
              }),
            // oxlint-disable-next-line typescript/promise-function-async -- json reads the response body, a Promise boundary.
            try: () => response.json(),
          }).pipe(
            Effect.flatMap((json) =>
              response.status === 200 || response.status === 202
                ? Schema.decodeUnknownEffect(success)(json).pipe(
                    Effect.mapError(
                      () =>
                        new McpFailure({
                          code: "instance_failure",
                          reason: "The instance answered an unexpected body",
                          status: 502,
                        })
                    )
                  )
                : Effect.fail(
                    Schema.decodeUnknownOption(ErrorBody)(json).pipe(
                      Option.match({
                        onNone: () =>
                          new McpFailure({
                            code: "instance_failure",
                            reason: JSON.stringify(json).slice(0, 4000),
                            status: response.status,
                          }),
                        onSome: ({ code, error }) =>
                          new McpFailure({
                            code,
                            reason: error,
                            status: response.status,
                          }),
                      })
                    )
                  )
            )
          )
        )
      );
    };

    const submit = Effect.fn("Instance.deployMcp.submit")(function* submit(
      verb: "remove" | "rollback",
      input: {
        readonly deploymentId?: string;
        readonly force?: boolean;
        readonly revision?: string;
        readonly scraperId: string;
      }
    ) {
      const { generation } = yield* send("/deployments", null, DeploymentState);

      const id =
        input.deploymentId ??
        `${verb}-${input.scraperId.slice(0, 60)}-${(generation ?? "initial").slice(0, 16)}`;

      return yield* send(`/deployments/${id}`, null, DeploymentStatus).pipe(
        Effect.catchIf(
          (failure) => failure.status === 404,
          () =>
            send(
              "/deployments",
              JSON.stringify({
                deploymentId: id,
                expectedGeneration: generation,
                force: input.force === true ? true : undefined,
                [verb]: input.scraperId,
                revision: verb === "rollback" ? input.revision : undefined,
              }),
              DeploymentStatus
            )
        )
      );
    });

    const handlers = tools.toLayer({
      check_scraper: (files) =>
        send("/builds", JSON.stringify(files), BuildStatus),
      create_connection: (input) =>
        send("/connections/requests", JSON.stringify(input), ConnectionLink),
      deploy_build: ({ buildId: id, force }) =>
        send(
          `/builds/${id}/deploy`,
          JSON.stringify({ force: force === true ? true : undefined }),
          BuildStatus
        ),
      deploy_scraper: (files) =>
        send(
          "/builds",
          JSON.stringify({ deploy: true, ...files }),
          BuildStatus
        ),
      deployment_history: () =>
        send("/deployments/history", null, Schema.JsonObject),
      get_authoring_guide: () => Effect.succeed(scraperGuide),
      get_build: ({ buildId: id }) => send(`/builds/${id}`, null, BuildStatus),
      get_connection_request: ({ requestId }) =>
        send(
          `/connections/requests/${encodeURIComponent(requestId)}`,
          null,
          ConnectionLink
        ),
      get_deployment: ({ deploymentId: id }) =>
        send(`/deployments/${id}`, null, DeploymentStatus),
      list_connections: () => send("/connections", null, ConnectionList),
      list_deployments: () =>
        send("/deployments?include=deployed,runs", null, Schema.JsonObject),
      remove_connection: ({ name, owner, provider }) =>
        send(
          `/connections/${provider}/${name}${owner === undefined ? "" : `?owner=${encodeURIComponent(owner)}`}`,
          null,
          ConnectionEntry,
          "DELETE"
        ),
      remove_scraper: (input) => submit("remove", input),
      rollback_scraper: (input) => submit("rollback", input),
    });

    return yield* serveMcp(
      request,
      { instructions, path: "/deploy-mcp" },
      McpServer.toolkit(tools).pipe(Layer.provide(handlers))
    );
  }
);
