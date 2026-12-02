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

const legacyCrypto = [
  'import { Context as LegacyContext, Effect as LegacyEffect } from "effect";',
  'import { SecureRandom as LegacySecureRandom } from "effect/crypto";',
  'const legacyCryptoService = LegacyContext.Service("effect/Crypto");',
  'const legacyUuidFormat = (options) => options?.format === "bytes" ? { format: "bytes" } : undefined;',
  "const legacyCryptoMake = (impl) => {",
  "  const secure = LegacySecureRandom.make(impl.randomBytes);",
  "  const nextDoubleUnsafe = () => { const b = impl.randomBytes(7); return ((b[0] & 31) * 2 ** 48 + b[1] * 2 ** 40 + b[2] * 2 ** 32 + b[3] * 2 ** 24 + b[4] * 2 ** 16 + b[5] * 2 ** 8 + b[6]) / 2 ** 53; };",
  "  const nextIntUnsafe = () => Math.floor(nextDoubleUnsafe() * (Number.MAX_SAFE_INTEGER - Number.MIN_SAFE_INTEGER)) + Number.MIN_SAFE_INTEGER;",
  "  return {",
  '    "~effect/Crypto": "~effect/Crypto",',
  "    nextDoubleUnsafe,",
  "    nextIntUnsafe,",
  "    randomBytes: secure.randomBytes,",
  "    digest: impl.digest,",
  "    random: LegacyEffect.sync(nextDoubleUnsafe),",
  "    randomBoolean: LegacyEffect.sync(() => nextDoubleUnsafe() > 0.5),",
  "    randomInt: LegacyEffect.sync(nextIntUnsafe),",
  "    randomBetween: (min, max) => LegacyEffect.sync(() => min + nextDoubleUnsafe() * (max - min)),",
  "    randomIntBetween: secure.intBetween,",
  "    randomShuffle: secure.shuffle,",
  "    randomUUIDv4: (options) => secure.uuidV4(legacyUuidFormat(options)),",
  "    randomUUIDv7: (options) => secure.uuidV7(legacyUuidFormat(options)),",
  "    randomULID: secure.ulid,",
  "  };",
  "};",
  "export const Crypto = { Crypto: legacyCryptoService, make: legacyCryptoMake };",
];

export const sharedSource = [
  'export * from "@scwrap/domain";',
  ...sharedWholeModules.map(
    (specifier) => `export * from ${JSON.stringify(specifier)};`
  ),
  ...Object.entries(sharedNamedExports).map(
    ([specifier, names]) =>
      `export { ${names.join(", ")} } from ${JSON.stringify(specifier)};`
  ),
  ...legacyCrypto,
].join("\n");
