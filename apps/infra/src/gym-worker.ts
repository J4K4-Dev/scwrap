import {
  cloudflareTurnstile,
  GymStore,
  gymHandler,
  RunRecord,
} from "@scwrap/gym";
import { Effect, Layer, Option, Redacted, Schema } from "effect";
import { HttpEffect } from "effect/http";

interface GymState {
  readonly storage: {
    readonly list: (options: {
      readonly prefix: string;
    }) => Promise<Map<string, string>>;
    readonly put: (key: string, value: string) => Promise<void>;
    readonly delete: (key: string) => Promise<boolean>;
  };
}

export interface GymEnv {
  readonly GYM: {
    readonly getByName: (name: string) => {
      readonly fetch: (request: Request) => Promise<Response>;
    };
  };
  readonly GYM_MODE: string;
  readonly TURNSTILE_SITE_KEY?: string;
  readonly TURNSTILE_SECRET?: string;
}

const SavedRun = Schema.fromJsonString(RunRecord);

const handlerFor = (state: GymState, env: GymEnv) => {
  const persistence = Effect.promise(
    // oxlint-disable-next-line typescript/promise-function-async -- Durable Object storage is a Promise boundary.
    () => state.storage.list({ prefix: "run:" })
  ).pipe(
    Effect.flatMap((stored) =>
      Effect.forEach(stored.values(), (json) =>
        Schema.decodeUnknownEffect(SavedRun)(json).pipe(Effect.option)
      )
    ),
    Effect.map((decoded) =>
      GymStore.memory({
        remove: (id) =>
          Effect.promise(
            // oxlint-disable-next-line typescript/promise-function-async -- Durable Object storage is a Promise boundary.
            () => state.storage.delete(`run:${id}`)
          ),
        save: (run) =>
          Schema.encodeEffect(SavedRun)(run).pipe(
            Effect.flatMap((json) =>
              Effect.promise(
                // oxlint-disable-next-line typescript/promise-function-async -- Durable Object storage is a Promise boundary.
                () => state.storage.put(`run:${run.id}`, json)
              )
            ),
            Effect.orDie
          ),
        saved: decoded.flatMap(Option.toArray),
      })
    )
  );

  const turnstile =
    env.TURNSTILE_SITE_KEY === undefined || env.TURNSTILE_SECRET === undefined
      ? undefined
      : cloudflareTurnstile(
          env.TURNSTILE_SITE_KEY,
          Redacted.make(env.TURNSTILE_SECRET)
        );

  const app = gymHandler({
    mode: env.GYM_MODE === "cloudflare" ? "cloudflare" : "simulated",
    turnstile,
  });

  return HttpEffect.toWebHandlerLayer(app, Layer.unwrap(persistence)).handler;
};

export class Gym {
  readonly handler: (request: Request) => Promise<Response>;

  constructor(state: GymState, env: GymEnv) {
    this.handler = handlerFor(state, env);
  }

  // oxlint-disable-next-line typescript/promise-function-async -- the Durable Object fetch handler is a Promise boundary.
  fetch(request: Request) {
    return this.handler(request);
  }
}

export default {
  // oxlint-disable-next-line typescript/promise-function-async -- the Worker fetch handler is a Promise boundary.
  fetch: (request: Request, env: GymEnv) =>
    env.GYM.getByName("gym").fetch(request),
};
