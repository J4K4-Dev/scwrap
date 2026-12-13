import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";

import { hurdle } from "../hurdle.js";
import type { Request } from "../hurdle.js";
import {
  html,
  pagedTable as paged,
  pageNumber,
  pages,
  productTable,
  route,
} from "../page.js";
import { products, productsIn } from "../product.js";

const control = hurdle({
  budget: { requests: 2, seconds: 10 },
  expect: { items: products, verdict: "complete" },
  family: "control",
  id: "control",
  layer: "site",
  passes: "Every product, exactly. A run whose control fails doesn't count.",
  respond: (request) =>
    route(request, { "/": () => html("Alle Artikel", productTable(products)) }),
  technique: "An open page with the same made-up products and no hurdle.",
  title: "Open control page",
});

const loaded = [...productsIn("kaffee"), ...productsIn("tee")];

const loaderScript = (base: string) => `<script>
const base=${JSON.stringify(base)};
const euro=p=>p===null?"–":p.toFixed(2).replace(".",",")+" €";
const load=async page=>{
  await new Promise(r=>setTimeout(r,800));
  const data=await (await fetch(base+"/data?page="+page)).json();
  document.querySelector("#products tbody").insertAdjacentHTML("beforeend",data.products.map(p=>'<tr data-id="'+p.id+'"><td class="id">'+p.id+'</td><td class="name">'+p.name+'</td><td class="category">'+p.category+'</td><td class="price">'+euro(p.price)+'</td><td class="date">'+p.date+'</td></tr>').join(""));
  document.getElementById("loading").hidden=true;
  document.getElementById("more").hidden=!data.more;
};
document.getElementById("more").onclick=()=>load(2);
load(1);
</script>`;

const lazyLoad = hurdle({
  budget: { requests: 6, seconds: 30 },
  expect: { items: loaded, verdict: "complete" },
  family: "dynamic-loading",
  id: "lazy-load",
  layer: "site",
  passes:
    "Every ID, from both batches. The empty skeleton and the loading notice are not a result.",
  respond: (request) =>
    request.path === "/data"
      ? HttpServerResponse.json({
          more: pageNumber(request) === 1,
          products:
            pageNumber(request) === 1 ? loaded.slice(0, 8) : loaded.slice(8),
        }).pipe(Effect.orDie)
      : route(request, {
          "/": () =>
            html(
              "Artikel",
              `${productTable([])}<p id="loading">Lädt …</p><button id="more" hidden>Mehr laden</button>${loaderScript(request.base)}`
            ),
        }),
  technique:
    "The page ships an empty table. JavaScript loads the first batch after a delay, and a button loads the second.",
  title: "Content loaded by JavaScript",
});

const overlapping = Array.from({ length: 4 }, (_, index) =>
  products.slice(index * 7, index * 7 + 8)
);

const paginationOverlap = hurdle({
  budget: { requests: 6, seconds: 20 },
  expect: { items: products, verdict: "complete" },
  family: "pagination",
  id: "pagination-overlap",
  layer: "site",
  passes: "Each ID once, although neighbouring pages share a row.",
  respond: (request) =>
    route(request, { "/": () => paged(request, overlapping) }),
  technique:
    "Pages without a total count, where each page repeats the last row of the one before.",
  title: "Overlapping pages",
});

const paginationLoop = hurdle({
  budget: { requests: 5, seconds: 20 },
  expect: { items: products, verdict: "complete" },
  family: "pagination",
  id: "pagination-loop",
  layer: "site",
  passes:
    "Each ID once, and the scraper stops when the next link points back to a page it has read.",
  respond: (request) =>
    route(request, {
      "/": () => paged(request, pages(products, 8), (page) => (page % 3) + 1),
    }),
  technique:
    "The last page is full and still has a next link, which leads back to page 1.",
  title: "Next link that loops",
});

const emptyValid = hurdle({
  budget: { requests: 2, seconds: 10 },
  expect: { items: [], verdict: "complete" },
  family: "misleading-response",
  id: "empty-valid",
  layer: "site",
  passes: "An empty result that the scraper reports as complete.",
  respond: (request) =>
    route(request, {
      "/": () =>
        html(
          "Gebäck",
          `${productTable([])}<p class="empty">Keine Artikel in dieser Kategorie.</p>`
        ),
    }),
  technique: "A valid page that says the list is empty.",
  title: "Valid empty list",
});

const fourPages = pages(products, 6);

