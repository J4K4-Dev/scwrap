import {
  buildSdks,
  curatedBuildPackages,
  defaultRunDurationMillis,
  maxRunDurationMillis,
} from "@scwrap/deploy/protocol";
import type { ConnectionProvider } from "@scwrap/deploy/protocol";

export const scraperExample = `import { Deployment } from "@scwrap/deploy";
import {
  Blocked,
  Download,
  RateLimited,
  Scraper,
  SchemaDrift,
  UpstreamDown,
} from "@scwrap/domain";
import { Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";

const Story = Schema.Struct({
  id: Schema.Int,
  title: Schema.NonEmptyString,
  url: Schema.optionalKey(Schema.String),
});

const HnTop = Scraper.make("hn-top", {
  error: Schema.Union([Blocked, RateLimited, SchemaDrift, UpstreamDown]),
  input: Schema.Struct({
    limit: Schema.Int.check(Schema.isBetween({ maximum: 30, minimum: 1 })),
  }),
  output: Story,
});

const api = "https://hacker-news.firebaseio.com/v0";

const HnTopLive = Scraper.layer(HnTop, ({ limit }) =>
  Download.json(\`\${api}/topstories.json\`, Schema.Array(Schema.Int)).pipe(
    Effect.flatMap((ids) =>
      Effect.forEach(
        ids.slice(0, limit),
        (id) => Download.json(\`\${api}/item/\${id}.json\`, Story),
        { concurrency: 5 }
      )
    )
  )
);

export default Deployment.worker({
  implementation: HnTopLive,
  module: import.meta.url,
  scraper: HnTop,
  services: FetchHttpClient.layer,
});
`;

const curated = Object.entries(curatedBuildPackages)
  .map(([name, version]) => `${name} ${version}`)
  .join(", ");

const capabilities = {
  "apify-proxy":
    'Requests from a country through Apify Proxy: the Implementation asks for an HttpClient and is provided ProxiedHttpClient.layerHttpClient({ country: "US" }) from @scwrap/domain, or calls ProxiedHttpClient.route({ country: "US" }) itself, and services gets apifyProxy() from @scwrap/platform-apify.',
  "browser-run":
    "A browser in Cloudflare's network that cannot choose a country: the Implementation calls Browser.open({ timeout: \"15 seconds\" }) and navigate(page, url, source) from @scwrap/domain inside the Run's scope, and services gets browserRun() from @scwrap/browser/browser-run.",
  "browser-use":
    'A Browser Use cloud browser in any country: Browser.openIn({ location: "FR", timeout: "15 seconds" }) or Browser.open, and services gets browserUse() from @scwrap/browser/browser-use.',
  firecrawl:
    "Firecrawl, Cloud or self-hosted, which renders a page and returns it as Markdown, HTML or links, or lists a site's URLs: the Implementation calls Firecrawl.scrape(url) or Firecrawl.map(url), and services gets firecrawl(); both come from @scwrap/firecrawl, and its errors include QuotaExhausted from @scwrap/domain, which the union must declare. Its location option is a best-effort hint, not a guaranteed country.",
  "workers-ai":
    'An AI model, such as a DecisionModel for TextCaptchaSolver.fromDecisionModel: services gets CloudflareDecisionModel.layer({ model: "clef" }) from @scwrap/ai-cloudflare, provided with AiGateway.layerConfig({ gatewayId: Config.NonEmptyString("SCWRAP_CAPTCHA_GATEWAY_ID") }). The Release reads the gateway ID from its Scraper\'s settings on the instance.',
} satisfies Record<typeof ConnectionProvider.Type, string>;

