import { Scraper } from "@scwrap/domain";
import type { ScraperDefinition } from "@scwrap/domain";
import type { Redacted } from "effect";
import { Effect, Option, Ref, Schedule, Schema, Stream } from "effect";
import { Ndjson } from "effect/encoding";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import {
  ErrorBody,
  ResultRecord,
  RunList,
  ScraperCatalog,
} from "./protocol.js";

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

  const send = Effect.fn("Client.request")(function* send(
    request: HttpClientRequest.HttpClientRequest,
    accepted: readonly number[] = [200]
  ) {
    const response = yield* HttpClient.execute(
      request.pipe(HttpClientRequest.bearerToken(options.token))
    ).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.mapError(
        () => new ClientFailure({ reason: "HTTP request failed" })
      )
    );

    if (!accepted.includes(response.status)) {
      const body = yield* HttpClientResponse.schemaBodyJson(ErrorBody)(
        response
      ).pipe(Effect.option);

      return yield* new ClientFailure(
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
      );
    }

    return response;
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
    const idOf = (tag: string) => `${placement.owner ?? "scwrap"}/${tag}`;

    const pathOf = (tag: string) =>
      `${url.origin}/scrapers/${idOf(tag).split("/").map(encodeURIComponent).join("/")}`;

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
      const response = yield* send(
        HttpClientRequest.get(
          `${url.origin}/results/${encodeURIComponent(resultId)}`
        )
      );

      const record = yield* HttpClientResponse.schemaBodyJson(ResultRecord)(
        response
      ).pipe(
        Effect.mapError(
          () => new ClientFailure({ reason: "Invalid result record" })
        )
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

      const request = yield* HttpClientRequest.post(
        `${pathOf(rpc._tag)}/run`
      ).pipe(
        HttpClientRequest.bodyJson(encoded),
        Effect.map(
          runOptions.idempotencyKey === undefined
            ? (built) => built
            : HttpClientRequest.setHeader(
                "idempotency-key",
                runOptions.idempotencyKey
              )
        ),
        Effect.mapError(
          () => new ClientFailure({ reason: "Input is not JSON encodable" })
        )
      );

      const response = yield* send(request, [200, 202]);

      const record = yield* HttpClientResponse.schemaBodyJson(ResultRecord)(
        response
      ).pipe(
        Effect.mapError(
          () => new ClientFailure({ reason: "Invalid result record" })
        )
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
        const query = new URLSearchParams({ limit: String(page.limit ?? 50) });

        if (page.cursor !== undefined) {
          query.set("cursor", page.cursor);
        }

        const response = yield* send(
          HttpClientRequest.get(`${pathOf(rpc._tag)}/runs?${query.toString()}`)
        );

        const listed = yield* HttpClientResponse.schemaBodyJson(RunList)(
          response
        ).pipe(
          Effect.mapError(
            () => new ClientFailure({ reason: "Invalid run list" })
          )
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
    catalog: Effect.fn("Client.catalog")(function* catalog() {
      const response = yield* send(
        HttpClientRequest.get(`${url.origin}/scrapers`)
      );

      return yield* HttpClientResponse.schemaBodyJson(ScraperCatalog)(
        response
      ).pipe(
        Effect.mapError(
          () => new ClientFailure({ reason: "Invalid scraper catalog" })
        )
      );
    }),
    scraper,
  };
});
