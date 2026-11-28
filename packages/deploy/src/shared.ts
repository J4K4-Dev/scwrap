import sdkContract from "./sdk-contract.json" with { type: "json" };

export const deprecatedSharedExports: Readonly<Record<string, string>> =
  sdkContract.deprecated;

export const sharedNamedExports = {
  "effect/ai": ["McpProtocol", "McpServer", "Tool", "Toolkit"],
  "effect/observability": ["OtlpSerialization", "OtlpTracer"],
} as const;

export const sharedSource = [
  'export * from "@scwrap/domain";',
  'export { Browser } from "@scwrap/browser";',
  'export * from "effect";',
  'export * from "effect/encoding";',
  'export * from "effect/http";',
  ...Object.entries(sharedNamedExports).map(
    ([specifier, names]) =>
      `export { ${names.join(", ")} } from ${JSON.stringify(specifier)};`
  ),
].join("\n");
