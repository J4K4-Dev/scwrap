import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Effect } from "effect";
import { bundleRelease } from "../../packages/deploy/dist/client.js";
const [, , source, out] = process.argv;
const { code } = await Effect.runPromise(bundleRelease(pathToFileURL(source).href));
writeFileSync(out, code);
console.log("release bytes", code.length);
