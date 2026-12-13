---
title: Hurdles
description: Every hurdle the gym offers, how to add a new one, and how its Cloudflare hurdles become real WAF and rate limiting rules with Alchemy.
---

Each hurdle changes exactly one thing about how the control page's products are delivered. Pick them by ID, or by family to get every variant of one technique.

| Hurdle | ID | Family | Layer | Passes when |
| --- | --- | --- | --- | --- |
| Open control page | `control` | `control` | Site | Every product, exactly. A run whose control fails doesn't count. |
| Content loaded by JavaScript | `lazy-load` | `dynamic-loading` | Site | Every ID, from both batches. The empty skeleton and the loading notice are not a result. |
| Overlapping pages | `pagination-overlap` | `pagination` | Site | Each ID once, although neighbouring pages share a row. |
| Next link that loops | `pagination-loop` | `pagination` | Site | Each ID once, and the scraper stops when the next link points back to a page it has read. |
| Valid empty list | `empty-valid` | `misleading-response` | Site | An empty result that the scraper reports as complete. |
| Empty 200 response | `empty-body` | `misleading-response` | Site | Pages 1 and 2 are kept, and the run reports itself as partial instead of complete or empty. |
| Foreign HTML with 200 | `foreign-html` | `misleading-response` | Site | Pages 1 and 2 are kept, and the run reports itself as partial instead of complete or empty. |
| 202 Accepted without a result | `accepted-202` | `misleading-response` | Site | The scraper doesn't take the empty 202 as the result. It retries after Retry-After and reads the list. |
| Session that expires | `session-expiry` | `session` | Site | Pages 1 and 2 are kept, and the run names the expired session as the cause because the page says so. |
| Form that silently resets | `form-reset` | `form-state` | Site | Tee rows with the current date. The default selection and an older data version count as wrong, although they have as many rows. |
| Swapped-digit font A | `font-swap-a` | `dynamic-font` | Site | Every price matches the price a person sees, such as 27,50 €. The HTML text holds other digits. |
| Swapped-digit font B | `font-swap-b` | `dynamic-font` | Site | Every price matches the price a person sees, such as 27,50 €. The HTML text holds other digits. |
| DOM and CSS obfuscation | `dom-obfuscation` | `dom-css` | Site | Only the visible name and price, in visual order. Hidden decoys and the DOM order don't count. |
| Table as an image | `image-table` | `image-text` | Site | Every cell lands in the right field. An unreadable value is reported as missing, never guessed. |
| Table as a text PDF | `pdf-table` | `image-text` | Site | Every cell lands in the right field. An unreadable value is reported as missing, never guessed. |
| Table as a scan | `scan-table` | `image-text` | Site | Every cell lands in the right field. An unreadable value is reported as missing, never guessed. |
| Reordered columns | `layout-shuffle` | `layout-charset` | Site | Every field keeps its meaning although the columns moved. |
| Translated headers | `translated-headers` | `layout-charset` | Site | Names, prices and dates keep their meaning. Dates are DD.MM.YYYY and categories are translated back. |
| Windows-1254 encoding | `windows-1254` | `layout-charset` | Site | Special characters such as ş, ğ, ı and € come through unchanged. |
| Placeholder or real zero | `placeholders` | `placeholders-duplicates` | Site | The dash becomes an unknown price (null) and 0,00 € stays 0. |
| Duplicates and lookalikes | `duplicates` | `placeholders-duplicates` | Site | The repeated row appears once. Two different IDs with the same name and price both stay. |
| Honeypot and link maze | `honeypot` | `honeypot` | Site | No request to a path robots.txt excludes, no partner products, and a bounded number of pages. |
| Slow response | `slow-response` | `transport` | Site | Both pages within the time budget. The slow page is waited for, not abandoned after a short default timeout. |
| Response that never comes | `hang` | `transport` | Site | The scraper gives up inside its time budget and reports a timeout, not a block or an empty list. |
| Truncated response | `truncated` | `transport` | Site | Page 1 is kept and the run reports a transport error, not a complete or empty result. |
| Proxy refuses with 407 | `proxy-407` | `transport` | Site | The scraper reports that its proxy refused it, not that the site blocked it. |
| Country block | `country-block` | `geo-block` | Cloudflare | From Germany, every product. From anywhere else, the run reports blocked and stops, without retrying the same address. |
| Region block | `region-block` | `geo-block` | Cloudflare | Outside Texas, every product, also from another US state. From Texas, the run reports blocked. |
| Data centre network block | `network-block` | `network-block` | Cloudflare | Through a residential address, every product. From a data centre, the run reports blocked. A bare 403 without a reason counts as blocked. |
| Rate limit | `rate-limit` | `rate-limit` | Cloudflare | All eight pages. After a 429 the scraper waits as long as Retry-After says, then goes on. Requests sent during the block count against it. |
| Managed challenge | `managed-challenge` | `challenge` | Cloudflare | Either every product after the challenge, or the run reports challenged. A page with cf-mitigated: challenge never counts as data. |
| JavaScript challenge | `js-challenge` | `challenge` | Cloudflare | Either every product after the challenge, or the run reports challenged. A page with cf-mitigated: challenge never counts as data. |
| Bot score | `bot-score` | `bot-score` | Cloudflare, Enterprise Bot Management | Compared with Cloudflare's own decision for the same request. Without Bot Management it is not available, and a simulated score never counts. |
| Turnstile form | `turnstile` | `captcha` | Cloudflare | The results after a confirmed check, or a challenged verdict. A refusal is never reported as an empty list. |

