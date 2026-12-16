// @effect-diagnostics asyncFunction:off -- The fake front desks are Promise-based RPC stubs, as on an instance.
import { NodeCrypto } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { ErrorBody, RunList } from "@scwrap/client/protocol";
import { digest } from "@scwrap/deploy/protocol";
import {
  ProxiedHttpClient,
  RequestLimitExceeded,
  RunTimeout,
  SchemaDrift,
  Scraper,
} from "@scwrap/domain";
import type { AnyConnection } from "@scwrap/domain";
import { apifyProxy } from "@scwrap/platform-apify";
import {
  Arbitrary,
  Cause,
  Clock,
  Config,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Latch,
  Layer,
  Logger,
  Option,
  Redacted,
  Ref,
  Result,
  Schema,
  Stream,
  Tracer,
} from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { TestClock } from "effect/testing";

import { CredentialsRefused } from "../src/credentials.js";
import type { SettingsEnvironment } from "../src/credentials.js";
import {
  definitionContract,
  sandboxContract,
  verifiedArtifact,
} from "../src/release-contract.js";
import type { ReleaseSandbox } from "../src/release-contract.js";
import { requestLimit, sandboxFrames } from "../src/release-sandbox.js";
import {
  abandonedReason,
  activeRuns,
  cutByDeployReason,
  RunOwnerFailure,
} from "../src/run-owner.js";
import { readRunnerItems } from "../src/runner-protocol.js";
import {
  ResultStorageFailure,
  serveReleaseRequest,
  serveRuntimeRequest,
} from "../src/runtime.js";
import type { InstalledRelease, RuntimeEnvironment } from "../src/runtime.js";
import { forwardTraces } from "../src/tracing.js";
import { ownersIn, resultsIn } from "./results.js";
import type { CredentialsFor, TestRelease } from "./results.js";

const definition = Scraper.make("catalog", {
  error: Schema.Never,
  input: Schema.Struct({ date: Schema.String }),
  output: Schema.Struct({ price: Schema.FiniteFromString, sku: Schema.String }),
});

