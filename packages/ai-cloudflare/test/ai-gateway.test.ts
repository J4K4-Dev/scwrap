import { CloudflareDecisionModel } from "@effect/ai-cloudflare";
import { describe, expect, it } from "@effect/vitest";
import { TextCaptcha, TextCaptchaSolver } from "@scwrap/domain";
import { Effect, Fiber, Layer, Match, Redacted, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";

import { AiGateway } from "../src/index.js";

const accountId = "4f1c0d6e2b9a";

const gatewayId = "scwrap-captcha-test";

const apiToken = "cf-ai-token-7Qx9Lw";

const Status = Schema.Literals([200, 400, 401, 408, 429, 500, 502, 503]);

const ClefRequest = Schema.Struct({
  images: Schema.Array(
    Schema.Struct({ base64: Schema.String, content_type: Schema.String })
  ),
  model: Schema.String,
  questions: Schema.Record(
    Schema.String,
    Schema.Struct({
      criteria: Schema.Record(Schema.String, Schema.Null),
      instructions: Schema.String,
      type: Schema.Literal("choice"),
    })
  ),
});

type ClefRequestType = typeof ClefRequest.Type;

interface Sent {
  readonly url: string;
  readonly authorization: string | undefined;
  readonly gateway: string | undefined;
  readonly body: ClefRequestType;
}

const decoder = new TextDecoder();

const transient = (status: number) => status === 408 || status >= 500;

const clefAnswers = ({ questions }: ClefRequestType) =>
  Object.fromEntries(
    Object.entries(questions).map(([id, { criteria }]) => {
      const letters = Object.keys(criteria);

      return [
        id,
        {
          choice: letters[0],
          confidence: 0.9,
          probabilities: Object.fromEntries(
            letters.map((letter, index) => [letter, index === 0 ? 1 : 0])
          ),
          type: "choice",
        },
      ];
    })
  );

const cloudflare = (statuses: readonly number[], sent: Sent[]) =>
  HttpClient.make((request, url) =>
    Effect.gen(function* fakeCloudflare() {
      const body = yield* Schema.decodeEffect(
        Schema.fromJsonString(ClefRequest)
      )(
        Match.value(request.body).pipe(
          Match.tag("Uint8Array", (encoded) => decoder.decode(encoded.body)),
          Match.orElse(() => "")
        )
      ).pipe(Effect.orDie);

      const status = statuses[sent.length] ?? 200;

      sent.push({
        authorization: request.headers.authorization,
        body,
        gateway: request.headers["cf-aig-gateway-id"],
        url: url.href,
      });

      return HttpClientResponse.fromWeb(
        request,
        status === 200
          ? Response.json({
              result: {
                answers: clefAnswers(body),
                model: "clef",
                usage: { input_tokens: 1776, output_tokens: 0 },
              },
              success: true,
            })
          : Response.json(
              {
                errors: [{ code: 10_000, message: "refused" }],
                success: false,
              },
              { status }
            )
      );
    })
  );

const readThroughGateway = (statuses: readonly number[], sent: Sent[]) =>
  Effect.gen(function* read() {
    const solver = yield* TextCaptchaSolver.fromDecisionModel({
      solver: "clef",
    });

    return yield* solver.read(
      new TextCaptcha({
        alphabet: "XYZ",
        image: Uint8Array.of(1, 2, 3),
        length: 2,
        mediaType: "image/png",
      })
    );
  }).pipe(
    Effect.provide(
      CloudflareDecisionModel.layer({ model: "clef" }).pipe(
        Layer.provide(
          AiGateway.layer({
            accountId,
            apiToken: Redacted.make(apiToken),
            gatewayId,
          })
        ),
        Layer.provide(
          Layer.succeed(HttpClient.HttpClient, cloudflare(statuses, sent))
        )
      )
    )
  );

describe("AiGateway", () => {
  it.effect(
    "asks the account's Clef model through the AI Gateway with the bearer token",
    () =>
      Effect.gen(function* requestContract() {
        const sent: Sent[] = [];

        const reading = yield* readThroughGateway([], sent).pipe(
          TestClock.withLive
        );

        expect(reading).toStrictEqual({
          confidence: 0.9,
          solver: "clef",
          text: "XX",
        });

        expect(
          sent.map(({ authorization, gateway, url }) => ({
            authorization,
            gateway,
            url,
          }))
        ).toStrictEqual([
          {
            authorization: `Bearer ${apiToken}`,
            gateway: gatewayId,
            url: `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/cloudflare/clef`,
          },
        ]);

        expect(sent[0]?.body).toMatchObject({
          images: [{ base64: "AQID", content_type: "image/png" }],
          model: "clef",
          questions: {
            c1: { criteria: { X: null, Y: null, Z: null }, type: "choice" },
            c2: { criteria: { X: null, Y: null, Z: null }, type: "choice" },
          },
        });
      })
  );

  it.effect.prop(
    "retries timeouts and server errors twice, and fails other refusals at once",
    { first: Status, second: Status },
    ({ first, second }) =>
      Effect.gen(function* retryContract() {
        const sent: Sent[] = [];

        const reading = yield* Effect.forkChild(
          Effect.result(readThroughGateway([first, second, 503], sent))
        );

        yield* TestClock.adjust("5 seconds");

        const result = yield* Fiber.join(reading);

        const expectedRequests = Match.value({ first, second }).pipe(
          Match.when({ first: (status) => !transient(status) }, () => 1),
          Match.when({ second: (status) => !transient(status) }, () => 2),
          Match.orElse(() => 3)
        );

        const succeeds = first === 200 || (transient(first) && second === 200);

        expect(sent).toHaveLength(expectedRequests);
        expect(result._tag).toBe(succeeds ? "Success" : "Failure");
      })
  );
});
