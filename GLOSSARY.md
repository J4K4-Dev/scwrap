# Scwrap

Scwrap ("scraper wrapper") is one way to write scrapers with Effect. Each Scraper is a typed contract plus Implementations, deployed as a Release into a private Cloudflare Instance and called over HTTPS or MCP. Scrapers are the whole model: there is no selling, pricing or fallback layer on top.

## Scrapers

**Scraper**: A named job that turns one input into a stream of items from the web. It is a Definition plus at least one Implementation. _Avoid_: Actor, crawler, bot

**Definition**: A Scraper's contract: its tag and its input, output and error schemas, written as an `effect/rpc` streaming Rpc. JSON Schema, client types and MCP tool schemas are derived from it. _Avoid_: Spec, interface, manifest

**Implementation**: An Effect Layer that fulfils a Definition and declares the Capabilities it requires in its type. One Definition can have several Implementations; a Release uses one of them. _Avoid_: Handler, backend

**Capability**: A service an Implementation requires and its Release provides, such as an HTTP client, a Proxied HTTP client, a Browser or a Captcha solver. _Avoid_: Dependency, plugin, driver

**Proxied HTTP client**: A Capability that hands out an HTTP client for a Proxy route, so the Scraper decides where its requests must leave from and whoever provides the Capability decides how: `ProxiedHttpClient`. Releases provide it with `apifyProxy` from `@scwrap/platform-apify`. _Avoid_: Egress client, proxy client, country client

**Front desk**: The instance service that alone holds vendor credentials, such as the Apify Proxy password, and hands Releases Capabilities instead of values, resolving a Connection on every call. _Avoid_: Credentials broker, vault, secret service

**Connection**: One provider's key the instance holds, such as a Browser Use API key, with a name, an owner User and a shared flag; only Admins share one. A private Scraper uses its Owner's own Connection by name, else the shared one; a shared or Instance Scraper uses only shared ones. _Avoid_: Grant, credential, integration

**Proxy route**: Where a Scraper's requests must leave from: an optional ISO 3166-1 alpha-2 country code such as `BR`, typed so a provider that cannot reach the country cannot satisfy the Scraper. It belongs to the Scraper because it is a fact about the site, not deployment configuration. _Avoid_: Egress, proxy country, region

**Proxy provider**: Who supplies the proxies behind a Proxied HTTP client or a Browser: maps a Proxy route and a Proxy session to a proxy host, port and credentials, or refuses the route. Apify Proxy is the one in use. _Avoid_: Proxy vendor, upstream, pool

**Proxy session**: The ID that keeps a Run's proxied requests on one exit IP. _Avoid_: Sticky IP, proxy session key

**Captcha solver**: A Capability that reads one kind of captcha, such as `TextCaptchaSolver` for text captchas. Implementations range from a local template engine to a Decision model, and `firstConfident` chains them by confidence. _Avoid_: Captcha service, bypass, cracker

**Glyph model**: The serializable letter templates and image settings a site trains from server-verified captchas for the template engine. It ships as data next to the site's Scraper. _Avoid_: OCR model, weights

**Decision model**: A Capability that answers fixed questions about an input, such as choosing one label or estimating a probability, each with a confidence. Effect's own `DecisionModel`; Clef is one provider. _Avoid_: Classifier, judge, LLM

## Instances

**Instance**: A private Scwrap installation in one Cloudflare account: a release Worker that runs every Release, a controller Worker that deploys it and two R2 buckets, one for artifacts and docs and one for Run results, with its own admin token. Scrapers are deployed into it as Releases and called over HTTPS or MCP. _Avoid_: Tenant, environment, stage

**User**: One person on an Instance, with their own Tokens, created by an Admin with `add_user` or `scwrap users add`, who gets a one-time link to their first Token. Their Scrapers go under their name as Owner prefix. _Avoid_: Account, member, tenant

**Admin**: A User who may add Users, upgrade the platform, set secrets, share Connections and change every Scraper. The Instance's own bearer, `ADMIN_TOKEN_SHA256`, is always an Admin's Token. Not the Cloudflare token the Instance deploys itself with. _Avoid_: root, superuser

**Token**: A bearer named `<user>/<label>`, such as `christof/hermes`, that acts as its User. A User makes and revokes their own with `create_token` and `revoke_token`; the Instance keeps only its digest. Traces name the Token, so each agent's usage stays visible. _Avoid_: API key, access entry

