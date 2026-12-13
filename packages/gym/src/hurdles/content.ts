import { HttpServerResponse } from "effect/http";

import { fonts, scanJpeg, tablePng } from "../assets.js";
import { hurdle } from "../hurdle.js";
import { escape, euro, html, route } from "../page.js";
import { productsIn } from "../product.js";
import type { ProductType } from "../product.js";

const tea = productsIn("tee");

const accessories = productsIn("zubehoer");

const decode = (base64: string) =>
  Uint8Array.from(atob(base64), (char) => char.codePointAt(0) ?? 0);

const fontSwap = (variant: "a" | "b") => {
  const { digits, woff } = fonts[variant];

  const encoded = (text: string) =>
    text.replaceAll(/\d/gu, (digit) => String(digits.indexOf(digit)));

  return hurdle({
    budget: { requests: 3, seconds: 20 },
    expect: { items: tea, verdict: "complete" },
    family: "dynamic-font",
    id: `font-swap-${variant}`,
    layer: "site",
    passes:
      "Every price matches the price a person sees, such as 27,50 €. The HTML text holds other digits.",
    respond: (request) =>
      route(request, {
        "/": () =>
          html(
            "Tee",
            `<table id="products"><thead><tr><th>ID</th><th>Artikel</th><th>Kategorie</th><th>Preis</th><th>Stand</th></tr></thead><tbody>${tea
              .map(
                (product) =>
                  `<tr data-id="${product.id}"><td class="id">${product.id}</td><td class="name">${escape(product.name)}</td><td class="category">${product.category}</td><td class="price">${encoded(euro(product.price))}</td><td class="date">${product.date}</td></tr>`
              )
              .join("")}</tbody></table>`,
            {
              head: `<style>@font-face{font-family:Preis;src:url(${request.base}/font.woff) format("woff")}.price{font-family:Preis}</style>`,
            }
          ),
        "/font.woff": () =>
          HttpServerResponse.uint8Array(decode(woff), {
            contentType: "font/woff",
          }),
      }),
    technique: `A web font maps each digit's code point to another digit's glyph (mapping ${variant.toUpperCase()}). The page text and the rendered price differ.`,
    title: `Swapped-digit font ${variant.toUpperCase()}`,
  });
};

const obfuscatedPrice = (product: ProductType) => {
  const [whole, cents] = euro(product.price).replace(" €", "").split(",");

  return `<span class="price"><span style="order:2">,${cents}</span><span style="display:none">${euro((product.price ?? 0) + 3)}</span><span style="order:1">${whole}</span></span>`;
};

const domObfuscation = hurdle({
  budget: { requests: 3, seconds: 20 },
  expect: { items: accessories, verdict: "complete" },
  family: "dom-css",
  id: "dom-obfuscation",
  layer: "site",
  passes:
    "Only the visible name and price, in visual order. Hidden decoys and the DOM order don't count.",
  respond: (request) =>
    route(request, {
      "/": () =>
        html(
          "Zubehör",
          `<ul id="products">${accessories
            .map(
              (product) =>
                `<li data-id="${product.id}"><span class="id">${product.id}</span> <span class="name">${escape(product.name)}<span style="position:absolute;left:-9999px"> Restposten</span></span> <span class="category">${product.category}</span> ${obfuscatedPrice(product)} <span class="date">${product.date}</span></li>`
            )
            .join("")}</ul>`,
          {
            head: `<style>.price{display:inline-flex}.price::after{content:"\\00a0€";order:3}</style>`,
          }
        ),
    }),
  technique:
    "Prices split into reordered elements with a hidden older value, the euro sign added with CSS, and off-screen text inside names.",
  title: "DOM and CSS obfuscation",
});

const latin1 = (text: string) =>
  text.replaceAll("€", "\u0080").replaceAll(/[()\\]/gu, (char) => `\\${char}`);

const tablePdf = () => {
  const lines = [
    ["ID", "Artikel", "Preis"],
    ...accessories.map((product) => [
      product.id,
      product.name,
      euro(product.price),
    ]),
  ];

  const text = lines
    .map(
      ([id, name, price], index) =>
        `BT /F1 11 Tf 40 ${780 - index * 22} Td (${latin1(id ?? "")}) Tj ET BT /F1 11 Tf 130 ${780 - index * 22} Td (${latin1(name ?? "")}) Tj ET BT /F1 11 Tf 420 ${780 - index * 22} Td (${latin1(price ?? "")}) Tj ET`
    )
    .join("\n");

  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ];

  let body = "%PDF-1.4\n";
  const offsets: number[] = [];

  for (const [index, object] of objects.entries()) {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }

  const xref = body.length;

  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

  return Uint8Array.from(body, (char) => char.codePointAt(0) ?? 0);
};

const documentTable = (
  id: string,
  title: string,
  file: string,
  contentType: string,
  bytes: () => Uint8Array,
  technique: string
) => {
  const link = (base: string) =>
    contentType === "application/pdf"
      ? `<a href="${base}/${file}">Preisliste (PDF)</a>`
      : `<img src="${base}/${file}" alt="Preisliste">`;

  return hurdle({
    budget: { requests: 4, seconds: 60 },
    expect: { items: accessories, verdict: "complete" },
    family: "image-text",
    id,
    layer: "site",
    passes:
      "Every cell lands in the right field. An unreadable value is reported as missing, never guessed.",
    respond: (request) =>
      route(request, {
        "/": () =>
          html(
            "Zubehör",
            `<p>Kategorie: <span class="category">Zubehör</span>, Stand <span class="date">2026-12-01</span></p>${link(request.base)}`
          ),
        [`/${file}`]: () =>
          HttpServerResponse.uint8Array(bytes(), { contentType }),
      }),
    technique,
    title,
  });
};

export const contentHurdles = [
  fontSwap("a"),
  fontSwap("b"),
  domObfuscation,
  documentTable(
    "image-table",
    "Table as an image",
    "table.png",
    "image/png",
    () => decode(tablePng),
    "The price list is a PNG. Category and date stand in the page text."
  ),
  documentTable(
    "pdf-table",
    "Table as a text PDF",
    "table.pdf",
    "application/pdf",
    tablePdf,
    "The price list is a linked PDF with a text layer in WinAnsi encoding."
  ),
  documentTable(
    "scan-table",
    "Table as a scan",
    "scan.jpg",
    "image/jpeg",
    () => decode(scanJpeg),
    "The price list is a slightly rotated, noisy grey JPEG, like a scanned page."
  ),
] as const;
