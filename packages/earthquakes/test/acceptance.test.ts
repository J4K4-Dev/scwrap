import { describe, expect, it } from "@effect/vitest";
import { FakeSite, ScraperTest } from "@scwrap/domain/testing";
import {
  Arbitrary,
  Effect,
  Fiber,
  Layer,
  Match,
  Predicate,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";

import {
  Earthquake,
  EarthquakeQuery,
  Earthquakes,
  UsgsFeedLive,
  usgsFeedOrigin,
} from "../src/index.js";
import type { EarthquakeType } from "../src/index.js";

const between = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const Recorded = Schema.Struct({
  depthMetres: between(0, 700_000),
  eventNumber: between(0, 5),
  hundredthsOfLatitude: between(-9000, 9000),
  hundredthsOfLongitude: between(-18_000, 18_000),
  magnitudeTenths: Schema.NullOr(between(-10, 95)),
  place: Schema.NullOr(Schema.Literals(["10 km N of Ridgecrest, CA", "Fiji"])),
  tsunami: Schema.Literals([0, 1]),
  utc: Schema.Tuple([
    between(2020, 2029),
    between(1, 12),
    between(1, 28),
    between(0, 23),
    between(0, 59),
    between(0, 59),
    between(0, 999),
  ]),
});

type RecordedType = typeof Recorded.Type;

const NoFault = Schema.TaggedStruct("None", {});

const FaultSchema = Schema.Union([
  NoFault,
  Schema.TaggedStruct("Status", {
    status: Schema.Literals([400, 402, 403, 404, 429, 503]),
  }),
  Schema.TaggedStruct("Drift", {
    body: Schema.Literals(["layout", "timestamp"]),
  }),
  Schema.TaggedStruct("Transport", {}),
]);

type Fault = typeof FaultSchema.Type;

const idOf = ({ eventNumber }: RecordedType) => `us7000ev${eventNumber}`;

const timeMsOf = ({
  utc: [year, month, day, hour, minute, second, ms],
}: RecordedType) => Date.UTC(year, month - 1, day, hour, minute, second, ms);

const pad = (value: number, width = 2) => String(value).padStart(width, "0");

const isoOf = ({
  utc: [year, month, day, hour, minute, second, ms],
}: RecordedType) =>
  `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}.${pad(ms, 3)}Z`;

const feature = (recorded: RecordedType) => ({
  geometry: {
    coordinates: [
      recorded.hundredthsOfLongitude / 100,
      recorded.hundredthsOfLatitude / 100,
      recorded.depthMetres / 1000,
    ],
    type: "Point",
  },
  id: idOf(recorded),
  properties: {
    mag:
      recorded.magnitudeTenths === null ? null : recorded.magnitudeTenths / 10,
    place: recorded.place,
    time: timeMsOf(recorded),
    tsunami: recorded.tsunami,
    url: `${usgsFeedOrigin}/earthquakes/eventpage/${idOf(recorded)}`,
  },
  type: "Feature",
});

const expectedItem = (recorded: RecordedType): EarthquakeType => ({
  depthKm: recorded.depthMetres / 1000,
  id: idOf(recorded),
  latitude: recorded.hundredthsOfLatitude / 100,
  longitude: recorded.hundredthsOfLongitude / 100,
  magnitude:
    recorded.magnitudeTenths === null ? null : recorded.magnitudeTenths / 10,
  place: recorded.place,
  time: isoOf(recorded),
  tsunamiFlag: recorded.tsunami === 1,
  url: `${usgsFeedOrigin}/earthquakes/eventpage/${idOf(recorded)}`,
});

const expectedFailure = (fault: Fault) =>
  Match.valueTags(fault, {
    Drift: () => "SchemaDrift",
    None: () => null,
    Status: ({ status }) =>
      Match.value(status).pipe(
        Match.when(402, () => "QuotaExhausted"),
        Match.when(403, () => "Blocked"),
        Match.when(429, () => "RateLimited"),
        Match.whenOr(400, 404, 503, () => "UpstreamDown"),
        Match.exhaustive
      ),
    Transport: () => "UpstreamDown",
  });

const usgs = (feed: readonly RecordedType[], fault: Fault) =>
  FakeSite.make(() =>
    Match.valueTags(fault, {
      Drift: ({ body }) =>
        body === "layout"
          ? "<html>The feed moved</html>"
          : JSON.stringify({
              features: [
                {
                  geometry: { coordinates: [12, 34, 5] },
                  id: "invalid-time",
                  properties: {
                    mag: 2,
                    place: "Fiji",
                    time: 1e20,
                    tsunami: 0,
                    url: `${usgsFeedOrigin}/earthquakes/eventpage/invalid-time`,
                  },
                },
              ],
            }),
      None: () =>
        JSON.stringify({
          features: feed.map(feature),
          metadata: { count: feed.length, status: 200 },
          type: "FeatureCollection",
        }),
      Status: ({ status }) => status,
      Transport: () => FakeSite.unreachable,
    })
  );

describe("earthquakes acceptance", () => {
  it.effect.prop(
    "maps every feed event to a schema-valid Earthquake, or fails with the declared error for the fault",
    {
      fault: Arbitrary.schema(FaultSchema),
      feed: Arbitrary.array(Arbitrary.schema(Recorded), { maxLength: 12 }),
      query: Arbitrary.schema(EarthquakeQuery),
    },
    ({ fault, feed, query }) =>
      Effect.gen(function* feedAcceptance() {
        const site = yield* usgs(feed, fault);

        const fiber = yield* ScraperTest.run(Earthquakes, query).pipe(
          Effect.provide(UsgsFeedLive.pipe(Layer.provide(site.layer))),
          Effect.forkChild
        );

        yield* TestClock.adjust("1 second");
        const run = yield* Fiber.join(fiber);

        const failure = expectedFailure(fault);

        const attempts =
          Predicate.isTagged(fault, "Transport") ||
          (Predicate.isTagged(fault, "Status") && fault.status >= 500)
            ? 3
            : 1;

        expect(yield* site.requests).toStrictEqual(
          Array.from(
            { length: attempts },
            () =>
              `${usgsFeedOrigin}/earthquakes/feed/v1.0/summary/${query.minMagnitude}_${query.period}.geojson`
          )
        );
        expect(run.failure?._tag ?? null).toBe(failure);
        expect(run.items.every(Schema.is(Earthquake))).toBe(true);
        expect(run.items).toStrictEqual(
          failure === null ? feed.map(expectedItem) : []
        );
      })
  );

  it.effect.each([
    { minMagnitude: "4.5", period: "year" },
    { minMagnitude: "all", period: "day" },
    { minMagnitude: "4.5", period: "day", region: "Fiji" },
  ])("rejects an unsupported feed query without calling USGS: %j", (query) =>
    Effect.gen(function* unsupportedQuery() {
      const site = yield* usgs([], NoFault.make({}));

      const run = yield* ScraperTest.run(
        Earthquakes,
        // @ts-expect-error -- the queries are ones the Definition's input does not accept
        query
      ).pipe(Effect.provide(UsgsFeedLive.pipe(Layer.provide(site.layer))));

      expect(run.failure?._tag).toBe("InvalidInput");
      expect(run.items).toStrictEqual([]);
      expect(yield* site.requests).toStrictEqual([]);
    })
  );
});
