// @effect-diagnostics asyncFunction:off -- The fake relay stands in for the proxy Container's Promise-based fetch.
import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Predicate, Tracer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";

import {
  aiFetch,
  browserClose,
  browserOpen,
  firecrawlFetch,
  proxyFetch,
  scraperSettings,
} from "../src/credentials.js";
import { relayHeader } from "../src/relay-protocol.js";

const releaseEnv = JSON.stringify({
  ACTOR_RUN_ID: "instance",
  APIFY_PROXY_PASSWORD: "p@ss:word",
  SCWRAP_PROXY_GROUPS: "RESIDENTIAL",
});

const frontDesk = (grants: Record<string, readonly string[]>) => {
  const relayed: Request[] = [];

  return {
    env: {
      GRANTS: JSON.stringify(grants),
      RELEASE_ENV: releaseEnv,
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
    },
    relayed,
  };
};

const identity = {
  deployedBy: "anna",
  runId: "run-7.Ab",
  scraperId: "cbf-bid-publications",
  tokenName: "ci",
};

const outgoing = () =>
  new Request("https://bid.test/publications", {
    body: "page=2",
    headers: { accept: "text/html" },
    method: "POST",
  });

describe("front desk proxy capability", () => {
  it.effect(
    "relays a granted Scraper's request with its Run's proxy session and route, and returns the site's answer",
    () =>
      Effect.gen(function* granted() {
        const desk = frontDesk({ "cbf-bid-publications": ["proxy:apify"] });

        const response = yield* proxyFetch(desk.env, identity, outgoing(), {
          country: "BR",
        });

        expect(response.status).toBe(404);
        expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
        expect(yield* Effect.promise(async () => await response.text())).toBe(
          "relayed body"
        );

        const [relayed] = desk.relayed;
        const proxy = new URL(relayed?.headers.get(relayHeader.proxy) ?? "");

        expect({
          accept: relayed?.headers.get(`${relayHeader.forwarded}accept`),
          body: yield* Effect.promise(async () => await relayed?.text()),
          contentType: relayed?.headers.get(
            `${relayHeader.forwarded}content-type`
          ),
          method: relayed?.headers.get(relayHeader.method),
          password: decodeURIComponent(proxy.password),
          server: `${proxy.hostname}:${proxy.port}`,
          url: relayed?.headers.get(relayHeader.url),
          username: decodeURIComponent(proxy.username),
        }).toEqual({
          accept: "text/html",
          body: "page=2",
          contentType: "text/plain;charset=UTF-8",
          method: "POST",
          password: "p@ss:word",
          server: "proxy.apify.com:8000",
          url: "https://bid.test/publications",
          username: "groups-RESIDENTIAL,session-run7Ab,country-BR",
        });
      })
  );

  it.effect(
    "refuses a Scraper without the grant, even one granted to another Scraper, before relaying anything",
    () =>
      Effect.gen(function* refused() {
        for (const grants of [
          {},
          { "fff-schedule": ["proxy:apify"] },
          { "cbf-bid-publications": [] },
        ]) {
          const desk = frontDesk(grants);

          const failure = yield* Effect.flip(
            proxyFetch(desk.env, identity, outgoing(), {})
          );

          expect(failure.message).toBe(
            "Scraper cbf-bid-publications holds no grant for proxy:apify"
          );
          expect(desk.relayed).toEqual([]);
        }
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

const browserDesk = (grants: Record<string, readonly string[]>) => ({
  ...frontDesk(grants).env,
  BROWSER_USE_API_KEY: "browser-use-key",
});

describe("front desk browser capability", () => {
  it.effect(
    "opens a granted Scraper's Browser Use session with the instance's key and the page's country, records it with its Run owner until it expires, and stops it on close",
    () =>
      Effect.gen(function* granted() {
        const api = browserUseApi();
        const env = browserDesk({ "fff-schedule": ["browser:browser-use"] });
        const recorded: unknown[] = [];

        yield* TestClock.setTime(1000);

        const opened = yield* browserOpen(
          env,
          { ...identity, runId: "run-1", scraperId: "fff-schedule" },
          "browser-use",
          { country: "GB", timeoutMinutes: 3 },
          (session) =>
            Effect.sync(() => recorded.push(session)).pipe(Effect.as(true))
        ).pipe(Effect.provideService(HttpClient.HttpClient, api.client));

        expect(recorded).toEqual([
          { expiresAt: 1000 + 4 * 60_000, id: sessionId },
        ]);

        yield* browserClose(env, opened.id).pipe(
          Effect.provideService(HttpClient.HttpClient, api.client)
        );

        expect(opened).toEqual({
          cdpUrl: "wss://browser.test/cdp",
          id: sessionId,
        });
        expect(api.calls.map(({ key, method }) => [method, key])).toEqual([
          ["POST", "browser-use-key"],
          ["PATCH", "browser-use-key"],
          ["GET", "browser-use-key"],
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
    "refuses each browser provider to a Scraper granted only another capability or provider, before calling Browser Use",
    () =>
      Effect.gen(function* refused() {
        const api = browserUseApi();

        for (const [provider, grants] of [
          ["browser-use", { "fff-schedule": ["browser:browser-run"] }],
          ["browser-run", { "fff-schedule": ["browser:browser-use"] }],
          ["browser-use", { "fff-schedule": ["proxy:apify"] }],
          ["browser-use", { flashscore: ["browser:browser-use"] }],
        ] as const) {
          const failure = yield* Effect.flip(
            browserOpen(
              browserDesk(grants),
              { ...identity, runId: "run-1", scraperId: "fff-schedule" },
              provider,
              {},
              () => Effect.die("Unexpected session record")
            ).pipe(Effect.provideService(HttpClient.HttpClient, api.client))
          );

          expect(failure.message).toBe(
            `Scraper fff-schedule holds no grant for browser:${provider}`
          );
        }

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

          const failure = yield* Effect.flip(
            browserOpen(
              browserDesk({ "fff-schedule": ["browser:browser-use"] }),
              { ...identity, runId: "run-1", scraperId: "fff-schedule" },
              "browser-use",
              {},
              record
            ).pipe(Effect.provideService(HttpClient.HttpClient, api.client))
          );

          expect(failure.message).toMatch(
            /^The Run's owner did not record the Browser Use session, so it was stopped/u
          );
          expect(api.calls.map(({ method }) => method)).toEqual([
            "POST",
            "PATCH",
            "GET",
          ]);
        }
      })
  );
});

const aiDesk = (grants: Record<string, readonly string[]>) => ({
  ...frontDesk(grants).env,
  RELEASE_ENV: JSON.stringify({
    CLOUDFLARE_ACCOUNT_ID: "acct-1",
    CLOUDFLARE_AI_TOKEN: "ai-token",
  }),
});

const workersAi =
  "https://api.cloudflare.com/client/v4/accounts/acct-1/ai/run/@cf/cloudflare/clef";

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
    "sends a granted Scraper's Workers AI request with the instance's token in place of the Release's",
    () =>
      Effect.gen(function* granted() {
        const sent: Request[] = [];

        const response = yield* aiFetch(
          aiDesk({ "cbf-bid-publications": ["ai:workers-ai"] }),
          identity,
          aiRequest(workersAi),
          async (request) => {
            sent.push(request);

            return await Promise.resolve(Response.json({ success: true }));
          }
        );

        expect(response.status).toBe(200);
        const [forwarded] = sent;

        expect([
          {
            authorization: forwarded?.headers.get("authorization"),
            body: yield* Effect.promise(async () => await forwarded?.text()),
            gateway: forwarded?.headers.get("cf-aig-gateway-id"),
            url: forwarded?.url,
          },
        ]).toEqual([
          {
            authorization: "Bearer ai-token",
            body: '{"questions":{}}',
            gateway: "captcha",
            url: workersAi,
          },
        ]);
      })
  );

  it.effect(
    "refuses a Scraper without the grant, and any URL outside the instance account's Workers AI API, before sending",
    () =>
      Effect.gen(function* refused() {
        const sent: Request[] = [];

        const send = async (request: Request) => {
          sent.push(request);

          return await Promise.resolve(new Response());
        };

        const ungranted = yield* Effect.flip(
          aiFetch(
            aiDesk({ "cbf-bid-publications": ["proxy:apify"] }),
            identity,
            aiRequest(workersAi),
            send
          )
        );

        expect(ungranted.message).toBe(
          "Scraper cbf-bid-publications holds no grant for ai:workers-ai"
        );

        for (const url of [
          "https://api.cloudflare.com/client/v4/accounts/acct-1/workers/scripts",
          "https://api.cloudflare.com/client/v4/accounts/acct-1/ai/../workers/scripts",
          "https://api.cloudflare.com/client/v4/accounts/acct-1/ai/%2e%2e/workers/scripts",
          "https://api.cloudflare.com/client/v4/accounts/other/ai/run/@cf/x",
          "https://api.cloudflare.com.evil.test/client/v4/accounts/acct-1/ai/run",
        ]) {
          const failure = yield* Effect.flip(
            aiFetch(
              aiDesk({ "cbf-bid-publications": ["ai:workers-ai"] }),
              identity,
              aiRequest(url),
              send
            )
          );

          expect(failure.message, url).toContain(
            "reaches only the instance account's Workers AI API"
          );
        }

        expect(sent).toEqual([]);
      })
  );
});

const firecrawlSettings = {
  FIRECRAWL_API_KEY: "fc-cloud-key",
  FIRECRAWL_SELF_HOSTED_TOKEN: "self-token",
  FIRECRAWL_SELF_HOSTED_URL: "https://firecrawl.example.test/api/",
};

const firecrawlDesk = (
  grants: Record<string, readonly string[]>,
  settings: Record<string, string> = firecrawlSettings
) => ({
  ...frontDesk(grants).env,
  RELEASE_ENV: JSON.stringify(settings),
});

const firecrawlRequest = (path: string) =>
  new Request(`https://firecrawl.front-desk${path}`, {
    body: '{"url":"https://scwrap.dev/"}',
    headers: {
      authorization: "Bearer chosen-by-the-release",
      "content-type": "application/json",
    },
    method: "POST",
  });

describe("front desk Firecrawl capability", () => {
  it.effect(
    "sends a granted Scraper's scrape and map to its provider's address with that provider's credential in place of the Release's",
    () =>
      Effect.gen(function* granted() {
        const sent: Request[] = [];

        const send = async (request: Request) => {
          sent.push(request);

          return await Promise.resolve(Response.json({ success: true }));
        };

        const desk = firecrawlDesk({
          "cbf-bid-publications": ["firecrawl:cloud", "firecrawl:self-hosted"],
        });

        yield* firecrawlFetch(
          desk,
          identity,
          "cloud",
          firecrawlRequest("/v2/scrape?leak=1"),
          send
        );
        yield* firecrawlFetch(
          desk,
          identity,
          "self-hosted",
          firecrawlRequest("/v2/map"),
          send
        );

        const forwarded = [];

        for (const request of sent) {
          forwarded.push({
            authorization: request.headers.get("authorization"),
            body: yield* Effect.promise(async () => await request.text()),
            method: request.method,
            url: request.url,
          });
        }

        expect(forwarded).toEqual([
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
    "refuses without the provider's own grant, outside POST /v2/scrape and /v2/map, and when the provider is not configured, before sending",
    () =>
      Effect.gen(function* refused() {
        const sent: Request[] = [];

        const send = async (request: Request) => {
          sent.push(request);

          return await Promise.resolve(new Response());
        };

        const refusal = (
          desk: ReturnType<typeof firecrawlDesk>,
          provider: "cloud" | "self-hosted",
          request: Request
        ) =>
          Effect.flip(
            firecrawlFetch(desk, identity, provider, request, send)
          ).pipe(Effect.map(({ message }) => message));

        const both = firecrawlDesk({
          "cbf-bid-publications": ["firecrawl:cloud", "firecrawl:self-hosted"],
        });

        expect([
          yield* refusal(
            firecrawlDesk({ "cbf-bid-publications": ["firecrawl:cloud"] }),
            "self-hosted",
            firecrawlRequest("/v2/scrape")
          ),
          yield* refusal(both, "cloud", firecrawlRequest("/v2/crawl")),
          yield* refusal(
            both,
            "cloud",
            new Request("https://firecrawl.front-desk/v2/scrape")
          ),
          yield* refusal(
            both,
            "self-hosted",
            firecrawlRequest("/v2/x/../../v1/scrape")
          ),
          yield* refusal(
            firecrawlDesk(
              { "cbf-bid-publications": ["firecrawl:self-hosted"] },
              { FIRECRAWL_SELF_HOSTED_URL: "file:///etc/passwd" }
            ),
            "self-hosted",
            firecrawlRequest("/v2/scrape")
          ),
          yield* refusal(
            firecrawlDesk(
              { "cbf-bid-publications": ["firecrawl:cloud"] },
              { FIRECRAWL_SELF_HOSTED_URL: "https://firecrawl.example.test" }
            ),
            "cloud",
            firecrawlRequest("/v2/scrape")
          ),
        ]).toEqual([
          "Scraper cbf-bid-publications holds no grant for firecrawl:self-hosted",
          "firecrawl:cloud reaches only POST /v2/scrape and POST /v2/map, not POST /v2/crawl",
          "firecrawl:cloud reaches only POST /v2/scrape and POST /v2/map, not GET /v2/scrape",
          "firecrawl:self-hosted reaches only POST /v2/scrape and POST /v2/map, not POST /v1/scrape",
          "firecrawl:self-hosted is not configured on the instance",
          "firecrawl:cloud is not configured on the instance",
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
        name.startsWith("Credentials.") && name !== "Credentials.grant"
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

const who = (capability: string) => ({
  "scwrap.capability": capability,
  "scwrap.connection": capability,
  "scwrap.deployed_by": "anna",
  "scwrap.result.id": "run-7.Ab",
  "scwrap.scraper": "cbf-bid-publications",
  "scwrap.token.name": "ci",
});

describe("front desk usage in spans", () => {
  it.effect(
    "records on each call's span who used which capability and the provider's usage, estimating Firecrawl Cloud credits only when the answer has none",
    () =>
      Effect.gen(function* usage() {
        const grants = {
          "cbf-bid-publications": [
            "proxy:apify",
            "ai:workers-ai",
            "firecrawl:cloud",
            "firecrawl:self-hosted",
            "browser:browser-run",
            "browser:browser-use",
          ],
        };

        const firecrawlAnswers = [
          Response.json({ data: { metadata: { creditsUsed: 5 } } }),
          Response.json({ links: [] }),
          Response.json({ error: "Insufficient credits" }, { status: 402 }),
          Response.json({ links: [] }),
        ];

        const api = browserUseApi();

        yield* TestClock.setTime(0);

        const spans = yield* spanAttributes(
          Effect.gen(function* calls() {
            const proxied = yield* proxyFetch(
              frontDesk(grants).env,
              identity,
              outgoing(),
              {}
            );

            yield* Effect.promise(async () => await proxied.text());
            yield* aiFetch(
              { ...aiDesk(grants), GRANTS: JSON.stringify(grants) },
              identity,
              aiRequest(workersAi),
              async () =>
                await Promise.resolve(
                  Response.json({
                    result: {
                      usage: { input_tokens: 120, output_tokens: 7 },
                    },
                  })
                )
            );

            for (const [provider, path] of [
              ["cloud", "/v2/scrape"],
              ["cloud", "/v2/map"],
              ["cloud", "/v2/scrape"],
              ["self-hosted", "/v2/map"],
            ] as const) {
              yield* firecrawlFetch(
                firecrawlDesk(grants),
                identity,
                provider,
                firecrawlRequest(path),
                async () =>
                  await Promise.resolve(
                    firecrawlAnswers.shift() ?? new Response()
                  )
              );
            }

            yield* TestClock.adjust("150 seconds");
            yield* browserClose(browserDesk(grants), null, {
              identity,
              openedAt: 0,
            });
            yield* browserClose(browserDesk(grants), sessionId, {
              identity,
              openedAt: 0,
            });
          }).pipe(Effect.provideService(HttpClient.HttpClient, api.client))
        );

        expect(spans).toEqual([
          {
            attributes: {
              ...who("proxy:apify"),
              "scwrap.usage.bytes": "page=2".length + "relayed body".length,
              "scwrap.usage.requests": 1,
            },
            name: "Credentials.proxyFetch",
          },
          {
            attributes: {
              ...who("ai:workers-ai"),
              "scwrap.usage.calls": 1,
              "scwrap.usage.input_tokens": 120,
              "scwrap.usage.output_tokens": 7,
            },
            name: "Credentials.aiFetch",
          },
          {
            attributes: {
              ...who("firecrawl:cloud"),
              "scwrap.usage.calls": 1,
              "scwrap.usage.credits": 5,
              "scwrap.usage.credits_estimated": false,
            },
            name: "Credentials.firecrawlFetch",
          },
          {
            attributes: {
              ...who("firecrawl:cloud"),
              "scwrap.usage.calls": 1,
              "scwrap.usage.credits": 1,
              "scwrap.usage.credits_estimated": true,
            },
            name: "Credentials.firecrawlFetch",
          },
          {
            attributes: {
              ...who("firecrawl:cloud"),
              "scwrap.usage.calls": 1,
              "scwrap.usage.credits": 0,
              "scwrap.usage.credits_estimated": true,
            },
            name: "Credentials.firecrawlFetch",
          },
          {
            attributes: {
              ...who("firecrawl:self-hosted"),
              "scwrap.usage.calls": 1,
            },
            name: "Credentials.firecrawlFetch",
          },
          {
            attributes: {
              ...who("browser:browser-run"),
              "scwrap.usage.minutes": 2.5,
            },
            name: "Credentials.browserClose",
          },
          {
            attributes: {
              ...who("browser:browser-use"),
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
