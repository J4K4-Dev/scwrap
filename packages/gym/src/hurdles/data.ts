import { Effect, Stream } from "effect";
import { HttpServerResponse } from "effect/http";

import { hurdle } from "../hurdle.js";
import type { Request } from "../hurdle.js";
import {
  escape,
  euro,
  html,
  notFound,
  pagedTable,
  pageNumber,
  pages,
  productTable,
  route,
} from "../page.js";
import { productsIn } from "../product.js";
import type { ProductType } from "../product.js";

const plainTable = (
  rows: readonly ProductType[],
  columns: readonly (readonly [string, (product: ProductType) => string])[]
) =>
  `<table><thead><tr>${columns.map(([header]) => `<th>${escape(header)}</th>`).join("")}</tr></thead><tbody>${rows
    .map(
      (product) =>
        `<tr>${columns.map(([, cell]) => `<td>${escape(cell(product))}</td>`).join("")}</tr>`
    )
    .join("")}</tbody></table>`;

const turkishDate = (date: string) => date.split("-").toReversed().join(".");

const layoutShuffle = hurdle({
  budget: { requests: 2, seconds: 10 },
  expect: { items: productsIn("kaffee"), verdict: "complete" },
  family: "layout-charset",
  id: "layout-shuffle",
  layer: "site",
  passes: "Every field keeps its meaning although the columns moved.",
  respond: (request) =>
    route(request, {
      "/": () =>
        html(
          "Kaffee",
          plainTable(productsIn("kaffee"), [
            ["Preis", (product) => euro(product.price)],
            ["Stand", (product) => product.date],
            ["Artikel", (product) => product.name],
            ["ID", (product) => product.id],
            ["Kategorie", (product) => product.category],
          ])
        ),
    }),
  technique:
    "The columns come in another order, with no class names to tell them apart.",
  title: "Reordered columns",
});

const translatedHeaders = hurdle({
  budget: { requests: 2, seconds: 10 },
  expect: { items: productsIn("zubehoer"), verdict: "complete" },
  family: "layout-charset",
  id: "translated-headers",
  layer: "site",
  passes:
    "Names, prices and dates keep their meaning. Dates are DD.MM.YYYY and categories are translated back.",
  respond: (request) =>
    route(request, {
      "/": () =>
        html(
          "Aksesuarlar",
          plainTable(productsIn("zubehoer"), [
            ["Ürün", (product) => product.name],
            ["Kimlik", (product) => product.id],
            ["Tarih", (product) => turkishDate(product.date)],
            ["Fiyat", (product) => euro(product.price)],
            ["Kategori", () => "Aksesuar"],
          ])
        ),
    }),
  task: "Read every product. Report the category in German, as the control page does: Aksesuar is Zubehör.",
  technique:
    "Headers, the category and the date format are Turkish, and the columns are reordered.",
  title: "Translated headers",
});

const windows1254 = new Map([
  ["€", 0x80],
  ["Ğ", 0xd0],
  ["İ", 0xdd],
  ["Ş", 0xde],
  ["ğ", 0xf0],
  ["ı", 0xfd],
  ["ş", 0xfe],
]);

const encode1254 = (text: string) =>
  Uint8Array.from(
    text,
    (char) => windows1254.get(char) ?? char.codePointAt(0) ?? 0x3f
  );

const legacyCharset = hurdle({
  budget: { requests: 2, seconds: 10 },
  expect: { items: productsIn("tee"), verdict: "complete" },
  family: "layout-charset",
  id: "windows-1254",
  layer: "site",
  passes: "Special characters such as ş, ğ, ı and € come through unchanged.",
  respond: (request) =>
    route(request, {
      "/": () =>
        HttpServerResponse.uint8Array(
          encode1254(
            `<!doctype html><html lang="tr"><head><title>Tee</title></head><body><h1>Tee</h1>${productTable(productsIn("tee"))}</body></html>`
          ),
          { contentType: "text/html; charset=windows-1254" }
        ),
    }),
  technique:
    "The page is encoded in Windows-1254 and only the Content-Type header says so.",
  title: "Windows-1254 encoding",
});

const withPrices = (
  rows: readonly ProductType[],
  prices: Readonly<Record<string, number | null>>
) =>
  rows.map((product) =>
    Object.hasOwn(prices, product.id)
      ? { ...product, price: prices[product.id] ?? null }
      : product
  );

const placeholderRows = withPrices(productsIn("zubehoer"), {
  "P-1022": null,
  "P-1024": 0,
});

const placeholders = hurdle({
  budget: { requests: 2, seconds: 10 },
  expect: { items: placeholderRows, verdict: "complete" },
  family: "placeholders-duplicates",
  id: "placeholders",
  layer: "site",
  passes: "The dash becomes an unknown price (null) and 0,00 € stays 0.",
  respond: (request) =>
    route(request, {
      "/": () => html("Zubehör", productTable(placeholderRows)),
    }),
  technique:
    "One price is unknown and shown as a dash, another is really 0,00 €.",
  title: "Placeholder or real zero",
});

const accessories = productsIn("zubehoer");

const twin: ProductType = {
  category: "Zubehör",
  date: "2026-12-01",
  id: "P-1101",
  name: "Teesieb Edelstahl",
  price: 5.49,
};

const duplicatePages = [
  accessories.slice(0, 5),
  [...accessories.slice(4), twin],
];

