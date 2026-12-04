export const sandboxEntry = `
import { WorkerEntrypoint } from "cloudflare:workers";
import * as release from "./release.mjs";
import { Context, Crypto, Digest, Effect, Layer, Option, SecureRandom, Stream } from "scwrap-sdk.mjs";
import { definitionContract } from "./release-contract.js";
import { requestLimit, sandboxFrames } from "./release-sandbox.js";

const cryptoService = Crypto.make({
  randomBytes: size => crypto.getRandomValues(new Uint8Array(size)),
  digest: (algorithm, bytes) => Effect.promise(() => crypto.subtle.digest(algorithm, bytes).then(value => new Uint8Array(value))),
});
const context = Context.add(Effect.runSync(Effect.scoped(Layer.build(Layer.mergeAll(SecureRandom.layerWebCrypto, Digest.layerWebCrypto)))), Crypto.Crypto, cryptoService);
const run = effect => Effect.runPromise(effect.pipe(Effect.provideContext(context)));
const contract = () => definitionContract(release.definition);

export class Release extends WorkerEntrypoint {
  async checkInput(input) {
    return Option.getOrNull(await run(contract().checkInput(input)));
  }
  async schemas() {
    return run(contract().schemas);
  }
  maxRunDuration() {
    return release.maxRunDuration ?? null;
  }
  identity() {
    return {id:release.definition?.requests?.keys?.().next().value ?? null,revision:release.revision ?? null,maxRunDuration:release.maxRunDuration ?? null};
  }
  run(input, {runId, settings, credentials, stopRequested, trace, traces, tracesProtocol}) {
    const stop = stopRequested?.dup?.() ?? stopRequested;
    const limit = requestLimit();
    const frames = sandboxFrames(release, input, {credentials:limit.credentials(credentials),requestLimit:limit,runId,settings,stopRequested:stop,traces:traces?{desk:traces,protocol:tracesProtocol,parent:trace??{}}:undefined});
    return Stream.toReadableStreamWith(Stream.encodeText(frames).pipe(Stream.ensuring(Effect.sync(() => stop?.[Symbol.dispose]?.()))), context);
  }
}

export default {
  fetch() {
    return new Response(null, {status:404});
  },
};
`;
