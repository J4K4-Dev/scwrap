import { Deployment } from "@scwrap/deploy";
import { Scraper } from "@scwrap/domain";
import { Effect, Layer, Schema } from "effect";

const club = Scraper.make("club", {
  error: Schema.Never,
  input: Schema.Struct({ season: Schema.Int }),
  output: Schema.Struct({ title: Schema.String }),
});

export default Deployment.worker({
  implementation: Scraper.layer(club, ({ season }) =>
    Effect.succeed([{ title: `Season ${season}` }])
  ),
  module: import.meta.url,
  scraper: club,
  services: Layer.empty,
});
