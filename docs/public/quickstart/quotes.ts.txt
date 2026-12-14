import { Deployment } from "@scwrap/deploy";
import {
  Blocked,
  Download,
  RateLimited,
  SchemaDrift,
  Scraper,
  UpstreamDown,
} from "@scwrap/domain";
import { Effect, Option, Schema, Stream } from "effect";
import { FetchHttpClient } from "effect/http";

const fields = {
  tags: Schema.Array(Schema.String),
  text: Schema.NonEmptyString,
};

export const Quotes = Scraper.make("quotes", {
  error: Schema.Union([Blocked, RateLimited, SchemaDrift, UpstreamDown]),
  input: Schema.Struct({
    maxPages: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
  }),
  output: Schema.Struct({ ...fields, author: Schema.NonEmptyString }),
});

const Page = Schema.Struct({
  has_next: Schema.Boolean,
  quotes: Schema.Array(
    Schema.Struct({ ...fields, author: Schema.Struct({ name: Schema.String }) })
  ),
});

export const QuotesApiLive = Scraper.layer(Quotes, ({ maxPages }) =>
  Stream.paginate(1, (page) =>
    Download.json(`https://quotes.toscrape.com/api/quotes?page=${page}`, Page).pipe(
      Effect.map(({ has_next: more, quotes }) => [
        quotes.map(({ author, tags, text }) => ({ author: author.name, tags, text })),
        more && page < maxPages ? Option.some(page + 1) : Option.none(),
      ])
    )
  )
);

export default Deployment.worker({
  implementation: QuotesApiLive,
  module: import.meta.url,
  scraper: Quotes,
  services: FetchHttpClient.layer,
});
