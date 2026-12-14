import { digest } from "@scwrap/deploy/protocol";
import { Effect, Schema } from "effect";

import {
  DeploymentError,
  deploymentService,
} from "../src/deployment-service.js";
import type {
  DeploymentArtifacts,
  DeploymentCloud,
  DeploymentStateStore,
} from "../src/deployment-service.js";

const unexpected = () => Effect.die("Unexpected GitHub operation");

export const unusedSources = {
  add: unexpected,
  authorize: unexpected,
  check: unexpected,
  connect: unexpected,
  pendingRepository: unexpected,
  reconnect: unexpected,
  release: unexpected,
  repository: unexpected,
  setUpdateToken: unexpected,
};

export const platform = {
  metadata: { compatibility_date: "2026-11-12" },
  modules: [
    { content: "export default {}", name: "main.mjs" },
    { content: "export const sdk=1", name: "scwrap-sdk.mjs" },
  ],
};

export const harness = Effect.fn("harness")(function* harness() {
  const records = new Map<string, string>();
  const artifacts = new Map<string, string | Uint8Array>();

  const versions = new Map<
    string,
    { id: string; modules: readonly { name: string; content: string }[] }
  >();

  const remote = {
    activationLag: 0,
    activations: new Array<string>(),
    current: "bootstrap",
    loseActivation: false,
    loseUpload: false,
    migrationTag: "v1",
    migrations: new Array<Schema.Json>(),
    platforms: new Array<Readonly<Record<string, Schema.Json>>>(),
    secrets: new Map<string, string>(),
    stale: "bootstrap",
    staleReads: 0,
    uploads: 0,
  };

  const state: DeploymentStateStore = {
    commit: (entries) =>
      Effect.sync(() => {
        for (const [key, value] of Object.entries(entries)) {
          records.set(key, value);
        }
      }),
    get: (key) => Effect.sync(() => records.get(key)),
    list: (prefix) =>
      Effect.sync(() =>
        Object.fromEntries(
          [...records].filter(([key]) => key.startsWith(prefix))
        )
      ),
    put: (key, value) =>
      Effect.sync(() => {
        records.set(key, value);
      }),
  };

  const store: DeploymentArtifacts = {
    get: (key) =>
      Effect.sync(() => {
        const value = artifacts.get(key);

        return Schema.is(Schema.String)(value) ? value : undefined;
      }),
    put: (key, value) =>
      Effect.sync(() => {
        artifacts.set(key, value);
      }),
  };

  const cloud: DeploymentCloud = {
    activate: (id, codeUpdate) =>
      Effect.suspend(() => {
        remote.activations.push(codeUpdate);
        remote.stale = remote.current;
        remote.staleReads = remote.activationLag;
        remote.current = id;

        if (remote.loseActivation) {
          remote.loseActivation = false;

          return Effect.fail(
            new DeploymentError({
              message: "response lost",
              status: 503,
            })
          );
        }

        return Effect.void;
      }),
    current: Effect.sync(() => {
      if (remote.staleReads === 0) {
        return remote.current;
      }

      remote.staleReads -= 1;

      return remote.stale;
    }),
    find: (tag) => Effect.sync(() => versions.get(tag)?.id ?? null),
    migrate: (_platform, modules, tag, migration) =>
      Effect.suspend(() => {
        if (migration.old_tag !== remote.migrationTag) {
          return Effect.fail(
            new DeploymentError({ message: "Wrong old_tag", status: 400 })
          );
        }

        remote.uploads += 1;
        remote.current = `version-${remote.uploads}`;
        remote.migrationTag = migration.new_tag;
        remote.migrations.push(migration);
        versions.set(tag, { id: remote.current, modules });

        return Effect.void;
      }),
    upload: (uploaded, modules, tag) =>
      Effect.gen(function* upload() {
        remote.platforms.push(uploaded.metadata);
        remote.uploads += 1;
        const id = `version-${remote.uploads}`;
        versions.set(tag, { id, modules });

        if (remote.loseUpload) {
          remote.loseUpload = false;

          return yield* new DeploymentError({
            message: "response lost",
            status: 503,
          });
        }

        return id;
      }),
    uploadSecret: (_platform, modules, tag, name, value) =>
      Effect.sync(() => {
        if (value === null) {
          remote.secrets.delete(name);
        } else {
          remote.secrets.set(name, value);
        }

        remote.uploads += 1;
        const id = `secret-version-${remote.uploads}`;
        versions.set(tag, { id, modules });

        return id;
      }),
  };

  const service = yield* deploymentService(state, store, cloud);

  const initial = yield* service.deploy(
    JSON.stringify({
      deploymentId: "initialize",
      expectedGeneration: null,
      platform,
    })
  );

  return {
    artifacts,
    cloud,
    initial,
    records,
    remote,
    service,
    state,
    store,
    versions,
  };
});

export const artifact = Effect.fn("artifact")(function* artifact(
  id: string,
  revision: string,
  imports: readonly string[] = []
) {
  const code = `${imports.length === 0 ? "" : `import{${imports.map((name, index) => `${name} as i${index}`).join(",")}}from"scwrap-sdk.mjs";`}export const revision=${JSON.stringify(revision)};`;

  return {
    code,
    digest: yield* digest(code),
    effectVersion: "4.2.0" as const,
    id,
    revision,
    sdkVersion: "0.5.0" as const,
  };
});
