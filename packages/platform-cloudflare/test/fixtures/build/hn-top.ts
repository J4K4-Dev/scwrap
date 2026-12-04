import { Deployment } from "@scwrap/deploy";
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
  Download.json(`${api}/topstories.json`, Schema.Array(Schema.Int)).pipe(
    Effect.flatMap((ids) =>
      Effect.forEach(
        ids.slice(0, limit),
        (id) => Download.json(`${api}/item/${id}.json`, Story),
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
