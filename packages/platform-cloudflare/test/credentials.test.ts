// @effect-diagnostics asyncFunction:off -- The fake relay stands in for the proxy Container's Promise-based fetch.
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { proxyFetch } from "../src/credentials.js";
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

const identity = { runId: "run-7.Ab", scraperId: "cbf-bid-publications" };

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
