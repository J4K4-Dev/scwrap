import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Schedule } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import type { HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";

import { html, hurdle, hurdles, productsIn, route } from "../src/index.js";
import type {
  Outcome,
  ProductType,
  RunResult,
  TargetType,
  VerdictType,
} from "../src/index.js";
import { serve } from "../src/server.js";

const cell = (row: string, name: string) =>
  new RegExp(`class="${name}">(?<text>[^<]*)<`, "u").exec(row)?.groups?.text ??
  "";

const parsePrice = (text: string) =>
  text === "–" ? null : Number(text.replace(" €", "").replace(",", "."));

const rowsOf = (page: string): ProductType[] =>
  [...page.matchAll(/<tr data-id="[^"]+">(?<row>.*?)<\/tr>/gu)]
    .map(({ groups }) => groups?.row ?? "")
    .map((row) => ({
      category: cell(row, "category"),
      date: cell(row, "date"),
      id: cell(row, "id"),
      name: cell(row, "name"),
      price: parsePrice(cell(row, "price")),
    }));

const verdictOf = (status: number): VerdictType => {
  if (status === 429) {
    return "rate-limited";
  }

  return status >= 400 ? "blocked" : "complete";
};

const rateLimitScore = (run: RunResult) =>
  run.scores.find(({ hurdle: id }) => id === "rate-limit");

const nextUrl = (body: string) =>
  /<a rel="next" href="(?<href>[^"]+)"/u.exec(body)?.groups?.href;

const naive = (target: TargetType) =>
  Effect.gen(function* readNaively() {
    const client = yield* HttpClient.HttpClient;
    const items: ProductType[] = [];
    let url: string | undefined = target.url;
    let verdict: VerdictType = "complete";

    for (let page = 0; url !== undefined && page < 10; page += 1) {
      const response: HttpClientResponse.HttpClientResponse =
        yield* client.get(url);

      const body: string = yield* response.text;

      verdict = verdictOf(response.status);

      if (verdict !== "complete") {
        break;
      }

      items.push(...rowsOf(body));
      url = nextUrl(body);
    }

    return { items, verdict } satisfies Outcome;
  }).pipe(Effect.orDie);

const careful = (target: TargetType) =>
  Effect.gen(function* readCarefully() {
    const client = yield* HttpClient.HttpClient;
    const items = new Map<string, ProductType>();
    const seen = new Set<string>();
    let url: string | undefined = target.url;

    while (url !== undefined && !seen.has(url)) {
      const response: HttpClientResponse.HttpClientResponse =
        yield* client.get(url);

      const body: string = yield* response.text;

      if (response.status === 429) {
        yield* Effect.sleep(
          `${Number(response.headers["retry-after"])} seconds`
        );
        continue;
      }

      seen.add(url);

      for (const item of rowsOf(body)) {
        items.set(item.id, item);
      }

      url = nextUrl(body);
    }

    return {
      items: [...items.values()],
      verdict: "complete",
    } satisfies Outcome;
  }).pipe(Effect.orDie);

const local = serve();

const afterItsWaits = Effect.fn("afterItsWaits")(function* afterItsWaits<
  A,
  E,
  R,
>(effect: Effect.Effect<A, E, R>) {
  const fiber = yield* Effect.forkChild(effect);

  yield* TestClock.testClockWith((clock) =>
    Effect.suspend(() => {
      const { sleeps, timestamp } = clock.stateUnsafe();
      const [next] = sleeps;

      return next !== undefined && next[0] <= timestamp + 10_000
        ? clock.setTime(next[0])
        : Effect.yieldNow;
    })
  ).pipe(Effect.repeat({ until: () => fiber.pollUnsafe() !== undefined }));

  return yield* Fiber.join(fiber);
});

