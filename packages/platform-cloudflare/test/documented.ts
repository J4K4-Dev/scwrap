import { NodeServices } from "@effect/platform-node";
import { expect } from "@effect/vitest";
import { Effect, FileSystem, Path, Schema } from "effect";

export const ListedTools = Schema.Struct({
  tools: Schema.Array(
    Schema.Struct({
      annotations: Schema.Struct({ readOnlyHint: Schema.Boolean }),
      description: Schema.String,
      name: Schema.String,
    })
  ),
});

export const rowsIn = (text: string, heading: string, header: string) => {
  const [section = ""] = text
    .slice(text.indexOf(`\n${heading}\n`) + heading.length + 2)
    .split("\n## ");

  const table =
    section
      .split("\n\n")
      .map((block) => block.trim())
      .find((block) => block.startsWith(`| ${header} |`)) ?? "";

  return table
    .split("\n")
    .slice(2)
    .map((row) =>
      row
        .slice(2, -2)
        .split(" | ")
        .map((cell) => /`(?<name>[^`]+)`/u.exec(cell)?.groups?.name ?? cell)
    );
};

export const expectDocumented = Effect.fn("expectDocumented")(
  function* expectDocumented(
    routesPages: readonly string[],
    toolsOfRoute: Readonly<Record<string, readonly string[]>>,
    tools: typeof ListedTools.Type.tools
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const page = Effect.fnUntraced(function* page(name: string) {
      return yield* fs.readFileString(
        path.resolve(
          yield* path.fromFileUrl(
            // oxlint-disable-next-line scwrap-boundaries/test-data-in-fixtures -- The docs are the contract these tests hold the MCP servers to, not test data.
            new URL("../../../docs/instance/", import.meta.url)
          ),
          name
        )
      );
    });

    const routes = (yield* Effect.all(
      routesPages.map((name) => page(name))
    )).flatMap((text) => rowsIn(text, "## Routes", "Request"));

    const documentedTools = rowsIn(yield* page("mcp.md"), "## Tools", "Tool");

    expect(new Set(routes.map(([route]) => route))).toEqual(
      new Set(Object.keys(toolsOfRoute))
    );
    expect(new Set(tools.map(({ name }) => name))).toEqual(
      new Set(Object.values(toolsOfRoute).flat())
    );
    expect(
      Object.fromEntries(
        documentedTools.map(([name, , readOnly]) => [name, readOnly === "Yes"])
      )
    ).toEqual(
      Object.fromEntries(
        tools.map(({ annotations, name }) => [name, annotations.readOnlyHint])
      )
    );
  },
  Effect.provide(NodeServices.layer)
);
