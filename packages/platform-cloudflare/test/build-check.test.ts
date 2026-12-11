import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { buildSharedModule } from "@scwrap/deploy/client";
import { Effect, FileSystem, Path, Schema } from "effect";

import tsconfig from "../../deploy/src/build-tsconfig.json" with { type: "json" };
import { checkSource } from "../src/build-check.js";
import { ConnectionRequirements } from "../src/deployment-service.js";
import { inspectionSdk } from "../src/inspection-sdk.js";
import { scraperExample, scraperGuide } from "../src/scraper-guide.js";
import { rowsIn } from "./documented.js";

const check = Effect.fn("check")(function* check(
  edit: (source: string) => Record<string, string>,
  entry?: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const fixture = yield* path.fromFileUrl(
    new URL("fixtures/build/hn-top.ts", import.meta.url)
  );

  return yield* checkSource({
    entry,
    files: edit(yield* fs.readFileString(fixture)),
    root: path.resolve(path.dirname(fixture), "..", "..", ".."),
    tsconfig,
  });
});

describe("checkSource", () => {
  it.effect("serves the checked example as the authoring guide's", () =>
    Effect.gen(function* guideExample() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      expect(
        yield* fs.readFileString(
          yield* path.fromFileUrl(
            new URL("fixtures/build/hn-top.ts", import.meta.url)
          )
        )
      ).toBe(scraperExample);
      expect(scraperGuide).toContain(scraperExample);
      expect(scraperGuide).toContain("@scwrap/platform-apify");

      const options = rowsIn(
        yield* fs.readFileString(
          yield* path.fromFileUrl(
            // oxlint-disable-next-line scwrap-boundaries/test-data-in-fixtures -- The docs are the contract the authoring guide follows, not test data.
            new URL("../../../docs/deploy/releases.md", import.meta.url)
          )
        ),
        "## Deployment.worker",
        "Option"
      ).map(([option]) => option);

      expect(options).toContain("maxRunDuration");
      expect(
        options.filter((option) => !scraperGuide.includes(option ?? ""))
      ).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer))
  );

  it.effect("passes a Scraper that typechecks", () =>
    Effect.gen(function* passes() {
      expect(yield* check((source) => ({ "hn-top.ts": source }))).toEqual({
        diagnostics: "",
        ok: true,
      });
    }).pipe(Effect.provide(NodeServices.layer))
  );

  it.effect(
    "reports the Effect diagnostics of a Release missing a Capability",
    () =>
      Effect.gen(function* reports() {
        const result = yield* check((source) => ({
          "hn-top.ts": source
            .replace(
              "services: FetchHttpClient.layer,",
              "services: Layer.empty,"
            )
            .replace(
              'import { Effect, Schema } from "effect";',
              'import { Effect, Layer, Schema } from "effect";'
            ),
        }));

        expect(result.ok).toBe(false);
        expect(result.diagnostics).toContain("hn-top.ts(45,3): error TS2375");
        expect(result.diagnostics).toContain(
          "Type 'HttpClient' is not assignable to type 'never'."
        );
      }).pipe(Effect.provide(NodeServices.layer))
  );

  it.effect("checks a Scraper split across its own files", () =>
    Effect.gen(function* split() {
      const result = yield* check((source) => {
        const [head = "", rest = ""] = source.split('\nconst api = "');
        const [imports = ""] = head.split("\n\nconst Story");

        return {
          "src/definition.ts": head
            .replace("const HnTop", "export const HnTop")
            .replace("const Story", "export const Story"),
          "src/release.ts": `${imports}\nimport { HnTop, Story } from "./definition.ts";\n\nconst api = "${rest}`,
        };
      });

      expect(result).toEqual({ diagnostics: "", ok: true });
    }).pipe(Effect.provide(NodeServices.layer))
  );

  it.effect(
    "inspects the bundled layers by provider and resolved name, ignoring comments and import spelling",
    () =>
      Effect.gen(function* bundles() {
        const result = yield* check(
          (source) => ({
            "hn-top.ts": `import { apifyProxy as proxy } from "@scwrap/platform-apify";
import { Layer } from "effect";
// browserUse({ connection: "unused" });
${source.replace("services: FetchHttpClient.layer,", 'services: Layer.mergeAll(FetchHttpClient.layer, proxy({ connection: ["e", "u"].join("") }), proxy()),')}`,
          }),
          "hn-top.ts"
        );

        expect(result.ok).toBe(true);
        expect(result.code).toContain('from"scwrap-sdk.mjs"');
        expect(result.code).toContain("hacker-news.firebaseio.com");

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const file = yield* fs.makeTempFileScoped({ suffix: ".mjs" });

        yield* fs.writeFileString(file, (yield* buildSharedModule()).content);

        const sdk = inspectionSdk.replaceAll(
          "./original-sdk.mjs",
          (yield* path.toFileUrl(file)).href
        );

        const sdkUrl = `data:text/javascript;base64,${Buffer.from(sdk).toString("base64")}`;
        const code = `${result.code?.replaceAll("scwrap-sdk.mjs", sdkUrl)}\nimport {Connection as inspected} from "${sdkUrl}"; export const requirements = inspected.requirements();`;

        const loaded = yield* Effect.promise(
          // oxlint-disable-next-line typescript/promise-function-async, anti-slop/no-unknown-returns -- Dynamic import is a Promise boundary; decode the namespace below.
          (): Promise<unknown> =>
            import(
              `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
            )
        );

        expect(
          yield* Schema.decodeUnknownEffect(
            Schema.Struct({ requirements: ConnectionRequirements })
          )(loaded)
        ).toEqual({
          requirements: [
            { name: "eu", provider: "apify-proxy" },
            { name: "default", provider: "apify-proxy" },
          ],
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  );

  it.effect("typechecks and bundles the curated cheerio package", () =>
    Effect.gen(function* curated() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const storyTitle = yield* fs.readFileString(
        yield* path.fromFileUrl(
          new URL("fixtures/build/story-title.ts", import.meta.url)
        )
      );

      const result = yield* check(
        (source) => ({
          "hn-top.ts": `import { storyTitle } from "./story-title.ts";\n${source.replace(
            "Story),",
            "Story).pipe(Effect.map((story) => ({ ...story, title: storyTitle(story.title) }))),"
          )}`,
          "story-title.ts": storyTitle,
        }),
        "hn-top.ts"
      );

      expect(result.diagnostics).toBe("");
      expect(result.ok).toBe(true);
      expect(result.code).toContain("cheerio");
    }).pipe(Effect.provide(NodeServices.layer))
  );

  it.effect("refuses packages outside effect, the SDKs and cheerio", () =>
    Effect.gen(function* refuses() {
      const result = yield* check((source) => ({
        "hn-top.ts": `import jpeg from "jpeg-js";\nimport { selectAll } from "cheerio-select";\n${source}`,
      }));

      expect(result.ok).toBe(false);
      expect(result.diagnostics).toMatch(
        /^Imports jpeg-js, cheerio-select\. .*cheerio 1\.2\.0/u
      );
    }).pipe(Effect.provide(NodeServices.layer))
  );

  it.effect("refuses relative imports outside the submitted files", () =>
    Effect.gen(function* escapes() {
      expect(
        yield* check((source) => ({
          "hn-top.ts": `import "../../package.json";\n${source}`,
        }))
      ).toEqual({
        diagnostics: "Imports outside the submitted files: ../../package.json",
        ok: false,
      });
    }).pipe(Effect.provide(NodeServices.layer))
  );
});
