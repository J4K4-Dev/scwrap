import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Redacted, Schema } from "effect";

import packageJson from "../package.json" with { type: "json" };
import { buildSharedModule, createDeployer } from "../src/client.js";
import {
  missingSharedImports,
  sharedExportsOf,
  sharedImportsOf,
} from "../src/protocol.js";
import sdkContract from "../src/sdk-contract.json" with { type: "json" };

interface Contract {
  readonly exports: readonly string[];
  readonly deprecated: Readonly<Record<string, string>>;
  readonly removed: Readonly<
    Record<string, { readonly deprecated: string; readonly removed: string }>
  >;
}

const versionOrder = (a: string, b: string) => {
  const [left, right] = [a, b].map((version) => version.split(".").map(Number));

  for (let index = 0; index < 3; index += 1) {
    const difference = (left?.[index] ?? 0) - (right?.[index] ?? 0);

    if (difference !== 0) {
      return difference;
    }
  }

  return 0;
};

const violations = (contract: Contract, version: string) => [
  ...Object.entries(contract.deprecated).flatMap(([name, since]) => [
    ...(contract.exports.includes(name)
      ? []
      : [`${name} is deprecated but no longer exported`]),
    ...(versionOrder(since, version) > 0
      ? [`${name} is deprecated in a version after ${version}`]
      : []),
  ]),
  ...Object.entries(contract.removed).flatMap(
    ([name, { deprecated, removed }]) => [
      ...(contract.exports.includes(name)
        ? [`${name} is removed but exported`]
        : []),
      ...(versionOrder(deprecated, removed) < 0
        ? []
        : [`${name} was removed without a version deprecating it first`]),
      ...(versionOrder(removed, version) > 0
        ? [`${name} is removed in a version after ${version}`]
        : []),
    ]
  ),
];

const loadModule = (code: string) =>
  Effect.promise(
    // oxlint-disable-next-line typescript/promise-function-async, anti-slop/no-unknown-returns -- Dynamic import is a Promise I/O boundary; the namespace is decoded immediately below.
    (): Promise<unknown> =>
      import(
        `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
      )
  ).pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown))
    ),
    Effect.orDie
  );

it.effect(
  "scwrap-sdk.mjs exports exactly the names its contract lists, and the controller reads the same names",
  () =>
    Effect.gen(function* exportsMatch() {
      const shared = yield* buildSharedModule();
      const linked = Object.keys(yield* loadModule(shared.content)).toSorted();

      expect(linked, "Update src/sdk-contract.json: exports changed").toEqual(
        sdkContract.exports
      );
      expect([...(sharedExportsOf(shared.content) ?? [])].toSorted()).toEqual(
        linked
      );
    })
);

it("a name leaves scwrap-sdk.mjs only after one version that deprecates it", () => {
  expect(violations(sdkContract, packageJson.version)).toEqual([]);

  expect(
    violations(
      {
        deprecated: {},
        exports: ["Kept"],
        removed: { Gone: { deprecated: "0.2.0", removed: "0.2.0" } },
      },
      "0.2.0"
    )
  ).toEqual(["Gone was removed without a version deprecating it first"]);
  expect(
    violations(
      {
        deprecated: { Old: "0.2.0" },
        exports: [],
        removed: { Gone: { deprecated: "0.1.0", removed: "0.2.0" } },
      },
      "0.2.0"
    )
  ).toEqual(["Old is deprecated but no longer exported"]);
});

it.effect(
  "reads the names a built Release imports from scwrap-sdk.mjs and finds the ones a platform lacks",
  () =>
    Effect.gen(function* releaseImports() {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const module = `${directory}/release.mjs`;

      yield* fs.writeFileString(
        module,
        `import { Effect, Schema as S } from "effect";
import { Scraper } from "@scwrap/domain";
import { Tool } from "effect/ai";
export default { definition: {}, stream: undefined, revision: "v1", used: [Effect.void, S.String, Scraper.make, Tool.make] };`
      );

      const { artifact } = yield* createDeployer({
        instance: "https://instance.example",
        token: Redacted.make("unused"),
      }).prepare({ id: "release", module: `file://${module}`, revision: "v1" });

      expect([...sharedImportsOf(artifact.code)].toSorted()).toEqual([
        "AiError",
        "DecisionModel",
        "Effect",
        "McpProtocol",
        "McpServer",
        "Model",
        "Schema",
        "Scraper",
        "Tool",
        "Toolkit",
      ]);
      expect(
        missingSharedImports(artifact.code, new Set(sdkContract.exports))
      ).toEqual([]);
      expect(
        missingSharedImports(
          artifact.code,
          new Set(sdkContract.exports.filter((name) => name !== "Tool"))
        )
      ).toEqual(["Tool"]);
    }).pipe(Effect.provide(NodeServices.layer))
);
