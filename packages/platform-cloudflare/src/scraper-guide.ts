import {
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

const capabilities = {
  "apify-proxy":
    'Requests from a country through Apify Proxy: the Implementation asks for an HttpClient and is provided ProxiedHttpClient.layerHttpClient({ country: "US" }) from @scwrap/domain, or calls ProxiedHttpClient.route({ country: "US" }) itself, and services gets apifyProxy() from @scwrap/platform-apify.',
  "browser-run":
    "A browser in Cloudflare's network that cannot choose a country: the Implementation calls Browser.open({ timeout: \"15 seconds\" }) and navigate(page, url, source) from @scwrap/domain inside the Run's scope, and services gets browserRun() from @scwrap/browser/browser-run.",
  "browser-use":
    'A Browser Use cloud browser in any country: Browser.openIn({ location: "FR", timeout: "15 seconds" }) or Browser.open, and services gets browserUse() from @scwrap/browser/browser-use. To fall back to Browser Run when Browser Use cannot open a browser, services gets Browser.firstAvailable(browserUse(), browserRun()) from @scwrap/domain; a page with a location never falls back to Browser Run.',
  firecrawl:
    'Use Scrape.extract(url, schema) from @scwrap/domain with firecrawlExtraction({ prompt: "Extract the product name" }) from @scwrap/firecrawl for a JSON record. For Markdown, HTML, links or site mapping, use Firecrawl.scrape(url) or Firecrawl.map(url) with firecrawl() from @scwrap/firecrawl. Declare QuotaExhausted in the error union. Location is a best-effort hint.',
  "oxylabs-browser":
    "Use Browser.open or Browser.openIn with oxylabsBrowser() from @scwrap/browser/oxylabs-browser. Explicit locations: DE and US.",
  "oxylabs-residential":
    "Use oxylabsResidential() from @scwrap/domain with ProxiedHttpClient.route or layerHttpClient. The default session is scoped to one Run.",
  "oxylabs-scraper":
    'Use scrapeFetch("oxylabs-scraper") from @scwrap/domain for Scrape.fetch with static HTML only (Web Scraper API Classic).',
  "oxylabs-web":
    'Use scrapeFetch("oxylabs-web") for Scrape.fetch, scrapeRender("oxylabs-web") for Scrape.render, oxylabsWebSearch() for WebSearch.search, or oxylabsExtraction() for Scrape.extract(url, schema). Import these from @scwrap/domain.',
  scraperapi:
    'Use scrapeFetch("scraperapi") for Scrape.fetch, scrapeRender("scraperapi") for Scrape.render, scraperApiWebSearch() for WebSearch.search, or scraperApiExtraction() for Scrape.extract(url, schema). Import these from @scwrap/domain.',
  surfsky:
    'Use surfsky() from @scwrap/browser/surfsky for Browser.open or Browser.openIn (DE and US), or scrapeRender("surfsky") from @scwrap/domain for Scrape.render.',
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

Use Effect 4 with strict TypeScript and exactOptionalPropertyTypes, so an output field declared Schema.optionalKey must be left out rather than set to undefined; declare a value that may be missing as Schema.NullOr(...) and set it to null. Schema.Literals(["a", "b"]) is a union of literals (Schema.Literal takes one), and the current time is yield* DateTime.now, not new Date().

## Capabilities that need a connection

Plain HTTP needs only FetchHttpClient.layer. The Capabilities below go through a connection, the provider's key held by the instance. Each provider's Layer takes { connection: "name" }, "default" unless given, and requires that Connection; the instance provides it. Every Scraper can use every connection of the instance. Use list_connections to check that each named connection exists on the target instance.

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

## Packaging a Collection

Keep the TypeScript files in your project. Save the example below as hn-top.ts and export its Collection from index.ts:

\`\`\`ts
import { Collection } from "@scwrap/deploy";
import hnTop from "./hn-top.ts";

export const news = Collection.make("news", [hnTop]);
\`\`\`

Run your project typecheck and scwrap build --out bundle.scwrap locally. An admin can install it with scwrap install bundle.scwrap --name news. Alternatively, the Scwrap GitHub Action builds in CI and deploys with the repository's deploy token. If you only have MCP access, hand the change to the repository owner. To change news/hn-top, edit the project and reinstall the entire bundle under the same installation name. scwrap install --rollback news restores the previous bundle.

Use the exact ID from list_scrapers. A Collection Scraper's ID includes the full path, such as sport/league/table. If that path disappears, check list_scrapers again. The plain name table can refer to a different Scraper. Update Collection Scrapers through their bundle.

Example, hn-top.ts:

\`\`\`ts
${scraperExample}\`\`\`

More: https://scwrap.dev/deploy/cli and https://scwrap.dev/domain/scraper
`;
