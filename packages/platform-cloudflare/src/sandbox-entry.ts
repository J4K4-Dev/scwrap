export const sandboxEntry = `
import { WorkerEntrypoint } from "cloudflare:workers";
import * as release from "./release.mjs";
import { Context, Crypto, Effect, Option, Stream } from "scwrap-sdk.mjs";
import { definitionContract } from "./release-contract.js";
import { requestLimit, sandboxFrames } from "./release-sandbox.js";

const cryptoService = Crypto.make({
  randomBytes: size => crypto.getRandomValues(new Uint8Array(size)),
  digest: (algorithm, bytes) => Effect.promise(() => crypto.subtle.digest(algorithm, bytes).then(value => new Uint8Array(value))),
});
const context = Context.make(Crypto.Crypto, cryptoService);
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
  run(input, runId, stopRequested, trace) {
    const stop = stopRequested?.dup?.() ?? stopRequested;
    const limit = requestLimit();
    globalThis.fetch = limit.watching(globalThis.fetch.bind(globalThis));
    const frames = sandboxFrames(release, input, {credentials:limit.credentials(this.env.CREDENTIALS),requestLimit:limit,runId,settings:JSON.parse(this.env.CONFIG),stopRequested:stop,traces:this.env.TRACES?{desk:this.env.TRACES,protocol:this.env.TRACES_PROTOCOL,parent:trace??{}}:undefined});
    return Stream.toReadableStreamWith(Stream.encodeText(frames).pipe(Stream.ensuring(Effect.sync(() => stop?.[Symbol.dispose]?.()))), context);
  }
}

export default {
  fetch() {
    return new Response(null, {status:404});
  },
};
`;
