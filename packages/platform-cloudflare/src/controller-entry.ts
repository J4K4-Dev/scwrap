export const controllerEntry = `
import { DurableObject } from "cloudflare:workers";
import { Effect, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { deploymentService, DeploymentError } from "./deployment-service.js";
import { deploymentCloud } from "./deployment-cloud.js";
import { callerHeader, serveConnectForm, serveDeploymentRequest, serveTokenLink } from "./deployment-http.js";
import { accessTokens } from "./bearer.js";
import { serveBuildRequest } from "./build-route.js";
import { serveControllerMcp } from "./controller-mcp.js";
import { answerWhenServed } from "./release-served.js";

const run = effect => Effect.runPromise(effect);
const io = operation => Effect.tryPromise({try: operation, catch: () => new DeploymentError({message:"Deployment storage unavailable",status:503})});

const buildKey = 'builds/';
const keptBuilds = 200;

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
        put: (key,value,customMetadata) => io(() => env.DeploymentArtifacts.put(key,value,customMetadata===undefined?undefined:{customMetadata})).pipe(Effect.asVoid),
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
  async recordBuild(build) {
    const key = buildKey + build.buildId;
    const kept = await this.ctx.storage.get(key);
    if (kept === undefined && build.submittedAt === undefined) return;
    await this.ctx.storage.put(key, {...kept, ...build});
    if (kept !== undefined) return;
    const builds = [...(await this.ctx.storage.list({prefix: buildKey})).values()].sort((left, right) => right.submittedAt - left.submittedAt);
    if (builds.length > keptBuilds) await this.ctx.storage.delete(builds.slice(keptBuilds).map(old => buildKey + old.buildId));
  }
  async builds() {
    return [...(await this.ctx.storage.list({prefix: buildKey})).values()];
  }
  async fetch(request) {
    if (new URL(request.url).pathname.startsWith('/connect/')) return run(serveConnectForm(await this.service, request));
    if (new URL(request.url).pathname.startsWith('/t/')) return run(serveTokenLink(await this.service, request));
    const deployers = accessTokens(this.env.ADMIN_TOKEN_SHA256, await this.access());
    if (deployers.length === 0 || !this.env.DEPLOY_API_TOKEN) return Response.json({code:'controller_not_initialized',error:'Controller not initialized'},{status:503});
    return run(serveDeploymentRequest(await this.service, request, deployers));
  }
}

const controllerPaths = ['/connect','/connections','/deployments','/platform-deployments','/secrets','/t','/tokens','/users'];
const dashboardPath = '/dashboard';

const deploymentsOf = env => env.DEPLOYMENTS.get(env.DEPLOYMENTS.idFromName('instance'));
// A release Worker from before 0.14 has no generation method and cannot tell.
const serving = env => Effect.tryPromise(() => env.RELEASE.generation().catch(error => {
  if (String(error?.message ?? error).includes('does not implement')) return undefined;
  throw error;
}));
const controllerOf = env => async request => run(answerWhenServed(await deploymentsOf(env).fetch(request), serving(env), Effect.tryPromise(() => deploymentsOf(env).generation())));
const buildsOf = env => ({list: () => deploymentsOf(env).builds(), record: build => deploymentsOf(env).recordBuild(build)});

const sourcesOf = env => ({
  get: async key => {const object=await env.DeploymentArtifacts.get(key);return object===null?null:object.text()},
  put: async (key,value,customMetadata) => {await env.DeploymentArtifacts.put(key,value,{customMetadata})},
});

const build = async (request, env, serve) => {
  if (!env.BUILDER || !env.TOOLCHAIN) return Response.json({code:'unavailable',error:'The instance has no builder'},{status:503});
  const deployers = accessTokens(env.ADMIN_TOKEN_SHA256, await deploymentsOf(env).access());
  return run(serve({
    builder: forwarded => env.BUILDER.fetch(forwarded),
    builds: buildsOf(env),
    controller: controllerOf(env),
    identify: code => env.RELEASE.identify(code),
    toolchain: env.TOOLCHAIN,
    deployers,
    sources: sourcesOf(env),
  }, request));
};

const mcp = async (request, env) => {
  const deployers = accessTokens(env.ADMIN_TOKEN_SHA256, await deploymentsOf(env).access());
  const noBuilder = async () => Response.json({code:'unavailable',error:'The instance has no builder'},{status:503});
  return run(serveControllerMcp({
    builder: env.BUILDER && env.TOOLCHAIN ? forwarded => env.BUILDER.fetch(forwarded) : noBuilder,
    builds: buildsOf(env),
    controller: controllerOf(env),
    identify: code => env.RELEASE.identify(code),
    release: forwarded => env.RELEASE.fetch(forwarded),
    toolchain: env.TOOLCHAIN ?? '',
    deployers,
    sources: sourcesOf(env),
  }, request));
};

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/builds' || pathname.startsWith('/builds/')) return build(request, env, serveBuildRequest);
    if (pathname === '/mcp') return mcp(request, env);
    if (env.DASHBOARD && pathname === dashboardPath) return Response.redirect(new URL(dashboardPath+'/', request.url).href, 308);
    if (env.DASHBOARD && pathname.startsWith(dashboardPath+'/')) return env.DASHBOARD.fetch(request);
    if (controllerPaths.some(path => pathname === path || pathname.startsWith(path+'/'))) {
      const external = new Request(request);
      external.headers.set(callerHeader, 'external');
      return controllerOf(env)(external);
    }
    return env.RELEASE.fetch(request);
  },
};
`;
