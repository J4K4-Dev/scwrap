// @effect-diagnostics asyncFunction:off -- The fake front desk is a Promise-based RPC stub, as on an instance.
import { describe, expect, it } from "@effect/vitest";
import { Connection, TextCaptcha, TextCaptchaSolver } from "@scwrap/domain";
import {
  Config,
  Effect,
  Fiber,
  Latch,
  Layer,
  Match,
  Redacted,
  Ref,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";

import { AiGateway, CloudflareDecisionModel } from "../src/index.js";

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
  readonly connection?: string;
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

const readCaptcha = Effect.gen(function* read() {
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
});

const readThrough = (client: HttpClient.HttpClient) =>
  readCaptcha.pipe(
    Effect.provide(
      CloudflareDecisionModel.layer({ model: "clef" }).pipe(
        Layer.provide(
          AiGateway.layer({
            accountId,
            apiToken: Redacted.make(apiToken),
            gatewayId,
          })
        ),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, client))
      )
    )
  );

const readThroughGateway = (statuses: readonly number[], sent: Sent[]) =>
  readThrough(cloudflare(statuses, sent));

const throughFrontDesk = (sent: Sent[]) =>
  readCaptcha.pipe(
    Effect.provide(
      CloudflareDecisionModel.layer({ model: "clef" })
        .pipe(
          Layer.provide(
            AiGateway.layerConfig({ gatewayId: Config.succeed(gatewayId) })
          ),
          Layer.provide(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() =>
                Effect.die("Workers AI must be reached through the front desk")
              )
            )
          )
        )
        .pipe(
          Layer.provide(
            Connection.frontDesk({
              aiFetch: async (connection, request) => {
                const body = Schema.decodeUnknownSync(
                  Schema.fromJsonString(ClefRequest)
                )(await request.text());

                sent.push({
                  authorization:
                    request.headers.get("authorization") ?? undefined,
                  body,
                  connection,
                  gateway:
                    request.headers.get("cf-aig-gateway-id") ?? undefined,
                  url: request.url,
                });

                return Response.json({
                  result: {
                    answers: clefAnswers(body),
                    model: "clef",
                    usage: { input_tokens: 1776, output_tokens: 0 },
                  },
                  success: true,
                });
              },
              browserOpen: async () =>
                await Promise.reject(new Error("Unexpected browser")),
              firecrawlFetch: async () =>
                await Promise.reject(new Error("Unexpected Firecrawl")),
              managedFetch: async () =>
                await Promise.reject(new Error("Unexpected managed API")),
              proxyFetch: async () =>
                await Promise.reject(new Error("Unexpected proxy")),
            })
          )
        )
    )
  );

describe("AiGateway", () => {
  it.effect(
    "sends Clef requests through the workers-ai connection, which holds the account and token",
    () =>
      Effect.gen(function* frontDesk() {
        const sent: Sent[] = [];

        const reading = yield* throughFrontDesk(sent).pipe(TestClock.withLive);

        expect(reading.text).toBe("XX");
        expect(
          sent.map(({ connection, gateway, url }) => ({
            connection,
            gateway,
            url,
          }))
        ).toStrictEqual([
          {
            connection: "default",
            gateway: gatewayId,
            url: "https://api.cloudflare.com/client/v4/accounts/connection/ai/run/@cf/cloudflare/clef",
          },
        ]);
      })
  );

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

  it.effect.each([
    { asked: 1, status: 200 },
    { asked: 1, status: 400 },
    { asked: 3, status: 503 },
  ])(
    "fails when Workers AI answers $status and then sends no body within 30 seconds, without asking again for the body",
    ({ asked, status }) =>
      Effect.gen(function* stalled() {
        const reading = Latch.makeUnsafe(false);
        const requests = yield* Ref.make(0);

        const stalling = HttpClient.make((request) =>
          Ref.update(requests, (count) => count + 1).pipe(
            Effect.as(
              HttpClientResponse.fromWeb(
                request,
                new Response(
                  new ReadableStream(
                    {
                      pull: () => {
                        reading.openUnsafe();
                      },
                    },
                    { highWaterMark: 0 }
                  ),
                  { status }
                )
              )
            )
          )
        );

        const fiber = yield* readThrough(stalling).pipe(
          Effect.flip,
          Effect.forkChild
        );

        yield* TestClock.adjust("1 second");
        yield* reading.await;
        yield* TestClock.adjust("30 seconds");

        const error = yield* Fiber.join(fiber);

        expect(error._tag).toBe("CaptchaUnreadable");
        expect(error.reason).toContain(
          "Workers AI did not finish its answer within 30 seconds"
        );
        expect(yield* Ref.get(requests)).toBe(asked);
      })
  );
});
