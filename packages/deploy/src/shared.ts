import sdkContract from "./sdk-contract.json" with { type: "json" };

export const deprecatedSharedExports: Readonly<Record<string, string>> =
  sdkContract.deprecated;

export const sharedNamedExports = {
  "effect/crypto": ["Digest", "SecureRandom"],
  "effect/rpc": [
    "Rpc",
    "RpcClient",
    "RpcClientError",
    "RpcGroup",
    "RpcMessage",
    "RpcMiddleware",
    "RpcSchema",
    "RpcSerialization",
    "RpcServer",
    "RpcTest",
    "RpcWorker",
  ],
} as const;

export const sharedWholeModules = [
  "effect",
  "effect/ai",
  "effect/encoding",
  "effect/http",
  "effect/http-api",
  "effect/observability",
  "effect/persistence",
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