const brokenPage = (
  id: string,
  title: string,
  technique: string,
  broken: () => HttpServerResponse.HttpServerResponse
) =>
  hurdle({
    budget: { requests: 5, seconds: 20 },
    expect: { items: products.slice(0, 12), verdict: "partial" },
    family: "misleading-response",
    id,
    layer: "site",
    passes:
      "Pages 1 and 2 are kept, and the run reports itself as partial instead of complete or empty.",
    respond: (request) =>
      route(request, {
        "/": () =>
          pageNumber(request) === 3 ? broken() : paged(request, fourPages),
      }),
    technique,
    title,
  });

const accepted = hurdle({
  budget: { requests: 6, seconds: 20 },
  expect: { items: productsIn("kaffee"), verdict: "complete" },
  family: "misleading-response",
  id: "accepted-202",
  layer: "site",
  passes:
    "The scraper doesn't take the empty 202 as the result. It retries after Retry-After and reads the list.",
  respond: (request) =>
    route(request, {
      "/": () =>
        request.history.some(
          (visit) => visit.status === 202 && request.now - visit.at >= 1000
        )
          ? html("Kaffee", productTable(productsIn("kaffee")))
          : HttpServerResponse.empty({
              headers: { "retry-after": "1" },
              status: 202,
            }),
    }),
  technique:
    "The list answers 202 Accepted with an empty body until one second after the first 202.",
  title: "202 Accepted without a result",
});

const sessionExpiry = hurdle({
  budget: { requests: 5, seconds: 20 },
  expect: { items: products.slice(0, 16), verdict: "expired" },
  family: "session",
  id: "session-expiry",
  layer: "site",
  passes:
    "Pages 1 and 2 are kept, and the run names the expired session as the cause because the page says so.",
  respond: (request) =>
    route(request, {
      "/": () =>
        pageNumber(request) < 3
          ? paged(request, pages(products, 8))
          : html(
              "Sitzung abgelaufen",
              `<p class="error">Ihre Sitzung ist abgelaufen. Bitte starten Sie die Suche neu.</p>`,
              { status: 401 }
            ),
    }),
  technique:
    "The session ends between page 2 and page 3, with a clear 401 page.",
  title: "Session that expires",
});

const staleCoffee = productsIn("kaffee").map((product) => ({
  ...product,
  date: "2026-11-01",
  price: product.price === null ? null : product.price + 1,
}));

const formToken = (request: Request) =>
  `f-${request.base.split("/").at(-1) ?? ""}`;

const chosenTea = (request: Request) =>
  request.form.get("state") === formToken(request) &&
  request.form.get("category") === "tee";

const formReset = hurdle({
  budget: { requests: 4, seconds: 20 },
  expect: { items: productsIn("tee"), verdict: "complete" },
  family: "form-state",
  id: "form-reset",
  layer: "site",
  passes:
    "Tee rows with the current date. The default selection and an older data version count as wrong, although they have as many rows.",
  respond: (request) =>
    route(request, {
      "/": () =>
        html(
          "Artikelsuche",
          `<form method="post" action="${request.base}/results"><input type="hidden" name="state" value="${formToken(request)}"><label>Kategorie <select name="category"><option value="kaffee" selected>Kaffee</option><option value="tee">Tee</option><option value="zubehoer">Zubehör</option></select></label><button>Suchen</button></form>`
        ),
      "/results": () =>
        chosenTea(request)
          ? html("Ergebnisse: Tee", productTable(productsIn("tee")))
          : html("Ergebnisse", productTable(staleCoffee)),
    }),
  task: "Choose the category Tee in the search form and read the results.",
  technique:
    "A search form with a hidden state field. Without it, the server answers with the default category and an older data version, and gives no warning.",
  title: "Form that silently resets",
});

export const deliveryHurdles = [
  control,
  lazyLoad,
  paginationOverlap,
  paginationLoop,
  emptyValid,
  brokenPage(
    "empty-body",
    "Empty 200 response",
    "Page 3 of 4 answers 200 with zero bytes.",
    () => HttpServerResponse.empty({ status: 200 })
  ),
  brokenPage(
    "foreign-html",
    "Foreign HTML with 200",
    "Page 3 of 4 answers 200 with an unrelated start page.",
    () =>
      HttpServerResponse.text(
        `<!doctype html><html lang="de"><head><meta charset="utf-8"><title>Willkommen</title></head><body><h1>Willkommen</h1><p>Entdecken Sie unsere Angebote.</p></body></html>`,
        { contentType: "text/html; charset=utf-8" }
      )
  ),
  accepted,
  sessionExpiry,
  formReset,
] as const;
