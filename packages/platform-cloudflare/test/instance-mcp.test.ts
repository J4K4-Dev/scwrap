import { NodeCrypto } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { ResultRecord, RunList } from "@scwrap/client/protocol";
import { digest } from "@scwrap/deploy/protocol";
import { Download, Scraper } from "@scwrap/domain";
import { FakeSite } from "@scwrap/domain/testing";
import { Effect, Fiber, Ref, Schema, Stream } from "effect";
import type { SecureRandom } from "effect/crypto";
import { TestClock } from "effect/testing";

import { serveInstanceMcp } from "../src/instance-mcp.js";
import { abandonedReason } from "../src/run-owner.js";
import type { RuntimeEnvironment } from "../src/runtime.js";
import { untilSleeping } from "./clock.js";
import { ListedTools } from "./documented.js";
import { ownersIn, resultsIn } from "./results.js";
import type { TestRelease } from "./results.js";

const definition = Scraper.make("shop", {
  error: Schema.Never,
  input: Schema.Struct({ multiplier: Schema.Int }),
  output: Schema.Struct({ price: Schema.FiniteFromString, sku: Schema.String }),
});

const message = (
  method: string,
  params: { readonly arguments?: Schema.Json; readonly name?: string },
  name?: string
) => {
  const headers = new Headers({
    accept: "application/json, text/event-stream",
    authorization: "Bearer test-token",
    "content-type": "application/json",
    "mcp-method": method,
    "mcp-protocol-version": "2026-07-28",
  });

  if (name !== undefined) {
    headers.set("mcp-name", name);
  }

  return new Request("https://instance.test/mcp", {
    body: JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        },
      },
    }),
    headers,
    method: "POST",
  });
};

const reply = Effect.fnUntraced(function* reply(response: Response) {
  const text = yield* Effect.tryPromise(response.text.bind(response));
  expect(response.status, text).toBe(200);

  const data = text
    .split("\n")
    .find((line) => line.startsWith("data: "))
    ?.slice(6);

  return yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Struct({ result: Schema.JsonObject }))
  )(data ?? text).pipe(Effect.map((parsed) => parsed.result));
});

const Page = Schema.Struct({
  items: Schema.Array(Schema.Json),
  nextCursor: Schema.NullOr(Schema.String),
  result: ResultRecord,
});

type Reply = Effect.Success<ReturnType<typeof reply>>;

const harness = Effect.gen(function* harness() {
  const objects = yield* Ref.make(new Map<string, string>());

  const installed = {
    shop: {
      identity: { digest: "release-one", id: "shop", revision: "v1" },
      release: {
        definition,
        stream: (input) =>
          Stream.fromEffect(
            Schema.decodeUnknownEffect(
              Schema.Struct({ multiplier: Schema.Int })
            )(input).pipe(
              Effect.map(({ multiplier }) => ({
                price: String(multiplier * 17),
                sku: "bravo",
              }))
            )
          ),
      },
    },
  } satisfies Readonly<Record<string, TestRelease>>;

  const results = resultsIn(objects);
  const owned = yield* ownersIn(results, installed, { immediate: true });

  const env: RuntimeEnvironment = {
    RESULTS: results,
    owners: owned.owners,
    resultRetentionDays: 7,
    runTokens: [
      {
        admin: true,
        name: "default",
        sha256: yield* digest("test-token"),
        user: "jakob",
      },
      {
        admin: false,
        name: "elsewhere/default",
        sha256: yield* digest("elsewhere-token"),
        user: "elsewhere",
      },
      {
        admin: false,
        name: "shop-team/default",
        sha256: yield* digest("shop-team-token"),
        user: "shop-team",
      },
    ],
    sandbox: owned.sandbox,
  };

  const withRelease = Effect.fnUntraced(function* withRelease(
    release: Readonly<Record<string, TestRelease>>,
    immediate: boolean
  ) {
    const owning = yield* ownersIn(results, release, { immediate });

    return {
      ...owning,
      env: { ...env, owners: owning.owners, sandbox: owning.sandbox },
    };
  });

  const fetch = (request: Request) =>
    serveInstanceMcp(installed, "generation-one", request, env);

  const call = (name: string, args: Schema.Json = {}) =>
    fetch(message("tools/call", { arguments: args, name }, name)).pipe(
      Effect.flatMap(reply)
    );

  const callAs = (token: string, name: string, args: Schema.Json = {}) => {
    const request = message("tools/call", { arguments: args, name }, name);
    request.headers.set("authorization", `Bearer ${token}`);

    return fetch(request).pipe(Effect.flatMap(reply));
  };

  return { call, callAs, env, fetch, installed, objects, withRelease };
});

