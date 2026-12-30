// @effect-diagnostics asyncFunction:off -- The fake fetch stands in for the Worker's Promise-based fetch.
import { describe, expect, it } from "@effect/vitest";
import { Effect, Predicate, Redacted, flow } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { vi } from "vitest";

import { connectBrowser } from "../src/browser-bridge.js";
import { openOxylabsBrowser } from "../src/oxylabs-browser.js";
import { openSurfsky, stopSurfsky } from "../src/surfsky-browser.js";

const key = Redacted.make("fixture-token");

const origin = "https://region.surfsky.io";

const id = "a8fb62f90611456aa75422b01c385a62";

const endpoint = `wss://region.surfsky.io/proxy/${id}`;

const fixture = (start: Response, stop: Response) => {
  const calls: string[] = [];
  const bodies: unknown[] = [];

  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      expect(request.headers["x-cloud-api-token"]).toBe("fixture-token");
      calls.push(`${request.method} ${request.url}`);

      if (Predicate.isTagged(request.body, "Uint8Array")) {
        bodies.push(JSON.parse(new TextDecoder().decode(request.body.body)));
      }

      return HttpClientResponse.fromWeb(
        request,
        request.url.endsWith("/stop") ? stop : start
      );
    })
  );

  return { bodies, calls, client };
};

describe("Surfsky one-time browsers", () => {
  it.effect(
    "selects a residential exit independently of the API region and reads the final receipt",
    () =>
      Effect.gen(function* receipt() {
        for (const country of ["DE", "US", undefined]) {
          const api = fixture(
            Response.json({ internal_uuid: id, ws_url: endpoint }),
            Response.json({
              cost: {
                billed_seconds: 90,
                status: "ended",
                total_cost: "0.0321",
                traffic_bytes: 4123,
              },
              success: true,
            })
          );

          const session = yield* openSurfsky(key, country, origin).pipe(
            Effect.provideService(HttpClient.HttpClient, api.client)
          );

          expect(Redacted.value(session.cdpUrl)).toBe(endpoint);
          expect(JSON.stringify(session.cdpUrl)).not.toContain(id);

          const usage = yield* stopSurfsky(key, session.id, origin).pipe(
            Effect.provideService(HttpClient.HttpClient, api.client)
          );

          expect(api.calls).toEqual([
            `POST ${origin}/profiles/one_time`,
            `POST ${origin}/profiles/${id}/stop`,
          ]);
          expect(api.bodies).toEqual([
            country === undefined
              ? {}
              : {
                  proxy: {
                    country: country === "DE" ? "de" : "us",
                    type: "residential",
                  },
                },
          ]);
          expect(usage).toEqual({
            bytes: 4123,
            millis: 90_000,
            totalCost: 0.0321,
          });
        }
      })
  );

  it.effect(
    "stops a profile with a missing or mismatched endpoint before returning an error",
    () =>
      Effect.gen(function* malformedEndpoint() {
        for (const url of [
          undefined,
          endpoint.replace("wss:", "ws:"),
          "wss://other.test/private",
        ]) {
          const api = fixture(
            Response.json({ internal_uuid: id, ws_url: url }),
            Response.json({ success: true })
          );

          const failure = yield* openSurfsky(key, undefined, origin).pipe(
            Effect.provideService(HttpClient.HttpClient, api.client),
            Effect.flip
          );

          expect(failure.operation).toBe("endpoint");
          expect(api.calls.at(-1)).toBe(`POST ${origin}/profiles/${id}/stop`);
          expect(JSON.stringify(failure)).not.toContain(id);
        }
      })
  );

  it.effect(
    "never retries creation, treats a rejected stop as a failure and omits provisional usage",
    () =>
      Effect.gen(function* rejected() {
        const api = fixture(
          new Response("private", { status: 429 }),
          Response.json({ success: false })
        );

        const provide = Effect.provideService(
          HttpClient.HttpClient,
          api.client
        );

        expect(
          (yield* openSurfsky(key, undefined, origin).pipe(
            provide,
            Effect.flip
          )).operation
        ).toBe("start");
        expect(
          (yield* stopSurfsky(key, id, origin).pipe(provide, Effect.flip))
            .operation
        ).toBe("stop");
        expect(api.calls).toHaveLength(2);

        const running = fixture(
          new Response(),
          Response.json({
            cost: {
              billed_seconds: 30,
              status: "running",
              total_cost: "0.01",
              traffic_bytes: 123,
            },
            success: true,
          })
        );

        expect(
          yield* stopSurfsky(key, id, origin).pipe(
            Effect.provideService(HttpClient.HttpClient, running.client)
          )
        ).toStrictEqual({
          bytes: undefined,
          millis: undefined,
          totalCost: undefined,
        });
      })
  );

  it.effect(
    "opens and stops through a Worker's fetch and never follows a redirect",
    () =>
      Effect.gen(function* workerFetch() {
        const send = vi.fn<typeof fetch>(async (_input, init) => {
          if (init?.redirect === "error") {
            throw new TypeError("Invalid redirect value");
          }

          return await Promise.resolve(
            Response.json({
              internal_uuid: id,
              success: true,
              ws_url: endpoint,
            })
          );
        });

        const provide = flow(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.Fetch, send)
        );

        const session = yield* openSurfsky(key, undefined, origin).pipe(
          provide
        );

        yield* stopSurfsky(key, session.id, origin).pipe(provide);
        send.mockResolvedValueOnce(
          Response.redirect("https://other.test/", 307)
        );

        const redirected = yield* openSurfsky(key, undefined, origin).pipe(
          provide,
          Effect.flip
        );

        expect(redirected.operation).toBe("start");
        expect(send.mock.calls.map(([, init]) => init?.redirect)).toEqual([
          "manual",
          "manual",
          "manual",
        ]);
      })
  );
});

