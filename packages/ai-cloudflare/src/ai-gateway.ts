import { CloudflareClient } from "@effect/ai-cloudflare";
import {
  frontDeskHttpClient,
  InstanceCredentials,
  isTransientHttpFailure,
} from "@scwrap/domain";
import { Config, Effect, Layer, Option, Redacted, Schedule } from "effect";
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

const throughFrontDesk = Layer.succeed(
  HttpClient.HttpClient,
  frontDeskHttpClient({
    outsideInstance:
      "AiGateway reaches Workers AI through the instance's front desk",
    // oxlint-disable-next-line typescript/promise-function-async -- aiFetch is the front desk's RPC method, a Promise boundary.
    send: (credentials, request) => credentials.aiFetch(request),
  })
);

const frontDeskToken = Redacted.make("held-by-the-front-desk");

export const AiGateway = {
  layer,
  layerConfig: (options: { readonly gatewayId: Config.Config<string> }) =>
    Layer.unwrap(
      Effect.gen(function* aiGateway() {
        const credentials = yield* InstanceCredentials;

        const accountId = yield* Config.NonEmptyString("CLOUDFLARE_ACCOUNT_ID");

        const gatewayId = yield* options.gatewayId;

        return Option.isSome(credentials)
          ? layer({ accountId, apiToken: frontDeskToken, gatewayId }).pipe(
              Layer.provide(throughFrontDesk)
            )
          : layer({
              accountId,
              apiToken: yield* Config.Redacted("CLOUDFLARE_AI_TOKEN"),
              gatewayId,
            });
      })
    ),
};