it.effect(
  "lets another user's token list, run and read a Scraper and its results",
  () =>
    Effect.gen(function* instanceWide() {
      const { installed, withRelease } = yield* harness;

      const owned = {
        "shop-team/shop": {
          ...installed.shop,
          identity: { ...installed.shop.identity, id: "shop-team/shop" },
        },
      };

      const { env } = yield* withRelease(owned, true);

      const callAs = (token: string, name: string, args: Schema.Json = {}) => {
        const request = message("tools/call", { arguments: args, name }, name);
        request.headers.set("authorization", `Bearer ${token}`);

        return serveInstanceMcp(owned, "generation-one", request, env).pipe(
          Effect.flatMap(reply)
        );
      };

      const ran = yield* callAs("shop-team-token", "run_scraper", {
        input: { multiplier: 2 },
        scraperId: "shop-team/shop",
      }).pipe(
        Effect.flatMap((value) =>
          Schema.decodeUnknownEffect(Page)(value.structuredContent)
        )
      );

      expect(ran.result).toMatchObject({
        status: "completed",
        tokenName: "shop-team/default",
      });

      const { resultId } = ran.result;

      expect(
        (yield* callAs("elsewhere-token", "list_scrapers")).structuredContent
      ).toMatchObject({
        generation: "generation-one",
        scrapers: [{ id: "shop-team/shop" }],
      });

      for (const [tool, args] of [
        ["get_scraper", { scraperId: "shop-team/shop" }],
        ["list_runs", { scraperId: "shop-team/shop" }],
        ["get_run", { resultId }],
        ["get_run_items", { resultId }],
      ] as const) {
        expect(
          (yield* callAs("elsewhere-token", tool, args)).isError,
          tool
        ).not.toBe(true);
      }

      expect(
        (yield* callAs("elsewhere-token", "run_scraper", {
          input: { multiplier: 2 },
          scraperId: "shop-team/shop",
        })).structuredContent
      ).toMatchObject({ result: { tokenName: "elsewhere/default" } });
      expect(
        (yield* callAs("test-token", "get_run", { resultId })).structuredContent
      ).toMatchObject({ resultId, tokenName: "shop-team/default" });
    }).pipe(Effect.provide(NodeCrypto.layer))
);

it.effect(
  "uses the full Collection path even when a legacy Scraper has the same name",
  () =>
    Effect.gen(function* collectionPath() {
      const { installed, withRelease } = yield* harness;
      const scraperId = "sport/winter/league/shop";

      const catalog = {
        ...installed,
        [scraperId]: {
          ...installed.shop,
          identity: { ...installed.shop.identity, id: scraperId },
        },
      };

      const { env } = yield* withRelease(catalog, true);

      const call = (
        name: string,
        args: Schema.Json,
        releases: typeof installed
      ) =>
        serveInstanceMcp(
          releases,
          "generation",
          message("tools/call", { arguments: args, name }, name),
          env
        ).pipe(Effect.flatMap(reply));

      const args = { input: { multiplier: 2 }, scraperId };
      expect(
        (yield* call("get_scraper", { scraperId }, catalog)).structuredContent
      ).toMatchObject({ id: scraperId });
      expect(
        (yield* call("run_scraper", args, catalog)).structuredContent
      ).toMatchObject({ result: { scraper: scraperId, status: "completed" } });
      expect((yield* call("run_scraper", args, installed)).isError).toBe(true);
      expect(
        (yield* call("get_scraper", { scraperId }, installed)).isError
      ).toBe(true);
      expect(
        (yield* call("list_runs", { scraperId }, installed)).structuredContent
      ).toMatchObject({ runs: [{ scraper: scraperId }] });
      expect(
        (yield* call("list_runs", { scraperId: "shop" }, installed))
          .structuredContent
      ).toMatchObject({ runs: [] });
    }).pipe(Effect.provide(NodeCrypto.layer))
);

