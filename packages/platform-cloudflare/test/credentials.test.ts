// @effect-diagnostics asyncFunction:off -- The fake relay stands in for the proxy Container's Promise-based fetch.
import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Latch, Predicate, Tracer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";

import { connectionBinding, sharedOwner } from "../src/connection-binding.js";
import {
  aiFetch,
  browserClose,
  browserOpen,
  firecrawlFetch,
  heldKeys,
  proxyFetch,
  resolveConnection,
  scraperSettings,
} from "../src/credentials.js";
import { relayHeader } from "../src/relay-protocol.js";

type Provider =
  | "apify-proxy"
  | "browser-run"
  | "browser-use"
  | "firecrawl"
  | "workers-ai";

interface Stored {
  readonly provider: Provider;
  readonly owner: string;
  readonly name?: string;
  readonly secret?: Readonly<Record<string, string>>;
  readonly shared?: boolean;
}

const frontDesk = (
  connections: readonly Stored[],
  secrets: Readonly<Record<string, string>> = {}
) =>
  Effect.gen(function* desk() {
    const bound = new Map(Object.entries(secrets));

    for (const {
      name = "default",
      owner,
      provider,
      secret = {},
      shared = false,
    } of connections) {
      const binding = yield* connectionBinding(
        provider,
        shared ? sharedOwner : owner,
        name
      );

      bound.set(
        binding,
        JSON.stringify({
          name,
          owner,
          provider,
          secret,
          shared,
        })
      );
    }

    const relayed: Request[] = [];

    return {
      env: {
        relay: async (request: Request) => {
          relayed.push(request);

          return await Promise.resolve(
            new Response("relayed body", {
              headers: {
                [relayHeader.headers]: JSON.stringify([
                  ["set-cookie", "a=1"],
                  ["set-cookie", "b=2"],
                ]),
                [relayHeader.status]: "404",
              },
            })
          );
        },
        secret: (name: string) => bound.get(name),
      },
      relayed,
    };
  });

const identity = {
  connectionOwner: "anna",
  deployedBy: "anna",
  runId: "run-7.Ab",
  scraperId: "cbf-bid-publications",
  tokenName: "ci",
};

const apify = (key: string, shared = false): Stored => ({
  owner: shared ? "jakob" : "anna",
  provider: "apify-proxy",
  secret: { groups: "RESIDENTIAL", key },
  shared,
});

const outgoing = () =>
  new Request("https://bid.test/publications", {
    body: "page=2",
    headers: { accept: "text/html" },
    method: "POST",
  });

