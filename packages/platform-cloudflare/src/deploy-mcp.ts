import { BuildRequest, BuildStatus } from "@scwrap/deploy/protocol";
import { Effect, Layer, Option, Schema } from "effect";
import { McpServer, Tool, Toolkit } from "effect/ai";

import { authorizedToken } from "./bearer.js";
import { serveBuildRequest } from "./build-route.js";
import type { BuildRoute } from "./build-route.js";
import { notInitialized, unauthorized } from "./error-body.js";
import { serveMcp } from "./instance-mcp.js";

class BuildFailure extends Schema.TaggedError<BuildFailure>()("BuildFailure", {
  reason: Schema.String,
  status: Schema.Int,
}) {}

const answers = { failure: BuildFailure, failureMode: "return" } as const;

const source = {
  entry: BuildRequest.fields.entry,
  files: BuildRequest.fields.files,
};

const tools = Toolkit.make(
  Tool.make("check_scraper", {
    ...answers,
    description:
      "Typecheck and bundle a Scraper on the instance without deploying it. files maps relative .ts paths to their source: the Release file, whose default export is Deployment.worker({ ... }), plus every local file it imports by relative path. Name the Release file as entry when there is more than one file. Imports are limited to effect and the @scwrap SDKs. A passed build names the Release's scraper id and revision; a failed one carries the TypeScript diagnostics. A cold build can take a minute: status running means poll get_build with its buildId.",
    parameters: Schema.Struct(source),
    success: BuildStatus,
  }).annotate(Tool.Readonly, true),
  Tool.make("deploy_scraper", {
    ...answers,
    description:
      "Build a Scraper like check_scraper and deploy the Release it built, replacing the installed Release with the same scraper id. Status running, or a deployment whose status is pending, means poll get_build with its buildId until the build failed or its deployment is active: a running build deploys on the first get_build that sees it pass. Calling again with the same files returns the same build and never deploys it twice. force stops the instance's active Runs before the deploy instead of letting them finish on the version they started on.",
    parameters: Schema.Struct({
      ...source,
      force: BuildRequest.fields.force,
    }),
    success: BuildStatus,
  }).annotate(Tool.Idempotent, true),
  Tool.make("get_build", {
    ...answers,
    description:
      "Read a build by buildId: running, passed or failed with its diagnostics, the Release's scraper id and revision, and for a deploying build its deployment. Polling a passed deploying build hands it to the deployment controller if it has not been yet.",
    parameters: Schema.Struct({
      buildId: Schema.String.check(Schema.isPattern(/^[\w-]{1,128}$/u)),
    }),
    success: BuildStatus,
  }).annotate(Tool.Readonly, true)
);

const instructions =
  "Builds and deploys Scrapers on this private instance from their TypeScript source. check_scraper typechecks and bundles; deploy_scraper does the same and installs the Release; both answer a buildId to poll with get_build while the status is running or the deployment pending. Running Scrapers is not part of this server: use /mcp with a run token.";

export const serveDeployMcp = Effect.fn("Instance.deployMcp")(
  function* serveDeployMcp(
    route: BuildRoute,
    request: Request
  ): Effect.fn.Return<Response, Error> {
    if (route.deployers.length === 0) {
      return notInitialized();
    }

    if (Option.isNone(yield* authorizedToken(request, route.deployers))) {
      return unauthorized();
    }

    const authorization = request.headers.get("authorization") ?? "";

    const send = (path: string, body: typeof BuildRequest.Type | null) =>
      serveBuildRequest(
        route,
        new Request(new URL(path, request.url).href, {
          body: body === null ? null : JSON.stringify(body),
          headers: { authorization, "content-type": "application/json" },
          method: body === null ? "GET" : "POST",
        })
      ).pipe(
        Effect.flatMap((response) =>
          Effect.tryPromise({
            catch: () =>
              new BuildFailure({
                reason: "The build answered unreadable JSON",
                status: 502,
              }),
            // oxlint-disable-next-line typescript/promise-function-async -- json reads the response body, a Promise boundary.
            try: () => response.json(),
          }).pipe(
            Effect.flatMap((json) =>
              response.status === 200 || response.status === 202
                ? Schema.decodeUnknownEffect(BuildStatus)(json).pipe(
                    Effect.mapError(
                      () =>
                        new BuildFailure({
                          reason: "The build answered an unexpected body",
                          status: 502,
                        })
                    )
                  )
                : Effect.fail(
                    new BuildFailure({
                      reason: JSON.stringify(json).slice(0, 4000),
                      status: response.status,
                    })
                  )
            )
          )
        )
      );

    const handlers = tools.toLayer({
      check_scraper: (files) => send("/builds", files),
      deploy_scraper: (files) => send("/builds", { deploy: true, ...files }),
      get_build: ({ buildId }) => send(`/builds/${buildId}`, null),
    });

    return yield* serveMcp(
      request,
      { instructions, path: "/deploy-mcp" },
      McpServer.toolkit(tools).pipe(Layer.provide(handlers))
    );
  }
);