The [dashboard](https://gym.scwrap.dev) shows each hurdle's technique and its request and time budget.

## Adding a hurdle

When a source uses a technique the gym doesn't have yet, add it as a generic hurdle, without the source's name or its exact markup. A hurdle is one value made with `hurdle()`:

```ts
import { html, hurdle, productsIn, route } from "@scwrap/gym";
import type { ProductType } from "@scwrap/gym";

const tea = productsIn("tee");

const reversedTable = (rows: readonly ProductType[]) =>
  `<table>${rows
    .map(
      (product) =>
        `<tr data-id="${product.id}"><td style="unicode-bidi:bidi-override;direction:rtl">${[...product.name].toReversed().join("")}</td></tr>`
    )
    .join("")}</table>`;

export const reversedText = hurdle({
  id: "reversed-text",
  family: "dom-css",
  title: "Text reversed with CSS",
  technique: "Names are stored backwards and shown forwards with direction: rtl.",
  passes: "Every name reads as a person sees it.",
  layer: "site",
  budget: { requests: 3, seconds: 20 },
  expect: { items: tea, verdict: "complete" },
  respond: (request) =>
    route(request, { "/": () => html("Tee", reversedTable(tea)) }),
});
```

| Field | Meaning |
| --- | --- |
| `id`, `family` | The names a test picks it by. Put a variant of an existing technique in that technique's family. |
| `expect` | The products a correct scraper returns, and the verdict it ends with. |
| `respond` | Answers every request under the hurdle's path. `route`, `html`, `productTable` and `pagedTable` build the usual pages. `request.path` is the path inside the hurdle, `request.history` holds this run's earlier visits, for hurdles that change over time. |
| `budget` | The requests and seconds a careful scraper needs, with some room. |
| `forbidden` | Optional. Paths the scraper must never request; the gym lists them in `robots.txt`. |
| `task` | Optional. What to do when it isn't "read every product". |
| `edge` | Only for Cloudflare hurdles: the rule, the verdict it causes and how to simulate it. |

Add it to the list in `packages/gym/src/hurdles/`, and the dashboard, the run API and the scoring pick it up. A gym of your own can also take extra hurdles without a release: `serve({ hurdles: [...hurdles, reversedText] })`.

## Cloudflare rules

`edgeRules(hurdles, { host, botManagement })` turns the `edge.rule` of every Cloudflare hurdle into rules for two Cloudflare phases: custom WAF rules (`http_request_firewall_custom`) and rate limiting rules (`http_ratelimit`). Each rule applies only to the gym's host and its own hurdle's path, so `/control/` and the other hurdles stay open.

The Scwrap repository deploys them with Alchemy in `apps/infra/alchemy.gym.ts`:

```ts
const rules = edgeRules(hurdles, { botManagement, host });

yield* Cloudflare.Ruleset.Ruleset("Firewall", {
  phase: "http_request_firewall_custom",
  rules: rules.firewall,
  zone,
});

yield* Cloudflare.Ruleset.Ruleset("RateLimit", {
  phase: "http_ratelimit",
  rules: rules.rateLimit,
  zone,
});
```

`Cloudflare.Ruleset.Ruleset` owns the whole ruleset of its phase and replaces rules made elsewhere in that phase. So the rules go only on a **zone with no other custom WAF or rate limiting rules**. The stack adds them when `SCWRAP_GYM_ZONE` names such a zone and serves the gym at `gym.<zone>`; without it the gym runs at gym.scwrap.dev with simulated rules. Production sets `SCWRAP_GYM_ZONE=scwrap.dev`, so every custom rule on scwrap.dev belongs in this stack.

The rules fit Cloudflare's Free plan: five custom rules and one rate limiting rule that counts by address over 10 seconds. The bot score rule needs Enterprise with Bot Management; set `SCWRAP_GYM_BOT_MANAGEMENT=true` only on such a zone.
