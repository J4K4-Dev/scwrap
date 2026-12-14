import { Scraper } from "@scwrap/domain";
import type {
  AnyConnection,
  ClientDefinition,
  CollectionDefinition,
  FolderDefinition,
  ScraperDefinition,
  WorkerDefinition,
} from "@scwrap/domain";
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

const makeClient = Effect.fn("Client.make")(function* makeClient(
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

  const scraper = <
    Input extends Schema.Top,
    Output extends Schema.Top,
    Error extends Schema.Top,
  >(
    definition: ClientDefinition<Input, Output, Error>,
    path?: string
  ) => {
    const target = Scraper.rpc(definition);

    const sameScraper = (recorded: string, tag: string) =>
      path === undefined
        ? recorded.slice(recorded.lastIndexOf("/") + 1) === tag
        : recorded === path;

    const check = Effect.fn("Client.checkResult")(function* check(
      record: typeof ResultRecord.Type
    ) {
      const rpc = yield* target;

      if (!sameScraper(record.scraper, rpc._tag)) {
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
            params: { id: path ?? rpc._tag },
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

          const items = yield* call("Invalid item stream", (client) =>
            client.runs.items({ params: { resultId: record.resultId } })
          );

          return items.pipe(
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
            Stream.onEnd(
              Ref.get(count).pipe(
                Effect.flatMap((actual) =>
                  record.status === "running" || actual === record.count
                    ? Effect.void
                    : Effect.fail(
                        new ClientFailure({ reason: "Item count mismatch" })
                      )
                )
              )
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
            params: { id: path ?? rpc._tag },
            query:
              page.cursor === undefined
                ? { limit: page.limit ?? 50 }
                : { cursor: page.cursor, limit: page.limit ?? 50 },
          })
        );

        if (
          listed.runs.some((record) => !sameScraper(record.scraper, rpc._tag))
        ) {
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
                Stream.onEnd(
                  record.status === "failed" ? failed(record) : Effect.void
                )
              )
            )
          )
        ),
    };
  };

  const legacy = {
    catalog: () =>
      call("Invalid scraper catalog", (client) => client.runs.catalog()).pipe(
        Effect.withSpan("Client.catalog")
      ),
    scraper: <
      Tag extends string,
      Input extends Schema.Top,
      Output extends Schema.Top,
      Error extends Schema.Top,
    >(
      definition: ScraperDefinition<Tag, Input, Output, Error>
    ) => scraper(definition),
  };

  return { legacy, scraper };
});

type Client = Effect.Success<ReturnType<typeof makeClient>>;

type Group = CollectionDefinition | FolderDefinition;

type Path = readonly [CollectionDefinition, ...FolderDefinition[]];

type Selection = Readonly<Record<string, Path>>;

type Selected<P extends readonly Group[]> = P extends readonly [
  infer Parent extends Group,
  infer Child extends FolderDefinition,
  ...infer Rest extends FolderDefinition[],
]
  ? Child extends Parent["children"][number]
    ? Selected<[Child, ...Rest]>
    : never
  : P[0];

declare const requirements: unique symbol;

export type Requirements<T> = T extends { readonly [requirements]: infer R }
  ? R
  : T extends object
    ? Requirements<T[keyof T]>
    : never;

type Leaf<W extends WorkerDefinition> =
  W["definition"] extends ClientDefinition<
    infer Input,
    infer Output,
    infer Error
  >
    ? ReturnType<typeof makeScraper<Input, Output, Error>> & {
        readonly [requirements]: Extract<
          Stream.Services<ReturnType<W["stream"]>>,
          AnyConnection
        >;
      }
    : never;

declare const makeScraper: Client["scraper"];

type Tree<G extends Group> = {
  readonly [
    C in G["children"][number] as C extends WorkerDefinition
      ? C["id"]
      : C extends FolderDefinition
        ? C["name"]
        : never
  ]: C extends WorkerDefinition
    ? Leaf<C>
    : C extends FolderDefinition
      ? Tree<C>
      : never;
};

export function createClient<const S extends Selection>(
  options: Connection,
  selection: S & {
    [K in keyof S]: [Selected<S[K]>] extends [never] ? never : S[K];
  }
): Effect.Effect<
  { readonly [K in keyof S]: Tree<Selected<S[K]>> },
  ClientFailure
>;
export function createClient(
  options: Connection
): Effect.Effect<Client["legacy"], ClientFailure>;
export function createClient(
  options: Connection,
  selection?: Selection
): Effect.Effect<unknown, ClientFailure> {
  if (selection === undefined) {
    return Effect.map(makeClient(options), (client) => client.legacy);
  }

  return Effect.gen(function* selectedClient() {
    const client = yield* makeClient(options);

    const tree = (group: Group, path: string): object =>
      Object.fromEntries(
        group.children.map((child): [string, object] =>
          "id" in child
            ? [
                child.id,
                client.scraper(child.definition, `${path}/${child.id}`),
              ]
            : [child.name, tree(child, `${path}/${child.name}`)]
        )
      );

    const entries: [string, object][] = [];

    for (const [alias, [root, ...folders]] of Object.entries(selection)) {
      let parent: Group = root;
      let path = root.name;

      for (const folder of folders) {
        if (!parent.children.includes(folder)) {
          return yield* new ClientFailure({
            reason: `Unknown folder ${path}/${folder.name}`,
          });
        }

        parent = folder;
        path += `/${folder.name}`;
      }

      entries.push([alias, tree(parent, path)]);
    }

    return Object.fromEntries(entries);
  });
}