export const scraperGuide = `# Writing a Scraper for this instance

A Scraper is a Definition plus an Implementation, deployed as a Release. One .ts file can hold all three:

- Scraper.make(id, { input, output, error }) from @scwrap/domain is the Definition: the input schema, the schema of one output item, and the error union. The union lists the Shared errors the Scraper can fail with, such as Blocked, RateLimited, SchemaDrift and UpstreamDown, plus its own errors, declared as class NotFound extends Schema.TaggedError<NotFound>()("NotFound", { reason: Schema.String }) {}. An Implementation that can fail with an undeclared error does not compile, so map other errors, such as an HttpClientError, into declared ones with Effect.mapError: new UpstreamDown({ reason }) or new SchemaDrift({ reason, sample }), where sample is the data that did not match.
- Scraper.layer(definition, (input) => ...) is the Implementation: it answers the items as an Effect of an array or as a Stream. Download.json(url, schema), Download.text(url) and Download.bytes(url) from @scwrap/domain fetch and decode over the HttpClient; their only option is statuses, so they cannot set headers. To send headers, such as the descriptive User-Agent that sites like Wikimedia require (they answer 403 without one), take yield* HttpClient.HttpClient and execute HttpClientRequest.get(url).pipe(HttpClientRequest.setHeaders({ ... })), both from effect/http.
- export default Deployment.worker({ scraper, implementation, services, module: import.meta.url }) from @scwrap/deploy is the Release. services provides every Capability the Implementation needs, such as FetchHttpClient.layer from effect/http; the instance provides none, so a missing one fails the typecheck. Merge several with Layer.mergeAll; a Scraper that needs none passes Layer.empty from effect.
- Deployment.worker also takes revision, a label for people that defaults to "v1" (the digest of the built code tells builds apart), and maxRunDuration, a Duration.Input such as "3 minutes": how long the Release may work before its Run ends failed with RunTimeout. It defaults to ${defaultRunDurationMillis / 60_000} minutes and may be at most ${maxRunDurationMillis / 60_000}. A Run's endedAt minus startedAt is a few seconds longer, for handing it over and storing its result.

## Typechecking

The build uses Effect 4 with strict TypeScript and exactOptionalPropertyTypes, so an output field declared Schema.optionalKey must be left out rather than set to undefined; declare a value that may be missing as Schema.NullOr(...) and set it to null. Schema.Literals(["a", "b"]) is a union of literals (Schema.Literal takes one), and the current time is yield* DateTime.now, not new Date(). Lines marked suggestion in diagnostics do not fail a build; lines marked error do.

## Capabilities that need a connection

Plain HTTP needs only FetchHttpClient.layer. The Capabilities below go through a connection, the provider's key held by the instance. Each provider's Layer takes { connection: "name" }, "default" unless given, and requires that Connection; the instance provides it. A private Scraper's Run uses its owner's own connection, else the shared one with that name; a Scraper shared with the instance, and every scwrap/ Scraper, uses only shared connections. The build typechecks the names against the connections the deploying user can use, so a missing one fails the typecheck with "This token has no … connection named …"; list_connections shows them.

${Object.entries(capabilities)
  .map(([provider, use]) => `- ${provider}: ${use}`)
  .join("\n")}

## Sites that refuse Cloudflare's network

A Release's requests leave from Cloudflare's network, and some sites refuse it whatever headers you send: Hacker News's HTML pages answer 419, which Download reports as UpstreamDown, and others answer 403 or a challenge page (Blocked) or 429 (RateLimited). When a site answers so from the instance but not from a browser, route its requests through apify-proxy: provide the HttpClient from the proxy inside the Implementation, and apifyProxy() as the Release's services.

\`\`\`ts
import { ProxiedHttpClient } from "@scwrap/domain";
import { apifyProxy } from "@scwrap/platform-apify";

const HnFrontLive = Scraper.layer(HnFront, () =>
  Download.text("https://news.ycombinator.com/").pipe(
    Effect.map(parseStories),
    Effect.provide(ProxiedHttpClient.layerHttpClient({ country: "US" }))
  )
);

export default Deployment.worker({
  implementation: HnFrontLive,
  module: import.meta.url,
  scraper: HnFront,
  services: apifyProxy(),
});
\`\`\`

## Building

A file may import effect and its subpaths, ${buildSdks.map((sdk) => `@scwrap/${sdk}`).join(", ")} and their subpaths, the curated packages (${curated}), and its own .ts files by relative path. Any other import fails the build.

Scraper IDs on the instance are <owner>/<name>: Scraper.make("hn-top", …) deployed by christof becomes christof/hn-top, so name a Scraper for what it scrapes, without a personal prefix. A new Scraper is private to its owner until share_scraper shares it as run or edit; scwrap/ Scrapers belong to the instance. To change a Scraper you may run but not edit, such as scwrap/flashscore, fork_scraper copies it to your own prefix, christof/flashscore, as a private Scraper that runs at once; then start from get_scraper_source on the fork and deploy your change with deploy_scraper, which lands on the fork.

To fix or change a Scraper that is already deployed, start from its deployed source: get_scraper_source returns the files and entry its Release was built from, and with a digest an earlier Release's, such as the one a failed run's result record names. Edit those files and check them; do not rewrite the Scraper from its schemas. It needs read access to the Scraper. A Release deployed before the instance kept sources has none; redeploying it keeps it from then on.

Check the source with check_scraper. A warm build takes about 10 seconds and a cold one up to a minute, so a cold build still answers running after the 20-second wait: call get_build with its buildId about every 10 seconds until it passed or failed. Fix the diagnostics of a failed build and check again. get_build_log shows which step a build is on (it may be waiting for the builds ahead of it) and, for a build that ended unavailable, where it stopped and why; list_builds lists your recent builds and their status. An error with code unavailable means the build service failed, not the source: call check_scraper again with the same files, which starts a new build. Deploy a passed build with deploy_build and its buildId, which installs exactly the checked bundle without building again. A deployment answers active once the instance serves it, so run the Scraper right away; an error with code not_served_yet means it is installed but not served yet, so call get_build again after a few seconds.

Example, hn-top.ts:

\`\`\`ts
${scraperExample}\`\`\`

More: https://scwrap.dev/deploy/one-file and https://scwrap.dev/domain/scraper
`;
