import { Effect } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";

import { assets } from "./assets.js";

const contentTypes = new Map(
  Object.entries({
    css: "text/css; charset=utf-8",
    html: "text/html; charset=utf-8",
    js: "text/javascript; charset=utf-8",
  })
);

const securityHeaders = {
  "cache-control": "no-cache",
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src *; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const serveAsset = Effect.gen(function* serveNamedAsset() {
  const { "*": rest } = yield* HttpRouter.params;
  const named = (rest ?? "").replace(/^\/+/u, "");
  const name = named === "" ? "index.html" : named;

  const body = Object.hasOwn(assets, name) ? assets[name] : undefined;

  if (body === undefined) {
    return HttpServerResponse.text("Not found", { status: 404 });
  }

  return HttpServerResponse.text(body, {
    contentType: contentTypes.get(name.split(".").at(-1) ?? "") ?? "text/plain",
    headers: securityHeaders,
  });
});

export const route = (prefix: `/${string}` = "/dashboard") =>
  HttpRouter.add("GET", `${prefix}/*`, serveAsset);
