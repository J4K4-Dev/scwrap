import {
  buildSdks,
  curatedBuildPackages,
  defaultRunDurationMillis,
  maxRunDurationMillis,
} from "@scwrap/deploy/protocol";

import type { Grants } from "./credentials.js";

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
  "ai:workers-ai":
    'An AI model, such as a DecisionModel for TextCaptchaSolver.fromDecisionModel: services gets CloudflareDecisionModel.layer({ model: "clef" }) from @scwrap/ai-cloudflare, provided with AiGateway.layerConfig({ gatewayId: Config.NonEmptyString("SCWRAP_CAPTCHA_GATEWAY_ID") }) and FetchHttpClient.layer. The Release reads CLOUDFLARE_ACCOUNT_ID and the gateway ID from its Scraper\'s settings on the instance.',
  "browser:browser-run":
    "A browser in Cloudflare's network that cannot choose a country: the Implementation calls Browser.open({ timeout: \"15 seconds\" }) and navigate(page, url, source) from @scwrap/domain inside the Run's scope, and services gets browserRun from @scwrap/browser/browser-run.",
  "browser:browser-use":
    'A Browser Use cloud browser in any country: Browser.openIn({ location: "FR", timeout: "15 seconds" }) or Browser.open, and services gets browserUse from @scwrap/browser/browser-use.',
  "firecrawl:cloud":
    "Firecrawl Cloud, which renders a page and returns it as Markdown, HTML or links, or lists a site's URLs, and is billed per page: the Implementation calls Firecrawl.scrape(url) or Firecrawl.map(url), and services gets firecrawlCloud from @scwrap/firecrawl, provided with FetchHttpClient.layer. Its location option is a best-effort hint, not a guaranteed country.",
  "firecrawl:self-hosted":
    "The instance owner's own Firecrawl server, with the same Firecrawl.scrape and Firecrawl.map as firecrawl:cloud: services gets firecrawlSelfHosted from @scwrap/firecrawl, provided with FetchHttpClient.layer.",
  "proxy:apify":
    'Requests from a country through Apify Proxy: the Implementation asks for an HttpClient and is provided ProxiedHttpClient.layerHttpClient({ country: "US" }) from @scwrap/domain, or calls ProxiedHttpClient.route({ country: "US" }) itself, and services gets apifyProxy from @scwrap/platform-apify.',
} satisfies Record<(typeof Grants.Type)[string][number], string>;

export const scraperGuide = `# Writing a Scraper for this instance

A Scraper is a Definition plus an Implementation, deployed as a Release. One .ts file can hold all three:

- Scraper.make(id, { input, output, error }) from @scwrap/domain is the Definition: the input schema, the schema of one output item, and the error union. The union lists the Shared errors the Scraper can fail with, such as Blocked, RateLimited, SchemaDrift and UpstreamDown, plus its own Schema.TaggedErrors. An Implementation that can fail with an undeclared error does not compile.
- Scraper.layer(definition, (input) => ...) is the Implementation: it answers the items as an Effect of an array or as a Stream. Download.json(url, schema) and the other Download helpers from @scwrap/domain fetch and decode over the HttpClient.
- export default Deployment.worker({ scraper, implementation, services, module: import.meta.url }) from @scwrap/deploy is the Release. services provides every Capability the Implementation needs, such as FetchHttpClient.layer from effect/http; the instance provides none, so a missing one fails the typecheck. Merge several with Layer.mergeAll.
- Deployment.worker also takes revision, a label for people that defaults to "v1" (the digest of the built code tells builds apart), and maxRunDuration, a Duration.Input such as "3 minutes": how long the Release may work before its Run ends failed with RunTimeout. It defaults to ${defaultRunDurationMillis / 60_000} minutes and may be at most ${maxRunDurationMillis / 60_000}. A Run's endedAt minus startedAt is a few seconds longer, for handing it over and storing its result.

## Capabilities that need a grant

Plain HTTP needs only FetchHttpClient.layer. The Capabilities below go through the instance, which refuses a call unless the instance owner's grants table gives the Scraper that grant; the refusal reaches the Release as a transport failure. get_scraper on the run MCP lists a Scraper's grants, and a build warns about a Capability the Scraper holds no grant for.

${Object.entries(capabilities)
  .map(([grant, use]) => `- ${grant}: ${use}`)
  .join("\n")}

## Building

A file may import effect and its subpaths, ${buildSdks.map((sdk) => `@scwrap/${sdk}`).join(", ")} and their subpaths, the curated packages (${curated}), and its own .ts files by relative path. Any other import fails the build.

Check the source with check_scraper. A warm build takes about 10 seconds and a cold one up to a minute, so a cold build still answers running after the 20-second wait: call get_build with its buildId about every 10 seconds until it passed or failed. Fix the diagnostics of a failed build and check again. Deploy a passed build with deploy_build and its buildId, which installs exactly the checked bundle without building again.

Example, hn-top.ts:

\`\`\`ts
${scraperExample}\`\`\`

More: https://scwrap.dev/deploy/one-file and https://scwrap.dev/domain/scraper
`;
