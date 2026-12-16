import { CloudflareClient } from "@effect/ai-cloudflare";
import { Connection, isTransientHttpFailure } from "@scwrap/domain";
import { Effect, Layer, Redacted, Schedule } from "effect";
import type { Config } from "effect";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/http";
import type { HttpClientResponse } from "effect/http";

export interface AiGatewayOptions {
  readonly accountId: string;
  readonly apiToken: Redacted.Redacted;
  readonly gatewayId: string;
}

const annotateLogId = (response: HttpClientResponse.HttpClientResponse) => {
  const logId = response.headers["cf-aig-log-id"];

  return logId === undefined
    ? Effect.void
    : Effect.annotateCurrentSpan("cloudflare.aig_log_id", logId);
};

const deadline = "30 seconds";

const unanswered = (
  request: HttpClientRequest.HttpClientRequest,
  description: string
) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({ description, request }),
  });

const finished = (
  request: HttpClientRequest.HttpClientRequest,
  response: HttpClientResponse.HttpClientResponse
) =>
  Effect.timeoutOrElse(Effect.ignore(response.text), {
    duration: deadline,
    orElse: () =>
      Effect.fail(
        unanswered(
          request,
          `Workers AI did not finish its answer within ${deadline}`
        )
      ),
  });

const throughGateway = (gatewayId: string) => (client: HttpClient.HttpClient) =>
  client.pipe(
    HttpClient.mapRequest(
      HttpClientRequest.setHeader("cf-aig-gateway-id", gatewayId)
    ),
    HttpClient.transform((response, request) =>
      Effect.timeoutOrElse(response, {
        duration: deadline,
        orElse: () =>
          Effect.fail(
            unanswered(request, `Workers AI did not answer within ${deadline}`)
          ),
      })
    ),
    HttpClient.retry({
      schedule: Schedule.exponential("250 millis"),
      times: 2,
      while: isTransientHttpFailure,
    }),
    HttpClient.transform((response, request) =>
      response.pipe(
        Effect.tap((answer) => finished(request, answer)),
        Effect.tapError(({ response: refusal }) =>
          refusal === undefined ? Effect.void : finished(request, refusal)
        )
      )
    ),
    HttpClient.tap(annotateLogId)
  );

const layer = (options: AiGatewayOptions) =>
  CloudflareClient.layer({
    accountId: options.accountId,
    apiKey: options.apiToken,
    transformClient: throughGateway(options.gatewayId),
  });

const heldByTheConnection = Redacted.make("held-by-the-connection");

export const AiGateway = {
  layer,
  layerConfig: <const Name extends string = "default">(options: {
    readonly gatewayId: Config.Config<string>;
    readonly connection?: Name;
  }) =>
    Connection.layer("workers-ai", options.connection, (connection) =>
      Layer.unwrap(
        Effect.gen(function* aiGateway() {
          const gatewayId = yield* options.gatewayId;

          return layer({
            accountId: "connection",
            apiToken: heldByTheConnection,
            gatewayId,
          }).pipe(
            Layer.provide(
              Layer.succeed(
                HttpClient.HttpClient,
                Connection.httpClient(
                  // oxlint-disable-next-line typescript/promise-function-async -- a connection's fetch is a Promise boundary.
                  (request) => connection.fetch(request)
                )
              )
            )
          );
        })
      )
    ),
};