it.effect("discovers dynamic schemas and reads a connected run by ID", () =>
  Effect.gen(function* connectedRun() {
    const { call, fetch } = yield* harness;

    const listed = yield* fetch(message("tools/list", {})).pipe(
      Effect.flatMap(reply),
      Effect.flatMap(Schema.decodeUnknownEffect(ListedTools))
    );

    expect(listed.tools.map((tool) => tool.name).toSorted()).toEqual([
      "get_run",
      "get_run_items",
      "get_scraper",
      "list_runs",
      "list_scrapers",
      "run_scraper",
    ]);
    expect(
      listed.tools.find((tool) => tool.name === "run_scraper")?.annotations
        .readOnlyHint
    ).toBe(false);
    expect(
      listed.tools.find((tool) => tool.name === "list_runs")?.description
    ).toContain("deleted 7 days after");

    expect((yield* call("list_scrapers")).structuredContent).toMatchObject({
      generation: "generation-one",
      scrapers: [{ id: "shop", revision: "v1" }],
    });
    expect(
      (yield* call("get_scraper", { scraperId: "shop" })).structuredContent
    ).toMatchObject({
      inputSchema: { schema: { required: ["multiplier"] } },
      outputSchema: { schema: { properties: { price: { type: "string" } } } },
    });

    const ran = yield* call("run_scraper", {
      input: { multiplier: 3 },
      scraperId: "shop",
    }).pipe(
      Effect.flatMap((value) =>
        Schema.decodeUnknownEffect(Page)(value.structuredContent)
      )
    );

    const { result } = ran;

    expect(ran).toEqual({
      items: [{ price: "51", sku: "bravo" }],
      nextCursor: null,
      result,
    });
    expect(result.status).toBe("completed");
    expect(result.count).toBe(1);
    expect(
      (yield* call("get_run", { resultId: result.resultId })).structuredContent
    ).toEqual({ ...result, traceSummary: { steps: [], total: 0 } });
    expect(
      (yield* call("get_run_items", { resultId: result.resultId }))
        .structuredContent
    ).toEqual(ran);
  }).pipe(Effect.provide(NodeCrypto.layer))
);

it.effect(
  "compares a failed SDK download and a corrected release only through get_run",
  () =>
    Effect.gen(function* traceDetail() {
      const { call, callAs, installed, withRelease } = yield* harness;
      const url = "https://private.test/feed";

      const run = Effect.fnUntraced(function* run(
        revision: string,
        schema: Schema.Codec<unknown, unknown>
      ) {
        const shop = {
          identity: {
            ...installed.shop.identity,
            digest: `release-${revision}`,
            revision,
          },
          release: {
            definition,
            stream: () =>
              Stream.fromEffect(
                Download.json(url, schema).pipe(
                  Effect.provide(
                    FakeSite.layer({ [url]: '{"price":"17","sku":"a"}' })
                  )
                )
              ),
          },
        };

        const { env } = yield* withRelease({ shop }, true);
        const args = { input: { multiplier: 1 }, scraperId: "shop" };

        const response = yield* serveInstanceMcp(
          { shop },
          revision,
          message(
            "tools/call",
            { arguments: args, name: "run_scraper" },
            "run_scraper"
          ),
          env
        ).pipe(Effect.flatMap(reply));

        const page = yield* Schema.decodeUnknownEffect(Page)(
          response.structuredContent
        );

        expect(response.structuredContent).toEqual(page);

        return page;
      });

      const before = yield* run(
        "v1",
        Schema.Struct({ price: Schema.Finite, sku: Schema.String })
      );

      const after = yield* run(
        "v2",
        Schema.Struct({ price: Schema.String, sku: Schema.String })
      );

      expect(before.result.status).toBe("failed");
      expect(after.result.status).toBe("completed");
      expect(after.items).toEqual([{ price: "17", sku: "a" }]);

      const get = { durationMs: 0, failed: false, name: "GET" };

      for (const page of [before, after]) {
        const { resultId } = page.result;

        const download = {
          durationMs: 0,
          failed: page === before,
          name: "Download.json",
        };

        const detail = yield* callAs("elsewhere-token", "get_run", {
          resultId,
        });

        expect(detail.structuredContent).toEqual({
          ...page.result,
          traceSummary: {
            steps: page === before ? [download, get] : [get, download],
            total: 2,
          },
        });
        expect(
          (yield* call("get_run_items", { resultId })).structuredContent
        ).toEqual(page);
      }

      const list = yield* call("list_runs", { scraperId: "shop" });
      expect(list.structuredContent).toHaveProperty(
        "runs",
        expect.arrayContaining([before.result, after.result])
      );
    }).pipe(Effect.provide(NodeCrypto.layer))
);