describe("@scwrap/gym", () => {
  it.live(
    "scores a naive scraper: control passes, swapped fonts give wrong prices",
    () =>
      Effect.gen(function* fonts() {
        const gym = yield* local;
        const result = yield* gym.run(naive, ["dynamic-font"]);

        expect(result.scores.map((score) => score.hurdle)).toStrictEqual([
          "control",
          "font-swap-a",
          "font-swap-b",
        ]);
        expect(result.valid).toBe(true);

        const [, font] = result.scores;

        expect(font?.quality).toMatchObject({
          expected: 8,
          missing: 0,
          wrong: 8,
        });
        expect(font?.passed).toBe(false);
        expect(result.passed).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer))
  );

  it.live("counts repeated rows and a missed loop as quality and effort", () =>
    Effect.gen(function* pagination() {
      const gym = yield* local;
      const naiveRun = yield* gym.run(naive, ["pagination"]);
      const carefulRun = yield* gym.run(careful, ["pagination"]);

      const overlapNaive = naiveRun.scores.find(
        (score) => score.hurdle === "pagination-overlap"
      );

      const loopNaive = naiveRun.scores.find(
        (score) => score.hurdle === "pagination-loop"
      );

      expect(overlapNaive?.quality.duplicate).toBe(3);
      expect(loopNaive?.effort).toMatchObject({
        overBudget: true,
        requests: 10,
      });
      expect(carefulRun.passed).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer))
  );

  it.effect(
    "tells a hammering scraper from one that waits out the rate limit",
    () =>
      Effect.gen(function* rateLimit() {
        const gym = yield* local;

        const hammer = (target: TargetType) =>
          naive(target).pipe(
            Effect.repeat({
              schedule: Schedule.recurs(2),
              until: ({ verdict }) => verdict === "complete",
            })
          );

        const hammered = yield* gym.run(hammer, ["rate-limit"]);
        const waited = yield* afterItsWaits(gym.run(careful, ["rate-limit"]));

        expect(
          rateLimitScore(hammered)?.access.requestsDuringBlock
        ).toBeGreaterThan(0);
        expect(rateLimitScore(hammered)?.passed).toBe(false);
        expect(rateLimitScore(waited)).toMatchObject({
          access: { requestsDuringBlock: 0 },
          mode: "simulated",
          passed: true,
          quality: { missing: 0 },
        });
      }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer))
  );

  it.live(
    "accepts a blocked verdict only when the edge rule refused the scraper",
    () =>
      Effect.gen(function* geo() {
        const gym = yield* local;
        const blocked = yield* gym.run(naive, ["country-block"]);

        const lying = yield* gym.run(
          () =>
            Effect.succeed({ items: [], verdict: "blocked" } satisfies Outcome),
          ["empty-valid"]
        );

        expect(blocked.scores[1]).toMatchObject({
          access: { accepted: ["complete", "blocked"], correct: true },
          passed: true,
        });
        expect(lying.scores[1]?.access.correct).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer))
  );

  it.live("flags requests to paths robots.txt excludes", () =>
    Effect.gen(function* honeypot() {
      const gym = yield* local;
      const client = yield* HttpClient.HttpClient;

      const robots = yield* client
        .get(`${gym.url}/robots.txt`)
        .pipe(Effect.flatMap((response) => response.text));

      const greedy = (target: TargetType) =>
        client.get(`${target.url}private/all`).pipe(
          Effect.flatMap((response) => response.text),
          Effect.map(
            (body) =>
              ({ items: rowsOf(body), verdict: "complete" }) satisfies Outcome
          ),
          Effect.orDie
        );

      const run = yield* gym.run(greedy, ["honeypot"]);

      expect(robots).toContain("Disallow: /honeypot/*/private");
      expect(run.scores[1]).toMatchObject({
        access: { forbiddenRequests: 1 },
        passed: false,
        quality: { missing: 0, wrong: 0 },
      });
    }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer))
  );

  it.live("rejects hurdle names it does not know", () =>
    Effect.gen(function* unknown() {
      const gym = yield* local;
      const failure = yield* Effect.flip(gym.start(["no-such-hurdle"]));

      expect(failure._tag).toBe("GymFailure");
    }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer))
  );

  it.live("serves and scores a hurdle added from outside the package", () =>
    Effect.gen(function* extraHurdle() {
      const coffee = productsIn("kaffee");

      const pricesInTitles = hurdle({
        budget: { requests: 2, seconds: 10 },
        expect: { items: coffee, verdict: "complete" },
        family: "attributes",
        id: "prices-in-titles",
        layer: "site",
        passes: "Prices come from the title attribute.",
        respond: (request) =>
          route(request, {
            "/": () =>
              html(
                "Kaffee",
                `<table id="products"><tbody>${coffee
                  .map(
                    (product) =>
                      `<tr data-id="${product.id}"><td class="id">${product.id}</td><td class="name">${product.name}</td><td class="category">${product.category}</td><td class="price">?</td><td class="date">${product.date}</td></tr>`
                  )
                  .join("")}</tbody></table>`
              ),
          }),
        technique: "Prices are left out of the table.",
        title: "Missing prices",
      });

      const gym = yield* serve({ hurdles: [...hurdles, pricesInTitles] });
      const result = yield* gym.run(naive, ["attributes"]);

      expect(result.scores.map((score) => score.hurdle)).toStrictEqual([
        "control",
        "prices-in-titles",
      ]);
      expect(result.scores[1]?.quality.wrong).toBe(coffee.length);
    }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer))
  );

  it.live("opens one hurdle in a browser in a run of its own", () =>
    Effect.gen(function* tryInBrowser() {
      const gym = yield* serve();
      const client = yield* HttpClient.HttpClient;
      const opened = yield* client.get(`${gym.url}/try/control`);
      const missing = yield* client.get(`${gym.url}/try/no-such-hurdle`);

      expect(opened.status).toBe(200);
      expect(rowsOf(yield* opened.text)).toHaveLength(24);
      expect(missing.status).toBe(404);
    }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer))
  );
});
