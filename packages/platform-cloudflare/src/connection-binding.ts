import {
  ConnectionName,
  ConnectionProvider,
  digest,
} from "@scwrap/deploy/protocol";
import { Effect, Schema } from "effect";

export const sharedOwner = "*";

export const connectionBinding = Effect.fnUntraced(function* connectionBinding(
  provider: typeof ConnectionProvider.Type,
  owner: string,
  name: string
) {
  const hash = yield* digest(`${provider}/${owner}/${name}`).pipe(Effect.orDie);

  return `CONNECTION_${hash.slice(0, 52).toUpperCase()}`;
});

export const StoredConnection = Schema.fromJsonString(
  Schema.Struct({
    name: ConnectionName,
    owner: Schema.String,
    provider: ConnectionProvider,
    secret: Schema.Record(Schema.String, Schema.String),
    shared: Schema.Boolean,
  })
);
