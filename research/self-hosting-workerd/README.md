# Self-hosting on workerd (research, on hold)

Spikes from 2026-12-06. Self-hosting is on hold; nothing here is part of the product. Full write-up: [Self-hosting scwrap: Rivet, celld and workerd](https://ampcode.com/artifacts/self-hosting-scwrap-rivet-celld-and-workerd-17ea10c3-bcd6-4f01-a592-a2dace843038).

## Findings

| Candidate | Verdict |
| --- | --- |
| Rivet (`@alchemy.run/rivet` 2.0.0-beta.88) | No Workers runtime, no Dynamic Workers. It would mean a second platform, with agentOS VMs as the Release sandbox. |
| celld 0.6.3 (`denoland/celld`) | Fails on every Run: passing the front desk stub into the Dynamic Worker throws `DataCloneError: function () {} could not be cloned` (`celld/`). |
| workerd 1.20261203.1 | Runs scwrap's unmodified release Worker (`platform/`). |

What ran on workerd:

- `globalOutbound: null` refuses both `fetch` and `cloudflare:sockets`. An `Egress` entrypoint as `globalOutbound` gets the sandbox's `fetch` (`sandbox/`).
- `ctx.exports.Credentials({ props })` passed into the sandbox keeps its identity. Durable Object storage survives a restart.
- `buildPlatform()` output with `installed-releases.mjs` written by hand: `GET /scrapers` answers 401 without a token and the catalog with one.
- `fresh-throughput` completed 2,000 items with 20 fetches in about 1 s, and 20,000 items in about 4 s, on local disk. Every item was readable from `/results/<id>/items`.

## Gotchas

```capnp
# An R2 binding names its bucket through props; one r2.js Worker serves every bucket.
(name = "blobs", bucket = (path = "r2", localDisk = "data")),
(name = "r2", worker = (modules = [(name = "r2.js", bundled = "/workerd/r2.js")],
  compatibilityDate = "2026-11-12", bindings = [(name = "BLOBS", service = "blobs")])),
(name = "RESULTS", r2Bucket = (name = "r2", props = (json = "{\"bucket\": \"run-results\"}"))),
```

- An object written straight into the `bucket` store, bypassing the binding, reads back as `get: Unspecified error (0)`. Write through a binding (`platform/uploader.mjs`).
- The lockfile's workerd, 1.20261117.1, refuses `r2_buckets` in `wrangler.json`. 1.20261203.1 accepts it and ships `/workerd/r2.js`.
- A Dynamic Worker's entrypoint must extend `WorkerEntrypoint` to take more than one RPC argument.

## Gaps against Cloudflare

| Cloudflare | On workerd |
| --- | --- |
| Deferred code update | None. A new version restarts workerd and cuts active Runs. |
| Controller uploads through the Cloudflare API | Needs a self-hosted `DeploymentCloud` (`deployment-service.ts`): write the version to disk, restart. |
| R2 lifecycle rule (retention) | None. Needs a sweep. |
| Containers (`ProxyRelay`, `BuildBox`) | None. Node sidecars instead; workerd's `startTls` still sends no SNI, so the relay stays. |
| Browser Run | None. Browser Use still works. |
| Workers AI | Works from anywhere with a Cloudflare token. The AI Gateway resource is Cloudflare-only. |
| Isolation | workerd is "not a hardened sandbox": Release isolates share the process with secrets. Fine for trying it; production needs gVisor or a VM. |

## What a try-it image would need

```text
image (~0.5 GB, without Chromium)
├─ workerd            release, controller, builder, dashboard Workers from one generated config.capnp
├─ node sidecar       proxy relay + build checks, toolchain baked in
├─ supervisor         restarts workerd when the controller activates a version
└─ /data              Durable Objects and R2 objects
```

- A config generator: platform manifest bindings → `config.capnp`.
- A self-hosted `DeploymentCloud`, with secrets in a file under `/data`.
- `PROXY_RELAY` as an external service instead of a Durable Object with a Container.
- The builder pointed at the sidecar instead of `BuildBox`.
- Tokens generated on first start; plain HTTP on localhost.
- A retention sweep, or no retention.
- The workerd bump to 1.20261203.1 or later.

## Files

| Path | Is |
| --- | --- |
| `sandbox/` | Run owner alarm → Dynamic Worker with `globalOutbound` null or `Egress`, plus a props-bound front desk. `pnpm dlx workerd@1.20261117.1 serve --experimental config.capnp`, then `/start?mode=null` and `/result?mode=null`. |
| `r2/` | R2 from `wrangler.json`. |
| `platform/` | scwrap's release Worker on workerd; `run.sh` builds, installs and runs a Release. |
| `celld/` | The same sandbox spike for `celld dev`; `/now?mode=null` shows the `DataCloneError`. |
| `build-platform.mjs`, `build-release.mjs` | Write `buildPlatform()` and `bundleRelease()` output to disk. Build the packages first. |