describe("front desk connection resolution", () => {
  it.effect(
    "uses the deployer's own connection over the shared one, the shared one when the deployer has none, and never another owner's",
    () =>
      Effect.gen(function* resolution() {
        const key = (connections: readonly Stored[], name = "default") =>
          Effect.gen(function* resolved() {
            const desk = yield* frontDesk(connections);

            return yield* resolveConnection(
              desk.env,
              identity,
              "apify-proxy",
              name
            ).pipe(
              Effect.map(({ secret }) => secret.key),
              Effect.catch(({ message }) => Effect.succeed(message))
            );
          });

        const none = `No apify-proxy connection named "default" reaches Scraper cbf-bid-publications: neither anna's own nor a shared one. scwrap connect apify-proxy adds one.`;

        expect([
          yield* key([apify("own"), apify("shared", true)]),
          yield* key([apify("shared", true)]),
          yield* key([{ ...apify("bob's"), owner: "bob" }]),
          yield* key(
            [apify("default", true), { ...apify("eu", true), name: "eu" }],
            "eu"
          ),
          yield* key([apify("default", true)], "eu"),
        ]).toEqual([
          "own",
          "shared",
          none,
          "eu",
          none.replace('"default"', '"eu"'),
        ]);
      })
  );

  it.effect(
    "resolves a shared or scwrap/ Scraper only to shared connections, whoever deployed it, and a private one to its owner's first",
    () =>
      Effect.gen(function* connectionOwners() {
        const desk = yield* frontDesk([apify("own"), apify("shared", true)]);

        const key = (connectionOwner: string | null) =>
          resolveConnection(
            desk.env,
            { ...identity, connectionOwner },
            "apify-proxy",
            "default"
          ).pipe(
            Effect.map(({ secret }) => secret.key),
            Effect.catch(({ message }) => Effect.succeed(message))
          );

        expect([yield* key(null), yield* key("anna")]).toEqual([
          "shared",
          "own",
        ]);

        const ownOnly = yield* frontDesk([apify("own")]);

        expect(
          yield* resolveConnection(
            ownOnly.env,
            { ...identity, connectionOwner: null },
            "apify-proxy",
            "default"
          ).pipe(
            Effect.map(({ secret }) => secret.key),
            Effect.catch(({ message }) => Effect.succeed(message))
          )
        ).toContain("No shared apify-proxy connection");
      })
  );

  it.effect(
    "tells which stored connections hold a key without answering the key",
    () =>
      Effect.gen(function* keyState() {
        const keyless: Stored = {
          owner: "anna",
          provider: "firecrawl",
          secret: { url: "https://firecrawl.test" },
        };

        const desk = yield* frontDesk([apify("held"), keyless]);

        const bindings = yield* Effect.all([
          connectionBinding("apify-proxy", "anna", "default"),
          connectionBinding("firecrawl", "anna", "default"),
          connectionBinding("browser-use", "anna", "default"),
        ]);

        expect(heldKeys(desk.env.secret, bindings)).toEqual([
          true,
          false,
          false,
        ]);
      })
  );

  it.effect(
    "falls back to the instance's keys from before connections only for the default connection",
    () =>
      Effect.gen(function* legacy() {
        const desk = yield* frontDesk([], {
          BROWSER_USE_API_KEY: "legacy-browser-key",
          RELEASE_ENV: JSON.stringify({
            APIFY_PROXY_PASSWORD: "legacy-proxy",
            SCWRAP_PROXY_GROUPS: "RESIDENTIAL",
          }),
        });

        const resolve = (provider: Provider, name = "default") =>
          resolveConnection(desk.env, identity, provider, name).pipe(
            Effect.map(({ secret }) => secret),
            Effect.catch(() => Effect.succeed(null))
          );

        expect([
          yield* resolve("apify-proxy"),
          yield* resolve("browser-use"),
          yield* resolve("browser-run"),
          yield* resolve("workers-ai"),
          yield* resolve("apify-proxy", "eu"),
        ]).toEqual([
          { groups: "RESIDENTIAL", key: "legacy-proxy" },
          { key: "legacy-browser-key" },
          {},
          null,
          null,
        ]);
      })
  );
});

describe("front desk proxy capability", () => {
  it.effect(
    "relays a request with its Run's proxy session and route through the connection, and returns the site's answer",
    () =>
      Effect.gen(function* relayed() {
        const desk = yield* frontDesk([apify("p@ss:word")]);

        const response = yield* proxyFetch(
          desk.env,
          identity,
          "default",
          outgoing(),
          { country: "BR" }
        );

        expect(response.status).toBe(404);
        expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
        expect(yield* Effect.promise(async () => await response.text())).toBe(
          "relayed body"
        );

        const [request] = desk.relayed;
        const proxy = new URL(request?.headers.get(relayHeader.proxy) ?? "");

        expect({
          accept: request?.headers.get(`${relayHeader.forwarded}accept`),
          body: yield* Effect.promise(async () => await request?.text()),
          method: request?.headers.get(relayHeader.method),
          password: decodeURIComponent(proxy.password),
          server: `${proxy.hostname}:${proxy.port}`,
          url: request?.headers.get(relayHeader.url),
          username: decodeURIComponent(proxy.username),
        }).toEqual({
          accept: "text/html",
          body: "page=2",
          method: "POST",
          password: "p@ss:word",
          server: "proxy.apify.com:8000",
          url: "https://bid.test/publications",
          username: "groups-RESIDENTIAL,session-run7Ab,country-BR",
        });
      })
  );

  it.effect(
    "refuses a Scraper no connection reaches before relaying anything",
    () =>
      Effect.gen(function* refused() {
        const desk = yield* frontDesk([{ ...apify("bob's"), owner: "bob" }]);

        const failure = yield* Effect.flip(
          proxyFetch(desk.env, identity, "default", outgoing(), {})
        );

        expect(failure.message).toMatch(/^No apify-proxy connection named/u);
        expect(desk.relayed).toEqual([]);
      })
  );
});

