import { ConnectionName, digest } from "@scwrap/deploy/protocol";
import { Clock, Effect, Schema, Semaphore } from "effect";
import { SecureRandom } from "effect/crypto";
import { Base64Url } from "effect/encoding";

import { DeploymentError } from "./deployment-error.js";
import type { DeploymentStateStore } from "./deployment-service.js";
import { githubReleases } from "./github-releases.js";

const Source = Schema.fromJsonString(
  Schema.Struct({
    deployHash: Schema.String,
    name: ConnectionName,
    pending: Schema.optionalKey(
      Schema.Struct({ expiresAt: Schema.Finite, hash: Schema.String })
    ),
    private: Schema.Boolean,
    repository: Schema.String,
  })
);

export const randomSecret = SecureRandom.SecureRandom.use((random) =>
  random.randomBytes(32)
).pipe(
  Effect.map(Base64Url.encode),
  Effect.provide(SecureRandom.layerWebCrypto)
);

const error = (status: number, message: string) =>
  new DeploymentError({ message, status });

const hash = (value: string) =>
  digest(value).pipe(Effect.mapError(() => error(503, "Digest failed")));

const decode = (value: string) =>
  Schema.decodeEffect(Source)(value).pipe(
    Effect.mapError(() => error(500, "Invalid stored GitHub source"))
  );

const prefix = "github-source:";

const updateTokenKey = "github-public-update-token";

const validToken = (token: string) =>
  /^[!-~]+$/u.test(token)
    ? Effect.void
    : Effect.fail(error(400, "Invalid GitHub token"));

interface Invitation {
  readonly expiresAt?: number;
  readonly link?: string;
}

const validCommit = (commit: string) =>
  /^[a-f0-9]{40}$/u.test(commit)
    ? Effect.void
    : Effect.fail(error(400, "Expected a full Git commit"));

export const githubSources = (store: DeploymentStateStore) => {
  const lock = Semaphore.makeUnsafe(1);

  const invite = Effect.fnUntraced(function* invite(entry: typeof Source.Type) {
    const link = yield* randomSecret;
    const expiresAt = (yield* Clock.currentTimeMillis) + 30 * 60_000;
    const invitation = { expiresAt, hash: yield* hash(link) };

    yield* store.put(
      prefix + entry.name,
      JSON.stringify({ ...entry, pending: invitation })
    );

    return { expiresAt, link };
  });

  const all = store
    .list(prefix)
    .pipe(
      Effect.flatMap((entries) =>
        Effect.forEach(Object.values(entries), decode)
      )
    );

  const source = Effect.fnUntraced(function* source(name: string) {
    const value = yield* store.get(prefix + name);

    if (value === undefined) {
      return yield* error(404, "Unknown GitHub source");
    }

    return yield* decode(value);
  });

  const pending = Effect.fnUntraced(function* pending(link: string) {
    const supplied = yield* hash(link);
    const entry = (yield* all).find((item) => item.pending?.hash === supplied);

    if (
      entry?.pending === undefined ||
      (yield* Clock.currentTimeMillis) >= entry.pending.expiresAt
    ) {
      return yield* error(
        410,
        "This link expired or was already used. Ask the instance admin for a new link."
      );
    }

    return entry;
  });

  const releases = Effect.fnUntraced(function* releases(
    name: string,
    commit: string,
    operation: "check" | "release"
  ) {
    yield* validCommit(commit);
    const entry = yield* source(name);

    if (!entry.private) {
      const token =
        operation === "check" ? yield* store.get(updateTokenKey) : undefined;

      return githubReleases(entry.repository, token === "" ? undefined : token);
    }

    const token = yield* store.get(`github-secret:${name}`);

    if (token === undefined) {
      return yield* error(409, "GitHub source is not connected");
    }

    return githubReleases(entry.repository, token);
  });

  return {
    add: Effect.fnUntraced(function* add({
      name,
      repository,
      connection,
    }: {
      readonly name: string;
      readonly repository: string;
      readonly connection?: string | undefined;
    }) {
      if (
        !Schema.is(ConnectionName)(name) ||
        !/^[a-z0-9-]+\/[a-z0-9_.-]+$/iu.test(repository) ||
        /\/\.{1,2}$/u.test(repository) ||
        (connection !== undefined && connection !== `github:${name}`)
      ) {
        return yield* error(400, "Invalid GitHub source");
      }

      const value = yield* store.get(prefix + name);
      const previous = value === undefined ? undefined : yield* decode(value);
      const isPrivate = connection !== undefined;

      if (
        previous !== undefined &&
        (previous.repository.toLowerCase() !== repository.toLowerCase() ||
          previous.private !== isPrivate)
      ) {
        return yield* error(409, "GitHub source already bound");
      }

      const deployToken = yield* randomSecret;

      const entry: typeof Source.Type = {
        deployHash: yield* hash(deployToken),
        name,
        private: isPrivate,
        repository,
      };

      let invitation: Invitation = {};

      if (
        isPrivate &&
        (previous === undefined || previous.pending !== undefined)
      ) {
        invitation = yield* invite(entry);
      } else {
        yield* store.put(prefix + name, JSON.stringify(entry));
      }

      return { deployToken, name, repository, ...invitation };
    }, lock.withPermits(1)),
    authorize: Effect.fnUntraced(function* authorize(
      deployToken: string,
      repository: string,
      commit?: string
    ) {
      const supplied = yield* hash(deployToken);
      const entry = (yield* all).find((item) => item.deployHash === supplied);

      if (
        entry === undefined ||
        entry.repository.toLowerCase() !== repository.toLowerCase()
      ) {
        return yield* error(403, "Invalid GitHub deployment");
      }

      if (commit !== undefined) {
        yield* validCommit(commit);
      }

      return entry.name;
    }),
    check: Effect.fnUntraced(function* check(name: string, commit: string) {
      return yield* (yield* releases(name, commit, "check")).check(commit);
    }),
    connect: Effect.fnUntraced(function* connect(link: string, token: string) {
      const entry = yield* pending(link);

      yield* validToken(token);

      return yield* store.commit({
        [prefix + entry.name]: JSON.stringify({ ...entry, pending: undefined }),
        [`github-secret:${entry.name}`]: token,
      });
    }, lock.withPermits(1)),
    pendingRepository: (link: string) =>
      pending(link).pipe(Effect.map((entry) => entry.repository)),
    reconnect: Effect.fnUntraced(function* reconnect(name: string) {
      const entry = yield* source(name);

      if (!entry.private) {
        return yield* error(409, "Only private GitHub sources can reconnect");
      }

      return yield* invite(entry);
    }, lock.withPermits(1)),
    release: Effect.fnUntraced(function* release(name: string, commit: string) {
      return yield* (yield* releases(name, commit, "release")).release(commit);
    }),
    repository: (name: string) =>
      source(name).pipe(Effect.map((entry) => entry.repository)),
    setUpdateToken: Effect.fnUntraced(function* setUpdateToken(
      token: string | null
    ) {
      if (token !== null) {
        yield* validToken(token);
      }

      yield* store.put(updateTokenKey, token ?? "");

      return { configured: token !== null };
    }),
  };
};
