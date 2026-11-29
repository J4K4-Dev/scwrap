export const runtimeEntry = `
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { installed, runtimeGeneration } from "installed-releases.mjs";
import { Crypto, Effect, Exit, FetchHttpClient, Layer, Option, Redacted, Scope, Stream, HttpTraceContext } from "scwrap-sdk.mjs";
import { serveRuntimeRequest, ResultStorageFailure } from "./runtime.js";
import { runOwner, RunOwnerFailure } from "./run-owner.js";
import { idempotencyKeeper } from "./idempotency.js";
import { serveInstanceMcp } from "./instance-mcp.js";
import { readRunnerItems, RunnerFailure } from "./runner-protocol.js";
import { makeRunner } from "./runner-lifecycle.js";
import { traceExport } from "./tracing.js";
import { aiFetch, browserClose, browserOpen, proxyFetch, sandboxSettings } from "./credentials.js";
import { sandboxContract, sandboxItems } from "./release-contract.js";
import { accessTokens, acceptsSecret } from "./bearer.js";

const cryptoService = Crypto.make({
  randomBytes: size => crypto.getRandomValues(new Uint8Array(size)),
  digest: (algorithm, bytes) => Effect.promise(() => crypto.subtle.digest(algorithm, bytes).then(value => new Uint8Array(value))),
});
const run = effect => Effect.runPromise(effect.pipe(Effect.provideService(Crypto.Crypto, cryptoService)));
const traced = async (env, ctx, effect, settle = closing => ctx.waitUntil(closing)) => {
  const token = env.TRACES_TOKEN ? await env.TRACES_TOKEN.get().catch(() => null) : null;
  if (!token) return run(effect);
  const scope = Scope.makeUnsafe();
  const tracer = await run(Layer.buildWithScope(traceExport({url:env.TRACES_URL,dataset:env.TRACES_DATASET,token:Redacted.make(token)},'scwrap-instance'),scope));
  try { return await run(effect.pipe(Effect.provideContext(tracer))) }
  finally { await settle(run(Scope.close(scope,Exit.void))) }
};
export class DeploymentController extends DurableObject {
  async fetch() {
    return new Response('Deployments are served by the controller Worker',{status:410});
  }
}

const bootstrap = \
"const fs=require('node:fs');const cp=require('node:child_process');const crypto=require('node:crypto');(async()=>{const r=await fetch(process.env.ORIGIN+'/internal/runtime/'+process.env.RUNTIME_DIGEST,{headers:{authorization:'Bearer '+process.env.RUNNER_TOKEN}});if(!r.ok)throw Error('Runtime download '+r.status);const data=Buffer.from(await r.arrayBuffer());if(crypto.createHash('sha256').update(data).digest('hex')!==process.env.RUNTIME_DIGEST)throw Error('Runtime digest mismatch');fs.mkdirSync('/app',{recursive:true});fs.writeFileSync('/app/runtime.tar.gz',data);cp.execFileSync('tar',['xzf','/app/runtime.tar.gz','-C','/app']);process.chdir('/app');await import('/app/runner.mjs')})().catch(e=>{console.error('Runner bootstrap failed: '+String(e&&e.message||e));process.exit(1)})";

const hexOf = async text => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text))),byte=>byte.toString(16).padStart(2,'0')).join('');
const sandboxOf = (env, exports, spec, runId) => () => env.LOADER.get(spec.identity.id+'@'+spec.identity.digest+(runId===undefined?'':'@'+runId), async () => {
  const verified = async (key, digest) => {
    const object = await env.ARTIFACTS.get(key);
    if (!object) throw Error('Missing artifact '+key);
    const text = await object.text();
    if (await hexOf(text) !== digest) throw Error('Artifact digest mismatch: '+key);
    return text;
  };
  const [code, shared] = await Promise.all([verified('releases/'+spec.identity.digest+'.mjs',spec.identity.digest),verified('sdk/'+__SHARED_SDK_DIGEST__+'.mjs',__SHARED_SDK_DIGEST__)]);
  const scraperId = spec.identity.id;
  return {
    compatibilityDate: '2026-11-12',
    compatibilityFlags: ['nodejs_compat'],
    mainModule: 'sandbox.mjs',
    modules: {'sandbox.mjs':{js:__SANDBOX_SOURCE__},'release.mjs':{js:code},'scwrap-sdk.mjs':{js:shared}},
    env: runId === undefined ? {} : {CONFIG:JSON.stringify(await run(sandboxSettings(env.RELEASE_ENV))),CREDENTIALS:exports.Credentials({props:{runId,scraperId}})},
    globalOutbound: exports.Egress({props:{scraperId}}),
  };
}).getEntrypoint('Release');

const resultsOf = env => ({
  get:key=>Effect.tryPromise({try:async()=>{const object=await env.RESULTS.get(key);return object===null?null:object.text()},catch:()=>new ResultStorageFailure({operation:'get'})}),
  put:(key,value)=>Effect.tryPromise({try:()=>env.RESULTS.put(key,value),catch:()=>new ResultStorageFailure({operation:'put'})}).pipe(Effect.asVoid),
  list:(prefix,{cursor,limit})=>Effect.tryPromise({try:async()=>{const page=await env.RESULTS.list({prefix,limit,...(cursor?{cursor}:{})});return {keys:page.objects.map(object=>object.key),cursor:page.truncated?page.cursor:null}},catch:()=>new ResultStorageFailure({operation:'list'})}),
});
const secretsKey = async env => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode([env.RUNNER_TOKEN,env.BROWSER_USE_API_KEY??'',env.RUNNER_ENV??''].join('\\0')))).slice(0,8),byte=>byte.toString(16).padStart(2,'0')).join('');
const runNodeOf = env => (spec,input,runId) => Stream.unwrap(Effect.flatMap(Effect.option(Effect.currentSpan),span=>Effect.tryPromise(async()=>{
  const object=await env.ARTIFACTS.get('releases/'+spec.identity.nodeDigest+'.node.mjs');
  if(!object) throw Error('Missing Node release');
  const runner=env.RUNNER.get(env.RUNNER.idFromName('runtime-'+__RUNTIME_DIGEST__+'-'+(await secretsKey(env))+'-'+spec.identity.id));
  const response=await runner.fetch(new Request('http://container/run',{method:'POST',headers:{authorization:'Bearer '+env.RUNNER_TOKEN,'content-type':'application/json',...(Option.isSome(span)?HttpTraceContext.toHeaders(span.value):{})},body:JSON.stringify({input,runId,code:await object.text(),digest:spec.identity.nodeDigest})}));
  return readRunnerItems(response);
})));
const objectCall = (env, name, url, body) => Effect.tryPromise({
  try: async () => {
    const object=env.RUNNER.get(env.RUNNER.idFromName(name));
    const response=await object.fetch(new Request(url,{method:'POST',headers:{authorization:'Bearer '+env.RUNNER_TOKEN,'content-type':'application/json'},body:JSON.stringify(body)}));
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
  constructor(ctx, env) {
    super(ctx, env);
    const failure = reason => () => new RunnerFailure({reason});
    const port = () => ctx.container.getTcpPort(8080);
    this.runner = run(makeRunner({
      running: Effect.sync(() => ctx.container.running),
      start: Effect.tryPromise({try: async () => {
        const tracesToken = env.TRACES_TOKEN ? await env.TRACES_TOKEN.get().catch(() => null) : null;
        await ctx.container.start({image:'cloudflare/debian-trixie',instance:'lite',enableInternet:true,entrypoint:['node','-e',bootstrap],env:{...JSON.parse(env.RUNNER_ENV??'{}'),...(env.BROWSER_USE_API_KEY?{BROWSER_USE_API_KEY:env.BROWSER_USE_API_KEY}:{}),...(tracesToken?{TRACES_TOKEN:tracesToken,TRACES_URL:env.TRACES_URL,TRACES_DATASET:env.TRACES_DATASET}:{}),ORIGIN:env.INSTANCE_URL,RUNNER_TOKEN:env.RUNNER_TOKEN,RUNTIME_DIGEST:__RUNTIME_DIGEST__}});
      }, catch: failure('Runner start failed')}),
      probe: Effect.tryPromise(()=>port().fetch('http://container/health')).pipe(Effect.filterOrFail(response=>response.ok,()=>new Error('Runner not ready')),Effect.mapError(failure('Runner not ready')),Effect.asVoid),
      forward: request => Effect.tryPromise({try: () => port().fetch(request), catch: failure('Runner request failed')}),
      destroy: Effect.tryPromise({try: () => ctx.container.destroy(), catch: failure('Runner stop failed')}),
      keepAlive: Effect.tryPromise({try: () => ctx.storage.setAlarm(Date.now()+120000), catch: failure('Runner alarm failed')}),
    }));
  }
  owner() {
    const ctx = this.ctx;
    const io = operation => Effect.tryPromise({try: operation, catch: () => new ResultStorageFailure({operation:'owner'})});
    return this.runOwner ??= runOwner({
      read: io(() => ctx.storage.get('run')),
      write: ownership => io(() => ctx.storage.put('run', ownership)),
      clear: io(() => ctx.storage.delete('run').then(() => ctx.storage.deleteAlarm())).pipe(Effect.asVoid),
      setAlarm: at => io(() => ctx.storage.setAlarm(at)),
    }, installed, {RESULTS:resultsOf(this.env),RELEASE_ENV:this.env.RELEASE_ENV,runNode:runNodeOf(this.env),runIsolated:(spec,input,runId)=>sandboxItems(sandboxOf(this.env,this.ctx.exports,spec,runId),input,runId),credentialsFor:props=>this.ctx.exports.Credentials({props})});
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
    if (!(await run(acceptsSecret(request.headers.get('authorization'), this.env.RUNNER_TOKEN)))) return new Response(null,{status:401});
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
      await run(url.pathname === '/start' ? owner.start(body) : owner.settle(String(body.resultId)));
      return new Response(null,{status:204});
    }
    const parent = HttpTraceContext.fromHeaders(Object.fromEntries(request.headers));
    const serve = (await this.runner).serve(request);
    return traced(this.env, this.ctx, Option.isSome(parent) ? serve.pipe(Effect.withParentSpan(parent.value)) : serve);
  }
  async alarm() {
    if (await this.ctx.storage.get('claim') !== undefined) return run(this.keeper().alarm);
    if (await this.ctx.storage.get('run') !== undefined) return traced(this.env, this.ctx, this.owner().alarm, closing => closing);
    await run((await this.runner).alarm);
  }
}

const relayOf = env => env.PROXY_RELAY.get(env.PROXY_RELAY.idFromName('relay-'+__PROXY_RELAY_DIGEST__));
const deskOf = env => ({BROWSER_USE_API_KEY:env.BROWSER_USE_API_KEY,GRANTS:env.GRANTS,RELEASE_ENV:env.RELEASE_ENV,relay:relayed=>relayOf(env).fetch(relayed)});
const answered = promise => promise.catch(error=>{throw new Error(String(error?.message??error))});
const fetching = effect => run(effect.pipe(Effect.provide(FetchHttpClient.layer)));
export class Credentials extends WorkerEntrypoint {
  async proxyFetch(request, route) {
    const {runId, scraperId} = this.ctx.props;
    return answered(run(proxyFetch(deskOf(this.env),{runId,scraperId},request,route)));
  }
  async aiFetch(request) {
    const {runId, scraperId} = this.ctx.props;
    return answered(run(aiFetch(deskOf(this.env),{runId,scraperId},request,forwarded=>fetch(forwarded))));
  }
  async browserOpen(provider, options) {
    const {runId, scraperId} = this.ctx.props;
    const opened = await answered(fetching(browserOpen(deskOf(this.env),{runId,scraperId},provider,options)));
    return {session:this.ctx.exports.BrowserSession({props:{cdpUrl:opened.cdpUrl,id:opened.id,scraperId}}),sessionId:opened.id};
  }
}
export class BrowserSession extends WorkerEntrypoint {
  async fetch(request) {
    const {cdpUrl} = this.ctx.props;
    return cdpUrl === null ? this.env.BROWSER.fetch(request) : fetch(cdpUrl.replace(/^ws/,'http'),{headers:{Upgrade:'websocket'}});
  }
  async close() {
    await answered(fetching(browserClose(deskOf(this.env),this.ctx.props.id)));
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

const apiPaths = ['/scrapers','/results','/mcp','/internal'];
const docsKeys = pathname => {
  let key;
  try { key = 'docs'+decodeURIComponent(pathname) } catch { return [] }
  if (key.split('/').some(segment => segment === '..' || segment === '.')) return [];
  return key.endsWith('/') ? [key+'index.html'] : [key, key+'.html', key+'/index.html'];
};
const serveDocs = async (bucket, pathname, method) => {
  for (const key of docsKeys(pathname)) {
    const object = await bucket.get(key);
    if (object) return docsResponse(object, 200, method);
  }
  const missing = await bucket.get('docs/404.html');
  return missing ? docsResponse(missing, 404, method) : new Response('Not found',{status:404});
};
const docsResponse = (object, status, method) => {
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);
  headers.set('cache-control', object.key.startsWith('docs/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');
  return new Response(method==='HEAD'?null:object.body,{status,headers});
};

export default {
  async fetch(request, env, ctx) {
    if (!env.RUNNER_TOKEN) return new Response('Instance not initialized',{status:503});
    const url = new URL(request.url);
    if (url.pathname === '/internal/runtime/'+__RUNTIME_DIGEST__) {
      if (!(await run(acceptsSecret(request.headers.get('authorization'), env.RUNNER_TOKEN)))) return new Response(null,{status:401});
      const asset=await env.ARTIFACTS.get('runtime/'+__RUNTIME_DIGEST__);
      return asset?new Response(asset.body):new Response(null,{status:404});
    }
    if ((request.method==='GET'||request.method==='HEAD') && !apiPaths.some(path=>url.pathname===path||url.pathname.startsWith(path+'/'))) {
      return serveDocs(env.ARTIFACTS, url.pathname, request.method);
    }
    const runtimeEnv = {RESULTS:resultsOf(env),runTokens:accessTokens(env).run,owners:ownersOf(env),sandbox:spec=>sandboxContract(sandboxOf(env,ctx.exports,spec))};
    if (url.pathname === '/mcp') {
      return traced(env, ctx, serveInstanceMcp(installed,runtimeGeneration,request,runtimeEnv));
    }
    return traced(env, ctx, serveRuntimeRequest(installed,runtimeGeneration,request,runtimeEnv));
  },
};
`;
