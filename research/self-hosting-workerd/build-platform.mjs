import { writeFileSync } from "node:fs";
import { Effect } from "effect";
import { Digest } from "effect/crypto";
import { buildPlatform } from "../../packages/platform-cloudflare/dist/platform-build.js";
const out = process.argv[2];
const { modules, metadata } = await Effect.runPromise(buildPlatform().pipe(Effect.provide(Digest.layerWebCrypto)));
for (const m of modules) writeFileSync(`${out}/${m.name}`, m.content);
console.log(JSON.stringify(metadata), modules.map((m) => `${m.name} ${m.content.length}`));
