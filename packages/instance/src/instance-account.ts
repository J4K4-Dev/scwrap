import { Config, Effect, Option, Schema } from "effect";

import {
  InstanceInfrastructureError,
  instanceRequest as request,
  instanceResponse as decode,
} from "./instance-api.js";

const alchemyStateStore = new Set([
  "alchemy-state-store",
  "AlchemyStateStoreToken",
  "AlchemyStateStoreEncryptionKey",
]);

export const unrelatedResources = (
  workerName: string,
  resources: {
    readonly workers: readonly string[];
    readonly secrets: readonly string[];
  }
) => {
  const ours = (name: string) =>
    alchemyStateStore.has(name) ||
    name === workerName ||
    name.startsWith(`${workerName}-`);

  return {
    secrets: resources.secrets.filter((name) => !ours(name)),
    workers: resources.workers.filter((name) => !ours(name)),
  };
};

const Named = Schema.Array(Schema.Struct({ id: Schema.String }));

const SecretNames = Schema.Array(Schema.Struct({ name: Schema.String }));

export const checkDedicatedAccount = Effect.fn("InstanceAccount.check")(
  function* checkDedicatedAccount(
    accountId: string,
    workerName: string,
    shared?: boolean
  ) {
    const workers = yield* request(accountId, "GET", "/workers/scripts").pipe(
      Effect.flatMap(decode(Named))
    );

    const stores = yield* request(
      accountId,
      "GET",
      "/secrets_store/stores"
    ).pipe(Effect.flatMap(decode(Named)));

    const secrets = yield* Effect.all(
      stores.map((store) =>
        request(
          accountId,
          "GET",
          `/secrets_store/stores/${encodeURIComponent(store.id)}/secrets?per_page=100`
        ).pipe(Effect.flatMap(decode(SecretNames)))
      )
    );

    const unrelated = unrelatedResources(workerName, {
      secrets: secrets.flat().map((secret) => secret.name),
      workers: workers.map((worker) => worker.id),
    });

    const count = unrelated.workers.length + unrelated.secrets.length;

    if (count === 0) {
      return yield* Effect.void;
    }

    const summary = `Account ${accountId} is shared: it holds ${unrelated.workers.length} Workers and ${unrelated.secrets.length} Secrets Store secrets that are not part of ${workerName} (${[...unrelated.workers, ...unrelated.secrets].slice(0, 8).join(", ")}${count > 8 ? ", …" : ""}). The controller's deployment token can replace any of those Workers and bind any of those secrets.`;

    const accepted =
      shared ??
      Option.isSome(
        yield* Config.Literal("accept", "SCWRAP_INSTANCE_SHARED_ACCOUNT").pipe(
          Config.option
        )
      );

    const setting =
      shared === undefined
        ? "SCWRAP_INSTANCE_SHARED_ACCOUNT=accept"
        : "sharedAccount: true";

    if (!accepted) {
      return yield* new InstanceInfrastructureError({
        message: `${summary} Use a dedicated Cloudflare account, or set ${setting} to run in this one anyway.`,
      });
    }

    return yield* Effect.logWarning(
      `${summary} Running anyway because of ${setting}.`
    );
  }
);
