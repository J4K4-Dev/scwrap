import sdkContract from "./sdk-contract.json" with { type: "json" };

export const deprecatedSharedExports: Readonly<Record<string, string>> =
  sdkContract.deprecated;

export const sharedNamedExports = {
  "effect/ai": [
    "AiError",
    "DecisionModel",
    "McpProtocol",
    "McpServer",
    "Model",
    "Tool",
    "Toolkit",
  ],
  "effect/observability": ["OtlpSerialization", "OtlpTracer"],
} as const;

export const sharedWholeModules = [
  "effect",
  "effect/encoding",
  "effect/http",
  "effect/http-api",
] as const;

export const sharedSource = [
  'export * from "@scwrap/domain";',
  ...sharedWholeModules.map(
    (specifier) => `export * from ${JSON.stringify(specifier)};`
  ),
  ...Object.entries(sharedNamedExports).map(
    ([specifier, names]) =>
      `export { ${names.join(", ")} } from ${JSON.stringify(specifier)};`
  ),
].join("\n");
