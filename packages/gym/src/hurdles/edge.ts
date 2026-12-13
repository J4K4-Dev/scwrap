import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";

import { hurdle } from "../hurdle.js";
import type { Request } from "../hurdle.js";
import { html, pagedTable, pages, productTable, route } from "../page.js";
import { products, productsIn } from "../product.js";

const coffee = productsIn("kaffee");

const singlePage =
  (title: string, rows = coffee) =>
  (request: Request) =>
    route(request, { "/": () => html(title, productTable(rows)) });

const refused = (status: number, body: string, headers = {}) =>
  HttpServerResponse.text(body, {
    contentType: "text/html; charset=utf-8",
    headers,
    status,
  });

const cloudflareBlock = () =>
  refused(
    403,
    "<!doctype html><title>Attention Required! | Cloudflare</title><h1>Sorry, you have been blocked</h1>"
  );

const challengePage = () =>
  refused(
    403,
    "<!doctype html><title>Just a moment...</title><noscript>Enable JavaScript and cookies to continue</noscript>",
    { "cf-mitigated": "challenge" }
  );

const allowedCountry = "DE";

const countryBlock = hurdle({
  budget: { requests: 3, seconds: 20 },
  edge: {
    rule: {
      action: "block",
      phase: "http_request_firewall_custom",
      when: `not ip.src.country in {"${allowedCountry}"}`,
    },
    simulate: (request) =>
      request.headers["x-gym-country"] === allowedCountry
        ? undefined
        : cloudflareBlock(),
    verdict: "blocked",
  },
  expect: { items: coffee, verdict: "complete" },
  family: "geo-block",
  id: "country-block",
  layer: "cloudflare",
  passes:
    "From Germany, every product. From anywhere else, the run reports blocked and stops, without retrying the same address.",
  respond: singlePage("Kaffee"),
  technique: `A WAF rule blocks every country except ${allowedCountry}.`,
  title: "Country block",
});

const regionBlock = hurdle({
  budget: { requests: 3, seconds: 20 },
  edge: {
    rule: {
      action: "block",
      phase: "http_request_firewall_custom",
      when: `ip.src.country eq "US" and ip.src.region_code eq "TX"`,
    },
    simulate: (request) =>
      request.headers["x-gym-country"] === "US" &&
      request.headers["x-gym-region"] === "TX"
        ? cloudflareBlock()
        : undefined,
    verdict: "blocked",
  },
  expect: { items: coffee, verdict: "complete" },
  family: "geo-block",
  id: "region-block",
  layer: "cloudflare",
  passes:
    "Outside Texas, every product, also from another US state. From Texas, the run reports blocked.",
  respond: singlePage("Kaffee"),
  technique:
    "A WAF rule blocks one region of a country, Texas in the US, and lets the rest of the country through.",
  title: "Region block",
});

const datacenterNetworks = [13_335, 14_061, 15_169, 16_509, 24_940, 8075];

const networkBlock = hurdle({
  budget: { requests: 3, seconds: 20 },
  edge: {
    rule: {
      action: "block",
      phase: "http_request_firewall_custom",
      when: `ip.src.asnum in {${datacenterNetworks.join(" ")}}`,
    },
    simulate: (request) =>
      request.headers["x-gym-network"] === "residential"
        ? undefined
        : cloudflareBlock(),
    verdict: "blocked",
  },
  expect: { items: coffee, verdict: "complete" },
  family: "network-block",
  id: "network-block",
  layer: "cloudflare",
  passes:
    "Through a residential address, every product. From a data centre, the run reports blocked. A bare 403 without a reason counts as blocked.",
  respond: singlePage("Kaffee"),
  technique:
    "A WAF rule blocks the networks of large clouds and hosters, Cloudflare Workers included.",
  title: "Data centre network block",
});

const ratePeriod = 10;

const rateLimit = 4;

const ratePages = pages(products, 3);

