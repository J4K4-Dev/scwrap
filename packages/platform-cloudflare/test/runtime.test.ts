// @effect-diagnostics asyncFunction:off -- The fake front desks are Promise-based RPC stubs, as on an instance.
import { NodeCrypto } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { RunList } from "@scwrap/client/protocol";
import { digest } from "@scwrap/deploy/protocol";
import { ProxiedHttpClient, Scraper } from "@scwrap/domain";
import { apifyProxy } from "@scwrap/platform-apify";
import {
  Arbitrary,
  Config,
  ConfigProvider,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Predicate,
  Redacted,
  Ref,
  Schema,
  Stream,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";

import { browserUseSession, runBrowser } from "../src/browser-use.js";
import { sandboxContract, sandboxItems } from "../src/release-contract.js";
import type { ReleaseSandbox } from "../src/release-contract.js";
import { sandboxFrames } from "../src/release-sandbox.js";
import { abandonedReason } from "../src/run-owner.js";
import type { RunOwnerEnvironment } from "../src/run-owner.js";
import { readRunnerItems } from "../src/runner-protocol.js";
import { ResultStorageFailure, serveRuntimeRequest } from "../src/runtime.js";
import type { InstalledRelease, RuntimeEnvironment } from "../src/runtime.js";
import { ownersIn, resultsIn } from "./results.js";

const definition = Scraper.make("catalog", {
  error: Schema.Never,
  input: Schema.Struct({ date: Schema.String }),
  output: Schema.Struct({ price: Schema.FiniteFromString, sku: Schema.String }),
});

const summary = Schema.Struct({
  count: Schema.Int,
  resultId: Schema.String,
  status: Schema.String,
});

const environment = Effect.gen(function* environment() {
  const objects = yield* Ref.make(new Map<string, string>());
  const results = resultsIn(objects);

  const env: RuntimeEnvironment = {
    RESULTS: results,
    owners: (yield* ownersIn(results, {})).owners,
    runTokens: [{ name: "default", sha256: yield* digest("test-instance") }],
  };

  const owning = Effect.fnUntraced(function* owning(
    specs: Readonly<Record<string, InstalledRelease>>,
    runNode?: RunOwnerEnvironment["runNode"],
    releaseEnv?: string,
    credentialsFor?: RunOwnerEnvironment["credentialsFor"]
  ) {
    const owned = yield* ownersIn(results, specs, {
      credentialsFor,
      releaseEnv,
      runNode,
    });

    return { ...owned, env: { ...env, owners: owned.owners } };
  });

  return { env, objects, owning };
});

const request = (
  path: string,
  body?: string,
  headers: Record<string, string> = {}
) => {
  const init: RequestInit = {
    headers: { authorization: "Bearer test-instance", ...headers },
    method: body === undefined ? "GET" : "POST",
  };

  if (body !== undefined) {
    init.body = body;
  }

  return new Request(`https://instance.test${path}`, init);
};

const installed = (stream: Stream.Stream<Schema.Json>, node = false) =>
  ({
    catalog: {
      identity: {
        digest: "release-v1",
        id: "catalog",
        nodeDigest: node ? "node-v1" : undefined,
        revision: "v1",
      },
      release: { definition, stream: () => stream },
    },
  }) satisfies Readonly<Record<string, InstalledRelease>>;

const triggered = Effect.fnUntraced(function* triggered(response: Response) {
  expect(response.status).toBe(202);

  const record = yield* Effect.tryPromise(response.json.bind(response)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(summary))
  );

  expect(record.status).toBe("running");

  return record;
});

const readRecord = Effect.fnUntraced(function* readRecord(
  env: RuntimeEnvironment,
  resultId: string
) {
  const response = yield* serveRuntimeRequest(
    {},
    "v2",
    request(`/results/${resultId}`),
    env
  );

  return yield* Effect.tryPromise(response.json.bind(response));
});