const sessionId = "54cbb523-bb33-43fc-8f69-00c79c68f708";

const browserUseApi = () => {
  const calls: { body: unknown; key: unknown; method: string; url: string }[] =
    [];

  const client = HttpClient.make((sent) =>
    Effect.sync(() => {
      calls.push({
        body: Predicate.isTagged(sent.body, "Uint8Array")
          ? JSON.parse(new TextDecoder().decode(sent.body.body))
          : null,
        key: sent.headers["x-browser-use-api-key"],
        method: sent.method,
        url: sent.url,
      });

      return HttpClientResponse.fromWeb(
        sent,
        sent.method === "POST"
          ? Response.json({ cdpUrl: "wss://browser.test/cdp", id: sessionId })
          : Response.json({
              finishedAt: "2026-12-06T10:04:30Z",
              proxyUsedMb: "1.5",
              startedAt: "2026-12-06T10:00:00Z",
              status: "stopped",
            })
      );
    })
  );

  return { calls, client };
};

const browserUse = (key: string, shared = false): Stored => ({
  owner: shared ? "jakob" : "anna",
  provider: "browser-use",
  secret: { key },
  shared,
});

describe("front desk browser capability", () => {
  it.effect(
    "opens a Browser Use session with its connection's key and the page's country, records it with its Run owner until it expires, and stops it with the same connection",
    () =>
      Effect.gen(function* opened() {
        const api = browserUseApi();

        const desk = yield* frontDesk([
          browserUse("own-key"),
          browserUse("shared-key", true),
        ]);

        const recorded: unknown[] = [];

        yield* TestClock.setTime(1000);

        const session = yield* browserOpen(
          desk.env,
          identity,
          "browser-use",
          "default",
          { country: "GB", timeoutMinutes: 3 },
          (opening) =>
            Effect.sync(() => recorded.push(opening)).pipe(Effect.as(true))
        ).pipe(Effect.provideService(HttpClient.HttpClient, api.client));

        const binding = yield* connectionBinding(
          "browser-use",
          "anna",
          "default"
        );

        expect(session).toEqual({
          cdpUrl: "wss://browser.test/cdp",
          connection: binding,
          id: sessionId,
          label: "browser-use/anna/default",
        });
        expect(recorded).toEqual([
          { connection: binding, expiresAt: 1000 + 4 * 60_000, id: sessionId },
        ]);

        yield* browserClose(desk.env, sessionId, session.connection).pipe(
          Effect.provideService(HttpClient.HttpClient, api.client)
        );

        expect(api.calls.map(({ key, method }) => [method, key])).toEqual([
          ["POST", "own-key"],
          ["PATCH", "own-key"],
          ["GET", "own-key"],
        ]);
        expect(api.calls[0]?.body).toEqual({
          proxyCountryCode: "uk",
          timeout: 3,
        });
        expect(api.calls[1]).toMatchObject({
          body: { action: "stop" },
          url: `https://api.browser-use.com/api/v4/browsers/${sessionId}`,
        });
      })
  );

  it.effect(
    "refuses a browser provider no connection reaches, before calling Browser Use",
    () =>
      Effect.gen(function* refused() {
        const api = browserUseApi();

        const desk = yield* frontDesk([
          { owner: "anna", provider: "browser-run" },
          { ...browserUse("bob-key"), owner: "bob" },
        ]);

        const failure = yield* Effect.flip(
          browserOpen(desk.env, identity, "browser-use", "default", {}, () =>
            Effect.die("Unexpected session record")
          ).pipe(Effect.provideService(HttpClient.HttpClient, api.client))
        );

        expect(failure.message).toMatch(/^No browser-use connection named/u);
        expect(api.calls).toEqual([]);
      })
  );

  it.effect(
    "stops a Browser Use session its Run owner did not record, so a Run that has ended or an unreachable owner leaves no session open",
    () =>
      Effect.gen(function* unrecorded() {
        for (const record of [
          () => Effect.succeed(false),
          () => Effect.fail(new Cause.UnknownError("Run owner returned 500")),
        ]) {
          const api = browserUseApi();
          const desk = yield* frontDesk([browserUse("shared-key", true)]);

          const failure = yield* Effect.flip(
            browserOpen(
              desk.env,
              identity,
              "browser-use",
              "default",
              {},
              record
            ).pipe(Effect.provideService(HttpClient.HttpClient, api.client))
          );

          expect(failure.message).toMatch(
            /^The Run's owner did not record the Browser Use session, so it was stopped/u
          );
          expect(api.calls.map(({ method, key }) => [method, key])).toEqual([
            ["POST", "shared-key"],
            ["PATCH", "shared-key"],
            ["GET", "shared-key"],
          ]);
        }
      })
  );
});

