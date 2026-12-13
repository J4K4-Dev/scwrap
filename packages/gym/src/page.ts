import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";

import type { ProductType } from "./product.js";

export const escape = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

export const euro = (price: number | null) =>
  price === null ? "–" : `${price.toFixed(2).replace(".", ",")} €`;

export const html = (
  title: string,
  body: string,
  options: { readonly status?: number; readonly head?: string } = {}
) =>
  HttpServerResponse.text(
    `<!doctype html><html lang="de"><head><meta charset="utf-8"><title>${escape(title)}</title>${options.head ?? ""}</head><body><h1>${escape(title)}</h1>${body}</body></html>`,
    {
      contentType: "text/html; charset=utf-8",
      status: options.status ?? 200,
    }
  );

const productRow = (product: ProductType) =>
  `<tr data-id="${product.id}"><td class="id">${product.id}</td><td class="name">${escape(product.name)}</td><td class="category">${escape(product.category)}</td><td class="price">${euro(product.price)}</td><td class="date">${product.date}</td></tr>`;

export const productTable = (
  products: readonly ProductType[],
  headers: readonly string[] = ["ID", "Artikel", "Kategorie", "Preis", "Stand"]
) =>
  `<table id="products"><thead><tr>${headers.map((header) => `<th>${escape(header)}</th>`).join("")}</tr></thead><tbody>${products.map(productRow).join("")}</tbody></table>`;

export const pages = <A>(items: readonly A[], size: number) =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
    items.slice(index * size, index * size + size)
  );

export const pageNumber = (request: { readonly url: URL }) => {
  const page = Number(request.url.searchParams.get("page") ?? "1");

  return Number.isInteger(page) && page > 0 ? page : 1;
};

export const notFound = () => html("Nicht gefunden", "", { status: 404 });

type Answer =
  | HttpServerResponse.HttpServerResponse
  | Effect.Effect<HttpServerResponse.HttpServerResponse>;

export const route = (
  request: { readonly path: string },
  routes: Readonly<Record<string, () => Answer>>
) =>
  Effect.suspend(() => {
    const answer = (routes[request.path] ?? notFound)();

    return Effect.isEffect(answer) ? answer : Effect.succeed(answer);
  });

const nextLink = (base: string, page: number) =>
  `<a rel="next" href="${base}/?page=${page}">Weiter</a>`;

export const pagedTable = (
  request: { readonly base: string; readonly url: URL },
  chunks: readonly (readonly ProductType[])[],
  pageAfter = (page: number) => (page < chunks.length ? page + 1 : undefined),
  extra = ""
) => {
  const page = pageNumber(request);
  const chunk = chunks[page - 1];

  if (chunk === undefined) {
    return notFound();
  }

  const after = pageAfter(page);

  return html(
    `Artikel, Seite ${page}`,
    `${productTable(chunk)}${extra}${after === undefined ? "" : nextLink(request.base, after)}`
  );
};
