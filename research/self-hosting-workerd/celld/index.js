import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

// Front desk: an entrypoint whose identity comes from props, like scwrap's Credentials.
export class Credentials extends WorkerEntrypoint {
  whoami() { return { scraperId: this.ctx.props.scraperId, runId: this.ctx.props.runId }; }
  async proxyFetch(url) { const r = await fetch(url); return `${r.status} via front desk`; }
}
// Egress: the sandbox's globalOutbound, like scwrap's Egress.
export class Egress extends WorkerEntrypoint {
  async fetch(request) { return new Response(`egress saw ${request.url}`); }
}

const RELEASE = `
import { WorkerEntrypoint } from "cloudflare:workers";
export default class extends WorkerEntrypoint {
  async run(creds, mode) {
    const who = await creds.whoami();
    let net;
    try { const r = await fetch("https://example.com/"); net = "fetch:" + (await r.text()).slice(0, 40); }
    catch (e) { net = "fetch-error:" + e.message; }
    let sock;
    try { const { connect } = await import("cloudflare:sockets"); const s = connect("example.com:80"); await s.opened; sock = "socket-opened"; }
    catch (e) { sock = "socket-error:" + e.message; }
    let env = Object.keys(globalThis.process?.env ?? {}).length;
    return { who, net, sock, mode, env };
  }
}`;

export class Runner extends DurableObject {
  async start(mode) {
    await this.ctx.storage.put("mode", mode);
    await this.ctx.storage.setAlarm(Date.now() + 200);
    return "scheduled";
  }
  async alarm() {
    const mode = await this.ctx.storage.get("mode");
    const id = "release@" + mode;
    const sandbox = this.env.LOADER.get(id, () => ({
      compatibilityDate: "2026-11-12",
      mainModule: "release.js",
      modules: { "release.js": RELEASE },
      env: {},
      globalOutbound: mode === "null" ? null : this.ctx.exports.Egress({ props: {} }),
    }));
    const creds = this.ctx.exports.Credentials({ props: { scraperId: "quotes", runId: this.ctx.id.toString().slice(0, 8) } });
    const out = await sandbox.getEntrypoint().run(creds, mode);
    await this.ctx.storage.put("result", out);
  }
  async now(mode) { try { await this.ctx.storage.put("mode", mode); await this.alarm(); return await this.result(); } catch (e) { return { error: String(e && e.stack || e) }; } }
  async result() { return (await this.ctx.storage.get("result")) ?? null; }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const mode = url.searchParams.get("mode") ?? "null";
    const stub = env.RUNNER.getByName("run-" + mode);
    if (url.pathname === "/now") return Response.json(await stub.now(mode));
    if (url.pathname === "/start") return new Response(await stub.start(mode));
    return Response.json(await stub.result());
  },
};