it.effect(
  "rejects unauthorized, cross-origin and mismatched calls before execution",
  () =>
    Effect.gen(function* rejectedCalls() {
      const { call, fetch, objects } = yield* harness;

      for (const [header, value, status] of [
        ["authorization", "Bearer wrong", 401],
        ["origin", "https://attacker.test", 403],
      ] as const) {
        const request = message("tools/list", {});
        request.headers.set(header, value);
        expect((yield* fetch(request)).status).toBe(status);
      }

      const mismatch = yield* call("run_scraper", {
        input: { multiplier: "three" },
        scraperId: "shop",
      });

      expect(mismatch.isError).toBe(true);
      expect(
        yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            content: Schema.Tuple([
              Schema.Struct({ text: Schema.fromJsonString(Schema.Json) }),
            ]),
          })
        )(mismatch)
      ).toMatchObject({
        content: [
          {
            text: {
              code: "invalid_input",
              inputSchema: {
                schema: { properties: { multiplier: { type: "integer" } } },
              },
              status: 400,
            },
          },
        ],
      });
      expect(
        (yield* call("run_scraper", { input: {}, scraperId: "missing" }))
          .isError
      ).toBe(true);
      expect((yield* Ref.get(objects)).size).toBe(0);
      expect((yield* call("get_run", { resultId: "missing" })).isError).toBe(
        true
      );
    }).pipe(Effect.provide(NodeCrypto.layer))
);

const stock = (count: number, note = "") =>
  Array.from({ length: count }, (_, index) => ({
    price: String(index),
    sku: `sku-${index}${note}`,
  }));

const pagesOf = Effect.fnUntraced(function* pagesOf<E, R>(
  call: (name: string, args: Schema.Json) => Effect.Effect<Reply, E, R>,
  first: typeof Page.Type,
  limit?: number
) {
  const pages = [first];

  while (pages.at(-1)?.nextCursor !== null && pages.length < 50) {
    const next = yield* call("get_run_items", {
      cursor: pages.at(-1)?.nextCursor ?? "",
      ...(limit === undefined ? undefined : { limit }),
      resultId: first.result.resultId,
    });

    pages.push(yield* Schema.decodeUnknownEffect(Page)(next.structuredContent));
  }

  return pages;
});

it.effect(
  "returns a Run's first page and pages the rest in order, across stored chunks",
  () =>
    Effect.gen(function* pagedRun() {
      const { call, installed, withRelease } = yield* harness;
      const rows = stock(250);

      const release = {
        shop: {
          ...installed.shop,
          release: {
            ...installed.shop.release,
            stream: () => Stream.fromIterable(rows),
          },
        },
      };

      const { env } = yield* withRelease(release, true);

      const run = (args: Schema.Json) =>
        serveInstanceMcp(
          release,
          "generation-one",
          message(
            "tools/call",
            { arguments: args, name: "run_scraper" },
            "run_scraper"
          ),
          env
        ).pipe(
          Effect.flatMap(reply),
          Effect.flatMap((value) =>
            Schema.decodeUnknownEffect(Page)(value.structuredContent)
          )
        );

      const first = yield* run({ input: { multiplier: 1 }, scraperId: "shop" });

      expect(first.result.count).toBe(250);
      expect(first.items).toEqual(rows.slice(0, 100));
      expect(first.nextCursor).toBe("100");

      const whole = yield* pagesOf(call, first);

      expect(whole.map((page) => page.items.length)).toEqual([100, 100, 50]);
      expect(whole.flatMap((page) => page.items)).toEqual(rows);

      const narrow = yield* pagesOf(
        call,
        yield* run({ input: { multiplier: 1 }, limit: 70, scraperId: "shop" }),
        70
      );

      expect(narrow.map((page) => page.items.length)).toEqual([70, 70, 70, 40]);
      expect(narrow.map((page) => page.nextCursor)).toEqual([
        "70",
        "140",
        "210",
        null,
      ]);
      expect(narrow.flatMap((page) => page.items)).toEqual(rows);
      expect(
        (yield* call("get_run_items", {
          cursor: "250",
          resultId: first.result.resultId,
        })).structuredContent
      ).toEqual({ items: [], nextCursor: null, result: first.result });
    }).pipe(Effect.provide(NodeCrypto.layer))
);

