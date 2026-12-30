import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { Effect, Fiber, Predicate, Schema } from "effect";
import { HttpClientRequest } from "effect/http";
import { TestClock } from "effect/testing";

import { Download, InvalidInput, QuotaExhausted } from "../src/index.js";
import type {
  Blocked,
  RateLimited,
  SchemaDrift,
  UpstreamDown,
} from "../src/index.js";
import { FakeSite } from "../src/testing.js";

const url = "https://source.example/feed";

const Feed = Schema.Struct({ rows: Schema.Array(Schema.Int) });

const afterRetries = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* settle() {
    const fiber = yield* Effect.forkChild(effect);

    yield* TestClock.adjust("2 minutes");

    return yield* Fiber.join(fiber);
  });

describe("Download", () => {
  it.effect("decodes a JSON body with the schema", () =>
    Effect.gen(function* decodes() {
      const site = yield* FakeSite.make({ [url]: '{"rows":[1,2],"extra":1}' });

      const feed = yield* Download.json(url, Feed).pipe(
        Effect.provide(site.layer)
      );

      expect(feed).toStrictEqual({ rows: [1, 2] });
      expect(yield* site.requests).toStrictEqual([url]);
    })
  );

  it.effect(
    "reports a body the schema rejects as SchemaDrift with a sample",
    () =>
      Effect.gen(function* drifts() {
        const body = `<html>${"moved ".repeat(200)}</html>`;

        const error = yield* Download.json(url, Feed).pipe(
          Effect.flip,
          Effect.provide(FakeSite.layer({ [url]: body }))
        );

        expect(Predicate.isTagged(error, "SchemaDrift") && error.sample).toBe(
          body.slice(0, 500)
        );
      })
  );

  it.effect.each([
    { attempts: 3, method: "GET", reply: 503, tag: "UpstreamDown" },
    { attempts: 1, method: "POST", reply: 503, tag: "UpstreamDown" },
    {
      attempts: 3,
      method: "GET",
      reply: FakeSite.unreachable,
      tag: "UpstreamDown",
    },
    { attempts: 1, method: "GET", reply: 429, tag: "RateLimited" },
    { attempts: 1, method: "GET", reply: 403, tag: "Blocked" },
    { attempts: 1, method: "GET", reply: 402, tag: "QuotaExhausted" },
    { attempts: 1, method: "GET", reply: 404, tag: "UpstreamDown" },
  ] as const)(
    "maps a failed $method ($reply) to $tag after $attempts attempts",
    ({ attempts, method, reply, tag }) =>
      Effect.gen(function* fails() {
        const site = yield* FakeSite.make(() => reply);

        const error = yield* afterRetries(
          Download.text(HttpClientRequest.make(method)(url), {
            statuses: { 402: (reason) => new QuotaExhausted({ reason }) },
          }).pipe(Effect.flip, Effect.provide(site.layer))
        );

        expect(error._tag).toBe(tag);
        expect(yield* site.requests).toHaveLength(attempts);
      })
  );

  it.effect.each([
    "",
    " \n",
    "<html><title>Just a moment...</title></html>",
    '<script src="/cdn-cgi/challenge-platform/h/b/orchestrate"></script>',
  ])("reports an empty or challenge body as Blocked: %j", (body) =>
    Effect.gen(function* blocked() {
      const error = yield* Download.json(url, Feed).pipe(
        Effect.flip,
        Effect.provide(FakeSite.layer({ [url]: body }))
      );

      expect(error._tag).toBe("Blocked");
    })
  );

  it.effect(
    "reads a page that carries Cloudflare's JavaScript detections script",
    () =>
      Effect.gen(function* detections() {
        const page =
          "<title>Fares</title><p>12 EUR</p><script>window.__CF$cv$params={r:'1'};a.src='/cdn-cgi/challenge-platform/scripts/jsd/main.js'</script><script src=\"/cdn-cgi/challenge-platform/h/b/scripts/jsd/1a2b/main.js\"></script>";

        const body = yield* Download.text(url).pipe(
          Effect.provide(FakeSite.layer({ [url]: page }))
        );

        expect(body).toBe(page);
      })
  );

  it.effect(
    "decodes text with the declared, then the given, character set",
    () =>
      Effect.gen(function* encodings() {
        const latin1 = new Uint8Array([0x47, 0x72, 0xfc, 0xdf, 0x65]);

        const site = FakeSite.layer((requested) =>
          requested.pathname === "/declared"
            ? new Response(latin1, {
                headers: { "content-type": "text/html; charset=iso-8859-1" },
              })
            : new Response(latin1)
        );

        const read = (path: string, encoding?: string) =>
          Download.text(
            `https://source.example/${path}`,
            encoding === undefined ? {} : { encoding }
          ).pipe(Effect.provide(site));

        expect(yield* read("declared", "utf-8")).toBe("Grüße");
        expect(yield* read("undeclared", "iso-8859-1")).toBe("Grüße");
        expect(yield* read("undeclared")).not.toBe("Grüße");
        expect((yield* Effect.flip(read("undeclared", "klingon")))._tag).toBe(
          "SchemaDrift"
        );
      })
  );

  it.effect("returns bytes unchanged and treats an empty body as Blocked", () =>
    Effect.gen(function* binary() {
      const image = new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0x80]);

      const site = FakeSite.layer({
        "https://source.example/captcha.jpg": new Response(image),
        "https://source.example/empty.jpg": "",
      });

      expect(
        yield* Download.bytes("https://source.example/captcha.jpg").pipe(
          Effect.provide(site)
        )
      ).toStrictEqual(image);

      const error = yield* Download.bytes(
        "https://source.example/empty.jpg"
      ).pipe(Effect.flip, Effect.provide(site));

      expect(error._tag).toBe("Blocked");
    })
  );

  it("adds each status override's error to the failures of a download", () => {
    const overridden = Download.json(url, Feed, {
      statuses: {
        402: (reason) => new QuotaExhausted({ reason }),
        410: (reason) => new InvalidInput({ reason }),
      },
    });

    expectTypeOf<Effect.Error<typeof overridden>>().toEqualTypeOf<
      | Blocked
      | InvalidInput
      | QuotaExhausted
      | RateLimited
      | SchemaDrift
      | UpstreamDown
    >();
    const plain = Download.bytes(url);

    expectTypeOf<Effect.Error<typeof plain>>().toEqualTypeOf<
      Blocked | RateLimited | UpstreamDown
    >();
  });
});