const workersAi = (account = "connection") =>
  `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/@cf/cloudflare/clef`;

const workersAiConnection: Stored = {
  owner: "jakob",
  provider: "workers-ai",
  secret: { account: "acct-1", key: "ai-token" },
  shared: true,
};

const aiRequest = (url: string) =>
  new Request(url, {
    body: '{"questions":{}}',
    headers: {
      authorization: "Bearer held-by-the-front-desk",
      "cf-aig-gateway-id": "captcha",
    },
    method: "POST",
  });

describe("front desk AI capability", () => {
  it.effect(
    "sends a Workers AI request to the connection's account with its token in place of the Release's",
    () =>
      Effect.gen(function* sent() {
        const forwarded: Request[] = [];
        const desk = yield* frontDesk([workersAiConnection]);

        const response = yield* aiFetch(
          desk.env,
          identity,
          "default",
          aiRequest(workersAi()),
          async (request) => {
            forwarded.push(request);

            return await Promise.resolve(Response.json({ success: true }));
          }
        );

        expect(response.status).toBe(200);
        const [request] = forwarded;

        expect({
          authorization: request?.headers.get("authorization"),
          body: yield* Effect.promise(async () => await request?.text()),
          gateway: request?.headers.get("cf-aig-gateway-id"),
          url: request?.url,
        }).toEqual({
          authorization: "Bearer ai-token",
          body: '{"questions":{}}',
          gateway: "captcha",
          url: workersAi("acct-1"),
        });
      })
  );

  it.effect(
    "refuses without a connection, and any URL outside the Workers AI API, before sending",
    () =>
      Effect.gen(function* refused() {
        const sent: Request[] = [];

        const send = async (request: Request) => {
          sent.push(request);

          return await Promise.resolve(new Response());
        };

        const unconnected = yield* Effect.flip(
          aiFetch(
            (yield* frontDesk([])).env,
            identity,
            "default",
            aiRequest(workersAi()),
            send
          )
        );

        expect(unconnected.message).toMatch(/^No workers-ai connection named/u);

        const desk = yield* frontDesk([workersAiConnection]);

        for (const url of [
          "https://api.cloudflare.com/client/v4/accounts/connection/workers/scripts",
          "https://api.cloudflare.com/client/v4/accounts/connection/ai/../workers/scripts",
          "https://api.cloudflare.com/client/v4/accounts/connection/ai/%2e%2e/workers/scripts",
          "https://api.cloudflare.com.evil.test/client/v4/accounts/connection/ai/run",
        ]) {
          const failure = yield* Effect.flip(
            aiFetch(desk.env, identity, "default", aiRequest(url), send)
          );

          expect(failure.message, url).toMatch(
            /^workers-ai reaches only the Workers AI API/u
          );
        }

        expect(sent).toEqual([]);
      })
  );
});

const firecrawlConnections: readonly Stored[] = [
  {
    owner: "jakob",
    provider: "firecrawl",
    secret: { key: "fc-cloud-key" },
    shared: true,
  },
  {
    name: "self",
    owner: "anna",
    provider: "firecrawl",
    secret: { key: "self-token", url: "https://firecrawl.example.test/api/" },
  },
  {
    name: "file",
    owner: "anna",
    provider: "firecrawl",
    secret: { url: "file:///etc/passwd" },
  },
];

const firecrawlRequest = (path: string) =>
  new Request(`https://firecrawl.connection${path}`, {
    body: '{"url":"https://scwrap.dev/"}',
    headers: {
      authorization: "Bearer chosen-by-the-release",
      "content-type": "application/json",
    },
    method: "POST",
  });

