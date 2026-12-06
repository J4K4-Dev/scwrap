import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { RuleTester } from "oxlint/plugins-dev";

import comments from "../src/no-comments.ts";

RuleTester.describe = (name, run) => {
  void describe(name, run);
};

RuleTester.it = (name, run) => {
  void it(name, run);
};

const tester = new RuleTester();

const noComments = comments.rules["no-comments"];

assert.ok(noComments);

tester.run("no-comments", noComments, {
  invalid: [
    "// oxlint-disable-next-line no-debugger\ndebugger;",
    "// \u0040effect-diagnostics-next-line nodeBuiltinImport:off\nconst value = 1;",
    "// @ts-expect-error --   \nconst value = 1;",
    "/** @deprecated */\nconst value = 1;",
  ].map((code) => ({ code, errors: [{ messageId: "directiveReason" }] })),
  valid: [
    "// oxlint-disable-next-line no-debugger -- Exercise the debugger statement.\ndebugger;",
    "// @effect-diagnostics nodeBuiltinImport:off -- Node tooling owns filesystem access.\nconst value = 1;",
    "// @ts-expect-error -- Reject an undeclared error.\nconst value = 1;",
    "/** @deprecated -- Use the replacement API. */\nconst value = 1;",
    '/// <reference types="node" />',
    "/** @type {number} */\nconst value = 1;",
    "// SAFETY: The validated value is a number.\nconst value = 1;",
  ],
});
