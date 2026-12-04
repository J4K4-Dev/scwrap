export const controllerEntry = `
import { DurableObject } from "cloudflare:workers";
import { Effect, Option, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { deploymentService, DeploymentError } from "./deployment-service.js";
import { deploymentCloud } from "./deployment-cloud.js";
import { serveDeploymentRequest } from "./deployment-http.js";
import { accessTokens, authorizedToken } from "./bearer.js";
import { unauthorized } from "./error-body.js";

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
      }, {
        get: key => io(async () => {const object=await env.DeploymentArtifacts.get(key);return object===null?undefined:object.text()}),
        put: (key,value) => io(() => env.DeploymentArtifacts.put(key,value)).pipe(Effect.asVoid),
      }, cloud, {
        active: Effect.tryPromise({try: () => env.RELEASE.activeRuns(), catch: () => new DeploymentError({message:"Active Runs unknown",status:503})}),
        stop: reason => Effect.tryPromise({try: () => env.RELEASE.stopRuns(reason), catch: () => new DeploymentError({message:"Active Runs could not be stopped",status:503})}).pipe(Effect.asVoid),
      });
    }).pipe(Effect.provide(FetchHttpClient.layer)));
  }
  async fetch(request) {
    const deployers = accessTokens(this.env).deployer;
    if (deployers.length === 0 || !this.env.DEPLOY_API_TOKEN) return Response.json({code:'controller_not_initialized',error:'Controller not initialized'},{status:503});
    return run(serveDeploymentRequest(await this.service, request, deployers));
  }
}

const controllerPaths = ['/deployments','/platform-deployments','/secrets'];

const build = async (request, env) => {
  if (Option.isNone(await run(authorizedToken(request, accessTokens(env).deployer)))) return unauthorized();
  if (!env.BUILDER || !env.TOOLCHAIN) return Response.json({code:'unavailable',error:'The instance has no builder'},{status:503});
  const forwarded = new Request(request);
  forwarded.headers.delete('authorization');
  forwarded.headers.set('x-scwrap-toolchain', env.TOOLCHAIN);
  return env.BUILDER.fetch(forwarded);
};

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/builds' || pathname.startsWith('/builds/')) return build(request, env);
    if (controllerPaths.some(path => pathname === path || pathname.startsWith(path+'/'))) {
      return env.DEPLOYMENTS.get(env.DEPLOYMENTS.idFromName('instance')).fetch(request);
    }
    return env.RELEASE.fetch(request);
  },
};
`;
