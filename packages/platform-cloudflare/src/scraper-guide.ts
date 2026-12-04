import { buildSdks, curatedBuildPackages } from "@scwrap/deploy/protocol";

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

export const scraperGuide = `# Writing a Scraper for this instance

A Scraper is a Definition plus an Implementation, deployed as a Release. One .ts file can hold all three:

- Scraper.make(id, { input, output, error }) from @scwrap/domain is the Definition: the input schema, the schema of one output item, and the error union. The union lists the Shared errors the Scraper can fail with, such as Blocked, RateLimited, SchemaDrift and UpstreamDown, plus its own Schema.TaggedErrors. An Implementation that can fail with an undeclared error does not compile.
- Scraper.layer(definition, (input) => ...) is the Implementation: it answers the items as an Effect of an array or as a Stream. Download.json(url, schema) and the other Download helpers from @scwrap/domain fetch and decode over the HttpClient.
- export default Deployment.worker({ scraper, implementation, services, module: import.meta.url }) from @scwrap/deploy is the Release. services provides every Capability the Implementation needs, such as FetchHttpClient.layer from effect/http; the instance provides none, so a missing one fails the typecheck.

A file may import effect and its subpaths, ${buildSdks.map((sdk) => `@scwrap/${sdk}`).join(", ")} and their subpaths, the curated packages (${curated}), and its own .ts files by relative path. Any other import fails the build.

Check the source with check_scraper. A warm build takes about 10 seconds and a cold one up to a minute, so a cold build still answers running after the 20-second wait: call get_build with its buildId about every 10 seconds until it passed or failed. Fix the diagnostics of a failed build and check again. Deploy a passed build with deploy_build and its buildId, which installs exactly the checked bundle without building again.

Example, hn-top.ts:

\`\`\`ts
${scraperExample}\`\`\`

More: https://scwrap.dev/deploy/one-file and https://scwrap.dev/domain/scraper
`;