**Scraper ID**: `<owner>/<name>`, such as `christof/sa-transfers`. A deploy goes under the deploying User's prefix unless it names another Owner. _Avoid_: Slug, handle

**Instance Scraper**: A Scraper under the fixed prefix `scwrap/`, the same on every Instance. Everyone runs it; only Admins deploy, roll back or remove it. It uses only shared Connections. _Avoid_: Global Scraper, system Scraper

**Sharing**: Who besides its Owner and Admins may use a Scraper: `private` (no one, the default), `run` (everyone sees and runs it) or `edit` (everyone may also deploy it). Set with `share_scraper`. A shared Scraper uses only shared Connections. _Avoid_: Visibility, permissions, ACL

**Fork**: A private Scraper copied from one the User may run into their own prefix under the same name, with its source and a `forkedFrom` naming the Scraper and Release it came from. Made with `fork_scraper`. _Avoid_: Clone, copy

**Release**: One immutable build of one Scraper installed on an Instance, identified by scraper ID, a chosen revision label and the digest of its Worker module. Declared with `Deployment.worker`. _Avoid_: Scraper deployment, version, artifact

**Generation**: The Instance's opaque identity of its whole installed set, the platform plus every Release. A deploy names the generation it expects and fails with 409 when another deploy got there first. _Avoid_: Version, revision

**Rollback**: A deploy that reinstalls a Release identity or a platform that a later deploy replaced, from the artifacts the Instance keeps by digest, without a rebuild: `scwrap rollback` and `scwrap platform rollback`. It lasts until the next deploy of the same Scraper or platform. _Avoid_: Revert, undo, downgrade

**SDK contract**: The names `scwrap-sdk.mjs` exports, which every installed Worker module imports at load time. Listed in `sdk-contract.json`; a name is deprecated for one `@scwrap/deploy` version before it is removed, and the Instance refuses a deploy that would leave a Release importing a missing name. _Avoid_: Shared exports, SDK surface

**Curated package**: An npm package other than `effect` and the SDKs that a Scraper built on the Instance may import, at the one version the Instance's build toolchain pins. Listed in `curatedBuildPackages`; today only `cheerio`. Any other package fails the build. _Avoid_: Allowed dependency, extra package

**Runner**: The release Worker's Durable Object class. Its objects are the Instance's Run owners, `run-<resultId>`, and its idempotency keepers, `idempotency-<hash>`, which hold an Idempotency key's first Run. _Avoid_: Worker, sandbox

## Runs

**Run**: One execution of a Scraper for one input. On an Instance, its Result is its record. _Avoid_: Job, execution, request

**Run owner**: The Durable Object on an Instance that executes one Run after its caller has gone and stores its items and final record. It ends a Run that reaches its maximum duration `failed` with `RunTimeout`; a Run whose owner dies ends `failed`, abandoned. _Avoid_: Job, worker

**Partial Run**: A Run that failed or was interrupted after delivering some items. Delivered items stay delivered. _Avoid_: Degraded Run

**Idempotency key**: A caller-chosen key sent with a Run request. For 24 hours, a repeat with the same key, token name, Scraper and input returns the first Run instead of starting another. _Avoid_: Request ID, dedup key

**Result**: A Run's stored record on an Instance: its ID, status (`running`, `completed` or `failed`), Release, item count and error, plus its checked items. _Avoid_: Snapshot, output, Dataset

## Failures

**Shared error**: A failure type every Scraper may declare and the platform knows how to react to: Blocked, Rate limited, Upstream down, Quota exhausted, Schema drift, Invalid input, or Run timeout. Scrapers declare their own `Schema.TaggedError`s beside them. _Avoid_: Error code, status

**Schema drift**: Source data that no longer matches what the Implementation expects, or output that no longer matches the Definition, usually because the target site changed. _Avoid_: Breakage, parse error

**Invalid input**: Input that fails the Definition's input schema, or that an Implementation reports it cannot serve. The caller must change it; retrying will not help. _Avoid_: Bad request, validation error

**Defect**: A failure nobody anticipated, such as a thrown exception. It is not in a Definition's error union and ends the Run as failed. _Avoid_: Crash, bug

## Operations (planned)

**Canary**: A recurring Run on a known-good input that detects breakage before callers do. _Avoid_: Smoke test, health check

**Incident**: A classified failure pattern across Runs of one Scraper and Implementation that triggers a reaction. _Avoid_: Alert, outage, issue

**Repair task**: An Incident handed to an agent to fix the Implementation and propose a change. _Avoid_: Ticket, bug report
