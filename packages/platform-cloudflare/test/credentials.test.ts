// @effect-diagnostics asyncFunction:off -- The fake relay stands in for the proxy Container's Promise-based fetch.
import { describe, expect, it } from "@effect/vitest";
import { digest } from "@scwrap/deploy/protocol";
import type { ConnectionProvider } from "@scwrap/domain";
import { Cause, Effect, Latch, Predicate, Tracer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";

import { connectionBinding } from "../src/connection-binding.js";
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
import { managedFetch } from "../src/managed-fetch.js";
import { relayHeader } from "../src/relay-protocol.js";

type Provider = ConnectionProvider;

interface Stored {
  readonly provider: Provider;
  readonly owner: string;
  readonly name?: string;
  readonly secret?: Readonly<Record<string, string>>;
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
    } of connections) {
      const binding = yield* connectionBinding(provider, name);

      bound.set(
        binding,
        JSON.stringify({
          name,
          owner,
          provider,
          secret,
          shared: true,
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
  deployedBy: "anna",
  runId: "run-7.Ab",
  scraperId: "cbf-bid-publications",
  tokenName: "ci",
};

const apify = (key: string): Stored => ({
  owner: "anna",
  provider: "apify-proxy",
  secret: { groups: "RESIDENTIAL", key },
});

const missing = (provider: Provider, name: string) =>
  `Scraper cbf-bid-publications asks for the ${provider} connection "${name}", which the instance does not have; scwrap connect ${provider} adds it.`;

const outgoing = () =>
  new Request("https://bid.test/publications", {
    body: "page=2",
    headers: { accept: "text/html" },
    method: "POST",
  });

describe("front desk connection resolution", () => {
  it.effect(
    "resolves a connection by provider and name whoever stored it, under the binding shared connections used before",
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

        expect([
          yield* key([apify("own")]),
          yield* key([{ ...apify("bob's"), owner: "bob" }]),
          yield* key([apify("default"), { ...apify("eu"), name: "eu" }], "eu"),
          yield* key([apify("default")], "eu"),
        ]).toEqual(["own", "bob's", "eu", missing("apify-proxy", "eu")]);

        const formerlyShared = yield* digest("apify-proxy/*/default").pipe(
          Effect.orDie
        );

        expect(yield* connectionBinding("apify-proxy", "default")).toBe(
          `CONNECTION_${formerlyShared.slice(0, 52).toUpperCase()}`
        );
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
          connectionBinding("apify-proxy", "default"),
          connectionBinding("firecrawl", "default"),
          connectionBinding("browser-use", "default"),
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
        const desk = yield* frontDesk([{ ...apify("eu-key"), name: "eu" }]);

        const failure = yield* Effect.flip(
          proxyFetch(desk.env, identity, "default", outgoing(), {})
        );

        expect(failure.message).toBe(missing("apify-proxy", "default"));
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

const browserUse = (key: string): Stored => ({
  owner: "anna",
  provider: "browser-use",
  secret: { key },
});

describe("front desk browser capability", () => {
  it.effect(
    "opens a Browser Use session with its connection's key and the page's country, records it with its Run owner until it expires, and stops it with the same connection",
    () =>
      Effect.gen(function* opened() {
        const api = browserUseApi();

        const desk = yield* frontDesk([browserUse("own-key")]);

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

        const binding = yield* connectionBinding("browser-use", "default");

        expect(session).toEqual({
          cdpUrl: "wss://browser.test/cdp",
          connection: binding,
          id: sessionId,
          label: "browser-use/default",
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
          { ...browserUse("eu-key"), name: "eu" },
        ]);

        const failure = yield* Effect.flip(
          browserOpen(desk.env, identity, "browser-use", "default", {}, () =>
            Effect.die("Unexpected session record")
          ).pipe(Effect.provideService(HttpClient.HttpClient, api.client))
        );

        expect(failure.message).toBe(missing("browser-use", "default"));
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
          const desk = yield* frontDesk([browserUse("shared-key")]);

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

        expect(unconnected.message).toBe(missing("workers-ai", "default"));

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
          missing("firecrawl", "eu"),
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
  it.effect(
    "records Surfsky before handing off the browser and stops it on owner refusal or cleanup",
    () =>
      Effect.gen(function* ownership() {
        const desk = yield* frontDesk([
          {
            owner: "anna",
            provider: "surfsky",
            secret: { key: "token", url: "https://de.surfsky.io/" },
          },
        ]);

        const id = "a8fb62f90611456aa75422b01c385a62";
        const events: string[] = [];

        const client = HttpClient.make((request) =>
          Effect.sync(() => {
            events.push(request.url);

            return HttpClientResponse.fromWeb(
              request,
              request.url.endsWith("/stop")
                ? Response.json({
                    cost: {
                      billed_seconds: 90,
                      status: "ended",
                      total_cost: "0.13",
                      traffic_bytes: 234,
                    },
                    success: true,
                  })
                : Response.json({
                    internal_uuid: id,
                    ws_url: `wss://de.surfsky.io/proxy/${id}`,
                  })
            );
          })
        );

        const open = (accept: boolean) =>
          browserOpen(
            desk.env,
            identity,
            "surfsky",
            "default",
            { country: "US" },
            (record) =>
              Effect.sync(() => {
                events.push(record.id);

                return accept;
              })
          ).pipe(Effect.provideService(HttpClient.HttpClient, client));

        yield* Effect.flip(open(false));
        const opened = yield* open(true);

        const spans = yield* spanAttributes(
          browserClose(desk.env, opened.id, opened.connection, {
            identity,
            label: opened.label,
            openedAt: 0,
            provider: "surfsky",
          }).pipe(Effect.provideService(HttpClient.HttpClient, client))
        );

        const lifecycle = [
          "https://de.surfsky.io/profiles/one_time",
          `surfsky:${id}`,
          `https://de.surfsky.io/profiles/${id}/stop`,
        ];

        expect(events).toEqual([...lifecycle, ...lifecycle]);
        expect(spans[0]?.attributes).toEqual({
          ...who("surfsky", "surfsky/default"),
          "scwrap.usage.bytes": 234,
          "scwrap.usage.estimated_cost": 0.13,
          "scwrap.usage.minutes": 1.5,
        });
      })
  );

  it.effect(
    "distinguishes a denied Residential tunnel from an origin response and counts both attempts",
    () =>
      Effect.gen(function* residential() {
        const desk = yield* frontDesk([
          {
            owner: "anna",
            provider: "oxylabs-residential",
            secret: { key: "password", username: "demo" },
          },
        ]);

        const spans = yield* spanAttributes(
          Effect.gen(function* calls() {
            const answer = yield* proxyFetch(
              desk.env,
              identity,
              "default",
              outgoing(),
              { country: "DE" },
              undefined,
              "oxylabs-residential"
            );

            expect(answer.status).toBe(404);
            yield* Effect.promise(async () => await answer.text());
            expect(desk.relayed[0]?.headers.get(relayHeader.provider)).toBe(
              "oxylabs-residential"
            );

            const denied = {
              ...desk.env,
              relay: async () =>
                await Promise.resolve(
                  new Response(null, {
                    headers: {
                      [relayHeader.error]: "denied",
                      [relayHeader.proxyReason]: "denied",
                      [relayHeader.proxyStatus]: "407",
                    },
                  })
                ),
            };

            yield* Effect.flip(
              proxyFetch(
                denied,
                identity,
                "default",
                outgoing(),
                {},
                undefined,
                "oxylabs-residential"
              )
            );
          })
        );

        expect(spans).toMatchObject([
          {
            attributes: {
              ...who("oxylabs-residential", "oxylabs-residential/default"),
              "scwrap.usage.bytes": 18,
              "scwrap.usage.requests": 1,
            },
          },
          {
            attributes: {
              "scwrap.provider.reason": "denied",
              "scwrap.provider.status": 407,
              "scwrap.usage.requests": 1,
            },
          },
        ]);
      })
  );

  it.effect(
    "charges a billed 404 once, strips private headers and rejects unsupported API destinations before dispatch",
    () =>
      Effect.gen(function* billed() {
        const desk = yield* frontDesk([
          {
            name: "pages",
            owner: "anna",
            provider: "scraperapi",
            secret: { key: "private" },
          },
        ]);

        const calls: Request[] = [];

        const call = (url: string) =>
          managedFetch(
            desk.env,
            identity,
            "scraperapi",
            "pages",
            new Request(url, {
              headers: { cookie: "ignored", "x-sapi-instruction_set": "[]" },
            }),
            async (request) => {
              calls.push(request);

              return await Promise.resolve(
                new Response("not found", {
                  headers: { location: "private", "sa-credit-cost": "10" },
                  status: 404,
                })
              );
            }
          );

        for (const url of [
          "https://example.org/",
          "http://api.scraperapi.com/",
          "https://api.scraperapi.com/jobs",
          "https://api.scraperapi.com/?keep_headers=true",
        ]) {
          yield* Effect.flip(call(url));
        }

        const spans = yield* spanAttributes(
          call(
            "https://api.scraperapi.com/?render=true&url=https://example.org"
          ).pipe(
            Effect.map((response) => {
              expect(response.status).toBe(404);
              expect(response.headers.has("location")).toBe(false);

              return response.status;
            })
          )
        );

        expect(calls).toHaveLength(1);
        expect(calls[0]?.redirect).toBe("manual");
        expect(Object.fromEntries(calls[0]?.headers ?? [])).toEqual({
          "x-sapi-api_key": "private",
          "x-sapi-instruction_set": "[]",
        });
        expect(spans).toEqual([
          {
            attributes: {
              ...who("scraperapi", "scraperapi/pages"),
              "scwrap.provider.status": 404,
              "scwrap.usage.calls": 1,
              "scwrap.usage.credits": 10,
            },
            name: "Credentials.managedFetch",
          },
        ]);
      })
  );

  it.effect("limits Classic Basic auth to the realtime endpoint", () =>
    Effect.gen(function* classic() {
      const desk = yield* frontDesk([
        {
          owner: "anna",
          provider: "oxylabs-scraper",
          secret: { key: "fixture", username: "reader" },
        },
      ]);

      const calls: Request[] = [];

      const run = (url: string) =>
        managedFetch(
          desk.env,
          identity,
          "oxylabs-scraper",
          "default",
          new Request(url, { method: "POST" }),
          async (request) => {
            calls.push(request);

            return await Promise.resolve(
              Response.json({ results: [{ job_id: "1234", status_code: 403 }] })
            );
          }
        );

      yield* run("https://webapi.oxylabs.io/v1/scrape").pipe(Effect.flip);

      const spans = yield* spanAttributes(
        run("https://realtime.oxylabs.io/v1/queries")
      );

      expect(calls).toHaveLength(1);
      expect(calls[0]?.redirect).toBe("manual");
      expect(calls[0]?.headers.get("authorization")).toBe(
        `Basic ${btoa("reader:fixture")}`
      );
      expect(spans[0]?.attributes).toMatchObject({
        "scwrap.provider.request_id": "1234",
        "scwrap.provider.status": 200,
        "scwrap.target.status": 403,
        "scwrap.usage.calls": 1,
        "scwrap.usage.results": 1,
      });
    })
  );

  it.effect(
    "reports Surfsky target status separately from API status and counts Oxylabs results",
    () =>
      Effect.gen(function* routed() {
        const desk = yield* frontDesk([
          {
            owner: "anna",
            provider: "surfsky",
            secret: { key: "sky", url: "https://de.surfsky.io" },
          },
          { owner: "anna", provider: "oxylabs-web", secret: { key: "web" } },
        ]);

        const calls: Request[] = [];

        const providers = ["surfsky", "oxylabs-web"] as const;

        const spans = yield* spanAttributes(
          Effect.all(
            providers.map((provider) =>
              managedFetch(
                desk.env,
                identity,
                provider,
                "default",
                new Request(
                  provider === "surfsky"
                    ? "https://surfsky.connection/scrape"
                    : "https://webapi.oxylabs.io/v1/scrape",
                  { body: "{}", method: "POST" }
                ),
                async (request) => {
                  calls.push(request);

                  return await Promise.resolve(
                    Response.json(
                      provider === "surfsky"
                        ? { data: { status: 403, traffic_bytes: 123 } }
                        : {
                            metadata: { request_id: "1234" },
                            results: [{}],
                            status: 200,
                          }
                    )
                  );
                }
              )
            )
          )
        );

        expect(calls[0]?.url).toBe("https://de.surfsky.io/scrape");
        expect(calls[0]?.headers.get("x-cloud-api-token")).toBe("sky");
        expect(calls[1]?.headers.get("authorization")).toBe("Bearer web");
        expect(spans[0]?.attributes).toMatchObject({
          "scwrap.provider.status": 200,
          "scwrap.target.status": 403,
          "scwrap.usage.bytes": 123,
        });
        expect(spans[1]?.attributes).toMatchObject({
          "scwrap.provider.request_id": "1234",
          "scwrap.provider.status": 200,
          "scwrap.usage.results": 1,
        });
      })
  );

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
          browserUse("shared-key"),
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
              label: "browser-run/default",
              provider: "browser-run",
            });
            yield* browserClose(desk.env, sessionId, undefined, {
              ...closing,
              label: "browser-use/default",
              provider: "browser-use",
            });
          }).pipe(Effect.provideService(HttpClient.HttpClient, api.client))
        );

        expect(spans).toEqual([
          {
            attributes: {
              ...who("apify-proxy", "apify-proxy/default"),
              "scwrap.usage.bytes": "page=2".length + "relayed body".length,
              "scwrap.usage.requests": 1,
            },
            name: "Credentials.proxyFetch",
          },
          {
            attributes: {
              ...who("workers-ai", "workers-ai/default"),
              "scwrap.usage.calls": 1,
              "scwrap.usage.input_tokens": 120,
              "scwrap.usage.output_tokens": 7,
            },
            name: "Credentials.aiFetch",
          },
          {
            attributes: {
              ...who("firecrawl", "firecrawl/default"),
              "scwrap.usage.calls": 1,
              "scwrap.usage.credits": 5,
              "scwrap.usage.credits_estimated": false,
            },
            name: "Credentials.firecrawlFetch",
          },
          {
            attributes: {
              ...who("firecrawl", "firecrawl/default"),
              "scwrap.usage.calls": 1,
              "scwrap.usage.credits": 1,
              "scwrap.usage.credits_estimated": true,
            },
            name: "Credentials.firecrawlFetch",
          },
          {
            attributes: {
              ...who("firecrawl", "firecrawl/default"),
              "scwrap.usage.calls": 1,
              "scwrap.usage.credits": 0,
              "scwrap.usage.credits_estimated": true,
            },
            name: "Credentials.firecrawlFetch",
          },
          {
            attributes: {
              ...who("firecrawl", "firecrawl/self"),
              "scwrap.usage.calls": 1,
            },
            name: "Credentials.firecrawlFetch",
          },
          {
            attributes: {
              ...who("browser-run", "browser-run/default"),
              "scwrap.usage.minutes": 2.5,
            },
            name: "Credentials.browserClose",
          },
          {
            attributes: {
              ...who("browser-use", "browser-use/default"),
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
  it.effect("fills only missing captcha IDs on the exact target path", () =>
    Effect.gen(function* defaults() {
      const id = "scwrap/kitchen-sink";

      const settings = {
        CLOUDFLARE_ACCOUNT_ID: "account",
        SCWRAP_CAPTCHA_GATEWAY_ID: "gateway",
      };

      const binding = JSON.stringify({ id, settings });

      const env = {
        CAPTCHA_TARGET: binding,
        SCRAPER_SETTINGS: JSON.stringify({
          "kitchen-sink": { SITE_KEY: "private" },
        }),
      };

      expect(yield* scraperSettings(env, id)).toStrictEqual(settings);
      expect(yield* scraperSettings(env, "kitchen-sink")).toStrictEqual({
        SITE_KEY: "private",
      });
      expect(
        yield* scraperSettings(
          { ...env, CAPTCHA_TARGET: "invalid" },
          "kitchen-sink"
        )
      ).toStrictEqual({ SITE_KEY: "private" });

      for (const path of [
        "useful/kitchen-sink",
        "scwrap/kitchen-sink/child",
        "scwrap%2Fkitchen-sink",
        "scwrap/kitchen-sink-2",
      ]) {
        expect(yield* scraperSettings(env, path)).toStrictEqual({});
      }

      for (const own of [
        { CLOUDFLARE_ACCOUNT_ID: "" },
        { SCWRAP_CAPTCHA_GATEWAY_ID: "custom" },
        {
          CLOUDFLARE_ACCOUNT_ID: "old",
          SCWRAP_CAPTCHA_GATEWAY_ID: "old-gateway",
          SITE_KEY: "keep",
        },
      ]) {
        const table = { SCRAPER_SETTINGS: JSON.stringify({ [id]: own }) };
        expect(yield* scraperSettings(table, id)).toStrictEqual(own);
        expect(
          yield* scraperSettings({ ...table, CAPTCHA_TARGET: binding }, id)
        ).toStrictEqual({ ...settings, ...own });
      }
    })
  );

  it.effect(
    "hand a Release only its own Scraper's entry, and while SCRAPER_SETTINGS is unset the instance's RELEASE_ENV without any credential the front desk holds",
    () =>
      Effect.gen(function* settings() {
        const table = JSON.stringify({
          catalog: { SITE_KEY: "catalog-key" },
          other: { SITE_KEY: "other-key" },
          "scwrap/renamed": { SITE_KEY: "renamed-key" },
        });

        expect(
          yield* scraperSettings({ SCRAPER_SETTINGS: table }, "catalog")
        ).toEqual({ SITE_KEY: "catalog-key" });
        expect(
          yield* scraperSettings({ SCRAPER_SETTINGS: table }, "renamed")
        ).toEqual({});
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
