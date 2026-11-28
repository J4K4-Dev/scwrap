import {
  decodeScrapedRecord,
  Download,
  QuotaExhausted,
  Scraper,
} from "@scwrap/domain";
import { DateTime, Effect, Schema } from "effect";

import { Earthquakes } from "./definition.js";
import { Earthquake } from "./earthquake.js";
import type { EarthquakeQuery } from "./earthquake.js";

export const usgsFeedOrigin = "https://earthquake.usgs.gov";

const FeatureCollection = Schema.Struct({
  features: Schema.Array(
    Schema.Struct({
      geometry: Schema.Struct({
        coordinates: Schema.Tuple([
          Schema.Finite,
          Schema.Finite,
          Schema.Finite,
        ]),
      }),
      id: Schema.String,
      properties: Schema.Struct({
        mag: Schema.NullOr(Schema.Finite),
        place: Schema.NullOr(Schema.String),
        time: Schema.DateTimeUtcFromMillis,
        tsunami: Schema.Literals([0, 1]),
        url: Schema.String,
      }),
    })
  ),
});

const downloadFeed = Effect.fn("UsgsFeed.downloadFeed")(function* downloadFeed(
  url: string
) {
  const feed = yield* Download.json(url, FeatureCollection, {
    statuses: { 402: (reason) => new QuotaExhausted({ reason }) },
  });

  yield* Effect.annotateCurrentSpan("rows", feed.features.length);

  return feed;
});

const readUsgsFeed = ({ minMagnitude, period }: typeof EarthquakeQuery.Type) =>
  downloadFeed(
    `${usgsFeedOrigin}/earthquakes/feed/v1.0/summary/${minMagnitude}_${period}.geojson`
  ).pipe(
    Effect.map(({ features }) =>
      features.map(
        ({
          geometry: {
            coordinates: [longitude, latitude, depthKm],
          },
          id,
          properties: { mag, place, time, tsunami, url },
        }) => ({
          depthKm,
          id,
          latitude,
          longitude,
          magnitude: mag,
          place,
          time: DateTime.formatIso(time),
          tsunamiFlag: tsunami === 1,
          url,
        })
      )
    ),
    decodeScrapedRecord(Schema.Array(Earthquake))
  );

export const UsgsFeedLive = Scraper.layer(Earthquakes, readUsgsFeed);
