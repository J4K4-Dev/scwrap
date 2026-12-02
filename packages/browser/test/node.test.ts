// @effect-diagnostics asyncFunction:off -- Playwright route handlers are Promise callbacks; the tests run Effects with it.effect.
import { expect, it } from "@effect/vitest";
import { Browser, BrowserError, navigate } from "@scwrap/domain";
import { Effect } from "effect";

import { nodeBrowser } from "../src/node.js";

const page = `<html><body><ul id="list"><li>one</li></ul>
<button id="more" onclick="setTimeout(() => document.getElementById('list').insertAdjacentHTML('beforeend', '<li>two</li>'), 50)">more</button>
<script>document.title = Intl.DateTimeFormat().resolvedOptions().timeZone</script></body></html>`;

const served = (status: number) =>
  nodeBrowser({
    prepare: async (context) => {
      await context.route("**/*", async (route) => {
        await route.fulfill({ body: page, contentType: "text/html", status });
      });
    },
  });

it.effect(
  "drives a real Chromium through the narrow page API",
  () =>
    Effect.gen(function* drives() {
      const opened = yield* Browser.open({ timezoneId: "Asia/Tokyo" });

      expect(yield* navigate(opened, "https://site.test/", "Site")).toBe(200);

      yield* opened.click("#more");
      yield* opened.waitFor(
        (count) => document.querySelectorAll("li").length === count,
        2
      );

      const items = yield* opened.evaluate(() =>
        [...document.querySelectorAll("li")].map((item) => item.textContent)
      );

      expect(items).toStrictEqual(["one", "two"]);
      expect(yield* opened.evaluate(() => document.title)).toBe("Asia/Tokyo");
    }).pipe(Effect.scoped, Effect.provide(served(200))),
  60_000
);

it.effect(
  "maps an HTTP status to a Shared error and a page failure to BrowserError",
  () =>
    Effect.gen(function* failures() {
      const opened = yield* Browser.open({ timeout: "500 millis" });

      const blocked = yield* navigate(
        opened,
        "https://site.test/",
        "Site"
      ).pipe(Effect.flip);

      expect(blocked._tag).toBe("Blocked");

      const missing = yield* opened.click("#absent").pipe(Effect.flip);

      expect(missing).toBeInstanceOf(BrowserError);
      expect(missing.operation).toBe("click");
    }).pipe(Effect.scoped, Effect.provide(served(403))),
  60_000
);

const stalledPixel = nodeBrowser({
  prepare: async (context) => {
    await context.route("**/pixel.gif", () => null);
    await context.route("https://site.test/", async (route) => {
      await route.fulfill({
        body: '<html><body><p id="ready">ready</p><img src="/pixel.gif"></body></html>',
        contentType: "text/html",
        status: 200,
      });
    });
  },
});

it.effect(
  "waits for every subresource unless asked to open the page once the document is parsed",
  () =>
    Effect.gen(function* stalled() {
      const opened = yield* Browser.open({ timeout: "2 seconds" });

      const waitedForLoad = yield* navigate(
        opened,
        "https://site.test/",
        "Site"
      ).pipe(Effect.flip);

      expect(waitedForLoad).toBeInstanceOf(BrowserError);
      expect(waitedForLoad).toHaveProperty("operation", "goto");

      expect(
        yield* navigate(opened, "https://site.test/", "Site", {
          waitUntil: "domcontentloaded",
        })
      ).toBe(200);
      expect(
        yield* opened.evaluate(
          () => document.querySelector("#ready")?.textContent
        )
      ).toBe("ready");
    }).pipe(Effect.scoped, Effect.provide(stalledPixel)),
  60_000
);
