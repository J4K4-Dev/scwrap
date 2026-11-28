import { CloudflareClient } from "@effect/ai-cloudflare";
import { isTransientHttpFailure } from "@scwrap/domain";
import { Config, Effect, Layer, Schedule } from "effect";
import type { Redacted } from "effect";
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

const throughGateway = (gatewayId: string) => (client: HttpClient.HttpClient) =>
  client.pipe(
    HttpClient.mapRequest(
      HttpClientRequest.setHeader("cf-aig-gateway-id", gatewayId)
    ),
    HttpClient.transform((response, request) =>
      Effect.timeoutOrElse(response, {
        duration: "30 seconds",
        orElse: () =>
          Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                description: "Workers AI did not answer within 30 seconds",
                request,
              }),
            })
          ),
      })
    ),
    HttpClient.retry({
      schedule: Schedule.exponential("250 millis"),
      times: 2,
      while: isTransientHttpFailure,
    }),
    HttpClient.tap(annotateLogId)
  );

const layer = (options: AiGatewayOptions) =>
  CloudflareClient.layer({
    accountId: options.accountId,
    apiKey: options.apiToken,
    transformClient: throughGateway(options.gatewayId),
  });

export const AiGateway = {
  layer,
  layerConfig: (options: { readonly gatewayId: Config.Config<string> }) =>
    Layer.unwrap(
      Effect.map(
        Config.all({
          accountId: Config.NonEmptyString("CLOUDFLARE_ACCOUNT_ID"),
          apiToken: Config.Redacted("CLOUDFLARE_AI_TOKEN"),
          gatewayId: options.gatewayId,
        }),
        layer
      )
    ),
};