describe("front desk Firecrawl capability", () => {
  it.effect(
    "sends scrape and map to the connection's address, Firecrawl Cloud without one, with its key in place of the Release's",
    () =>
      Effect.gen(function* sent() {
        const forwarded: Request[] = [];

        const send = async (request: Request) => {
          forwarded.push(request);

          return await Promise.resolve(Response.json({ success: true }));
        };

        const desk = yield* frontDesk(firecrawlConnections);

        yield* firecrawlFetch(
          desk.env,
          identity,
          "default",
          firecrawlRequest("/v2/scrape?leak=1"),
          send
        );
        yield* firecrawlFetch(
          desk.env,
          identity,
          "self",
          firecrawlRequest("/v2/map"),
          send
        );

        const requests = [];

        for (const request of forwarded) {
          requests.push({
            authorization: request.headers.get("authorization"),
            body: yield* Effect.promise(async () => await request.text()),
            method: request.method,
            url: request.url,
          });
        }

        expect(requests).toEqual([
          {
            authorization: "Bearer fc-cloud-key",
            body: '{"url":"https://scwrap.dev/"}',
            method: "POST",
            url: "https://api.firecrawl.dev/v2/scrape",
          },
          {
            authorization: "Bearer self-token",
            body: '{"url":"https://scwrap.dev/"}',
            method: "POST",
            url: "https://firecrawl.example.test/api/v2/map",
          },
        ]);
      })
  );

  it.effect(
    "refuses outside POST /v2/scrape and /v2/map, a non-HTTP address and a missing connection, before sending",
    () =>
      Effect.gen(function* refused() {
        const sent: Request[] = [];

        const send = async (request: Request) => {
          sent.push(request);

          return await Promise.resolve(new Response());
        };

        const desk = yield* frontDesk(firecrawlConnections);

        const refusal = (name: string, request: Request) =>
          Effect.flip(
            firecrawlFetch(desk.env, identity, name, request, send)
          ).pipe(Effect.map(({ message }) => message));

        expect([
          yield* refusal("default", firecrawlRequest("/v2/crawl")),
          yield* refusal(
            "default",
            new Request("https://firecrawl.connection/v2/scrape")
          ),
          yield* refusal("self", firecrawlRequest("/v2/x/../../v1/scrape")),
          yield* refusal("file", firecrawlRequest("/v2/scrape")),
          yield* refusal("eu", firecrawlRequest("/v2/scrape")),
        ]).toEqual([
          "firecrawl reaches only POST /v2/scrape and POST /v2/map, not POST /v2/crawl",
          "firecrawl reaches only POST /v2/scrape and POST /v2/map, not GET /v2/scrape",
          "firecrawl reaches only POST /v2/scrape and POST /v2/map, not POST /v1/scrape",
          "The firecrawl connection's url is not an HTTP URL",
          `No firecrawl connection named "eu" reaches Scraper cbf-bid-publications: neither anna's own nor a shared one. scwrap connect firecrawl adds one.`,
        ]);
        expect(sent).toEqual([]);
      })
  );
});

const spanAttributes = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  const spans: Tracer.NativeSpan[] = [];

  return effect.pipe(
    Effect.withTracer(
      Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);

          return span;
        },
      })
    ),
    Effect.map(() =>
      spans.flatMap(({ attributes, name }) =>
        name.startsWith("Credentials.")
          ? [
              {
                attributes: Object.fromEntries(
                  [...attributes].filter(([key]) => key.startsWith("scwrap."))
                ),
                name,
              },
            ]
          : []
      )
    )
  );
};

const who = (provider: Provider, connection: string) => ({
  "scwrap.capability": provider,
  "scwrap.connection": connection,
  "scwrap.deployed_by": "anna",
  "scwrap.result.id": "run-7.Ab",
  "scwrap.scraper": "cbf-bid-publications",
  "scwrap.token.name": "ci",
});