it.effect("keeps a page within 64 KiB and returns partial output", () =>
  Effect.gen(function* boundedPages() {
    const { call, env, installed, withRelease } = yield* harness;

    const base = {
      count: 4,
      digest: "old-release",
      endedAt: 2,
      error: "Schema drift",
      implementationDigest: "old-release",
      input: {},
      resultId: "old-result",
      revision: "old",
      scraper: "retired-shop",
      startedAt: 1,
      status: "failed" as const,
    };

    const heavy = [
      ...stock(2, "x".repeat(30_000)),
      { price: "2", sku: "y".repeat(70_000) },
      ...stock(1),
    ];

    yield* env.RESULTS.put(
      "runs/old-result/metadata",
      JSON.stringify({ ...base, chunkEnds: [1, 2, 3, 4] })
    );

    for (const [index, row] of heavy.entries()) {
      yield* env.RESULTS.put(
        `runs/old-result/chunks/${index}`,
        `${JSON.stringify(row)}\n`
      );
    }

    const first = yield* call("get_run_items", {
      resultId: "old-result",
    }).pipe(
      Effect.flatMap((value) =>
        Schema.decodeUnknownEffect(Page)(value.structuredContent)
      )
    );

    const pages = yield* pagesOf(call, first);

    expect(first.result).toEqual(base);
    expect(pages.map((page) => page.items.length)).toEqual([2, 1, 1]);
    expect(pages.flatMap((page) => page.items)).toEqual(heavy);

    yield* env.RESULTS.put(
      "runs/old-result/metadata",
      JSON.stringify({ ...base, status: "running" })
    );
    expect(
      (yield* call("get_run_items", { resultId: "old-result" }))
        .structuredContent
    ).toMatchObject({
      result: { error: abandonedReason, status: "failed" },
    });
    expect(
      (yield* call("get_run_items", { resultId: "missing" })).isError
    ).toBe(true);

    const failed = {
      ...installed.shop,
      release: {
        ...installed.shop.release,
        stream: () =>
          Stream.make(
            { price: "23", sku: "valid" },
            { price: false, sku: "bad" }
          ),
      },
    };

    const response = yield* serveInstanceMcp(
      { shop: failed },
      "generation-one",
      message(
        "tools/call",
        {
          arguments: { input: { multiplier: 1 }, scraperId: "shop" },
          name: "run_scraper",
        },
        "run_scraper"
      ),
      (yield* withRelease({ shop: failed }, true)).env
    ).pipe(Effect.flatMap(reply));

    expect(response.structuredContent).toMatchObject({
      items: [{ price: "23", sku: "valid" }],
      nextCursor: null,
      result: { count: 1, status: "failed" },
    });
  }).pipe(Effect.provide(NodeCrypto.layer))
);

it.effect(
  "answers a long run with its running record and keeps it going after the call ends",
  () =>
    Effect.gen(function* longRun() {
      const { call, installed, withRelease } = yield* harness;
      const owned = yield* withRelease(installed, false);

      const running = yield* serveInstanceMcp(
        installed,
        "generation-one",
        message(
          "tools/call",
          {
            arguments: { input: { multiplier: 5 }, scraperId: "shop" },
            name: "run_scraper",
          },
          "run_scraper"
        ),
        owned.env
      ).pipe(
        Effect.flatMap(reply),
        Effect.flatMap((value) =>
          Schema.decodeUnknownEffect(Page)(value.structuredContent)
        ),
        Effect.forkChild
      );

      yield* untilSleeping;
      yield* TestClock.adjust("19 seconds");

      expect(running.pollUnsafe()).toBeUndefined();

      yield* TestClock.adjust("1 second");

      const page = yield* Fiber.join(running);

      expect(page.items).toEqual([]);
      expect(page.result.status).toBe("running");

      yield* owned.drain;

      expect(
        (yield* call("get_run_items", { resultId: page.result.resultId }))
          .structuredContent
      ).toMatchObject({
        items: [{ price: "85", sku: "bravo" }],
        result: { count: 1, status: "completed" },
      });
    }).pipe(Effect.provide(NodeCrypto.layer))
);