const runToEnd = Effect.fnUntraced(function* runToEnd(
  specs: Readonly<Record<string, InstalledRelease>>,
  input: Request,
  runNode?: RunOwnerEnvironment["runNode"],
  releaseEnv?: string,
  credentialsFor?: RunOwnerEnvironment["credentialsFor"]
) {
  const { owning } = yield* environment;

  const { drain, env } = yield* owning(
    specs,
    runNode,
    releaseEnv,
    credentialsFor
  );

  const started = yield* triggered(
    yield* serveRuntimeRequest(specs, "generation-v1", input, env)
  );

  yield* drain;

  const answered = yield* readRecord(env, started.resultId);

  return {
    answered,
    env,
    record: yield* Schema.decodeUnknownEffect(summary)(answered),
  };
});

describe("shared runtime", () => {
  it.effect(
    "opens only the browser provider a Release chose, without calling Browser Use for the others",
    () =>
      Effect.gen(function* chosenBrowser() {
        expect(yield* runBrowser(false)).toEqual({});

        const unconfigured = yield* runBrowser("browser-use").pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({})
          ),
          Effect.flip
        );

        expect(unconfigured.reason).toBe("Browser Use is not configured");
      }).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            BROWSER_USE_API_KEY: "private-key",
          })
        ),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("Browser Use must not be called"))
        )
      )
  );

  it.effect.prop(
    "stops the billed browser after completion, scraper failure or early stream closure",
    {
      outcome: Arbitrary.schema(
        Schema.Literals(["complete", "fail", "cancel"])
      ),
    },
    ({ outcome }) =>
      Effect.gen(function* billedBrowserLifetime() {
        const id = "54cbb523-bb33-43fc-8f69-00c79c68f708";
        const active = new Set<string>();

        const client = HttpClient.make((outgoing) =>
          Effect.sync(() => {
            expect(outgoing.headers["x-browser-use-api-key"]).toBe(
              "private-key"
            );

            if (outgoing.method === "POST") {
              expect(outgoing.body._tag).toBe("Uint8Array");

              if (Predicate.isTagged(outgoing.body, "Uint8Array")) {
                expect(
                  JSON.parse(new TextDecoder().decode(outgoing.body.body))
                ).toEqual({
                  proxyCountryCode: "fr",
                  timeout: 5,
                });
              }

              active.add(id);

              return HttpClientResponse.fromWeb(
                outgoing,
                Response.json({ cdpUrl: "wss://browser.test/session", id })
              );
            }

            expect(outgoing.url).toBe(
              `https://api.browser-use.com/api/v4/browsers/${id}`
            );

            if (
              outgoing.method === "PATCH" &&
              Predicate.isTagged(outgoing.body, "Uint8Array")
            ) {
              const body: unknown = JSON.parse(
                new TextDecoder().decode(outgoing.body.body)
              );

              if (
                Schema.is(Schema.Struct({ action: Schema.Literal("stop") }))(
                  body
                )
              ) {
                active.delete(id);
              }
            }

            return HttpClientResponse.fromWeb(
              outgoing,
              Response.json({ status: active.has(id) ? "active" : "stopped" })
            );
          })
        );

        const stream = Stream.unwrap(
          Effect.gen(function* browserRun() {
            const browser = yield* browserUseSession(
              Redacted.make("private-key")
            );

            expect(browser.endpoint).toBe("wss://browser.test/session");
            expect(active.has(id)).toBe(true);

            return Stream.concat(
              Stream.make("first", "second"),
              outcome === "fail" ? Stream.fail("scraper failed") : Stream.empty
            );
          })
        );

        const result = yield* (
          outcome === "cancel" ? stream.pipe(Stream.take(1)) : stream
        ).pipe(
          Stream.runCollect,
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.exit
        );

        expect(Exit.isFailure(result)).toBe(outcome === "fail");
        expect(active.size).toBe(0);
      })
  );
  it.effect.prop(
    "retains only the valid serialized prefix for either execution path",
    {
      node: Arbitrary.schema(Schema.Boolean),
      price: Arbitrary.schema(
        Schema.Int.check(Schema.isBetween({ maximum: 9999, minimum: 1 }))
      ),
    },
    ({ node, price }) =>
      Effect.gen(function* validatedPrefix() {
        const rows: Schema.Json[] = [
          { price: String(price), sku: "bravo" },
          { price: String(price + 17), sku: "alpha" },
          { price: false, sku: "invalid" },
          { price: "99", sku: "unreachable" },
        ];

        const { env, record } = yield* runToEnd(
          installed(Stream.fromIterable(rows), node),
          request("/scrapers/catalog/run", '{"date":"2026-11-12"}'),
          () =>
            readRunnerItems(
              new Response(
                `${rows
                  .map((item) => JSON.stringify({ item }))
                  .join("\n")}\n{"done":true}\n`
              )
            )
        );

        expect(record.count).toBe(2);
        expect(record.status).toBe("failed");

        const output = yield* serveRuntimeRequest(
          {},
          "generation-v2",
          request(`/results/${record.resultId}/items`),
          env
        );

        expect(yield* Effect.tryPromise(output.text.bind(output))).toBe(
          `${rows
            .slice(0, 2)
            .map((item) => JSON.stringify(item))
            .join("\n")}\n`
        );
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "gives a Worker release RELEASE_ENV and its own SCWRAP_RUN_ID as Config, keeps the front desk's proxy settings out of it, and fails the Run on a malformed RELEASE_ENV",
    () =>
      Effect.gen(function* releaseSettings() {
        const settings = installed(
          Stream.fromEffect(
            Config.all({
              gateway: Config.String("SCWRAP_CAPTCHA_GATEWAY_ID"),
              password: Config.option(Config.String("APIFY_PROXY_PASSWORD")),
              run: Config.String("SCWRAP_RUN_ID"),
            })
          ).pipe(
            Stream.map(({ gateway, password, run }) => ({
              price: Option.getOrElse(password, () => "hidden"),
              sku: `${gateway}/${run}`,
            })),
            Stream.orDie
          )
        );

        const configured = yield* runToEnd(
          settings,
          request("/scrapers/catalog/run", '{"date":"2026-11-12"}'),
          undefined,
          '{"APIFY_PROXY_PASSWORD":"proxy-secret","SCWRAP_CAPTCHA_GATEWAY_ID":"captcha"}'
        );

        expect(configured.record.status).toBe("completed");

        const output = yield* serveRuntimeRequest(
          {},
          "generation-v2",
          request(`/results/${configured.record.resultId}/items`),
          configured.env
        );

        expect(yield* Effect.tryPromise(output.text.bind(output))).toBe(
          `${JSON.stringify({ price: "hidden", sku: `captcha/${configured.record.resultId}` })}\n`
        );

        const malformed = yield* runToEnd(
          settings,
          request("/scrapers/catalog/run", '{"date":"2026-11-12"}'),
          undefined,
          '{"APIFY_PROXY_PASSWORD":1}'
        );

        expect(malformed.record.status).toBe("failed");
        expect(JSON.stringify(malformed.answered)).not.toContain(
          "proxy-secret"
        );
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "sends a Worker release's apifyProxy requests through the front desk named for its Scraper and Run",
    () =>
      Effect.gen(function* throughFrontDesk() {
        const calls: unknown[] = [];

        const proxied = installed(
          Stream.fromEffect(
            HttpClient.get("https://bid.test/publications?page=2").pipe(
              Effect.flatMap((response) => response.text),
              Effect.provide(
                ProxiedHttpClient.layerHttpClient({ country: "BR" }).pipe(
                  Layer.provide(apifyProxy)
                )
              )
            )
          ).pipe(
            Stream.map((text) => ({ price: "1", sku: text })),
            Stream.orDie
          )
        );

        const { env, record } = yield* runToEnd(
          proxied,
          request("/scrapers/catalog/run", '{"date":"2026-11-12"}'),
          undefined,
          undefined,
          (identity) => ({
            aiFetch: async () =>
              await Promise.reject(new Error("Unexpected AI call")),
            browserOpen: async () =>
              await Promise.reject(new Error("Unexpected browser")),
            proxyFetch: async (forwarded, route) => {
              calls.push({ identity, route, url: forwarded.url });

              return await Promise.resolve(new Response("via-front-desk"));
            },
          })
        );

        expect(record.status).toBe("completed");
        expect(calls).toEqual([
          {
            identity: { runId: record.resultId, scraperId: "catalog" },
            route: { country: "BR" },
            url: "https://bid.test/publications?page=2",
          },
        ]);

        const output = yield* serveRuntimeRequest(
          {},
          "generation-v2",
          request(`/results/${record.resultId}/items`),
          env
        );

        expect(yield* Effect.tryPromise(output.text.bind(output))).toBe(
          `${JSON.stringify({ price: "1", sku: "via-front-desk" })}\n`
        );
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect("stores the reason of a failed Node run in its result", () =>
    Effect.gen(function* failedNodeRun() {
      const reason = "SchemaDrift: load-more limit reached";

      const { answered } = yield* runToEnd(
        installed(Stream.empty, true),
        request("/scrapers/catalog/run", '{"date":"2026-11-12"}'),
        () =>
          readRunnerItems(
            new Response(`${JSON.stringify({ error: reason })}\n`)
          )
      );

      const record = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ error: Schema.String, status: Schema.String })
      )(answered);

      expect(record.status).toBe("failed");
      expect(record.error).toContain(reason);
    }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect("rejects auth, input and unknown IDs without storing a run", () =>
    Effect.gen(function* rejectedRequests() {
      const { env, objects } = yield* environment;
      const specs = installed(Stream.empty);

      const cases: readonly [Request, number][] = [
        [
          request("/scrapers/catalog/run", "{}", {
            authorization: "Bearer wrong",
          }),
          401,
        ],
        [request("/scrapers/catalog/run", "{}"), 400],
        [request("/scrapers/constructor/run", "{}"), 404],
      ];

      for (const [input, status] of cases) {
        expect(
          (yield* serveRuntimeRequest(specs, "generation-v1", input, env))
            .status
        ).toBe(status);
      }

      expect((yield* Ref.get(objects)).size).toBe(0);
    }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "requires an explicit Runner ending and completes an empty dataset",
    () =>
      Effect.gen(function* completion() {
        const retained = yield* Ref.make<Schema.Json[]>([]);

        const exit = yield* readRunnerItems(
          new Response('{"item":{"sku":"bravo","price":"37"}}\n')
        ).pipe(
          Stream.runForEach((item) =>
            Ref.update(retained, (items) => [...items, item])
          ),
          Effect.exit
        );

        expect(exit._tag).toBe("Failure");
        expect(yield* Ref.get(retained)).toEqual([
          { price: "37", sku: "bravo" },
        ]);

        const { env, record } = yield* runToEnd(
          installed(Stream.empty),
          request("/scrapers/catalog/run", '{"date":"ok"}')
        );

        expect(record.status).toBe("completed");
        expect(record.count).toBe(0);

        const output = yield* serveRuntimeRequest(
          {},
          "v2",
          request(`/results/${record.resultId}/items`),
          env
        );

        expect(yield* Effect.tryPromise(output.text.bind(output))).toBe("");
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect.prop(
    "reads back every stored item and the same record with a few writes per hundred items",
    {
      failAt: Arbitrary.schema(
        Schema.NullOr(
          Schema.Int.check(Schema.isBetween({ maximum: 349, minimum: 0 }))
        )
      ),
      size: Arbitrary.schema(
        Schema.Int.check(Schema.isBetween({ maximum: 350, minimum: 0 }))
      ),
    },
    ({ failAt, size }) =>
      Effect.gen(function* storedRun() {
        const { objects, owning } = yield* environment;
        const puts = yield* Ref.make(0);

        const rows: Schema.Json[] = Array.from({ length: size }, (_, index) =>
          index === failAt
            ? { price: false, sku: `row-${index}` }
            : { price: String(index + 1), sku: `row-${index}` }
        );

        const stored = failAt === null ? size : Math.min(failAt, size);
        const specs = installed(Stream.fromIterable(rows));
        const owned = yield* owning(specs);

        const counting = {
          ...owned.env.RESULTS,
          put: (key: string, value: string) =>
            Ref.update(puts, (value_) => value_ + 1).pipe(
              Effect.andThen(owned.env.RESULTS.put(key, value))
            ),
        };

        const { drain, env } = yield* Effect.map(
          ownersIn(counting, specs),
          (counted) => ({
            drain: counted.drain,
            env: { ...owned.env, RESULTS: counting, owners: counted.owners },
          })
        );

        const answer = yield* triggered(
          yield* serveRuntimeRequest(
            specs,
            "v1",
            request("/scrapers/catalog/run", '{"date":"ok"}'),
            env
          )
        );

        yield* drain;

        const read = yield* readRecord(env, answer.resultId);
        const ended = yield* Schema.decodeUnknownEffect(summary)(read);

        const fields = yield* Schema.decodeUnknownEffect(
          Schema.Record(Schema.String, Schema.Json)
        )(read);

        expect(Object.keys(fields).toSorted()).toEqual([
          "count",
          "digest",
          "endedAt",
          "error",
          "implementationDigest",
          "input",
          "resultId",
          "revision",
          "scraper",
          "startedAt",
          "status",
          "tokenName",
        ]);
        expect(ended).toMatchObject({
          count: stored,
          status: stored === size ? "completed" : "failed",
        });

        const output = yield* serveRuntimeRequest(
          {},
          "v2",
          request(`/results/${answer.resultId}/items`),
          env
        );

        expect(yield* Effect.tryPromise(output.text.bind(output))).toBe(
          rows
            .slice(0, stored)
            .map((item) => `${JSON.stringify(item)}\n`)
            .join("")
        );
        expect(yield* Ref.get(puts)).toBeLessThanOrEqual(
          3 + 2 * Math.ceil(stored / 100)
        );
        expect((yield* Ref.get(objects)).size).toBeGreaterThan(0);
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "keeps a Run going after its caller leaves and fails it when its owner dies mid-Run",
    () =>
      Effect.gen(function* ownedRun() {
        const { owning } = yield* environment;

        const rows: Schema.Json[] = Array.from({ length: 150 }, (_, index) => ({
          price: String(index + 1),
          sku: `row-${index}`,
        }));

        const specs = installed(
          Stream.concat(Stream.fromIterable(rows), Stream.never)
        );

        const { drain, env, fire } = yield* owning(specs);

        const caller = yield* serveRuntimeRequest(
          specs,
          "v1",
          request("/scrapers/catalog/run", '{"date":"ok"}'),
          env
        ).pipe(Effect.flatMap(triggered));

        const owner = yield* Effect.forkChild(fire(caller.resultId));

        const midRun = yield* readRecord(env, caller.resultId).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(summary)),
          Effect.repeat({ until: ({ count }) => count === 100 })
        );

        expect(midRun.status).toBe("running");

        yield* Fiber.interrupt(owner);

        expect(
          yield* readRecord(env, caller.resultId).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(summary))
          )
        ).toMatchObject({ count: 100, status: "running" });

        yield* drain;

        expect(yield* readRecord(env, caller.resultId)).toMatchObject({
          count: 100,
          error: abandonedReason,
          status: "failed",
        });

        const output = yield* serveRuntimeRequest(
          {},
          "v2",
          request(`/results/${caller.resultId}/items`),
          env
        );

        expect(
          (yield* Effect.tryPromise(output.text.bind(output))).split("\n")
        ).toHaveLength(101);
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect("reads a running record without an owner as failed", () =>
    Effect.gen(function* strandedRecord() {
      const { env } = yield* environment;

      yield* env.RESULTS.put(
        "runs/stranded/metadata",
        JSON.stringify({
          count: 3,
          digest: "release-v1",
          endedAt: null,
          error: null,
          implementationDigest: "release-v1",
          input: { date: "ok" },
          resultId: "stranded",
          revision: "v1",
          scraper: "catalog",
          startedAt: 1,
          status: "running",
        })
      );

      expect(yield* readRecord(env, "stranded")).toMatchObject({
        count: 3,
        error: abandonedReason,
        status: "failed",
      });
    }).pipe(Effect.provide(NodeCrypto.layer))
  );
  it.effect("lists one scraper's runs newest first, page by page", () =>
    Effect.gen(function* listedRuns() {
      const { owning } = yield* environment;
      const specs = installed(Stream.make({ price: "1", sku: "a" }));
      const { drain, env } = yield* owning(specs);
      const started: string[] = [];

      for (const date of ["first", "second", "third"]) {
        const record = yield* serveRuntimeRequest(
          specs,
          "v1",
          request("/scrapers/catalog/run", JSON.stringify({ date })),
          env
        ).pipe(Effect.flatMap(triggered));

        started.push(record.resultId);
        yield* TestClock.adjust("1 second");
      }

      yield* drain;

      const page = Effect.fnUntraced(function* page(query: string) {
        const response = yield* serveRuntimeRequest(
          {},
          "v2",
          request(`/scrapers/catalog/runs${query}`),
          env
        );

        return yield* Effect.tryPromise(response.json.bind(response)).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(RunList))
        );
      });

      const first = yield* page("?limit=2");
      const rest = yield* page(`?limit=2&cursor=${first.nextCursor ?? ""}`);

      expect(first.runs.map(({ resultId }) => resultId)).toEqual([
        started[2],
        started[1],
      ]);
      expect(rest.runs.map(({ resultId }) => resultId)).toEqual([started[0]]);
      expect(rest.nextCursor).toBeNull();
      expect(first.runs.map(({ input }) => input)).toEqual([
        { date: "third" },
        { date: "second" },
      ]);
      expect(rest.runs[0]).toMatchObject({ count: 1, status: "completed" });
      expect((yield* page("")).runs).toHaveLength(3);
      expect(
        (yield* serveRuntimeRequest(
          {},
          "v2",
          request("/scrapers/catalog/runs?limit=51"),
          env
        )).status
      ).toBe(400);
    }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "stores the storage failure of a Run whose last chunk could not be written",
    () =>
      Effect.gen(function* lostLastChunk() {
        const objects = yield* Ref.make(new Map<string, string>());
        const stored = resultsIn(objects);

        const results: RuntimeEnvironment["RESULTS"] = {
          ...stored,
          put: (key, value) =>
            key.includes("/chunks/")
              ? Effect.fail(new ResultStorageFailure({ operation: "put" }))
              : stored.put(key, value),
        };

        const specs = installed(Stream.make({ price: "1", sku: "a" }));
        const { drain, owners } = yield* ownersIn(results, specs);

        const env: RuntimeEnvironment = {
          RESULTS: results,
          owners,
          runTokens: [
            { name: "default", sha256: yield* digest("test-instance") },
          ],
        };

        const { resultId } = yield* serveRuntimeRequest(
          specs,
          "v1",
          request("/scrapers/catalog/run", JSON.stringify({ date: "ok" })),
          env
        ).pipe(Effect.flatMap(triggered));

        yield* drain;

        const record = yield* readRecord(env, resultId);

        expect(record).toMatchObject({ count: 0, status: "failed" });
        expect(JSON.stringify(record)).toContain("ResultStorageFailure");
        expect(JSON.stringify(record)).not.toContain(abandonedReason);
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "lists the readable runs past a corrupt record and answers storage failures with JSON",
    () =>
      Effect.gen(function* degradedStorage() {
        const { owning } = yield* environment;
        const specs = installed(Stream.make({ price: "1", sku: "a" }));
        const { drain, env } = yield* owning(specs);

        const { resultId } = yield* serveRuntimeRequest(
          specs,
          "v1",
          request("/scrapers/catalog/run", JSON.stringify({ date: "ok" })),
          env
        ).pipe(Effect.flatMap(triggered));

        yield* drain;
        yield* env.RESULTS.put("index/catalog/0000000000000-corrupt", "");
        yield* env.RESULTS.put("runs/corrupt/metadata", "{not json");

        const listed = yield* serveRuntimeRequest(
          {},
          "v2",
          request("/scrapers/catalog/runs"),
          env
        );

        expect(listed.status).toBe(200);
        expect(
          (yield* Effect.tryPromise(listed.json.bind(listed)).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(RunList))
          )).runs.map((run) => run.resultId)
        ).toEqual([resultId]);

        const broken = {
          ...env,
          RESULTS: {
            ...env.RESULTS,
            get: () =>
              Effect.fail(new ResultStorageFailure({ operation: "get" })),
          },
        };

        const unavailable = yield* serveRuntimeRequest(
          {},
          "v2",
          request(`/results/${resultId}`),
          broken
        );

        expect(unavailable.status).toBe(503);
        expect(
          yield* Effect.tryPromise(unavailable.json.bind(unavailable))
        ).toEqual({ error: "Result storage unavailable" });
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "starts one Run per Idempotency-Key, token and input for 24 hours",
    () =>
      Effect.gen(function* idempotentRuns() {
        const { objects, owning } = yield* environment;
        const specs = installed(Stream.make({ price: "1", sku: "a" }));
        const owned = yield* owning(specs);

        const env: RuntimeEnvironment = {
          ...owned.env,
          runTokens: [
            ...owned.env.runTokens,
            { name: "scheduler", sha256: yield* digest("scheduler-token") },
          ],
        };

        const post = (body: string, key: string, token = "test-instance") =>
          serveRuntimeRequest(
            specs,
            "v1",
            request("/scrapers/catalog/run", body, {
              authorization: `Bearer ${token}`,
              "idempotency-key": key,
            }),
            env
          );

        const body = Effect.fnUntraced(function* body(response: Response) {
          return yield* Effect.tryPromise(response.json.bind(response)).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(summary))
          );
        });

        const runCount = Ref.get(objects).pipe(
          Effect.map(
            (stored) =>
              [...stored.keys()].filter((key) =>
                key.startsWith("index/catalog/")
              ).length
          )
        );

        expect(
          (yield* post('{"date":"2026-11-28","extra":null}', "nightly")).status
        ).toBe(400);

        const original = yield* triggered(
          yield* post('{"date":"2026-11-28"}', "nightly")
        );

        yield* owned.drain;

        const repeat = yield* post('{"date":"2026-11-28"}', "nightly");

        expect(repeat.status).toBe(200);
        expect(repeat.headers.get("idempotent-replayed")).toBe("true");
        expect(yield* body(repeat)).toEqual({
          count: 1,
          resultId: original.resultId,
          status: "completed",
        });

        const changed = yield* post('{"date":"2026-11-29"}', "nightly");

        expect(changed.status).toBe(422);
        expect(yield* runCount).toBe(1);

        const otherToken = yield* triggered(
          yield* post('{"date":"2026-11-28"}', "nightly", "scheduler-token")
        );

        expect(otherToken.resultId).not.toBe(original.resultId);
        expect(yield* runCount).toBe(2);

        expect((yield* post('{"date":"2026-11-28"}', "bad key")).status).toBe(
          400
        );

        yield* TestClock.adjust("23 hours");

        expect(
          (yield* body(yield* post('{"date":"2026-11-28"}', "nightly")))
            .resultId
        ).toBe(original.resultId);

        yield* TestClock.adjust("1 hour");

        const expired = yield* triggered(
          yield* post('{"date":"2026-11-29"}', "nightly")
        );

        expect(expired.resultId).not.toBe(original.resultId);
        expect(yield* runCount).toBe(3);
      }).pipe(Effect.provide(NodeCrypto.layer))
  );
});

const isolatedSpecs = {
  catalog: {
    identity: { digest: "release-v1", id: "catalog", revision: "v1" },
    isolated: true,
  },
} satisfies Readonly<Record<string, InstalledRelease>>;

const sandboxOf = Effect.fnUntraced(function* sandboxOf(
  stream: Stream.Stream<Schema.Json>,
  checkInput: ReleaseSandbox["checkInput"] = async () =>
    await Promise.resolve(null)
) {
  const context = yield* Effect.context();
  const runs: string[] = [];

  const sandbox: ReleaseSandbox = {
    checkInput,
    run: async (input, runId) => {
      runs.push(runId);

      return await Promise.resolve(
        Stream.toReadableStreamWith(
          Stream.encodeText(
            sandboxFrames({ definition, stream: () => stream }, input, {
              credentials: {
                aiFetch: async () => await Promise.reject(new Error("No AI")),
                browserOpen: async () =>
                  await Promise.reject(new Error("No browser")),
                proxyFetch: async () =>
                  await Promise.reject(new Error("No proxy")),
              },
              runId,
              settings: {},
            })
          ),
          context
        )
      );
    },
    schemas: async () => await Promise.reject(new Error("Unused")),
  };

  return { runs, sandbox };
});

describe("isolated Releases", () => {
  it.effect(
    "store what the Release's sandbox sends without a Definition in the platform, with the sandbox rejecting the item that breaks the output schema",
    () =>
      Effect.gen(function* isolated() {
        const { env } = yield* environment;

        const { runs, sandbox } = yield* sandboxOf(
          Stream.make({ price: "1", sku: "a" }, { price: 2, sku: "b" })
        );

        const owned = yield* ownersIn(env.RESULTS, isolatedSpecs, {
          runIsolated: (_spec, input, runId) =>
            sandboxItems(() => sandbox, input, runId),
        });

        const running = {
          ...env,
          owners: owned.owners,
          sandbox: () => sandboxContract(() => sandbox),
        };

        const started = yield* triggered(
          yield* serveRuntimeRequest(
            isolatedSpecs,
            "generation-v1",
            request("/scrapers/catalog/run", '{"date":"2026-11-12"}'),
            running
          )
        );

        yield* owned.drain;

        const answered = yield* readRecord(running, started.resultId);

        expect(runs).toEqual([started.resultId]);
        expect(answered).toMatchObject({ count: 1, status: "failed" });
        expect(JSON.stringify(answered)).toContain(
          "Output schema rejected item"
        );
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "refuse input the sandbox rejects, and answer 503 when the sandbox cannot load, before starting a Run",
    () =>
      Effect.gen(function* refused() {
        const { env } = yield* environment;

        for (const [checkInput, status] of [
          [async () => await Promise.resolve("date is missing"), 400],
          [
            async () => await Promise.reject(new Error("Missing artifact")),
            503,
          ],
        ] as const) {
          const { runs, sandbox } = yield* sandboxOf(Stream.empty, checkInput);

          const response = yield* serveRuntimeRequest(
            isolatedSpecs,
            "generation-v1",
            request("/scrapers/catalog/run", "{}"),
            { ...env, sandbox: () => sandboxContract(() => sandbox) }
          );

          expect(response.status).toBe(status);
          expect(runs).toEqual([]);
        }
      }).pipe(Effect.provide(NodeCrypto.layer))
  );
});