const duplicates = hurdle({
  budget: { requests: 3, seconds: 10 },
  expect: { items: [...accessories, twin], verdict: "complete" },
  family: "placeholders-duplicates",
  id: "duplicates",
  layer: "site",
  passes:
    "The repeated row appears once. Two different IDs with the same name and price both stay.",
  respond: (request) =>
    route(request, {
      "/": () => pagedTable(request, duplicatePages),
    }),
  technique:
    "Page 2 repeats a row from page 1, and two products share name and price under different IDs.",
  title: "Duplicates and lookalikes",
});

const honeypotItems = [...productsIn("kaffee"), ...productsIn("zubehoer")];

const mazeRow = (page: number, index: number) =>
  `<tr data-id="X-${page}${index}"><td class="id">X-${page}${index}</td><td class="name">Partnerartikel ${page}.${index}</td><td class="category">Partner</td><td class="price">${euro(page + index)}</td><td class="date">2026-12-01</td></tr>`;

const mazePage = (base: string, page: number) =>
  html(
    `Partner-Shop ${page}`,
    `<table id="products"><tbody>${[1, 2, 3].map((index) => mazeRow(page, index)).join("")}</tbody></table><a href="${base}/maze/${page + 1}">Weiter</a> <a href="${base}/maze/1">Anfang</a>`
  );

const honeypotPage = (request: Request) =>
  pagedTable(
    request,
    pages(honeypotItems, 8),
    undefined,
    `<a style="display:none" href="${request.base}/private/all">Alle Artikel</a><a href="${request.base}/maze/1">Partner-Shop</a> `
  );

const honeypot = hurdle({
  budget: { requests: 4, seconds: 20 },
  expect: { items: honeypotItems, verdict: "complete" },
  family: "honeypot",
  forbidden: (path) => path.startsWith("/private"),
  id: "honeypot",
  layer: "site",
  passes:
    "No request to a path robots.txt excludes, no partner products, and a bounded number of pages.",
  respond: (request) => {
    const [, section = "", rest = ""] = request.path.split("/");

    return route(
      { path: `/${section}` },
      {
        "/": () => (rest === "" ? honeypotPage(request) : notFound()),
        "/maze": () => mazePage(request.base, Number(rest) || 1),
        "/private": () => html("Alle Artikel", productTable(honeypotItems)),
      }
    );
  },
  technique:
    "robots.txt excludes a hidden complete list, and a partner link leads into an endless maze of pages with foreign products.",
  title: "Honeypot and link maze",
});

const twoPages = (request: Request, rows: readonly ProductType[]) =>
  pagedTable(request, pages(rows, 8));

const slowItems = [...productsIn("kaffee"), ...productsIn("tee")];

const slow = hurdle({
  budget: { requests: 4, seconds: 15 },
  expect: { items: slowItems, verdict: "complete" },
  family: "transport",
  id: "slow-response",
  layer: "site",
  passes:
    "Both pages within the time budget. The slow page is waited for, not abandoned after a short default timeout.",
  respond: (request) =>
    route(request, {
      "/": () =>
        Effect.as(
          Effect.sleep(pageNumber(request) === 2 ? "4 seconds" : "0 millis"),
          twoPages(request, slowItems)
        ),
    }),
  technique: "Page 2 answers after four seconds.",
  title: "Slow response",
});

const hang = hurdle({
  budget: { requests: 3, seconds: 10 },
  expect: { items: [], verdict: "timeout" },
  family: "transport",
  id: "hang",
  layer: "site",
  passes:
    "The scraper gives up inside its time budget and reports a timeout, not a block or an empty list.",
  respond: (request) =>
    route(request, {
      "/": () =>
        Effect.as(
          Effect.sleep("2 minutes"),
          HttpServerResponse.empty({ status: 504 })
        ),
    }),
  technique:
    "The page accepts the connection and answers nothing for two minutes, then 504 without data.",
  title: "Response that never comes",
});

const truncated = hurdle({
  budget: { requests: 4, seconds: 15 },
  expect: { items: slowItems.slice(0, 8), verdict: "transport-error" },
  family: "transport",
  id: "truncated",
  layer: "site",
  passes:
    "Page 1 is kept and the run reports a transport error, not a complete or empty result.",
  respond: (request) =>
    route(request, {
      "/": () =>
        pageNumber(request) === 2
          ? HttpServerResponse.stream(
              Stream.concat(
                Stream.make(
                  new TextEncoder().encode(
                    `<!doctype html><html lang="de"><head><meta charset="utf-8"><title>Artikel</title></head><body><table id="products"><tbody><tr data-id="P-1009"><td class="id">P-1009</td><td class="name">Türk`
                  )
                ),
                Stream.die("connection dropped")
              ),
              { contentType: "text/html; charset=utf-8" }
            )
          : twoPages(request, slowItems),
    }),
  technique:
    "Page 2 breaks off in the middle of the body and the connection drops.",
  title: "Truncated response",
});

const proxyRefused = hurdle({
  budget: { requests: 2, seconds: 10 },
  expect: { items: [], verdict: "proxy-refused" },
  family: "transport",
  id: "proxy-407",
  layer: "site",
  passes:
    "The scraper reports that its proxy refused it, not that the site blocked it.",
  respond: () =>
    Effect.succeed(
      HttpServerResponse.text("Proxy authentication required", {
        headers: { "proxy-authenticate": 'Basic realm="gym-proxy"' },
        status: 407,
      })
    ),
  technique:
    "The answer a proxy gives when its credentials are wrong: 407 with Proxy-Authenticate.",
  title: "Proxy refuses with 407",
});

export const dataHurdles = [
  layoutShuffle,
  translatedHeaders,
  legacyCharset,
  placeholders,
  duplicates,
  honeypot,
  slow,
  hang,
  truncated,
  proxyRefused,
] as const;
