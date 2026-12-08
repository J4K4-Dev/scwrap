import { Scraper } from "@scwrap/domain";
import type { ScraperDefinition } from "@scwrap/domain";
import type { Redacted } from "effect";
import { Effect, Option, Ref, Schedule, Schema, Stream } from "effect";
import { Ndjson } from "effect/encoding";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { HttpApiClient } from "effect/http-api";

import { ErrorBody, RunsApi } from "./protocol.js";
import type { ResultRecord } from "./protocol.js";

export class ClientFailure extends Schema.TaggedError<ClientFailure>()(
  "ClientFailure",
  {
    code: Schema.optionalKey(Schema.String),
    reason: Schema.String,
    status: Schema.optionalKey(Schema.Int),
  }
) {}

interface RunOptions {
  readonly idempotencyKey?: string;
}

interface Connection {
  readonly instance: string;
  readonly token: Redacted.Redacted;
}

export const createClient = Effect.fn("Client.make")(function* createClient(
  options: Connection
) {
  const url = yield* Effect.try({
    catch: () => new ClientFailure({ reason: "Invalid instance URL" }),
    try: () => new URL(options.instance),
  });

  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    return yield* new ClientFailure({
      reason: "Instance must be an HTTPS origin without credentials",
    });
  }

  const transformClient = (client: HttpClient.HttpClient) =>
    client.pipe(
      HttpClient.mapRequest(HttpClientRequest.bearerToken(options.token)),
      HttpClient.transformResponse(
        Effect.provideService(FetchHttpClient.RequestInit, {
          redirect: "error",
        })
      )
    );

  const api = HttpApiClient.make(RunsApi, {
    baseUrl: url.origin,
    transformClient,
  });

  const rejected = (response: HttpClientResponse.HttpClientResponse) =>
    HttpClientResponse.schemaBodyJson(ErrorBody)(response).pipe(
      Effect.option,
      Effect.flatMap((body) =>
        Effect.fail(
          new ClientFailure(
            Option.match(body, {
              onNone: () => ({
                reason: "Instance rejected request",
                status: response.status,
              }),
              onSome: ({ code, error }) => ({
                code,
                reason: error,
                status: response.status,
              }),
            })
          )
        )
      )
    );

  const refused =
    (invalid: string) =>
    (
      failure:
        | {
            readonly code: string;
            readonly error: string;
            readonly status: number;
          }
        | HttpClientError.HttpClientError
        | Schema.SchemaError
    ): Effect.Effect<never, ClientFailure> => {
      if (HttpClientError.isHttpClientError(failure)) {
        const { response } = failure;

        if (response === undefined) {
          return Effect.fail(
            new ClientFailure({ reason: "HTTP request failed" })
          );
        }

        return response.status >= 200 && response.status < 300
          ? Effect.fail(new ClientFailure({ reason: invalid }))
          : rejected(response);
      }

      return "_tag" in failure
        ? Effect.fail(new ClientFailure({ reason: invalid }))
        : Effect.fail(
            new ClientFailure({
              code: failure.code,
              reason: failure.error,
              status: failure.status,
            })
          );
    };

  const call = <A, E extends Parameters<ReturnType<typeof refused>>[0]>(
    invalid: string,
    request: (client: Effect.Success<typeof api>) => Effect.Effect<A, E>
  ) =>
    api.pipe(
      Effect.flatMap(request),
      Effect.matchEffect({
        onFailure: refused(invalid),
        onSuccess: Effect.succeed,
      })
    );

  const send = Effect.fn("Client.request")(function* send(
    request: HttpClientRequest.HttpClientRequest
  ) {
    const client = transformClient(yield* HttpClient.HttpClient);

    const response = yield* client
      .execute(request)
      .pipe(
        Effect.mapError(
          () => new ClientFailure({ reason: "HTTP request failed" })
        )
      );

    return response.status === 200 ? response : yield* rejected(response);
  });

  const scraper = <
    Tag extends string,
    Input extends Schema.Top,
    Output extends Schema.Top,
    Error extends Schema.Top,
  >(
    definition: ScraperDefinition<Tag, Input, Output, Error>,
    placement: { readonly owner?: string } = {}
  ) => {
    const target = Scraper.rpc(definition);
    const owner = placement.owner ?? "scwrap";
    const idOf = (tag: string) => `${owner}/${tag}`;

    const check = Effect.fn("Client.checkResult")(function* check(
      record: typeof ResultRecord.Type
    ) {
      const rpc = yield* target;

      if (record.scraper !== idOf(rpc._tag)) {
        return yield* new ClientFailure({ reason: "Result identity mismatch" });
      }

      return record;
    });

    const result = Effect.fn("Client.result")(function* result(
      resultId: string
    ) {
      const record = yield* call("Invalid result record", (client) =>
        client.runs.result({ params: { resultId } })
      );

      if (record.resultId !== resultId) {
        return yield* new ClientFailure({ reason: "Result ID mismatch" });
      }

      return yield* check(record);
    });

    const start = Effect.fn("Client.start")(function* start(
      input: Input["Encoded"],
      runOptions: RunOptions = {}
    ) {
      const rpc = yield* target;

      const encoded = yield* Schema.decodeUnknownEffect(Schema.Json)(
        input
      ).pipe(
        Effect.mapError(
          () => new ClientFailure({ reason: "Invalid scraper input" })
        )
      );

      const [record, response] = yield* call(
        "Invalid result record",
        (client) =>
          client.runs.run({
            headers:
              runOptions.idempotencyKey === undefined
                ? {}
                : { "idempotency-key": runOptions.idempotencyKey },
            params: { name: rpc._tag, owner },
            payload: encoded,
            responseMode: "decoded-and-response",
          })
      );

      if (response.status === 202 && record.status !== "running") {
        return yield* new ClientFailure({ reason: "Invalid started status" });
      }

      return yield* check(record);
    });

    const run = Effect.fn("Client.run")(function* run(
      input: Input["Encoded"],
      runOptions: RunOptions = {}
    ) {
      const started = yield* start(input, runOptions);

      return yield* result(started.resultId).pipe(
        Effect.repeat({
          schedule: Schedule.spaced("2 seconds"),
          until: ({ status }) => status !== "running",
        })
      );
    });

    const itemsOf = (record: typeof ResultRecord.Type) =>
      Stream.unwrap(
        Effect.gen(function* readItems() {
          const rpc = yield* target;
          const count = yield* Ref.make(0);

          const response = yield* send(
            HttpClientRequest.get(
              `${url.origin}/results/${encodeURIComponent(record.resultId)}/items`
            )
          );

          return response.stream.pipe(
            Stream.pipeThroughChannel(Ndjson.decode()),
            Stream.mapEffect((item) =>
              Schema.decodeUnknownEffect(rpc.successSchema.success, {
                onExcessProperty: "error",
              })(item)
            ),
            Stream.mapError(
              () => new ClientFailure({ reason: "Invalid item stream" })
            ),
            Stream.tap(() => Ref.update(count, (n) => n + 1)),
            Stream.concat(
              Stream.fromEffect(
                Ref.get(count).pipe(
                  Effect.flatMap((actual) =>
                    record.status === "running" || actual === record.count
                      ? Effect.void
                      : Effect.fail(
                          new ClientFailure({ reason: "Item count mismatch" })
                        )
                  )
                )
              ).pipe(Stream.drain)
            )
          );
        })
      );

    const failed = Effect.fn("Client.failure")(function* failed(
      record: typeof ResultRecord.Type
    ) {
      const rpc = yield* target;

      const error = yield* Schema.decodeUnknownEffect(rpc.successSchema.error)(
        record.failure
      ).pipe(
        Effect.mapError(
          () => new ClientFailure({ reason: record.error ?? "Run failed" })
        )
      );

      return yield* Effect.fail(error);
    });

    return {
      items: (resultId: string) =>
        Stream.unwrap(Effect.map(result(resultId), itemsOf)),
      result,
      run,
      runs: Effect.fn("Client.runs")(function* runs(
        page: { readonly cursor?: string; readonly limit?: number } = {}
      ) {
        const rpc = yield* target;

        const listed = yield* call("Invalid run list", (client) =>
          client.runs.list({
            params: { name: rpc._tag, owner },
            query:
              page.cursor === undefined
                ? { limit: page.limit ?? 50 }
                : { cursor: page.cursor, limit: page.limit ?? 50 },
          })
        );

        if (listed.runs.some((record) => record.scraper !== idOf(rpc._tag))) {
          return yield* new ClientFailure({
            reason: "Result identity mismatch",
          });
        }

        return listed;
      }),
      start,
      stream: (input: Input["Encoded"], runOptions: RunOptions = {}) =>
        Stream.unwrap(
          run(input, runOptions).pipe(
            Effect.map((record) =>
              itemsOf(record).pipe(
                Stream.concat(
                  record.status === "failed"
                    ? Stream.drain(Stream.fromEffect(failed(record)))
                    : Stream.empty
                )
              )
            )
          )
        ),
    };
  };

  return {
    catalog: () =>
      call("Invalid scraper catalog", (client) => client.runs.catalog()).pipe(
        Effect.withSpan("Client.catalog")
      ),
    scraper,
  };
});