const OtlpSpans = Schema.Struct({
  resourceSpans: Schema.Array(
    Schema.Struct({
      scopeSpans: Schema.Array(
        Schema.Struct({
          spans: Schema.Array(
            Schema.Struct({
              name: Schema.String,
              parentSpanId: Schema.optionalKey(Schema.String),
              spanId: Schema.String,
              traceId: Schema.String,
            })
          ),
        })
      ),
    })
  ),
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
    runTokens: [
      {
        admin: true,
        name: "default",
        sha256: yield* digest("test-instance"),
        user: "jakob",
      },
    ],
    sandbox: () => definitionContract(definition),
  };

  const owning = Effect.fnUntraced(function* owning(
    specs: Readonly<Record<string, InstalledRelease>>,
    settings?: SettingsEnvironment,
    credentialsFor?: CredentialsFor
  ) {
    const owned = yield* ownersIn(results, specs, {
      credentialsFor,
      settings,
    });

    return {
      ...owned,
      env: { ...env, owners: owned.owners, sandbox: owned.sandbox },
    };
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

const installed = (stream: Stream.Stream<Schema.Json, never, AnyConnection>) =>
  ({
    catalog: {
      deployedBy: "anna",
      identity: {
        digest: "release-v1",
        id: "catalog",
        revision: "v1",
      },
      release: { definition, stream: () => stream },
    },
  }) satisfies Readonly<Record<string, TestRelease>>;

const triggered = Effect.fnUntraced(function* triggered(response: Response) {
  expect(response.status).toBe(202);

  const record = yield* Effect.tryPromise(response.json.bind(response)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(summary))
  );

  expect(record.status).toBe("running");

  return record;
});

const advancedUntilDone = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.forkChild(effect).pipe(
    Effect.tap((fiber) =>
      TestClock.adjust("100 millis").pipe(
        Effect.andThen(
          Effect.promise(async () => {
            await Promise.resolve();
          })
        ),
        Effect.repeat({ until: () => fiber.pollUnsafe() !== undefined })
      )
    ),
    Effect.flatMap(Fiber.join)
  );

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
  settings?: SettingsEnvironment,
  credentialsFor?: CredentialsFor
) {
  const { owning } = yield* environment;

  const { drain, env } = yield* owning(specs, settings, credentialsFor);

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

const from = (path: string, origin: string) =>
  new Request(`https://instance.test${path}`, { headers: { origin } });

const releaseHost = (redirectOrigin?: string) => ({
  api: async () => await Promise.resolve(new Response("api")),
  browserOrigins: JSON.stringify(["https://tools.example"]),
  mcp: async () => await Promise.resolve(new Response("mcp")),
  redirectOrigin,
});

const preflight = (path: string, origin: string) =>
  new Request(`https://instance.test${path}`, {
    headers: { origin },
    method: "OPTIONS",
  });

describe("runtime", () => {
  it.effect.prop(
    "retains only the valid serialized prefix",
    {
      price: Arbitrary.schema(
        Schema.Int.check(Schema.isBetween({ maximum: 9999, minimum: 1 }))
      ),
    },
    ({ price }) =>
      Effect.gen(function* validatedPrefix() {
        const rows: Schema.Json[] = [
          { price: String(price), sku: "bravo" },
          { price: String(price + 17), sku: "alpha" },
          { price: false, sku: "invalid" },
          { price: "99", sku: "unreachable" },
        ];

        const { env, record } = yield* runToEnd(
          installed(Stream.fromIterable(rows)),
          request("/scrapers/catalog/run", '{"date":"2026-11-12"}')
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
    "keeps a short failure ahead of the nine slowest steps without exporting or storing private span data",
    () =>
      Effect.gen(function* failedTrace() {
        const steps = Effect.gen(function* steps() {
          for (let i = 1; i <= 12; i += 1) {
            const span = yield* Effect.makeSpan("Download.text");
            span.attribute("url.full", "https://private.test");
            span.end(
              (yield* Clock.currentTimeNanos) + BigInt(i) * 1_000_000n,
              Exit.void
            );
          }

          return yield* Effect.die("failed").pipe(
            Effect.withSpan("secret-value")
          );
        });

        const { env, record } = yield* runToEnd(
          installed(Stream.fromEffect(steps)),
          request("/scrapers/catalog/run", '{"date":"2026-11-12"}')
        );

        expect(record.status).toBe("failed");

        const metadata = yield* env.RESULTS.get(
          `runs/${record.resultId}/metadata`
        );

        expect(metadata).not.toContain("secret-value");
        expect(metadata).not.toContain("private.test");
        expect(JSON.parse(metadata ?? "{}")).toMatchObject({
          traceSummary: {
            steps: [
              { durationMs: 0, failed: true, name: "custom" },
              ...[12, 11, 10, 9, 8, 7, 6, 5, 4].map((durationMs) => ({
                durationMs,
                failed: false,
                name: "Download.text",
              })),
            ],
            total: 13,
          },
        });
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "names a Run's own trace in its record from start to end only while the instance exports traces, linking the trace of the request that started it",
    () =>
      Effect.gen(function* traceLink() {
        const { owning } = yield* environment;
        const specs = installed(Stream.make({ price: "1", sku: "alpha" }));
        const { drain, env } = yield* owning(specs);

        const start = (traces?: RuntimeEnvironment["traces"]) =>
          serveRuntimeRequest(
            specs,
            "generation-v1",
            request("/scrapers/catalog/run", '{"date":"2026-11-12"}'),
            { ...env, traces }
          ).pipe(
            Effect.flatMap((response) =>
              Effect.tryPromise(response.json.bind(response))
            ),
            Effect.flatMap(
              Schema.decodeUnknownEffect(
                Schema.Struct({
                  resultId: Schema.String,
                  traceId: Schema.optionalKey(Schema.String),
                  traceUrl: Schema.optionalKey(Schema.String),
                })
              )
            )
          );

        const spans: Tracer.NativeSpan[] = [];

        const recording = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);

            return span;
          },
        });

        const [caller, linked, bare] = yield* Effect.all([
          Effect.currentSpan,
          start({ link: "https://traces.test/t/{traceId}?view={traceId}" }),
          start({ link: undefined }),
        ]).pipe(Effect.withSpan("Caller"), Effect.withTracer(recording));

        const untraced = yield* start();

        yield* drain;

        const linkedRecord = yield* readRecord(env, linked.resultId);
        const bareRecord = yield* readRecord(env, bare.resultId);
        const untracedRecord = yield* readRecord(env, untraced.resultId);

        expect(linked.traceId).toMatch(/^[0-9a-f]{32}$/u);
        expect(bare.traceId).toMatch(/^[0-9a-f]{32}$/u);
        expect(
          new Set([caller.traceId, linked.traceId, bare.traceId]).size
        ).toBe(3);
        expect(
          spans.flatMap((span) =>
            span.name === "Runtime.start"
              ? [
                  {
                    links: span.links.map((link) => link.span.traceId),
                    traceId: span.traceId,
                  },
                ]
              : []
          )
        ).toEqual([
          { links: [caller.traceId], traceId: linked.traceId },
          { links: [caller.traceId], traceId: bare.traceId },
        ]);
        expect(linkedRecord).toMatchObject({
          status: "completed",
          traceId: linked.traceId,
          traceUrl: `https://traces.test/t/${linked.traceId}?view=${linked.traceId}`,
        });
        expect(bareRecord).toMatchObject({
          status: "completed",
          traceId: bare.traceId,
        });
        expect(bareRecord).not.toHaveProperty("traceUrl");
        expect(untraced).not.toHaveProperty("traceId");
        expect(untracedRecord).toMatchObject({ status: "completed" });
        expect(untracedRecord).not.toHaveProperty("traceId");
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "gives a Worker release only its own Scraper's SCRAPER_SETTINGS and its SCWRAP_RUN_ID as Config, falls back to RELEASE_ENV without the front desk's keys while SCRAPER_SETTINGS is unset, and fails the Run on a malformed table",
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

        const itemsOf = Effect.fnUntraced(function* itemsOf(
          ran: Effect.Success<ReturnType<typeof runToEnd>>
        ) {
          const output = yield* serveRuntimeRequest(
            {},
            "generation-v2",
            request(`/results/${ran.record.resultId}/items`),
            ran.env
          );

          return yield* Effect.tryPromise(output.text.bind(output));
        });

        const releaseEnv =
          '{"APIFY_PROXY_PASSWORD":"proxy-secret","SCWRAP_CAPTCHA_GATEWAY_ID":"shared"}';

        const own = yield* runToEnd(
          settings,
          request("/scrapers/catalog/run", '{"date":"2026-11-12"}'),
          {
            RELEASE_ENV: releaseEnv,
            SCRAPER_SETTINGS: JSON.stringify({
              catalog: { SCWRAP_CAPTCHA_GATEWAY_ID: "own" },
              other: {
                APIFY_PROXY_PASSWORD: "other-secret",
                SCWRAP_CAPTCHA_GATEWAY_ID: "other",
              },
            }),
          }
        );

        expect(own.record.status).toBe("completed");
        expect(yield* itemsOf(own)).toBe(
          `${JSON.stringify({ price: "hidden", sku: `own/${own.record.resultId}` })}\n`
        );

        const unlisted = yield* runToEnd(
          settings,
          request("/scrapers/catalog/run", '{"date":"2026-11-12"}'),
          {
            RELEASE_ENV: releaseEnv,
            SCRAPER_SETTINGS:
              '{"other":{"SCWRAP_CAPTCHA_GATEWAY_ID":"other-gateway"}}',
          }
        );

        expect(unlisted.record.status).toBe("failed");
        expect(JSON.stringify(unlisted.answered)).not.toContain(
          "other-gateway"
        );

        const shared = yield* runToEnd(
          settings,
          request("/scrapers/catalog/run", '{"date":"2026-11-12"}'),
          { RELEASE_ENV: releaseEnv }
        );

        expect(shared.record.status).toBe("completed");
        expect(yield* itemsOf(shared)).toBe(
          `${JSON.stringify({ price: "hidden", sku: `shared/${shared.record.resultId}` })}\n`
        );

        for (const malformed of [
          { RELEASE_ENV: '{"APIFY_PROXY_PASSWORD":1}' },
          {
            RELEASE_ENV: releaseEnv,
            SCRAPER_SETTINGS: '{"catalog":{"SCWRAP_CAPTCHA_GATEWAY_ID":1}}',
          },
        ]) {
          const failed = yield* runToEnd(
            settings,
            request("/scrapers/catalog/run", '{"date":"2026-11-12"}'),
            malformed
          );

          expect(failed.record.status).toBe("failed");
          expect(JSON.stringify(failed.answered)).not.toContain("proxy-secret");
        }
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
                  Layer.provide(apifyProxy())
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
          (identity) => ({
            aiFetch: async () =>
              await Promise.reject(new Error("Unexpected AI call")),
            browserOpen: async () =>
              await Promise.reject(new Error("Unexpected browser")),
            firecrawlFetch: async () =>
              await Promise.reject(new Error("No Firecrawl")),
            managedFetch: async () =>
              await Promise.reject(new Error("No managed API")),
            proxyFetch: async (connection, forwarded, route) => {
              calls.push({ connection, identity, route, url: forwarded.url });

              return await Promise.resolve(new Response("via-front-desk"));
            },
          })
        );

        expect(record.status).toBe("completed");
        expect(calls).toEqual([
          {
            connection: "default",
            identity: {
              deployedBy: "anna",
              runId: record.resultId,
              scraperId: "catalog",
              tokenName: "default",
            },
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

  it.effect(
    "rejects auth, input and unknown IDs with a JSON error body and no run",
    () =>
      Effect.gen(function* rejectedRequests() {
        const { env, objects } = yield* environment;
        const specs = installed(Stream.empty);

        const cases: readonly [Request, number, string, RuntimeEnvironment?][] =
          [
            [
              request("/scrapers/catalog/run", "{}", {
                authorization: "Bearer wrong",
              }),
              401,
              "unauthorized",
            ],
            [
              request("/scrapers"),
              503,
              "instance_not_initialized",
              { ...env, runTokens: [] },
            ],
            [request("/scrapers/catalog/run", "{}"), 400, "invalid_input"],
            [
              request("/scrapers/catalog/run", "not json"),
              400,
              "invalid_input",
            ],
            [
              request("/scrapers/catalog/run", '{"date":"x"}', {
                "idempotency-key": "",
              }),
              400,
              "invalid_idempotency_key",
            ],
            [
              request("/scrapers/constructor/run", "{}"),
              404,
              "unknown_scraper",
            ],
            [request("/scrapers/catalog/runs?limit=51"), 400, "invalid_limit"],
            [request("/results/missing"), 404, "not_found"],
            [request("/results/missing/items"), 404, "not_found"],
            [request("/elsewhere"), 404, "not_found"],
          ];

        for (const [input, status, code, against = env] of cases) {
          const response = yield* serveRuntimeRequest(
            specs,
            "generation-v1",
            input,
            against
          );

          expect(response.status).toBe(status);
          expect(response.headers.get("content-type")).toContain(
            "application/json"
          );
          expect(
            yield* Effect.tryPromise(response.json.bind(response)).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(ErrorBody))
            )
          ).toMatchObject({ code });
        }

        expect((yield* Ref.get(objects)).size).toBe(0);
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect("limits Runner frames by UTF-8 bytes including the newline", () =>
    Effect.gen(function* frameLimit() {
      const item = "😀".repeat((1024 * 1024 - 12) / 4);

      const read = (suffix: string) =>
        readRunnerItems(
          new Response(`{"item":"${item}${suffix}"}\n{"done":true}\n`)
        ).pipe(Stream.runCount);

      expect(yield* read("")).toBe(1);
      expect(yield* Effect.flip(read("x"))).toMatchObject({
        reason: "Runner frame exceeds 1 MiB",
      });
    })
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
          ...(stored === size ? [] : ["failure"]),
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

        const laterChunksFirst = {
          ...env,
          RESULTS: {
            ...env.RESULTS,
            get: (key: string) =>
              Effect.forEach(
                Array.from({
                  length:
                    8 -
                    Number(
                      /chunks\/(?<index>\d+)$/u.exec(key)?.groups?.index ?? 8
                    ),
                }),
                () => Effect.yieldNow
              ).pipe(Effect.andThen(env.RESULTS.get(key))),
          },
        };

        const output = yield* serveRuntimeRequest(
          {},
          "v2",
          request(`/results/${answer.resultId}/items`),
          laterChunksFirst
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
        const { objects, owning } = yield* environment;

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

        yield* Ref.get(objects).pipe(
          Effect.repeat({
            until: (stored) => stored.has(`runs/${caller.resultId}/chunks/0`),
          })
        );
        yield* TestClock.adjust("1 second");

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

  it.effect(
    "stops a Run for a forced deploy only after storing every item it produced",
    () =>
      Effect.gen(function* stoppedRun() {
        const { env: base, objects } = yield* environment;
        const emitted = yield* Latch.make(false);

        const rows: Schema.Json[] = Array.from({ length: 150 }, (_, index) => ({
          price: String(index + 1),
          sku: `row-${index}`,
        }));

        const specs = installed(
          Stream.concat(
            Stream.fromIterable(rows),
            Stream.fromEffect(emitted.open).pipe(
              Stream.drain,
              Stream.concat(Stream.never)
            )
          )
        );

        const owned = yield* ownersIn(resultsIn(objects), specs);
        const env = { ...base, owners: owned.owners };

        const caller = yield* serveRuntimeRequest(
          specs,
          "v1",
          request("/scrapers/catalog/run", '{"date":"ok"}'),
          env
        ).pipe(Effect.flatMap(triggered));

        const spans: Tracer.NativeSpan[] = [];

        const owner = yield* Effect.forkChild(
          owned.fire(caller.resultId).pipe(
            Effect.withTracer(
              Tracer.make({
                span: (options) => {
                  const span = new Tracer.NativeSpan(options);
                  spans.push(span);

                  return span;
                },
              })
            )
          )
        );

        yield* emitted.await;
        yield* owned.stop(caller.resultId, "Run stopped by deploy forced");
        yield* Fiber.join(owner);

        const record = yield* readRecord(env, caller.resultId);

        expect(record).toMatchObject({ count: 150, status: "failed" });
        expect(
          Object.fromEntries(
            spans.find(({ name }) => name === "Runtime.run")?.attributes ?? []
          )
        ).toMatchObject({
          "scwrap.run.error_tag": "RunOwnerFailure",
          "scwrap.run.items": 150,
          "scwrap.run.status": "failed",
        });
        expect(record).toHaveProperty("error", "Run stopped by deploy forced");

        const output = yield* serveRuntimeRequest(
          {},
          "v2",
          request(`/results/${caller.resultId}/items`),
          env
        );

        expect(
          (yield* Effect.tryPromise(output.text.bind(output))).split("\n")
        ).toHaveLength(151);
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "records that a deploy cut a Run whose owner restarted on a newer generation",
    () =>
      Effect.gen(function* cutRun() {
        const { env: base, objects } = yield* environment;
        const specs = installed(Stream.never);
        let generation = "generation-1";

        const owned = yield* ownersIn(resultsIn(objects), specs, {
          generation: () => generation,
        });

        const env = { ...base, owners: owned.owners };

        const caller = yield* serveRuntimeRequest(
          specs,
          "generation-1",
          request("/scrapers/catalog/run", '{"date":"ok"}'),
          env
        ).pipe(Effect.flatMap(triggered));

        const owner = yield* Effect.forkChild(owned.fire(caller.resultId));

        yield* Effect.yieldNow;
        yield* Fiber.interrupt(owner);
        generation = "generation-2";
        yield* owned.drain;

        expect(yield* readRecord(env, caller.resultId)).toMatchObject({
          error: cutByDeployReason,
          status: "failed",
        });
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "waits a minute for a Run owner on the previous version to catch up before failing the Run as replaced",
    () =>
      Effect.gen(function* catchingUp() {
        const { env: base, objects } = yield* environment;
        const specs = installed(Stream.make({ price: "1", sku: "a" }));

        const ownerCode = {
          catalog: {
            ...specs.catalog,
            identity: { ...specs.catalog.identity, digest: "release-v0" },
          },
        } satisfies Readonly<Record<string, InstalledRelease>>;

        const owned = yield* ownersIn(resultsIn(objects), ownerCode);
        const env = { ...base, owners: owned.owners };

        const start = (date: string) =>
          serveRuntimeRequest(
            specs,
            "v1",
            request("/scrapers/catalog/run", JSON.stringify({ date })),
            env
          ).pipe(Effect.flatMap(triggered));

        const stuck = yield* start("stuck");

        yield* Effect.forEach(Array.from({ length: 12 }), () => owned.drain);

        expect(yield* readRecord(env, stuck.resultId)).toMatchObject({
          status: "running",
        });

        yield* owned.drain;

        expect(yield* readRecord(env, stuck.resultId)).toMatchObject({
          error:
            "Release release-v1 of catalog was replaced before the Run started",
          status: "failed",
        });

        const late = yield* start("late");

        yield* Effect.forEach(Array.from({ length: 3 }), () => owned.drain);
        Object.assign(ownerCode, specs);
        yield* owned.drain;

        expect(yield* readRecord(env, late.resultId)).toMatchObject({
          count: 1,
          status: "completed",
        });
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "counts as active only running Runs that started within an owner's longest life",
    () =>
      Effect.gen(function* countedRuns() {
        const { owning } = yield* environment;
        const specs = installed(Stream.make({ price: "1", sku: "a" }));
        const { env, fire } = yield* owning(specs);

        const start = (date: string) =>
          serveRuntimeRequest(
            specs,
            "v1",
            request("/scrapers/catalog/run", JSON.stringify({ date })),
            env
          ).pipe(Effect.flatMap(triggered));

        yield* start("stranded");
        yield* TestClock.adjust("17 minutes");

        const finished = yield* start("finished");
        yield* fire(finished.resultId);

        const running = yield* start("running");

        expect(yield* activeRuns(env.RESULTS, ["catalog", "other"])).toEqual([
          { resultId: running.resultId, scraper: "catalog" },
        ]);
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
          specs,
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
          specs,
          "v2",
          request("/scrapers/catalog/runs?limit=51"),
          env
        )).status
      ).toBe(400);
    }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "describes one Scraper with its schemas, run limit and deploy time to every token",
    () =>
      Effect.gen(function* describeScraper() {
        const { env } = yield* environment;

        const specs = {
          catalog: {
            deployedAt: 1_765_000_000_000,
            identity: {
              digest: "release-v1",
              id: "catalog",
              revision: "v1",
            },
          },
        };

        const scoped: RuntimeEnvironment = {
          ...env,
          runTokens: [
            ...env.runTokens,
            {
              admin: false,
              name: "elsewhere/default",
              sha256: yield* digest("elsewhere"),
              user: "elsewhere",
            },
          ],
        };

        const read = (path: string, secret = "test-instance") =>
          serveRuntimeRequest(
            specs,
            "v1",
            request(path, undefined, { authorization: `Bearer ${secret}` }),
            scoped
          );

        const described = yield* read("/scrapers/catalog");
        const body = yield* Effect.tryPromise(described.json.bind(described));

        expect(described.status).toBe(200);
        expect(body).toMatchObject({
          deployedAt: 1_765_000_000_000,
          digest: "release-v1",
          id: "catalog",
          maxRunDuration: 10 * 60_000,
          revision: "v1",
        });
        expect(JSON.stringify(body)).toContain('"inputSchema"');
        expect(JSON.stringify(body)).toContain('"date"');
        expect((yield* read("/scrapers/catalog", "elsewhere")).status).toBe(
          200
        );
        expect((yield* read("/scrapers/missing")).status).toBe(404);
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "routes the release Worker's requests and answers browsers only from a listed origin on the run API",
    () =>
      Effect.gen(function* releaseRoutes() {
        const answer = Effect.fnUntraced(function* answer(
          sent: Request,
          redirectOrigin?: string
        ) {
          const response = yield* serveReleaseRequest(
            releaseHost(redirectOrigin),
            sent
          );

          return {
            body: yield* Effect.promise(async () => await response.text()),
            location: response.headers.get("location"),
            origin: response.headers.get("access-control-allow-origin"),
            status: response.status,
          };
        });

        expect(
          yield* answer(preflight("/scrapers/a/run", "https://tools.example"))
        ).toStrictEqual({
          body: "",
          location: null,
          origin: "https://tools.example",
          status: 204,
        });
        expect(
          yield* answer(from("/results/x", "https://tools.example"))
        ).toMatchObject({ body: "api", origin: "https://tools.example" });
        expect(
          yield* answer(preflight("/results/x", "https://tools.example.evil"))
        ).toMatchObject({ body: "api", origin: null });
        expect(
          yield* answer(preflight("/mcp", "https://tools.example"))
        ).toMatchObject({ body: "mcp", origin: null });
        expect(
          yield* answer(
            new Request("https://instance.test/docs?page=2"),
            "https://scwrap.dev"
          )
        ).toMatchObject({
          location: "https://scwrap.dev/docs?page=2",
          status: 301,
        });
        expect(
          yield* answer(new Request("https://instance.test/"))
        ).toMatchObject({ body: "Not found", status: 404 });
        expect(
          yield* answer(
            new Request("https://instance.test/docs", { method: "POST" })
          )
        ).toMatchObject({ body: "api", status: 200 });
      })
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
            {
              admin: true,
              name: "default",
              sha256: yield* digest("test-instance"),
              user: "jakob",
            },
          ],
          sandbox: () => definitionContract(definition),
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
    "answers a storage failure while a Run's result record cannot be stored, and stores it once storage recovers",
    () =>
      Effect.gen(function* unstoredResult() {
        const objects = yield* Ref.make(new Map<string, string>());
        const broken = yield* Ref.make(true);
        const stored = resultsIn(objects);

        const results: RuntimeEnvironment["RESULTS"] = {
          ...stored,
          put: (key, value) =>
            Ref.get(broken).pipe(
              Effect.flatMap((failing) =>
                failing && value.includes('"status":"completed"')
                  ? Effect.fail(new ResultStorageFailure({ operation: "put" }))
                  : stored.put(key, value)
              )
            ),
        };

        const specs = installed(
          Stream.make({ price: "1", sku: "a" }, { price: "2", sku: "b" })
        );

        const { drain, owners } = yield* ownersIn(results, specs);

        const env: RuntimeEnvironment = {
          RESULTS: results,
          owners,
          runTokens: [
            {
              admin: true,
              name: "default",
              sha256: yield* digest("test-instance"),
              user: "jakob",
            },
          ],
          sandbox: () => definitionContract(definition),
        };

        const { resultId } = yield* serveRuntimeRequest(
          specs,
          "v1",
          request("/scrapers/catalog/run", JSON.stringify({ date: "ok" })),
          env
        ).pipe(Effect.flatMap(triggered));

        yield* advancedUntilDone(drain);

        const unavailable = yield* advancedUntilDone(
          serveRuntimeRequest({}, "v2", request(`/results/${resultId}`), env)
        );

        expect(unavailable.status).toBe(503);

        yield* Ref.set(broken, false);
        yield* drain;

        expect(yield* readRecord(env, resultId)).toMatchObject({
          count: 2,
          error: null,
          status: "completed",
        });
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect("writes a Run's result record once after its last chunk", () =>
    Effect.gen(function* lastChunk() {
      const objects = yield* Ref.make(new Map<string, string>());
      const writes = yield* Ref.make<readonly string[]>([]);
      const stored = resultsIn(objects);

      const results: RuntimeEnvironment["RESULTS"] = {
        ...stored,
        put: (key, value) =>
          Ref.update(writes, (keys) => [...keys, key]).pipe(
            Effect.andThen(stored.put(key, value))
          ),
      };

      const specs = installed(
        Stream.make({ price: "1", sku: "a" }, { price: "2", sku: "b" })
      );

      const { drain, owners } = yield* ownersIn(results, specs);

      const env: RuntimeEnvironment = {
        RESULTS: results,
        owners,
        runTokens: [
          {
            admin: true,
            name: "default",
            sha256: yield* digest("test-instance"),
            user: "jakob",
          },
        ],
        sandbox: () => definitionContract(definition),
      };

      const { resultId } = yield* serveRuntimeRequest(
        specs,
        "v1",
        request("/scrapers/catalog/run", JSON.stringify({ date: "ok" })),
        env
      ).pipe(Effect.flatMap(triggered));

      yield* drain;

      expect(
        (yield* Ref.get(writes)).filter((key) =>
          key.startsWith(`runs/${resultId}/`)
        )
      ).toEqual([
        `runs/${resultId}/metadata`,
        `runs/${resultId}/chunks/0`,
        `runs/${resultId}/metadata`,
      ]);
      expect(yield* readRecord(env, resultId)).toMatchObject({
        count: 2,
        status: "completed",
      });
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
          specs,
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
        ).toEqual({
          code: "result_storage_unavailable",
          error: "Result storage unavailable",
        });
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "repairs interrupted publication on alarm and ignores late starts",
    () =>
      Effect.gen(function* repairPublication() {
        const { owning, objects } = yield* environment;
        const specs = installed(Stream.make({ price: "1", sku: "a" }));
        const { storage, alarms, env, fire } = yield* owning(specs);
        const { revision } = specs.catalog.identity;

        const run = {
          digest: specs.catalog.identity.digest,
          input: { date: "ok" },
          resultId: "repair",
          scraper: "catalog",
          startedAt: 1,
          tokenName: "default",
          trace: {},
        };

        yield* Ref.set(
          storage,
          new Map([
            [run.resultId, { attempted: false, publishing: revision, run }],
          ])
        );
        yield* fire(run.resultId);
        yield* env.owners.start(run, { revision });
        expect((yield* Ref.get(alarms)).size).toBe(0);
        expect(
          (yield* Ref.get(objects)).has("index/catalog/9999999999998-repair")
        ).toBe(true);
        expect(yield* readRecord(env, run.resultId)).toMatchObject({
          count: 1,
          status: "completed",
        });
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  const handoff = Effect.gen(function* handoff() {
    const { owning } = yield* environment;
    const specs = installed(Stream.make({ price: "1", sku: "a" }));
    const { alarms, drain, env } = yield* owning(specs);

    const post = (
      start: RuntimeEnvironment["owners"]["start"],
      deploymentId = "current"
    ) =>
      serveRuntimeRequest(
        { catalog: { ...specs.catalog, deploymentId } },
        "v1",
        request("/scrapers/catalog/run", '{"date":"ok"}', {
          "idempotency-key": "retry",
        }),
        { ...env, owners: { ...env.owners, start } }
      );

    return { alarms, drain, env, post };
  });

  it.effect(
    "a concurrent retry can finish before the original handoff arrives",
    () =>
      Effect.gen(function* delayedStart() {
        const { alarms, drain, env, post } = yield* handoff;
        const claimed = yield* Deferred.make<string>();
        const resume = yield* Latch.make(false);

        const first = yield* post((run, record) =>
          Deferred.succeed(claimed, run.resultId).pipe(
            Effect.andThen(resume.await),
            Effect.andThen(env.owners.start(run, record))
          )
        ).pipe(Effect.forkChild);

        const id = yield* Deferred.await(claimed);
        const retry = yield* post(env.owners.start);
        expect(retry.status).toBe(200);
        expect([...(yield* Ref.get(alarms))]).toEqual([id]);
        yield* drain;
        yield* resume.open;
        expect((yield* Fiber.join(first)).status).toBe(202);
        expect((yield* Ref.get(alarms)).size).toBe(0);
        expect(yield* readRecord(env, id)).toMatchObject({
          count: 1,
          status: "completed",
        });
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect("resumes a dropped start and replays a lost owner reply", () =>
    Effect.gen(function* resumeStart() {
      const { alarms, drain, env, post } = yield* handoff;
      const lost = Effect.fail(new RunOwnerFailure({ reason: "lost" }));
      const assigned: string[] = [];

      expect(
        (yield* post((run) => {
          assigned.push(run.resultId);

          return lost;
        }, "before-map-change")).status
      ).toBe(503);
      expect(
        (yield* post((...args) =>
          env.owners.start(...args).pipe(Effect.andThen(lost))
        )).status
      ).toBe(503);
      const ids = [...(yield* Ref.get(alarms))];
      expect(ids).toHaveLength(1);
      expect(ids).toEqual(assigned);
      const replay = yield* post(env.owners.start);
      expect(replay.status).toBe(200);
      expect(yield* Effect.promise(replay.json.bind(replay))).toMatchObject({
        resultId: ids[0],
      });
      expect([...(yield* Ref.get(alarms))]).toEqual(ids);
      yield* drain;
      const ended = yield* post(env.owners.start);
      expect(yield* Effect.promise(ended.json.bind(ended))).toMatchObject({
        deploymentId: "before-map-change",
        resultId: ids[0],
        status: "completed",
      });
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
            {
              admin: true,
              name: "scheduler",
              sha256: yield* digest("scheduler-token"),
              user: "jakob",
            },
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
  },
} satisfies Readonly<Record<string, InstalledRelease>>;

const sandboxOf = Effect.fnUntraced(function* sandboxOf(
  stream: Stream.Stream<Schema.Json>,
  checkInput: ReleaseSandbox["checkInput"] = async () =>
    await Promise.resolve(null),
  maxRunDuration?: number,
  limit?: ReturnType<typeof requestLimit>
) {
  const context = yield* Effect.context();
  const runs: string[] = [];
  const received: unknown[] = [];

  const sandbox: ReleaseSandbox = {
    checkInput,
    maxRunDuration: async () => await Promise.resolve(maxRunDuration ?? null),
    run: async (input, { runId, settings }) => {
      runs.push(runId);
      received.push(settings);

      return await Promise.resolve(
        Stream.toReadableStreamWith(
          Stream.encodeText(
            sandboxFrames(
              { definition, maxRunDuration, stream: () => stream },
              input,
              {
                credentials: {
                  aiFetch: async () => await Promise.reject(new Error("No AI")),
                  browserOpen: async () =>
                    await Promise.reject(new Error("No browser")),
                  firecrawlFetch: async () =>
                    await Promise.reject(new Error("No Firecrawl")),
                  managedFetch: async () =>
                    await Promise.reject(new Error("No managed API")),
                  proxyFetch: async () =>
                    await Promise.reject(new Error("No proxy")),
                },
                requestLimit: limit,
                runId,
                settings,
              }
            )
          ),
          context
        )
      );
    },
    schemas: async () => await Promise.reject(new Error("Unused")),
  };

  return { received, runs, sandbox };
});

const hour = 60 * 60_000;

interface OwnedSessions {
  readonly browserSessions: Effect.Success<
    ReturnType<typeof ownersIn>
  >["browserSessions"];
  readonly resultId: string;
}

describe("isolated Releases", () => {
  it.effect(
    "keeps admitted paths on their bundle after removal and separates parent, sibling and legacy Run indexes",
    () =>
      Effect.gen(function* bundleRuns() {
        const { env: base } = yield* environment;

        const { sandbox, received } = yield* sandboxOf(
          Stream.make({ price: "1", sku: "a" })
        );

        const path = `catalog/winter/${"league/".repeat(16)}catalog`;
        const ids = ["catalog", path, "catalog/summer/catalog"];

        const releases = Object.fromEntries(
          ids.map((id) => [
            id,
            {
              deployedBy: "anna",
              deploymentId: "first-install",
              identity: { digest: "bundle-one", id, revision: "v1" },
            },
          ])
        );

        const loaded: InstalledRelease[] = [];

        const owned = yield* ownersIn(base.RESULTS, releases, {
          sandboxFor: (spec) => {
            loaded.push(spec);

            return () => sandbox;
          },
          settings: {
            SCRAPER_SETTINGS: JSON.stringify({
              catalog: { SITE: "legacy" },
              [path]: { SITE: "winter" },
            }),
          },
        });

        const env = { ...base, owners: owned.owners };

        const start = (id: string) =>
          serveRuntimeRequest(
            releases,
            "v1",
            request(
              `/scrapers/${encodeURIComponent(id)}/run`,
              JSON.stringify({ date: "today" }),
              { "idempotency-key": "same" }
            ),
            env
          );

        const runs = yield* Effect.forEach(
          ids,
          (scraper) =>
            start(scraper).pipe(
              Effect.flatMap(triggered),
              Effect.map(({ resultId }) => ({ resultId, scraper }))
            ),
          { concurrency: 1 }
        );

        expect(new Set(runs.map(({ resultId }) => resultId)).size).toBe(3);
        expect(yield* activeRuns(env.RESULTS, ids)).toEqual(runs);

        const original = releases[path];
        releases["catalog/summer/catalog"] = {
          deployedBy: "anna",
          deploymentId: "map-only-update",
          identity: {
            digest: "bundle-one",
            id: "catalog/summer/catalog",
            revision: "v1",
          },
        };
        Reflect.deleteProperty(releases, path);
        expect((yield* start(path)).status).toBe(404);
        yield* owned.drain;
        expect(loaded).toContainEqual(original);
        expect(received).toEqual([{ SITE: "legacy" }, { SITE: "winter" }, {}]);

        for (const { scraper, resultId } of runs) {
          const response = yield* serveRuntimeRequest(
            releases,
            "v2",
            request(`/scrapers/${encodeURIComponent(scraper)}/runs`),
            env
          );

          expect(
            yield* Effect.tryPromise(response.json.bind(response))
          ).toMatchObject({
            runs: [
              {
                count: 1,
                deploymentId: "first-install",
                digest: "bundle-one",
                resultId,
                revision: "v1",
                scraper,
                status: "completed",
              },
            ],
          });
        }
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "store what the Release's sandbox sends without a Definition in the platform, hand the sandbox only its own Scraper's settings, with the sandbox rejecting the item that breaks the output schema",
    () =>
      Effect.gen(function* isolated() {
        const { env } = yield* environment;

        const { received, runs, sandbox } = yield* sandboxOf(
          Stream.make({ price: "1", sku: "a" }, { price: 2, sku: "b" })
        );

        const owned = yield* ownersIn(env.RESULTS, isolatedSpecs, {
          sandboxFor: () => () => sandbox,
          settings: {
            SCRAPER_SETTINGS: JSON.stringify({
              catalog: { SITE_KEY: "own" },
              other: { SITE_KEY: "other" },
            }),
          },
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

        const answered = yield* readRecord(running, started.resultId).pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Schema.Struct({
                count: Schema.Int,
                error: Schema.String,
                failure: SchemaDrift,
                status: Schema.String,
              })
            )
          )
        );

        expect(runs).toEqual([started.resultId]);
        expect(received).toEqual([{ SITE_KEY: "own" }]);
        expect(answered).toMatchObject({ count: 1, status: "failed" });
        expect(answered.failure.reason).toBe("Output schema rejected item");
        expect(answered.error).toBe("SchemaDrift: Output schema rejected item");
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "end a Run at its Release's maxRunDuration, 10 minutes by default and at most 14, as failed with RunTimeout, keeping its items and closing its scope",
    () =>
      Effect.gen(function* timedOut() {
        const { env } = yield* environment;

        for (const [declared, limit, shown] of [
          [60_000, 60_000, "1m"],
          [undefined, 10 * 60_000, "10m"],
          [30 * 60_000, 14 * 60_000, "14m"],
        ] as const) {
          const closed = yield* Ref.make(false);
          const emitted = yield* Ref.make(false);

          const { sandbox } = yield* sandboxOf(
            Stream.concat(
              Stream.make({ price: "1", sku: "a" }, { price: "2", sku: "b" }),
              Stream.never
            ).pipe(
              Stream.tap(() => Ref.set(emitted, true)),
              Stream.ensuring(Ref.set(closed, true))
            ),
            undefined,
            declared
          );

          const owned = yield* ownersIn(env.RESULTS, isolatedSpecs, {
            sandboxFor: () => () => sandbox,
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
              request("/scrapers/catalog/run", '{"date":"2026-11-29"}'),
              running
            )
          );

          const owner = yield* Effect.forkChild(owned.drain);

          yield* Ref.get(emitted).pipe(
            Effect.repeat({ until: (streaming) => streaming })
          );
          yield* Effect.yieldNow;

          yield* TestClock.adjust(limit - 1);

          expect(yield* readRecord(running, started.resultId)).toMatchObject({
            status: "running",
          });
          expect(yield* Ref.get(closed)).toBe(false);

          yield* TestClock.adjust("1 millis");
          yield* Fiber.join(owner);

          expect(
            yield* readRecord(running, started.resultId).pipe(
              Effect.flatMap(
                Schema.decodeUnknownEffect(
                  Schema.Struct({
                    count: Schema.Int,
                    failure: RunTimeout,
                    status: Schema.String,
                  })
                )
              )
            )
          ).toEqual({
            count: 2,
            failure: new RunTimeout({
              reason: `Run exceeded its maximum duration of ${shown}`,
            }),
            status: "failed",
          });
          expect(yield* Ref.get(closed)).toBe(true);
        }
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "end a Run whose requests hit Cloudflare's subrequest limit as failed with RequestLimitExceeded, undeclared, instead of the transport error the Scraper saw",
    () =>
      Effect.gen(function* limited() {
        const { env } = yield* environment;
        const limit = requestLimit();

        const refused = limit.watching(async () => {
          await Promise.reject(
            new Error(
              "Too many subrequests by single Worker invocation. To configure this limit, refer to https://developers.cloudflare.com/workers/wrangler/configuration/#limits"
            )
          );
        });

        const { sandbox } = yield* sandboxOf(
          Stream.concat(
            Stream.make({ price: "1", sku: "a" }, { price: "2", sku: "b" }),
            Stream.fromEffect(Effect.promise(refused)).pipe(
              Stream.as({ price: "3", sku: "c" })
            )
          ),
          undefined,
          undefined,
          limit
        );

        const owned = yield* ownersIn(env.RESULTS, isolatedSpecs, {
          sandboxFor: () => () => sandbox,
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
            request("/scrapers/catalog/run", '{"date":"2026-11-29"}'),
            running
          )
        );

        yield* owned.drain;

        const record = yield* readRecord(running, started.resultId).pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Schema.Struct({
                count: Schema.Int,
                error: Schema.String,
                failure: RequestLimitExceeded,
                status: Schema.String,
              })
            )
          )
        );

        expect(record).toMatchObject({ count: 2, status: "failed" });
        expect(record.failure.reason).toBe(
          "The Run reached Cloudflare's limit on outgoing requests from one Run, 10,000 by default: Too many subrequests by single Worker invocation. To configure this limit, refer to https://developers.cloudflare.com/workers/wrangler/configuration/#limits Split the work into Runs of fewer requests."
        );
        expect(record.error).toContain(
          "Cloudflare's limit on outgoing requests"
        );
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "stop a Run for a forced deploy inside its sandbox, so its scope closes even when cancelling the sandbox's stream from outside does not reach it",
    () =>
      Effect.gen(function* stoppedInSandbox() {
        const { env } = yield* environment;
        const context = yield* Effect.context();
        const closed = yield* Ref.make(false);
        const emitted = yield* Latch.make(false);

        const sandbox: ReleaseSandbox = {
          checkInput: async () => await Promise.resolve(null),
          maxRunDuration: async () => await Promise.resolve(null),
          run: async (input, { runId, settings, stopRequested }) => {
            const reader = Stream.toReadableStreamWith(
              Stream.encodeText(
                sandboxFrames(
                  {
                    definition,
                    stream: () =>
                      Stream.concat(
                        Stream.make(
                          { price: "1", sku: "a" },
                          { price: "2", sku: "b" }
                        ),
                        Stream.fromEffect(emitted.open).pipe(
                          Stream.drain,
                          Stream.concat(Stream.never)
                        )
                      ).pipe(Stream.ensuring(Ref.set(closed, true))),
                  },
                  input,
                  {
                    credentials: {
                      aiFetch: async () =>
                        await Promise.reject(new Error("No AI")),
                      browserOpen: async () =>
                        await Promise.reject(new Error("No browser")),
                      firecrawlFetch: async () =>
                        await Promise.reject(new Error("No Firecrawl")),
                      managedFetch: async () =>
                        await Promise.reject(new Error("No managed API")),
                      proxyFetch: async () =>
                        await Promise.reject(new Error("No proxy")),
                    },
                    runId,
                    settings,
                    stopRequested,
                  }
                )
              ),
              context
            ).getReader();

            return await Promise.resolve(
              new ReadableStream<Uint8Array>({
                pull: async (controller) => {
                  const next = await reader.read();

                  if (next.done) {
                    controller.close();
                  } else {
                    controller.enqueue(next.value);
                  }
                },
              })
            );
          },
          schemas: async () => await Promise.reject(new Error("Unused")),
        };

        const owned = yield* ownersIn(env.RESULTS, isolatedSpecs, {
          sandboxFor: () => () => sandbox,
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
            request("/scrapers/catalog/run", '{"date":"2026-11-29"}'),
            running
          )
        );

        const owner = yield* Effect.forkChild(owned.drain);

        yield* emitted.await;
        yield* owned.stop(started.resultId, "Run stopped by deploy forced");
        yield* Fiber.join(owner);

        expect(yield* Ref.get(closed)).toBe(true);

        const record = yield* readRecord(running, started.resultId);

        expect(record).toMatchObject({ count: 2, status: "failed" });
        expect(record).toHaveProperty("error", "Run stopped by deploy forced");
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "cut off a sandbox that ignores a forced deploy's stop 30 seconds after the stop, keeping its items",
    () =>
      Effect.gen(function* cutOff() {
        const { env } = yield* environment;
        const emitted = yield* Latch.make(false);

        const { sandbox } = yield* sandboxOf(
          Stream.concat(
            Stream.make({ price: "1", sku: "a" }, { price: "2", sku: "b" }),
            Stream.fromEffect(emitted.open).pipe(
              Stream.drain,
              Stream.concat(Stream.never)
            )
          )
        );

        const owned = yield* ownersIn(env.RESULTS, isolatedSpecs, {
          sandboxFor: () => () => sandbox,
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
            request("/scrapers/catalog/run", '{"date":"2026-11-29"}'),
            running
          )
        );

        const owner = yield* Effect.forkChild(owned.drain);

        yield* emitted.await;
        yield* TestClock.adjust("1 minute");

        const stopping = yield* Effect.forkChild(
          owned.stop(started.resultId, "Run stopped by deploy forced")
        );

        yield* TestClock.adjust("29 seconds");

        expect(yield* readRecord(running, started.resultId)).toMatchObject({
          status: "running",
        });

        yield* TestClock.adjust("1 second");
        yield* Fiber.join(owner);
        yield* Fiber.join(stopping);

        const record = yield* readRecord(running, started.resultId);

        expect(record).toMatchObject({ count: 2, status: "failed" });
        expect(record).toHaveProperty("error", "Run stopped by deploy forced");
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "stop the Browser Use session a Run's sandbox left open once the Run completes, fails or is cut off by a forced deploy, and not the one it closed itself",
    () =>
      Effect.gen(function* leftOpen() {
        const { env } = yield* environment;

        for (const [tail, status] of [
          [Stream.empty, "completed"],
          [Stream.die(new Error("Site changed")), "failed"],
          [Stream.never, "failed"],
        ] as const) {
          const stops: string[] = [];
          const emitted = yield* Latch.make(false);
          const run = yield* Deferred.make<OwnedSessions>();

          const { sandbox } = yield* sandboxOf(
            Stream.unwrap(
              Effect.gen(function* openSessions() {
                const { browserSessions, resultId } =
                  yield* Deferred.await(run);

                yield* browserSessions.opened(resultId, "leaked", hour);
                yield* browserSessions.opened(resultId, "closed", hour);
                yield* browserSessions.closed(resultId, "closed");

                return Stream.make({ price: "1", sku: "a" }).pipe(
                  Stream.concat(
                    Stream.fromEffect(emitted.open).pipe(Stream.drain)
                  ),
                  Stream.concat(tail)
                );
              })
            )
          );

          const owned = yield* ownersIn(env.RESULTS, isolatedSpecs, {
            sandboxFor: () => () => sandbox,
            stopBrowserSession: (id) => Effect.sync(() => stops.push(id)),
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
              request("/scrapers/catalog/run", '{"date":"2026-11-29"}'),
              running
            )
          );

          yield* Deferred.succeed(run, {
            browserSessions: owned.browserSessions,
            resultId: started.resultId,
          });

          const owner = yield* Effect.forkChild(owned.drain);

          yield* emitted.await;

          if (tail === Stream.never) {
            yield* Effect.forkChild(
              owned.stop(started.resultId, "Run stopped by deploy forced")
            );
            yield* TestClock.adjust("30 seconds");
          }

          yield* Fiber.join(owner);

          expect(yield* readRecord(running, started.resultId)).toMatchObject({
            count: 1,
            status,
          });
          expect(stops).toEqual(["leaked"]);
          expect(
            (yield* Ref.get(owned.browserSessions.stored)).has(started.resultId)
          ).toBe(false);
        }
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "retry stopping a Run's leftover Browser Use session on later alarms until it stops, warn with the refusal or the defect that kept it open, drop one past its timeout, and refuse a session opened after the Run ended",
    () =>
      Effect.gen(function* retried() {
        const { env } = yield* environment;
        const stops: string[] = [];
        const warned: string[] = [];

        const warnings = Logger.layer([
          Logger.make(({ cause, logLevel }) => {
            if (logLevel === "Warn") {
              warned.push(Cause.pretty(cause));
            }
          }),
        ]);

        const run = yield* Deferred.make<OwnedSessions>();

        const { sandbox } = yield* sandboxOf(
          Stream.unwrap(
            Effect.gen(function* openSessions() {
              const { browserSessions, resultId } = yield* Deferred.await(run);

              yield* browserSessions.opened(resultId, "stubborn", hour);
              yield* browserSessions.opened(resultId, "expiring", 2 * 60_000);

              return Stream.make({ price: "1", sku: "a" });
            })
          )
        );

        const owned = yield* ownersIn(env.RESULTS, isolatedSpecs, {
          sandboxFor: () => () => sandbox,
          stopBrowserSession: (id) =>
            Effect.suspend(() => {
              stops.push(id);

              if (id === "expiring") {
                return Effect.die(new Error("Stop request could not be built"));
              }

              return stops.length > 3
                ? Effect.void
                : Effect.fail(
                    new CredentialsRefused({
                      reason: "Browser Use answered 503",
                    })
                  );
            }),
        });

        const started = yield* triggered(
          yield* serveRuntimeRequest(
            isolatedSpecs,
            "generation-v1",
            request("/scrapers/catalog/run", '{"date":"2026-11-29"}'),
            {
              ...env,
              owners: owned.owners,
              sandbox: () => sandboxContract(() => sandbox),
            }
          )
        );

        yield* Deferred.succeed(run, {
          browserSessions: owned.browserSessions,
          resultId: started.resultId,
        });

        const left = Ref.get(owned.browserSessions.stored).pipe(
          Effect.map((stored) => stored.get(started.resultId))
        );

        yield* owned.drain.pipe(Effect.provide(warnings));

        expect(stops.toSorted()).toEqual(["expiring", "stubborn"]);
        expect(warned).toHaveLength(2);
        expect(warned.join("\n")).toContain("Browser Use answered 503");
        expect(warned.join("\n")).toContain("Stop request could not be built");
        expect(yield* left).toEqual([
          { expiresAt: hour, id: "stubborn", stopAttempts: 1 },
          { expiresAt: 2 * 60_000, id: "expiring", stopAttempts: 1 },
        ]);
        expect(
          yield* owned.browserSessions.opened(started.resultId, "late", hour)
        ).toBe(false);

        yield* TestClock.adjust("3 minutes");
        yield* owned.drain;

        expect(stops.slice(2)).toEqual(["stubborn"]);
        expect(yield* left).toEqual([
          { expiresAt: hour, id: "stubborn", stopAttempts: 2 },
        ]);

        yield* owned.drain;
        yield* owned.drain;

        expect(stops.slice(2)).toEqual(["stubborn", "stubborn"]);
        expect(yield* left).toBeUndefined();
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "refuse input the sandbox rejects, and answer 503 when the sandbox cannot load, before starting a Run, with the reason on its trace",
    () =>
      Effect.gen(function* refused() {
        const { env } = yield* environment;

        for (const [checkInput, status, body, reason] of [
          [
            async () => await Promise.resolve("date is missing"),
            400,
            { code: "invalid_input", error: "invalid input" },
            undefined,
          ],
          [
            async () =>
              await Promise.reject(
                new Error("Missing artifact sdk/0123abcd.mjs")
              ),
            503,
            {
              code: "release_unavailable",
              error: "Release unavailable",
              reason: "artifact_missing",
            },
            "Release sandbox failed: Missing artifact sdk/0123abcd.mjs",
          ],
        ] as const) {
          const spans: Tracer.NativeSpan[] = [];
          const { runs, sandbox } = yield* sandboxOf(Stream.empty, checkInput);

          const response = yield* serveRuntimeRequest(
            isolatedSpecs,
            "generation-v1",
            request("/scrapers/catalog/run", "{}"),
            { ...env, sandbox: () => sandboxContract(() => sandbox) }
          ).pipe(
            Effect.withTracer(
              Tracer.make({
                span: (options) => {
                  const span = new Tracer.NativeSpan(options);
                  spans.push(span);

                  return span;
                },
              })
            )
          );

          expect(response.status).toBe(status);
          expect(
            yield* Effect.promise(async () => await response.json())
          ).toEqual(body);
          expect(runs).toEqual([]);
          expect(
            spans
              .find(({ name }) => name === "Runtime.release")
              ?.attributes.get("scwrap.release.unavailable")
          ).toBe(reason);
        }
      }).pipe(Effect.provide(NodeCrypto.layer))
  );

  it.effect(
    "retry a failed artifact read, but not a missing or altered artifact, and name each reason",
    () =>
      Effect.gen(function* artifacts() {
        const text = "export const release = 1;";
        const expected = yield* digest(text);
        const reads: string[] = [];

        const bucket =
          (failures: number, stored: string | null) => async (key: string) => {
            reads.push(key);

            if (reads.length <= failures) {
              return await Promise.reject(new Error("R2 internal error"));
            }

            return await Promise.resolve(
              stored === null
                ? null
                : { text: async () => await Promise.resolve(stored) }
            );
          };

        const attempt = (failures: number, stored: string | null) =>
          Effect.gen(function* attempted() {
            reads.length = 0;

            const fiber = yield* Effect.forkChild(
              verifiedArtifact(
                bucket(failures, stored),
                "releases/a.mjs",
                expected
              ).pipe(Effect.result)
            );

            yield* TestClock.adjust("1 second");

            return { reads: reads.length, result: yield* Fiber.join(fiber) };
          });

        expect(yield* attempt(2, text)).toEqual({
          reads: 3,
          result: Result.succeed(text),
        });

        for (const [failures, stored, expectedReads, reasonCode] of [
          [3, text, 3, "artifact_read_failed"],
          [0, null, 1, "artifact_missing"],
          [0, "tampered", 1, "artifact_digest_mismatch"],
        ] as const) {
          const outcome = yield* attempt(failures, stored);

          expect(outcome.reads).toBe(expectedReads);
          expect(
            Result.isFailure(outcome.result) &&
              outcome.result.failure.reasonCode
          ).toBe(reasonCode);
        }
      })
  );

  it.effect(
    "warn when the Run owner's stop request is lost and keep the Run going, and say nothing when the request is only dropped as the Run ends",
    () =>
      Effect.gen(function* lostStop() {
        const warned: string[] = [];
        const heard = Latch.makeUnsafe(false);
        const stub = new WritableStream().getWriter();

        const warnings = Logger.layer([
          Logger.make(({ cause, logLevel, message }) => {
            if (
              logLevel === "Warn" &&
              String(message).includes("stop request")
            ) {
              warned.push(Cause.pretty(cause));
              heard.openUnsafe();
            }
          }),
        ]);

        const framesOf = (
          stream: Stream.Stream<unknown>,
          stopRequested: () => Promise<void>
        ) =>
          sandboxFrames(
            { definition, stream: () => stream },
            { date: "2026-12-02" },
            {
              credentials: {
                aiFetch: async () => await Promise.reject(new Error("No AI")),
                browserOpen: async () =>
                  await Promise.reject(new Error("No browser")),
                firecrawlFetch: async () =>
                  await Promise.reject(new Error("No Firecrawl")),
                managedFetch: async () =>
                  await Promise.reject(new Error("No managed API")),
                proxyFetch: async () =>
                  await Promise.reject(new Error("No proxy")),
              },
              runId: "run-1",
              settings: {},
              stopRequested,
            }
          );

        const lost = yield* Stream.runCollect(
          framesOf(
            Stream.fromEffect(
              heard.await.pipe(Effect.as({ price: "1", sku: "a" }))
            ),
            async () => {
              await Promise.reject(new Error("Run owner is gone"));
            }
          )
        ).pipe(Effect.provide(warnings));

        expect(JSON.parse(`[${lost.join(",")}]`)).toMatchObject([
          { item: { price: "1", sku: "a" } },
          { done: true },
        ]);
        expect(warned).toHaveLength(1);
        expect(warned[0]).toContain("Run owner is gone");

        yield* Stream.runDrain(
          framesOf(Stream.make({ price: "2", sku: "b" }), async () => {
            await stub.closed;
          }).pipe(
            Stream.ensuring(
              Effect.promise(async () => {
                await stub.abort(new Error("Stop request disposed"));
              })
            )
          )
        ).pipe(Effect.provide(warnings));
        yield* Effect.yieldNow;

        expect(warned).toHaveLength(1);
      })
  );

  it.effect(
    "export a sandboxed Run's own spans through the front desk, under the Run's trace",
    () =>
      Effect.gen(function* exported() {
        const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
        const parentId = "00f067aa0ba902b7";
        const exports: Request[] = [];

        const frames = sandboxFrames(
          {
            definition,
            stream: () =>
              Stream.fromEffect(
                Effect.succeed({ price: "1", sku: "a" }).pipe(
                  Effect.withSpan("Catalog.fetch")
                )
              ),
          },
          { date: "2026-12-02" },
          {
            credentials: {
              aiFetch: async () => await Promise.reject(new Error("No AI")),
              browserOpen: async () =>
                await Promise.reject(new Error("No browser")),
              firecrawlFetch: async () =>
                await Promise.reject(new Error("No Firecrawl")),
              managedFetch: async () =>
                await Promise.reject(new Error("No managed API")),
              proxyFetch: async () =>
                await Promise.reject(new Error("No proxy")),
            },
            runId: "run-1",
            settings: {},
            traces: {
              desk: {
                fetch: async (batch) => {
                  exports.push(batch);

                  return await Promise.resolve(new Response(null));
                },
              },
              parent: { traceparent: `00-${traceId}-${parentId}-01` },
              protocol: undefined,
            },
          }
        );

        const lines = yield* Stream.runCollect(frames);

        expect(JSON.parse(lines.at(-1) ?? "{}")).toEqual({
          done: true,
          traceSummary: {
            steps: [{ durationMs: 0, failed: false, name: "custom" }],
            total: 1,
          },
        });

        const bodies = yield* Effect.promise(
          async () =>
            await Promise.all(exports.map(async (batch) => await batch.json()))
        );

        const spans = bodies.flatMap((body) =>
          Schema.decodeUnknownSync(OtlpSpans)(body).resourceSpans.flatMap(
            ({ scopeSpans }) => scopeSpans.flatMap(({ spans: inner }) => inner)
          )
        );

        const named = new Map(spans.map((span) => [span.name, span]));

        expect(new Set(spans.map((span) => span.traceId))).toEqual(
          new Set([traceId])
        );
        expect(named.get("Sandbox.run")?.parentSpanId).toBe(parentId);
        expect(named.get("Catalog.fetch")?.parentSpanId).toBe(
          named.get("Sandbox.run")?.spanId
        );
      })
  );

  it.effect(
    "forward a sandbox's spans to the instance's exporter with its credential and protocol, wherever the sandbox addressed them",
    () =>
      Effect.gen(function* forwarded() {
        const sent: Request[] = [];

        for (const [protocol, contentType] of [
          [undefined, "application/json"],
          ["http/protobuf", "application/x-protobuf"],
        ] as const) {
          sent.length = 0;

          const status = yield* forwardTraces(
            {
              headers: { "x-axiom-dataset": "scwrap-traces-test" },
              protocol,
              token: Redacted.make("ingest-token"),
              url: "https://traces.example/v1/traces",
            },
            new TextEncoder().encode("{}")
          ).pipe(
            Effect.provide(FetchHttpClient.layer),
            Effect.provideService(
              FetchHttpClient.Fetch,
              async (input, init) => {
                sent.push(new Request(input, init));

                return await Promise.resolve(
                  new Response(null, { status: 202 })
                );
              }
            )
          );

          expect(status).toBe(202);
          expect(
            sent.map((sentRequest) => ({
              authorization: sentRequest.headers.get("authorization"),
              contentType: sentRequest.headers.get("content-type"),
              dataset: sentRequest.headers.get("x-axiom-dataset"),
              traceparent: sentRequest.headers.get("traceparent"),
              url: sentRequest.url,
            }))
          ).toEqual([
            {
              authorization: "Bearer ingest-token",
              contentType,
              dataset: "scwrap-traces-test",
              traceparent: null,
              url: "https://traces.example/v1/traces",
            },
          ]);
        }
      })
  );
});
