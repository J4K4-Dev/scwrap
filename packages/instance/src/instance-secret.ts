import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Config, Effect, Option, Redacted, Schedule, Schema } from "effect";
import { Digest } from "effect/crypto";
import { Hex } from "effect/encoding";

import {
  InstanceInfrastructureError,
  instanceRequest as request,
  instanceResponse as decode,
} from "./instance-api.js";

interface SecretProps {
  readonly accountId: string;
  readonly secretName: string;
  readonly variable: string;
  readonly digest: string;
}

interface SecretAttributes extends SecretProps {
  readonly storeId: string;
  readonly secretId: string;
}

type SecretResource = Resource<
  "Scwrap.InstanceSecret",
  SecretProps,
  SecretAttributes
>;

export const InstanceSecret = Resource<SecretResource>("Scwrap.InstanceSecret");

const StoreSecret = Schema.Struct({ id: Schema.String, name: Schema.String });

export const instanceSecretDigest = Effect.fn("InstanceSecret.digest")(
  function* digest(variable: string) {
    const value = yield* Config.Redacted(variable);

    const bytes = yield* (yield* Digest.Digest).digest(
      Digest.sha256,
      new TextEncoder().encode(Redacted.value(value))
    );

    return Hex.encode(bytes);
  }
);

const accountStore = Effect.fn("InstanceSecret.store")(function* store(
  accountId: string
) {
  const stores = yield* request(accountId, "GET", "/secrets_store/stores").pipe(
    Effect.flatMap(decode(Schema.Array(Schema.Struct({ id: Schema.String }))))
  );

  const [only, ...others] = stores;

  if (only === undefined || others.length > 0) {
    return yield* new InstanceInfrastructureError({
      message: `Account ${accountId} has ${stores.length} Secrets Stores; an instance secret needs exactly one.`,
    });
  }

  return only.id;
});

const secretValue = Effect.fn("InstanceSecret.value")(function* secretValue(
  props: SecretProps
) {
  const value = yield* Config.Redacted(props.variable);

  if ((yield* instanceSecretDigest(props.variable)) !== props.digest) {
    return yield* Effect.die(
      `${props.variable} changed after planning. Plan the instance again before applying it.`
    );
  }

  return Redacted.value(value);
});

const secretsPath = (storeId: string) =>
  `/secrets_store/stores/${encodeURIComponent(storeId)}/secrets`;

export const instanceSecretProvider = Provider.succeed(InstanceSecret, {
  delete: Effect.fn("InstanceSecret.delete")(function* remove({ output }) {
    yield* request(
      output.accountId,
      "DELETE",
      `${secretsPath(output.storeId)}/${encodeURIComponent(output.secretId)}`
    );
  }),
  diff: ({ news, olds }) =>
    Effect.succeed(
      isResolved(news) &&
        (news.accountId !== olds.accountId ||
          news.secretName !== olds.secretName)
        ? { action: "replace" }
        : undefined
    ),
  read: Effect.fn("InstanceSecret.read")(function* read({ output }) {
    if (output === undefined) {
      return output;
    }

    const response = yield* request(
      output.accountId,
      "GET",
      `${secretsPath(output.storeId)}/${encodeURIComponent(output.secretId)}`
    );

    return response.status === 404
      ? Option.getOrUndefined(Option.none<SecretAttributes>())
      : output;
  }),
  reconcile: Effect.fn("InstanceSecret.reconcile")(function* reconcile({
    news,
  }) {
    const value = yield* secretValue(news);
    const storeId = yield* accountStore(news.accountId);

    const existing = (yield* request(
      news.accountId,
      "GET",
      `${secretsPath(storeId)}?per_page=100&search=${encodeURIComponent(news.secretName)}`
    ).pipe(Effect.flatMap(decode(Schema.Array(StoreSecret))))).find(
      (secret) => secret.name === news.secretName
    );

    if (existing !== undefined) {
      yield* request(
        news.accountId,
        "PATCH",
        `${secretsPath(storeId)}/${encodeURIComponent(existing.id)}`,
        { scopes: ["workers"], value }
      );

      return { ...news, secretId: existing.id, storeId };
    }

    const [created] = yield* request(
      news.accountId,
      "POST",
      secretsPath(storeId),
      [{ name: news.secretName, scopes: ["workers"], value }]
    ).pipe(Effect.flatMap(decode(Schema.Array(StoreSecret))));

    if (created === undefined) {
      return yield* new InstanceInfrastructureError({
        message: `Creating ${news.secretName} returned no secret. Inspect the store before retrying.`,
      });
    }

    yield* request(
      news.accountId,
      "GET",
      `${secretsPath(storeId)}/${encodeURIComponent(created.id)}`
    ).pipe(
      Effect.flatMap(decode(Schema.Struct({ status: Schema.String }))),
      Effect.filterOrFail(
        ({ status }) => status === "active",
        () =>
          new InstanceInfrastructureError({
            message: `${news.secretName} did not become active.`,
          })
      ),
      Effect.retry({ schedule: Schedule.spaced("1 second"), times: 30 })
    );

    return { ...news, secretId: created.id, storeId };
  }),
});
