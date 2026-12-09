import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HttpRouter } from "effect/http";

import { FieldRead, formFields, readField } from "../src/client/schema-form.js";
import { route } from "../src/route.js";

const get = Effect.fn(function* get(prefix: `/${string}`, path: string) {
  const { dispose, handler } = HttpRouter.toWebHandler(route(prefix), {
    disableLogger: true,
  });

  const response = yield* Effect.tryPromise(
    handler.bind(null, new Request(`https://instance.test${path}`), undefined)
  );

  const body = yield* Effect.tryPromise(response.text.bind(response));

  yield* Effect.tryPromise(dispose);

  return { body, response };
});

describe("route", () => {
  it.effect("serves the page and its assets under the mounted prefix", () =>
    Effect.gen(function* servesAssets() {
      const page = yield* get("/console", "/console/");
      const script = yield* get("/console", "/console/app.js");
      const missing = yield* get("/console", "/console/secrets.json");
      const bare = yield* get("/console", "/console");
      const outside = yield* get("/console", "/consoleapp.js");

      expect(page.response.status).toBe(200);
      expect(page.body).toContain("app.js");
      expect(page.response.headers.get("content-security-policy")).toContain(
        "script-src 'self'"
      );
      expect(script.response.headers.get("content-type")).toMatch(
        /^text\/javascript/u
      );
      expect(missing.response.status).toBe(404);
      expect(bare.body).toBe(page.body);
      expect(outside.response.status).toBe(404);
    })
  );
});

const inputSchema = {
  $ref: "#/definitions/Input",
  definitions: {
    Input: {
      properties: {
        limit: { maximum: 10, minimum: 1, type: "integer" },
        period: { enum: ["day", "week"], type: "string" },
        region: { pattern: "^[a-z]+$", type: "string" },
      },
      required: ["limit"],
      type: "object",
    },
  },
};

describe("form", () => {
  const fields = formFields(inputSchema) ?? [];
  const byName = new Map(fields.map((form) => [form.name, form]));

  const read = (name: string, text: string) => {
    const form = byName.get(name);

    if (form === undefined) {
      throw new Error(`no field ${name}`);
    }

    return readField(form, text);
  };

  it("derives one field per property through a $ref", () => {
    expect(
      fields.map(({ kind, name, optional }) => [name, kind, optional])
    ).toEqual([
      ["limit", "number", false],
      ["period", "select", true],
      ["region", "string", true],
    ]);
  });

  it("reads numbers as numbers within the declared bounds", () => {
    expect(read("limit", " 7 ")).toEqual(FieldRead.Value({ value: 7 }));
    expect(read("limit", "11")).toEqual(
      FieldRead.Invalid({ reason: "out of range" })
    );
    expect(read("limit", "2.5")).toEqual(
      FieldRead.Invalid({ reason: "not a whole number" })
    );
    expect(read("limit", "")).toEqual(
      FieldRead.Invalid({ reason: "required" })
    );
  });

  it("omits empty optional fields and checks patterns", () => {
    expect(read("region", "")._tag).toBe("Omit");
    expect(read("region", "Berlin")._tag).toBe("Invalid");
    expect(read("region", "berlin")).toEqual(
      FieldRead.Value({ value: "berlin" })
    );
  });
});