describe("front desk usage in spans", () => {
  for (const ending of [
    "cancel before pull",
    "cancel mid-read",
    "read error",
  ]) {
    it.effect(`reports proxy bytes once on ${ending}`, () =>
      Effect.gen(function* proxyBytes() {
        const desk = yield* frontDesk([apify("key")]);
        const reason = new Error(ending);
        const cancellations: unknown[] = [];
        const secondPull = yield* Latch.make();
        let pulls = 0;
        let ends = 0;

        const body = new ReadableStream<Uint8Array>(
          {
            cancel: (cause) => {
              cancellations.push(cause);
            },
            pull: (controller) => {
              pulls += 1;

              if (pulls === 1) {
                controller.enqueue(new Uint8Array(3));
              } else if (ending === "read error") {
                controller.error(reason);
              } else {
                secondPull.openUnsafe();
              }
            },
          },
          { highWaterMark: 0 }
        );

        const spans = yield* spanAttributes(
          Effect.gen(function* consume() {
            const response = yield* proxyFetch(
              {
                ...desk.env,
                relay: async () =>
                  await Promise.resolve(
                    new Response(body, {
                      headers: { [relayHeader.status]: "200" },
                    })
                  ),
              },
              identity,
              "default",
              outgoing(),
              {},
              () => {
                ends += 1;
              }
            );

            expect.assert(response.body !== null);

            const reader = response.body.getReader();

            if (ending !== "cancel before pull") {
              const first = yield* Effect.promise(
                async () => await reader.read()
              );

              expect(first.value).toEqual(new Uint8Array(3));
            }

            if (ending === "read error") {
              yield* Effect.promise(async () => {
                await expect(reader.read()).rejects.toBe(reason);
              });
            } else {
              if (ending === "cancel mid-read") {
                yield* secondPull.await;
              }

              yield* Effect.promise(async () => {
                await reader.cancel(reason);
              });
            }
          })
        );

        const beforePull = ending === "cancel before pull";
        expect(pulls).toBe(beforePull ? 0 : 2);
        expect(cancellations).toEqual(ending === "read error" ? [] : [reason]);
        expect(ends).toBe(1);
        expect(spans).toMatchObject([
          {
            attributes: {
              "scwrap.usage.bytes": "page=2".length + (beforePull ? 0 : 3),
            },
            name: "Credentials.proxyFetch",
          },
        ]);
      })
    );
  }

  it.effect(
    "records on each call's span who used which connection and the provider's usage, estimating Firecrawl Cloud credits only when the answer has none",
    () =>
      Effect.gen(function* usage() {
        const firecrawlAnswers = [
          Response.json({ data: { metadata: { creditsUsed: 5 } } }),
          Response.json({ links: [] }),
          Response.json({ error: "Insufficient credits" }, { status: 402 }),
          Response.json({ links: [] }),
        ];

        const api = browserUseApi();

        const desk = yield* frontDesk([
          apify("p@ss"),
          workersAiConnection,
          ...firecrawlConnections,
          browserUse("shared-key", true),
        ]);

        const closing = { identity, openedAt: 0 };

        yield* TestClock.setTime(0);

        const spans = yield* spanAttributes(
          Effect.gen(function* calls() {
            const proxied = yield* proxyFetch(
              desk.env,
              identity,
              "default",
              outgoing(),
              {}
            );

            yield* Effect.promise(async () => await proxied.text());
            yield* aiFetch(
              desk.env,
              identity,
              "default",
              aiRequest(workersAi()),
              async () =>
                await Promise.resolve(
                  Response.json({
                    result: {
                      usage: { input_tokens: 120, output_tokens: 7 },
                    },
                  })
                )
            );

            for (const [name, path] of [
              ["default", "/v2/scrape"],
              ["default", "/v2/map"],
              ["default", "/v2/scrape"],
              ["self", "/v2/map"],
            ] as const) {
              yield* firecrawlFetch(
                desk.env,
                identity,
                name,
                firecrawlRequest(path),
                async () =>
                  await Promise.resolve(
                    firecrawlAnswers.shift() ?? new Response()
                  )
              );
            }

            yield* TestClock.adjust("150 seconds");
            yield* browserClose(desk.env, null, undefined, {
              ...closing,
              label: "browser-run/*/default",
            });
            yield* browserClose(desk.env, sessionId, undefined, {
              ...closing,
              label: "browser-use/*/default",
            });
          }).pipe(Effect.provideService(HttpClient.HttpClient, api.client))
        );

        expect(spans).toEqual([
          {
            attributes: {
              ...who("apify-proxy", "apify-proxy/anna/default"),
              "scwrap.usage.bytes": "page=2".length + "relayed body".length,
              "scwrap.usage.requests": 1,
            },
            name: "Credentials.proxyFetch",
          },
          {
            attributes: {
              ...who("workers-ai", "workers-ai/*/default"),
              "scwrap.usage.calls": 1,
              "scwrap.usage.input_tokens": 120,
              "scwrap.usage.output_tokens": 7,
            },
            name: "Credentials.aiFetch",
          },
          {
            attributes: {
              ...who("firecrawl", "firecrawl/*/default"),
              "scwrap.usage.calls": 1,
              "scwrap.usage.credits": 5,
              "scwrap.usage.credits_estimated": false,
            },
            name: "Credentials.firecrawlFetch",
          },
          {
            attributes: {
              ...who("firecrawl", "firecrawl/*/default"),
              "scwrap.usage.calls": 1,
              "scwrap.usage.credits": 1,
              "scwrap.usage.credits_estimated": true,
            },
            name: "Credentials.firecrawlFetch",
          },
          {
            attributes: {
              ...who("firecrawl", "firecrawl/*/default"),
              "scwrap.usage.calls": 1,
              "scwrap.usage.credits": 0,
              "scwrap.usage.credits_estimated": true,
            },
            name: "Credentials.firecrawlFetch",
          },
          {
            attributes: {
              ...who("firecrawl", "firecrawl/anna/self"),
              "scwrap.usage.calls": 1,
            },
            name: "Credentials.firecrawlFetch",
          },
          {
            attributes: {
              ...who("browser-run", "browser-run/*/default"),
              "scwrap.usage.minutes": 2.5,
            },
            name: "Credentials.browserClose",
          },
          {
            attributes: {
              ...who("browser-use", "browser-use/*/default"),
              "scwrap.usage.bytes": 1_500_000,
              "scwrap.usage.minutes": 4.5,
            },
            name: "Credentials.browserClose",
          },
        ]);
      })
  );
});

