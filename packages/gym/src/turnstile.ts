import { Effect, Redacted, Schema } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

const Verification = Schema.Struct({ success: Schema.Boolean });

export const cloudflareTurnstile = (
  siteKey: string,
  secret: Redacted.Redacted
) => ({
  siteKey,
  verify: (token: string) =>
    HttpClient.execute(
      HttpClientRequest.post(
        "https://challenges.cloudflare.com/turnstile/v0/siteverify"
      ).pipe(
        HttpClientRequest.bodyUrlParams({
          response: token,
          secret: Redacted.value(secret),
        })
      )
    ).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Verification)),
      Effect.map(({ success }) => success),
      Effect.orElseSucceed(() => false),
      Effect.provide(FetchHttpClient.layer)
    ),
});