it.effect(
  "upgrades secure Browser Use endpoints without changing the CDP path or query",
  () =>
    Effect.gen(function* secureEndpoints() {
      const send = vi.fn<typeof fetch>();
      vi.stubGlobal("fetch", send);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => vi.unstubAllGlobals())
      );

      for (const scheme of ["https", "wss"]) {
        send.mockResolvedValueOnce(new Response(null, { status: 403 }));

        const response = yield* Effect.promise(
          connectBrowser.bind(
            undefined,
            `${scheme}://browser.test/cdp?session=a%2Fb`,
            undefined
          )
        );

        expect(response.status).toBe(403);
        const [url, init] = send.mock.lastCall ?? [];
        expect(url).toBe("https://browser.test/cdp?session=a%2Fb");
        expect(new Headers(init?.headers).get("upgrade")).toBe("websocket");
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        expect(init?.redirect).toBe("manual");
      }

      for (const scheme of ["http", "ws"]) {
        const response = yield* Effect.promise(
          connectBrowser.bind(
            undefined,
            `${scheme}://browser.test/cdp`,
            undefined
          )
        );

        expect(response.status).toBe(502);
      }

      expect(send).toHaveBeenCalledTimes(2);
    }).pipe(Effect.scoped)
);

it.effect(
  "keeps Oxylabs credentials behind the Worker upgrade and strips failed handshakes",
  () =>
    Effect.gen(function* handshake() {
      const send = vi.fn<typeof fetch>();
      vi.stubGlobal("fetch", send);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => vi.unstubAllGlobals())
      );

      for (const country of ["US", "DE", undefined]) {
        const session = openOxylabsBrowser(
          Redacted.make("user_ab12"),
          Redacted.make("p:@ss"),
          country
        );

        send.mockResolvedValueOnce(
          new Response("private", {
            headers: { "set-cookie": "private" },
            status: 403,
          })
        );

        const response = yield* Effect.promise(
          connectBrowser.bind(undefined, session.cdpUrl, session.authorization)
        );

        const [url, init] = send.mock.lastCall ?? [];
        expect(url).toBe(
          `https://hb.oxylabs.io/${country === undefined ? "" : `?cc=${country}`}`
        );
        expect(init?.redirect).toBe("manual");
        const headers = new Headers(init?.headers);
        expect(headers.get("upgrade")).toBe("websocket");
        expect(headers.get("authorization")).toBe(
          `Basic ${btoa("user_ab12:p:@ss")}`
        );
        expect(response.status).toBe(403);
        expect(response.headers.has("set-cookie")).toBe(false);
        expect(
          yield* Effect.promise(response.text.bind(response))
        ).not.toContain("private");
      }

      send.mockRejectedValueOnce(new Error(endpoint));

      const failure = yield* Effect.promise(
        connectBrowser.bind(undefined, endpoint, undefined)
      );

      expect(failure.status).toBe(502);
      expect(yield* Effect.promise(failure.text.bind(failure))).not.toContain(
        id
      );

      const insecure = yield* Effect.promise(
        connectBrowser.bind(undefined, "ws://browser.test/", undefined)
      );

      expect(insecure.status).toBe(502);
      expect(send).toHaveBeenCalledTimes(4);
    }).pipe(Effect.scoped)
);
