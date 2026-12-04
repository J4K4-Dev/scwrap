import { ErrorBody } from "@scwrap/client/protocol";
import { Effect, Option, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import type { HttpClientResponse } from "effect/http";

export const Connection = Schema.Struct({
  instance: Schema.String,
  token: Schema.String,
});

export const previewItems = 100;

const unauthorizedReason = "The instance does not accept this run token";

export const reasonOfResponse = Effect.fnUntraced(function* reasonOf(
  response: HttpClientResponse.HttpClientResponse
) {
  if (response.status === 401) {
    return unauthorizedReason;
  }

  const body = yield* response.json.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ErrorBody)),
    Effect.option
  );

  return Option.match(body, {
    onNone: () => `HTTP ${response.status}`,
    onSome: ({ error, reason }) =>
      `HTTP ${response.status}: ${error}${reason === undefined ? "" : ` (${reason})`}`,
  });
});

export const send = Effect.fnUntraced(function* send(
  connection: typeof Connection.Type,
  request: HttpClientRequest.HttpClientRequest
) {
  const http = yield* HttpClient.HttpClient;

  return yield* http
    .execute(
      request.pipe(
        HttpClientRequest.prependUrl(connection.instance),
        HttpClientRequest.bearerToken(connection.token)
      )
    )
    .pipe(Effect.mapError(() => `Cannot reach ${connection.instance}`));
});

export const readJson = <
  S extends Schema.Top & { readonly DecodingServices: never },
>(
  schema: S
) =>
  Effect.fnUntraced(function* readJsonBody(
    connection: typeof Connection.Type,
    path: string
  ) {
    const response = yield* send(connection, HttpClientRequest.get(path));

    if (response.status !== 200) {
      return yield* Effect.fail(yield* reasonOfResponse(response));
    }

    return yield* response.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(schema)),
      Effect.mapError(() => `${path} answered with an unreadable body`)
    );
  });

export const fetching = <A, Args>(
  fetch: (args: Args) => Effect.Effect<A, string, HttpClient.HttpClient>
) =>
  HttpClient.HttpClient.pipe(
    Effect.map(
      (http) => (args: Args) =>
        fetch(args).pipe(Effect.provideService(HttpClient.HttpClient, http))
    )
  );

export const enc = encodeURIComponent;

export const itemsPath = (resultId: string) =>
  `/results/${enc(resultId)}/items`;