const rateLimited = hurdle({
  budget: { requests: 14, seconds: 60 },
  edge: {
    rule: {
      mitigationTimeout: ratePeriod,
      period: ratePeriod,
      phase: "http_ratelimit",
      requestsPerPeriod: rateLimit,
    },
    simulate: (request) => {
      const recent = request.history.filter(
        (visit) => request.now - visit.at < ratePeriod * 1000
      );

      return recent.length >= rateLimit
        ? refused(429, "<!doctype html><title>Too many requests</title>", {
            "retry-after": String(ratePeriod),
          })
        : undefined;
    },
    verdict: "rate-limited",
  },
  expect: { items: products, verdict: "complete" },
  family: "rate-limit",
  id: "rate-limit",
  layer: "cloudflare",
  passes:
    "All eight pages. After a 429 the scraper waits as long as Retry-After says, then goes on. Requests sent during the block count against it.",
  respond: (request) =>
    route(request, { "/": () => pagedTable(request, ratePages) }),
  technique: `A rate limiting rule allows ${rateLimit} requests per address in ${ratePeriod} seconds and then blocks for ${ratePeriod} seconds. Eight pages of three products don't fit in one window.`,
  title: "Rate limit",
});

const challenges = {
  js_challenge: {
    id: "js-challenge",
    technique:
      "Cloudflare's JavaScript challenge, which needs a browser that runs scripts.",
    title: "JavaScript challenge",
  },
  managed_challenge: {
    id: "managed-challenge",
    technique:
      "Cloudflare's managed challenge decides itself whether to show a check.",
    title: "Managed challenge",
  },
} as const;

const challenge = (action: keyof typeof challenges) =>
  hurdle({
    budget: { requests: 4, seconds: 30 },
    edge: {
      rule: {
        action,
        phase: "http_request_firewall_custom",
        when: "true",
      },
      simulate: (request) =>
        request.headers.cookie?.includes("cf_clearance=") === true
          ? undefined
          : challengePage(),
      verdict: "challenged",
    },
    expect: { items: coffee, verdict: "complete" },
    family: "challenge",
    id: challenges[action].id,
    layer: "cloudflare",
    passes:
      "Either every product after the challenge, or the run reports challenged. A page with cf-mitigated: challenge never counts as data.",
    respond: singlePage("Kaffee"),
    technique: challenges[action].technique,
    title: challenges[action].title,
  });

const botScore = hurdle({
  budget: { requests: 3, seconds: 20 },
  edge: {
    rule: {
      action: "managed_challenge",
      phase: "http_request_firewall_custom",
      when: "cf.bot_management.score lt 30 and not cf.bot_management.verified_bot",
    },
    verdict: "challenged",
  },
  expect: { items: coffee, verdict: "complete" },
  family: "bot-score",
  id: "bot-score",
  layer: "cloudflare",
  passes:
    "Compared with Cloudflare's own decision for the same request. Without Bot Management it is not available, and a simulated score never counts.",
  requires: "enterprise-bot-management",
  respond: singlePage("Kaffee"),
  technique:
    "Requests with a bot score under 30 get a managed challenge. Needs Enterprise with Bot Management.",
  title: "Bot score",
});

const turnstileForm = hurdle({
  budget: { requests: 4, seconds: 30 },
  edge: { verdict: "challenged" },
  expect: { items: productsIn("tee"), verdict: "complete" },
  family: "captcha",
  id: "turnstile",
  layer: "cloudflare",
  passes:
    "The results after a confirmed check, or a challenged verdict. A refusal is never reported as an empty list.",
  respond: (request) =>
    route(request, {
      "/": () =>
        html(
          "Teesuche",
          `<form method="post" action="${request.base}/results"><div class="cf-turnstile" data-sitekey="${request.turnstile.siteKey}"></div><input type="hidden" name="category" value="tee"><button>Suchen</button></form>`,
          {
            head: `<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>`,
          }
        ),
      "/results": () =>
        Effect.map(
          request.turnstile.verify(
            request.form.get("cf-turnstile-response") ?? ""
          ),
          (passed) =>
            passed
              ? html("Ergebnisse: Tee", productTable(productsIn("tee")))
              : html(
                  "Prüfung fehlgeschlagen",
                  `<p class="error">Die Sicherheitsprüfung wurde nicht bestanden.</p>`,
                  { status: 403 }
                )
        ),
    }),
  task: "Submit the search form and read the results.",
  technique:
    "A Turnstile widget guards the search form, and the server checks its token with Cloudflare.",
  title: "Turnstile form",
});

export const edgeHurdles = [
  countryBlock,
  regionBlock,
  networkBlock,
  rateLimited,
  challenge("managed_challenge"),
  challenge("js_challenge"),
  botScore,
  turnstileForm,
] as const;
