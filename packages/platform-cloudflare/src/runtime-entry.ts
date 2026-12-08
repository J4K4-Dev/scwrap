export const runtimeEntry = `
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import * as releases from "installed-releases.mjs";
const { installed, runtimeGeneration } = releases;
const aliases = releases.aliases ?? {};
import { Effect, Exit, FetchHttpClient, Layer, Redacted, Scope, SecureRandom } from "scwrap-sdk.mjs";
import { browserAccess, serveRuntimeRequest, ResultStorageFailure } from "./runtime.js";
import { activeRuns, runOwner, RunOwnerFailure } from "./run-owner.js";
import { idempotencyKeeper } from "./idempotency.js";
import { serveInstanceMcp } from "./instance-mcp.js";
import { RunnerFailure } from "./runner-protocol.js";
import { makeRunner } from "./runner-lifecycle.js";
import { forwardTraces, traceExport, withinRun } from "./tracing.js";
import { aiFetch, browserClose, browserOpen, firecrawlFetch, heldKeys, proxyFetch } from "./credentials.js";
import { sandboxContract, verifiedArtifact } from "./release-contract.js";
import { digest as artifactDigest } from "@scwrap/deploy/protocol";
import { accessTokens } from "./bearer.js";

const secureRandom = SecureRandom.make(size => crypto.getRandomValues(new Uint8Array(size)));
const run = effect => Effect.runPromise(effect.pipe(Effect.provideService(SecureRandom.SecureRandom, secureRandom)));
const traceTarget = async env => {
  if (!env.TRACES_URL) return undefined;
  const secret = binding => binding ? binding.get().catch(() => null) : '';
  const [headers, token] = await Promise.all([secret(env.TRACES_HEADERS), secret(env.TRACES_TOKEN)]);
  if (headers === null || token === null) return undefined;
  return {url:env.TRACES_URL,headers:JSON.parse(headers || '{}'),token:token ? Redacted.make(token) : undefined,protocol:env.TRACES_PROTOCOL};
};
const traced = async (env, ctx, effectFor, settle = close => ctx.waitUntil(close())) => {
  const target = await traceTarget(env);
  if (target === undefined) return run(effectFor(undefined));
  const scope = Scope.makeUnsafe();
  const tracer = await run(Layer.buildWithScope(traceExport(target,'scwrap-instance'),scope));
  try { return await run(effectFor({link:env.TRACES_LINK || undefined}).pipe(Effect.provideContext(tracer))) }
  finally { await settle(() => run(Scope.close(scope,Exit.void))) }
};
export class DeploymentController extends DurableObject {
  async fetch() {
    return new Response('Deployments are served by the controller Worker',{status:410});
  }
}

const verified = (env, key, digest) => run(verifiedArtifact(artifact => env.ARTIFACTS.get(artifact), key, digest)).catch(error => { throw new Error(String(error?.reason ?? error?.message ?? error)) });
const loadSandbox = (env, name, releaseCode, globalOutbound) => env.LOADER.get(name+'@'+__SANDBOX_DIGEST__+'@'+__SHARED_SDK_DIGEST__, async () => {
  const [code, shared] = await Promise.all([releaseCode(),verified(env,'sdk/'+__SHARED_SDK_DIGEST__+'.mjs',__SHARED_SDK_DIGEST__)]);
  return {
    compatibilityDate: '2026-11-12',
    compatibilityFlags: ['nodejs_compat'],
    mainModule: 'sandbox.mjs',
    modules: {'sandbox.mjs':{js:__SANDBOX_SOURCE__},'release.mjs':{js:code},'scwrap-sdk.mjs':{js:shared}},
    env: {},
    globalOutbound,
  };
}).getEntrypoint('Release');

const sandboxOf = (env, exports, spec) => () => {
  const scraperId = spec.identity.id;
  const release = loadSandbox(env, scraperId+'@'+spec.identity.digest, () => verified(env,'releases/'+spec.identity.digest+'.mjs',spec.identity.digest), exports.Egress({props:{scraperId}}));
  return {
    checkInput: input => release.checkInput(input),
    schemas: () => release.schemas(),
    maxRunDuration: () => release.maxRunDuration(),
    run: (input, {tokenName, deployedBy, connectionOwner, ...options}) => release.run(input, {...options, credentials:exports.Credentials({props:{runId:options.runId,scraperId,tokenName,deployedBy,connectionOwner,trace:options.trace}}), ...(env.TRACES_URL ? {traces:exports.Traces({props:{runId:options.runId,scraperId}}),tracesProtocol:env.TRACES_PROTOCOL||'http/json'} : {})}),
  };
};

const resultsOf = env => ({
  get:key=>Effect.tryPromise({try:async()=>{const object=await env.RESULTS.get(key);return object===null?null:object.text()},catch:()=>new ResultStorageFailure({operation:'get'})}),
  put:(key,value)=>Effect.tryPromise({try:()=>env.RESULTS.put(key,value),catch:()=>new ResultStorageFailure({operation:'put'})}).pipe(Effect.asVoid),
  list:(prefix,{cursor,limit})=>Effect.tryPromise({try:async()=>{const page=await env.RESULTS.list({prefix,limit,...(cursor?{cursor}:{})});return {keys:page.objects.map(object=>object.key),cursor:page.truncated?page.cursor:null}},catch:()=>new ResultStorageFailure({operation:'list'})}),
});
const sourcesOf = env => ({
  get:key=>Effect.tryPromise({try:async()=>{const object=await env.ARTIFACTS.get(key);return object===null?null:object.text()},catch:()=>new ResultStorageFailure({operation:'get'})}),
  list:prefix=>Effect.tryPromise({try:async()=>{const kept=[];let cursor;do{const page=await env.ARTIFACTS.list({prefix,include:['customMetadata'],...(cursor?{cursor}:{})});kept.push(...page.objects.map(object=>({key:object.key,metadata:object.customMetadata??{}})));cursor=page.truncated?page.cursor:undefined}while(cursor);return kept},catch:()=>new ResultStorageFailure({operation:'list'})}),
});
const objectCall = (env, name, url, body) => Effect.tryPromise({
  try: async () => {
    const object=env.RUNNER.get(env.RUNNER.idFromName(name));
    const response=await object.fetch(new Request(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}));
    if(!response.ok) throw Error('Run owner returned '+response.status);
    return response.status===204?undefined:response.json();
  },
  catch: () => new RunOwnerFailure({reason:'Run owner unavailable'}),
});
const ownersOf = env => ({
  start:(start,record)=>objectCall(env,'run-'+start.resultId,'http://owner/start',{run:start,record}).pipe(Effect.asVoid),
  settle:resultId=>objectCall(env,'run-'+resultId,'http://owner/settle',{resultId}).pipe(Effect.asVoid),
  claim:(scope,claim)=>objectCall(env,'idempotency-'+scope,'http://idempotency/claim',claim),
  release:(scope,resultId)=>objectCall(env,'idempotency-'+scope,'http://idempotency/release',{resultId}).pipe(Effect.asVoid),
});

export class Runner extends DurableObject {
  owner() {
    const ctx = this.ctx;
    const io = operation => Effect.tryPromise({try: operation, catch: () => new ResultStorageFailure({operation:'owner'})});
    return this.runOwner ??= runOwner({
      read: io(() => ctx.storage.get('run')),
      write: ownership => io(() => ctx.storage.put('run', ownership)),
      clear: io(() => ctx.storage.delete('run').then(() => ctx.storage.deleteAlarm())).pipe(Effect.asVoid),
      readSessions: io(() => ctx.storage.get('browserSessions')),
      writeSessions: sessions => io(() => sessions.length === 0 ? ctx.storage.delete('browserSessions') : ctx.storage.put('browserSessions', sessions)).pipe(Effect.asVoid),
      setAlarm: at => io(() => ctx.storage.setAlarm(at)),
    }, installed, {RESULTS:resultsOf(this.env),generation:runtimeGeneration,RELEASE_ENV:this.env.RELEASE_ENV,SCRAPER_SETTINGS:this.env.SCRAPER_SETTINGS,sandboxFor:spec=>sandboxOf(this.env,this.ctx.exports,spec),stopBrowserSession:(id,connection)=>browserClose(deskOf(this.env),id,connection).pipe(Effect.provide(FetchHttpClient.layer))});
  }
  keeper() {
    const ctx = this.ctx;
    const io = operation => Effect.tryPromise({try: operation, catch: () => new ResultStorageFailure({operation:'idempotency'})});
    return this.idempotencyKeeper ??= idempotencyKeeper({
      read: io(() => ctx.storage.get('claim')),
      write: claim => io(() => ctx.storage.put('claim', claim)),
      clear: io(() => ctx.storage.delete('claim').then(() => ctx.storage.deleteAlarm())).pipe(Effect.asVoid),
      setAlarm: at => io(() => ctx.storage.setAlarm(at)),
    });
  }
  async fetch(request) {
    const url = new URL(request.url);
    if (url.host === 'idempotency') {
      const body = await request.json();
      const keeper = this.keeper();
      if (url.pathname === '/claim') return Response.json(await run(keeper.claim(body)));
      await run(keeper.release(body));
      return new Response(null,{status:204});
    }
    if (url.host === 'owner') {
      const body = await request.json();
      const owner = this.owner();
      if (url.pathname === '/session-opened') return Response.json(await run(owner.sessionOpened(body)));
      await run(url.pathname === '/start' ? owner.start(body) : url.pathname === '/stop' ? owner.stop(String(body.reason)) : url.pathname === '/session-closed' ? owner.sessionClosed(String(body.id)) : owner.settle(String(body.resultId)));
      return new Response(null,{status:204});
    }
    return new Response(null,{status:404});
  }
  async alarm() {
    if (await this.ctx.storage.get('claim') !== undefined) return run(this.keeper().alarm);
    if (await this.ctx.storage.get('run') !== undefined || await this.ctx.storage.get('browserSessions') !== undefined) return traced(this.env, this.ctx, () => this.owner().alarm, close => close());
  }
}

const relayOf = env => env.PROXY_RELAY.get(env.PROXY_RELAY.idFromName('relay-'+__PROXY_RELAY_DIGEST__));
const deskOf = env => ({secret:name=>typeof env[name]==='string'?env[name]:undefined,relay:relayed=>relayOf(env).fetch(relayed)});
const sessionCall = (env, runId, path, body) => env.RUNNER.get(env.RUNNER.idFromName('run-'+runId)).fetch(new Request('http://owner/'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})).then(response => {
  if (!response.ok) throw Error('Run owner returned '+response.status);
  return path === 'session-opened' ? response.json() : undefined;
});
const answered = promise => promise.catch(error=>{throw new Error(String(error?.message??error))});
const fetching = effect => run(effect.pipe(Effect.provide(FetchHttpClient.layer)));
const identityOf = ({runId, scraperId, tokenName, deployedBy, connectionOwner}) => ({runId,scraperId,tokenName:tokenName ?? 'default',deployedBy:deployedBy ?? null,connectionOwner:connectionOwner ?? null});
const atDesk = (entrypoint, effect, settle) => answered(traced(entrypoint.env, entrypoint.ctx, () => withinRun(entrypoint.ctx.props.trace)(effect.pipe(Effect.provide(FetchHttpClient.layer))), settle));
export class Credentials extends WorkerEntrypoint {
  async proxyFetch(connection, request, route) {
    let ended;
    const bodyEnded = new Promise(resolve => { ended = resolve });
    return atDesk(this, proxyFetch(deskOf(this.env),identityOf(this.ctx.props),connection,request,route,() => ended()), close => this.ctx.waitUntil(bodyEnded.then(close)));
  }
  async aiFetch(connection, request) {
    return atDesk(this, aiFetch(deskOf(this.env),identityOf(this.ctx.props),connection,request,forwarded=>fetch(forwarded)));
  }
  async firecrawlFetch(connection, request) {
    return atDesk(this, firecrawlFetch(deskOf(this.env),identityOf(this.ctx.props),connection,request,forwarded=>fetch(forwarded)));
  }
  async browserOpen(provider, connection, options) {
    const {runId} = this.ctx.props;
    const record = session => Effect.tryPromise(() => sessionCall(this.env,runId,'session-opened',session)).pipe(Effect.map(recorded => recorded === true));
    const opened = await atDesk(this, browserOpen(deskOf(this.env),identityOf(this.ctx.props),provider,connection,options,record));
    return {session:this.ctx.exports.BrowserSession({props:{...this.ctx.props,cdpUrl:opened.cdpUrl,connection:opened.connection,label:opened.label,id:opened.id,openedAt:Date.now()}}),sessionId:opened.id};
  }
}
export class Traces extends WorkerEntrypoint {
  async fetch(request) {
    const target = await traceTarget(this.env);
    if (target === undefined) return new Response(null,{status:204});
    const body = new Uint8Array(await request.arrayBuffer());
    return new Response(null,{status:await fetching(forwardTraces(target,body))});
  }
}
export class BrowserSession extends WorkerEntrypoint {
  async fetch(request) {
    const {cdpUrl} = this.ctx.props;
    return cdpUrl === null ? this.env.BROWSER.fetch(request) : fetch(cdpUrl.replace(/^ws/,'http'),{headers:{Upgrade:'websocket'}});
  }
  async close() {
    const {connection, id, label, openedAt, runId} = this.ctx.props;
    await atDesk(this, browserClose(deskOf(this.env),id,connection,{identity:identityOf(this.ctx.props),label,openedAt}));
    if (id !== null) await sessionCall(this.env,runId,'session-closed',{id}).catch(() => undefined);
  }
}

export class Egress extends WorkerEntrypoint {
  fetch(request) {
    return fetch(request);
  }
  async connect(socket) {
    await socket.close();
  }
}

export class ProxyRelay extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const failure = reason => () => new RunnerFailure({reason});
    const port = () => ctx.container.getTcpPort(8080);
    this.relay = run(makeRunner({
      running: Effect.sync(() => ctx.container.running),
      start: Effect.tryPromise({try: async () => {
        await ctx.container.start({image:'cloudflare/debian-trixie',instance:'basic',enableInternet:true,entrypoint:['node','--input-type=module','-e',__PROXY_RELAY_SOURCE__]});
      }, catch: failure('Proxy relay start failed')}),
      probe: Effect.tryPromise(()=>port().fetch('http://relay/health')).pipe(Effect.filterOrFail(response=>response.ok,()=>new Error('Proxy relay not ready')),Effect.mapError(failure('Proxy relay not ready')),Effect.asVoid),
      forward: request => Effect.tryPromise({try: () => port().fetch(request), catch: failure('Proxy relay request failed')}),
      destroy: Effect.tryPromise({try: () => ctx.container.destroy(), catch: failure('Proxy relay stop failed')}),
      keepAlive: Effect.tryPromise({try: () => ctx.storage.setAlarm(Date.now()+600000), catch: failure('Proxy relay alarm failed')}),
    }, 64));
  }
  async fetch(request) {
    return run((await this.relay).serve(request));
  }
  async alarm() {
    await run((await this.relay).alarm);
  }
}

const apiPaths = ['/scrapers','/results','/mcp'];
export default class extends WorkerEntrypoint {
  async identify(code) {
    const digest = await run(artifactDigest(code));
    const identity = await loadSandbox(this.env, 'identify@'+digest, async () => code, null).identity();
    return identity;
  }
  generation() {
    return runtimeGeneration;
  }
  async activeRuns() {
    return run(activeRuns(resultsOf(this.env), Object.keys(installed)));
  }
  heldKeys(bindings) {
    return heldKeys(deskOf(this.env).secret, bindings);
  }
  async stopRuns(reason) {
    const runs = await this.activeRuns();
    await Promise.all(runs.map(active => run(objectCall(this.env,'run-'+active.resultId,'http://owner/stop',{reason}))));
    return runs.length;
  }
  async fetch(request) {
    const env = this.env;
    const ctx = this.ctx;
    const url = new URL(request.url);
    if ((request.method==='GET'||request.method==='HEAD') && !apiPaths.some(path=>url.pathname===path||url.pathname.startsWith(path+'/'))) {
      return env.REDIRECT_ORIGIN ? Response.redirect(env.REDIRECT_ORIGIN+url.pathname+url.search, 301) : new Response('Not found',{status:404});
    }
    const cors = browserAccess(env.BROWSER_ORIGINS, request);
    if (cors !== undefined && request.method === 'OPTIONS') return new Response(null,{status:204,headers:cors});
    const runtimeEnv = traces => ({RESULTS:resultsOf(env),resultRetentionDays:Number(env.RESULT_RETENTION_DAYS ?? 30),runTokens:accessTokens(env.ADMIN_TOKEN_SHA256,env.ACCESS),aliases,owners:ownersOf(env),sandbox:spec=>sandboxContract(sandboxOf(env,ctx.exports,spec)),sources:sourcesOf(env),traces});
    if (url.pathname === '/mcp') {
      return traced(env, ctx, traces => serveInstanceMcp(installed,runtimeGeneration,request,runtimeEnv(traces)));
    }
    const response = await traced(env, ctx, traces => serveRuntimeRequest(installed,runtimeGeneration,request,runtimeEnv(traces)));
    for (const [name, value] of Object.entries(cors ?? {})) response.headers.set(name, value);
    return response;
  }
}
`;
