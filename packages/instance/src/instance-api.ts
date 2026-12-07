import { Config, Effect, Redacted, Schema, SchemaGetter } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

export class InstanceInfrastructureError extends Schema.TaggedError<InstanceInfrastructureError>()(
  "InstanceInfrastructureError",
  { message: Schema.String }
) {}

export const configuredSecret = (
  value: Redacted.Redacted | undefined,
  variable: string
) => (value === undefined ? Config.Redacted(variable) : Config.succeed(value));

const LegacyTokenState = Schema.Struct({
  deployerToken: Schema.Redacted(Schema.String),
  deployerTokenDigest: Schema.optionalKey(Schema.String),
});

export const isLegacyTokenState = Schema.is(LegacyTokenState);

export const instanceRequest = Effect.fn("InstanceInfrastructure.request")(
  function* request(
    accountId: string,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: Schema.Json
  ) {
    const token = yield* Config.Redacted("CLOUDFLARE_API_TOKEN");

    const base = HttpClientRequest.make(method)(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}${path}`
    ).pipe(HttpClientRequest.bearerToken(Redacted.value(token)));

    const outgoing =
      body === undefined ? base : yield* HttpClientRequest.bodyJson(base, body);

    const response = yield* HttpClient.execute(outgoing);

    if (
      !(response.status === 404 && (method === "GET" || method === "DELETE")) &&
      (response.status < 200 || response.status >= 300)
    ) {
      return yield* new InstanceInfrastructureError({
        message: `Cloudflare ${method} ${path} returned HTTP ${response.status}. Inspect the target before retrying a write.`,
      });
    }

    return response;
  }
);

export const instanceResponse = <A, I>(schema: Schema.Codec<A, I>) =>
  HttpClientResponse.schemaBodyJson(
    Schema.Union([
      Schema.Struct({ result: schema, success: Schema.Literal(true) }).pipe(
        Schema.decodeTo(Schema.toType(schema), {
          decode: SchemaGetter.transform((value) => value.result),
          encode: SchemaGetter.transform((value) => ({
            result: value,
            success: true,
          })),
        })
      ),
      schema,
    ])
  );

export const deleteWorker = (accountId: string, workerName: string) =>
  instanceRequest(
    accountId,
    "DELETE",
    `/workers/scripts/${encodeURIComponent(workerName)}?force=true`
  ).pipe(Effect.asVoid);
