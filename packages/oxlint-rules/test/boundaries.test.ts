import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { RuleTester } from "oxlint/plugins-dev";

import boundaries from "../src/boundaries.ts";

RuleTester.describe = (name, run) => {
  void describe(name, run);
};

RuleTester.it = (name, run) => {
  void it(name, run);
};

const tester = new RuleTester();

const crossLayerImports = boundaries.rules["no-cross-layer-imports"];

const coreAdapters = boundaries.rules["no-core-adapters"];

assert.ok(crossLayerImports);

assert.ok(coreAdapters);

const imports = [
  'import { Deployment } from "@scwrap/deploy";',
  'export { Deployment } from "@scwrap/deploy";',
  'export * from "@scwrap/deploy/client";',
  'const deployment = import("@scwrap/deploy");',
  'type Release = import("@scwrap/deploy").Release;',
  'import deployment = require("@scwrap/deploy");',
  'import { Deployment } from "../../deploy/src/index.js";',
];

tester.run("no-cross-layer-imports", crossLayerImports, {
  invalid: ["earthquakes", "kitchen-sink"].flatMap((scraper) =>
    imports.map((code) => ({
      code,
      errors: [{ messageId: "scraperDeployment" }],
      filename: `packages/${scraper}/src/index.ts`,
    }))
  ),
  valid: [
    ...imports.map((code) => ({
      code,
      filename: "apps/infra/src/instance-earthquakes.ts",
    })),
    {
      code: 'import { Scraper } from "@scwrap/domain";',
      filename: "packages/earthquakes/src/index.ts",
    },
    {
      code: 'import { createDeployer } from "@scwrap/deploy/client";',
      filename: "packages/platform-cloudflare/src/deployments.ts",
    },
    {
      code: 'import { other } from "@scwrap/deploy-other";',
      filename: "packages/kitchen-sink/src/index.ts",
    },
  ],
});

tester.run("no-core-adapters", coreAdapters, {
  invalid: [
    'type Api = import("effect/http-api").HttpApi;',
    'import adapter = require("@scwrap/deploy");',
  ].map((code) => ({
    code,
    errors: [{ messageId: "domainAdapter" }],
    filename: "packages/domain/src/index.ts",
  })),
  valid: [
    {
      code: 'type Client = import("effect/http").HttpClient;',
      filename: "packages/domain/src/index.ts",
    },
  ],
});
