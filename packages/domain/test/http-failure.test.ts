import { expect, it } from "@effect/vitest";
import {
  Arbitrary,
  Effect,
  Fiber,
  Match,
  Predicate,
  Ref,
  Schema,
} from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";

import {
  httpFailure,
  httpStatusFailure,
  QuotaExhausted,
  retryHttpClient,
} from "../src/index.js";

const Fault = Schema.Union([
  Schema.TaggedStruct("Status", {
    status: Schema.Union([
      Schema.Literals([401, 402, 403, 408, 419, 429, 500, 501, 503, 599]),
      Schema.Int.check(Schema.isBetween({ maximum: 599, minimum: 400 })),
    ]),
  }),
  Schema.TaggedStruct("Transport", {}),
  Schema.TaggedStruct("Timeout", {}),
]);

it.effect.prop(
  "classifies HTTP failures with local overrides and bounds retries without repeating denials or rate limits",
  {
    fault: Arbitrary.schema(Fault),
    override: Arbitrary.schema(Schema.Literals([401, 402, 403, 419, 429, 503])),
  },
  ({ fault, override }) =>
    Effect.gen(function* httpContract() {
      const calls = yield* Ref.make(0);

      const client = retryHttpClient(
        HttpClient.make((request) =>
          Effect.gen(function* respond() {
            yield* Ref.update(calls, (count) => count + 1);

            return yield* Match.valueTags(fault, {
              Status: ({ status }) =>
                Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    new Response("", { status })
                  )
                ),
              Timeout: () => Effect.never,
              Transport: () =>
                Effect.fail(
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({ request }),
                  })
                ),
            });
          })
        )
      );

      const result = yield* client.get("https://source.example/feed").pipe(
        Effect.mapError((error) =>
          httpFailure(error, {
            [override]: (reason) => new QuotaExhausted({ reason }),
          })
        ),
        Effect.flip,
        Effect.forkChild
      );

      yield* TestClock.adjust("2 minutes");
      const failure = yield* Fiber.join(result);

      const defaults = new Map([
        [401, "Blocked"],
        [403, "Blocked"],
        [429, "RateLimited"],
      ]);

      let expected = "UpstreamDown";

      if (Predicate.isTagged(fault, "Status")) {
        expected =
          fault.status === override
            ? "QuotaExhausted"
            : (defaults.get(fault.status) ?? "UpstreamDown");
      }

      expect(failure._tag).toBe(expected);

      const transient =
        !Predicate.isTagged(fault, "Status") ||
        fault.status === 408 ||
        fault.status >= 500;

      expect(yield* Ref.get(calls)).toBe(transient ? 3 : 1);

      if (Predicate.isTagged(fault, "Status")) {
        expect(
          httpStatusFailure(fault.status, "source failure", {
            [override]: (reason) => new QuotaExhausted({ reason }),
          }).reason
        ).toBe("source failure");
      }
    })
);