it.effect(
  "returns the original run for a repeated idempotencyKey and refuses it for other input",
  () =>
    Effect.gen(function* idempotentTool() {
      const { call } = yield* harness;

      const run = (multiplier: number) =>
        call("run_scraper", {
          idempotencyKey: "agent-retry-1",
          input: { multiplier },
          scraperId: "shop",
        });

      const first = yield* run(2).pipe(
        Effect.flatMap((value) =>
          Schema.decodeUnknownEffect(Page)(value.structuredContent)
        )
      );

      const again = yield* run(2).pipe(
        Effect.flatMap((value) =>
          Schema.decodeUnknownEffect(Page)(value.structuredContent)
        )
      );

      expect(again.result.resultId).toBe(first.result.resultId);
      expect(again.items).toEqual([{ price: "34", sku: "bravo" }]);

      const reused = yield* run(3);

      expect(reused.isError).toBe(true);
      expect(JSON.stringify(reused.content)).toContain('\\"status\\":422');
      expect(JSON.stringify(reused.content)).toContain(
        '\\"code\\":\\"idempotency_key_reused\\"'
      );

      const listed = yield* call("list_runs", { scraperId: "shop" });

      expect(
        (yield* Schema.decodeUnknownEffect(RunList)(listed.structuredContent))
          .runs
      ).toHaveLength(1);
    }).pipe(Effect.provide(NodeCrypto.layer))
);

it.effect(
  "serves a 2025-11-25 client its session across separate requests",
  () =>
    Effect.gen(function* sessionClient() {
      const { fetch } = yield* harness;

      const legacy = (
        body: Schema.Json,
        session?: string
      ): Effect.Effect<Response, Error, SecureRandom.SecureRandom> => {
        const headers = new Headers({
          accept: "application/json, text/event-stream",
          authorization: "Bearer test-token",
          "content-type": "application/json",
        });

        if (session !== undefined) {
          headers.set("mcp-session-id", session);
          headers.set("mcp-protocol-version", "2025-11-25");
        }

        return fetch(
          new Request("https://instance.test/mcp", {
            body: JSON.stringify(body),
            headers,
            method: "POST",
          })
        );
      };

      const opened = yield* legacy({
        id: 1,
        jsonrpc: "2.0",
        method: "initialize",
        params: {
          capabilities: {},
          clientInfo: { name: "classic", version: "1" },
          protocolVersion: "2025-11-25",
        },
      });

      const session = opened.headers.get("mcp-session-id") ?? "";

      expect(yield* reply(opened)).toMatchObject({
        protocolVersion: "2025-11-25",
        serverInfo: { name: "scwrap" },
      });

      expect(
        (yield* legacy(
          { jsonrpc: "2.0", method: "notifications/initialized" },
          session
        )).status
      ).toBe(202);

      const listed = yield* legacy(
        { id: 2, jsonrpc: "2.0", method: "tools/list" },
        session
      ).pipe(
        Effect.flatMap(reply),
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Struct({
              tools: Schema.Array(Schema.Struct({ name: Schema.String })),
            })
          )
        )
      );

      expect(listed.tools.map((tool) => tool.name)).toContain("run_scraper");

      const ran = yield* legacy(
        {
          id: 3,
          jsonrpc: "2.0",
          method: "tools/call",
          params: {
            arguments: { input: { multiplier: 2 }, scraperId: "shop" },
            name: "run_scraper",
          },
        },
        session
      ).pipe(
        Effect.flatMap(reply),
        Effect.flatMap((value) =>
          Schema.decodeUnknownEffect(Page)(value.structuredContent)
        )
      );

      expect(ran.items).toEqual([{ price: "34", sku: "bravo" }]);

      expect(
        (yield* legacy(
          { id: 4, jsonrpc: "2.0", method: "tools/list" },
          "not-a-session"
        )).status
      ).toBe(404);
    }).pipe(Effect.provide(NodeCrypto.layer))
);
