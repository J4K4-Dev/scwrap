import { Effect, Predicate, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import { Blocked } from "./blocked.js";
import {
  httpFailure,
  retryHttpClient,
  timedHttpClient,
} from "./http-failure.js";
import { SchemaDrift } from "./schema-drift.js";

type Target = string | HttpClientRequest.HttpClientRequest;

interface DeclaredError {
  readonly _tag: string;
}

type StatusErrors = Readonly<Record<number, DeclaredError>>;

interface Options<Errors extends StatusErrors> {
  readonly statuses?: {
    readonly [Status in keyof Errors]: (reason: string) => Errors[Status];
  };
}

interface TextOptions<Errors extends StatusErrors> extends Options<Errors> {
  readonly encoding?: string;
}

const sampleLength = 500;

const download = Effect.fnUntraced(function* download<
  Errors extends StatusErrors,
>(target: Target, options: Options<Errors> | undefined) {
  const request = Predicate.isString(target)
    ? HttpClientRequest.get(target)
    : target;

  const label = `${request.method} ${request.url}`;
  const client = yield* HttpClient.HttpClient;

  yield* Effect.annotateCurrentSpan({
    method: request.method,
    url: request.url,
  });

  const response = yield* (
    request.method === "GET" || request.method === "HEAD"
      ? retryHttpClient(client)
      : timedHttpClient(client)
  )
    .execute(request)
    .pipe(
      Effect.mapError((error) =>
        httpFailure<Errors[keyof Errors]>(error, options?.statuses)
      )
    );

  const buffer = yield* response.arrayBuffer.pipe(
    Effect.timeout("30 seconds"),
    Effect.mapError((error) => httpFailure(error))
  );

  return { buffer, label, response };
});

const bytes = Effect.fn("Download.bytes")(function* bytes<
  Errors extends StatusErrors = Record<never, never>,
>(target: Target, options?: Options<Errors>) {
  const { buffer, label, response } = yield* download(target, options);

  if (buffer.byteLength === 0) {
    return yield* new Blocked({
      reason: `${label}: HTTP ${response.status} with an empty body`,
    });
  }

  return new Uint8Array(buffer);
});

const readText = Effect.fnUntraced(function* readText<
  Errors extends StatusErrors,
>(target: Target, options: TextOptions<Errors> | undefined) {
  const { buffer, label, response } = yield* download(target, options);

  const charset =
    /charset=["']?(?<encoding>[\w-]+)/iu.exec(
      response.headers["content-type"] ?? ""
    )?.[1] ??
    options?.encoding ??
    "utf-8";

  const body = yield* Effect.try({
    catch: () =>
      new SchemaDrift({
        reason: `Unsupported character encoding: ${charset}`,
        sample: label,
      }),
    try: () => new TextDecoder(charset).decode(buffer),
  });

  if (body.trim() === "") {
    return yield* new Blocked({
      reason: `${label}: HTTP ${response.status} with an empty body`,
    });
  }

  if (
    /cf-chl|challenge-platform\/[^"'\s]*orchestrate|<title>\s*(?:just a moment|security verification)/iu.test(
      body
    )
  ) {
    return yield* new Blocked({ reason: `Upstream challenge page: ${label}` });
  }

  return body;
});

const text = Effect.fn("Download.text")(function* text<
  Errors extends StatusErrors = Record<never, never>,
>(target: Target, options?: TextOptions<Errors>) {
  return yield* readText(target, options);
});

const json = Effect.fn("Download.json")(function* json<
  S extends Schema.Top,
  Errors extends StatusErrors = Record<never, never>,
>(target: Target, schema: S, options?: Options<Errors>) {
  const body = yield* readText(target, options);

  return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(body).pipe(
    Effect.mapError(
      (issue) =>
        new SchemaDrift({
          reason: issue.message,
          sample: body.slice(0, sampleLength),
        })
    )
  );
});

export const Download = { bytes, json, text } as const;
