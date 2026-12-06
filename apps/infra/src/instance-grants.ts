import { Grants } from "@scwrap/platform-cloudflare/deployments";
import { Config, Effect, Option, Schema } from "effect";

class InstanceGrantsInvalid extends Schema.TaggedError<InstanceGrantsInvalid>()(
  "InstanceGrantsInvalid",
  { variable: Schema.String }
) {
  override get message() {
    return `${this.variable} must be a JSON object from Scraper IDs to lists of capabilities, such as {"cbf-bid-publications": ["proxy:apify"]}; the capabilities are proxy:apify, browser:browser-run, browser:browser-use, ai:workers-ai, firecrawl:cloud and firecrawl:self-hosted`;
  }
}

export const instanceGrants = Effect.fn("InstanceGrants.table")(
  function* instanceGrants(variable: string) {
    const value = yield* Config.option(Config.String(variable));

    if (Option.isNone(value) || value.value.trim() === "") {
      return "{}";
    }

    const grants = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(Grants)
    )(value.value).pipe(
      Effect.mapError(() => new InstanceGrantsInvalid({ variable }))
    );

    return JSON.stringify(
      Object.fromEntries(
        Object.entries(grants)
          .toSorted(([a], [b]) => a.localeCompare(b))
          .map(([scraper, capabilities]) => [
            scraper,
            [...new Set(capabilities)].toSorted(),
          ])
      )
    );
  }
);
