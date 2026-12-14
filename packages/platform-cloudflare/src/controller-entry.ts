export const controllerEntry = `
import { DurableObject } from "cloudflare:workers";
import { Effect, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { deploymentService, DeploymentError } from "./deployment-service.js";
import { deploymentCloud } from "./deployment-cloud.js";
import { serveControllerObject, serveControllerWorker, serveDeploymentRequest } from "./deployment-http.js";
import { accessTokens } from "./bearer.js";
import { serveControllerMcp } from "./controller-mcp.js";
import { answerWhenServed } from "./release-served.js";

const run = effect => Effect.runPromise(effect);
const io = operation => Effect.tryPromise({try: operation, catch: () => new DeploymentError({message:"Deployment storage unavailable",status:503})});

export class DeploymentController extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.service = run(Effect.gen(function*() {
      const cloud = yield* deploymentCloud({accountId:env.DEPLOY_ACCOUNT_ID,workerName:env.DEPLOY_WORKER_NAME,token:Redacted.make(env.DEPLOY_API_TOKEN)});
      return yield* deploymentService({
        get: key => io(() => ctx.storage.get(key)),
        put: (key,value) => io(() => ctx.storage.put(key,value)),
        commit: entries => io(() => ctx.storage.put(entries)),
        list: prefix => io(async () => Object.fromEntries(await ctx.storage.list({prefix}))),
      }, {
        get: key => io(async () => {const object=await env.DeploymentArtifacts.get(key);return object===null?undefined:object.text()}),
        put: (key,value) => io(() => env.DeploymentArtifacts.put(key,value)).pipe(Effect.asVoid),
      }, cloud, {
        active: Effect.tryPromise({try: () => env.RELEASE.activeRuns(), catch: () => new DeploymentError({message:"Active Runs unknown",status:503})}),
        stop: reason => Effect.tryPromise({try: () => env.RELEASE.stopRuns(reason), catch: () => new DeploymentError({message:"Active Runs could not be stopped",status:503})}).pipe(Effect.asVoid),
        heldKeys: bindings => Effect.tryPromise({try: () => env.RELEASE.heldKeys(bindings), catch: () => new DeploymentError({message:"Connection keys unknown",status:503})}),
      });
    }).pipe(Effect.provide(FetchHttpClient.layer)));
  }
  async generation() {
    return run(Effect.map((await this.service).catalog(), state => state.generation));
  }
  async access() {
    return run((await this.service).access);
  }
  async fetch(request) {
    const service = await this.service;
    return run(serveControllerObject(service, request, Effect.promise(async () => {
      const deployers = accessTokens(this.env.ADMIN_TOKEN_SHA256, await this.access());
      if (deployers.length === 0 || !this.env.DEPLOY_API_TOKEN) return Response.json({code:'controller_not_initialized',error:'Controller not initialized'},{status:503});
      return run(serveDeploymentRequest(service, request, deployers, code => this.env.RELEASE.identify(code)));
    })));
  }
}

const deploymentsOf = env => env.DEPLOYMENTS.get(env.DEPLOYMENTS.idFromName('instance'));
// A release Worker from before 0.14 has no generation method and cannot tell.
const serving = env => Effect.tryPromise(() => env.RELEASE.generation().catch(error => {
  if (String(error?.message ?? error).includes('does not implement')) return undefined;
  throw error;
}));
const controllerOf = env => async request => run(answerWhenServed(await deploymentsOf(env).fetch(request), serving(env), Effect.tryPromise(() => deploymentsOf(env).generation())));

const mcp = async (request, env) => {
  const deployers = accessTokens(env.ADMIN_TOKEN_SHA256, await deploymentsOf(env).access());
  return run(serveControllerMcp({
    controller: controllerOf(env),
    release: forwarded => env.RELEASE.fetch(forwarded),
    deployers,
  }, request));
};

export default {
  async fetch(request, env) {
    return run(serveControllerWorker({
      controller: controllerOf(env),
      dashboard: env.DASHBOARD ? forwarded => env.DASHBOARD.fetch(forwarded) : undefined,
      mcp: forwarded => mcp(forwarded, env),
      release: forwarded => env.RELEASE.fetch(forwarded),
    }, request));
  },
};
`;