describe("Scraper settings", () => {
  it.effect(
    "hand a Release only its own Scraper's entry, and while SCRAPER_SETTINGS is unset the instance's RELEASE_ENV without any credential the front desk holds",
    () =>
      Effect.gen(function* settings() {
        const table = JSON.stringify({
          catalog: { SITE_KEY: "catalog-key" },
          other: { SITE_KEY: "other-key" },
        });

        expect(
          yield* scraperSettings({ SCRAPER_SETTINGS: table }, "catalog")
        ).toEqual({ SITE_KEY: "catalog-key" });
        expect(
          yield* scraperSettings({ SCRAPER_SETTINGS: table }, "unlisted")
        ).toEqual({});
        expect(
          yield* scraperSettings({ SCRAPER_SETTINGS: table }, "scwrap/catalog")
        ).toEqual({});
        expect(
          yield* scraperSettings({ SCRAPER_SETTINGS: table }, "constructor")
        ).toEqual({});
        expect(
          yield* scraperSettings(
            {
              RELEASE_ENV: JSON.stringify({
                ACTOR_RUN_ID: "instance",
                APIFY_PROXY_HOSTNAME: "proxy.apify.com",
                APIFY_PROXY_PASSWORD: "proxy-secret",
                APIFY_PROXY_PORT: "8000",
                BROWSER_USE_API_KEY: "browser-secret",
                CLOUDFLARE_ACCOUNT_ID: "acct-1",
                CLOUDFLARE_AI_TOKEN: "ai-secret",
                SCWRAP_CAPTCHA_GATEWAY_ID: "captcha",
                SCWRAP_PROXY_GROUPS: "RESIDENTIAL",
              }),
            },
            "catalog"
          )
        ).toEqual({
          ACTOR_RUN_ID: "instance",
          CLOUDFLARE_ACCOUNT_ID: "acct-1",
          SCWRAP_CAPTCHA_GATEWAY_ID: "captcha",
        });
      })
  );
});
