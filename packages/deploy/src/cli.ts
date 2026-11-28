import {
  Config,
  Console,
  Crypto,
  DateTime,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Redacted,
  Schema,
  Stdio,
  Stream,
} from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { createDeployer } from "./client.js";
import type { ReleaseSource } from "./index.js";
import { Artifact, DeploymentCommand, DeploymentFailure } from "./protocol.js";

const Instance = Schema.URLFromString.check(
  Schema.makeFilter(
    (url) =>
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      url.search === "" &&
      url.hash === ""
  )
);

const Release = Schema.Struct({
  id: Schema.NonEmptyString,
  module: Schema.NonEmptyString,
  revision: Schema.NonEmptyString,
  runner: Schema.optionalKey(
    Schema.declare((value): value is NonNullable<ReleaseSource["runner"]> =>
      Predicate.isPromise(value)
    )
  ),
});

const Plan = Schema.Struct({
  artifacts: Schema.NonEmptyArray(Artifact),
  instance: Schema.String,
});

const readJson = Effect.fn("DeploymentCli.readJson")(function* readJson<
  S extends Schema.Top & { readonly DecodingServices: never },
>(file: string, schema: S) {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.readFileString(file).pipe(
    Effect.flatMap(
      Schema.decodeEffect(Schema.fromJsonString(schema), {
        onExcessProperty: "error",
      })
    )
  );
});

const writeJson = Effect.fn("DeploymentCli.writeJson")(function* writeJson(
  file: string,
  value: typeof Plan.Type | typeof DeploymentCommand.Type
) {
  const fs = yield* FileSystem.FileSystem;
  const handle = yield* fs.open(file, { flag: "wx", mode: 0o600 });

  yield* handle.writeAll(new TextEncoder().encode(JSON.stringify(value)));
  yield* handle.sync;
}, Effect.scoped);

const loadCatalog = Effect.fn("DeploymentCli.loadCatalog")(
  function* loadCatalog(file: string, exportName: string) {
    const path = yield* Path.Path;
    const url = yield* path.toFileUrl(path.resolve(file));

    const module: unknown = yield* Effect.tryPromise({
      catch: () =>
        new DeploymentFailure({ reason: "Cannot import catalog module" }),
      // oxlint-disable-next-line typescript/promise-function-async, anti-slop/no-unknown-returns -- Dynamic import is a Promise I/O boundary; the module and release array are decoded immediately below.
      try: (): Promise<unknown> => import(url.href),
    });

    const exports = yield* Schema.decodeUnknownEffect(
      Schema.Record(Schema.String, Schema.Unknown)
    )(module);

    const releases = yield* Schema.decodeUnknownEffect(
      Schema.NonEmptyArray(Release)
    )(exports[exportName]);

    if (
      new Set(releases.map((release) => release.id)).size !== releases.length
    ) {
      return yield* new DeploymentFailure({
        reason: "Catalog contains duplicate scraper IDs",
      });
    }

    return releases;
  }
);

const connection = {
  instance: Flag.String("instance").pipe(
    Flag.withFallbackConfig(Config.String("SCWRAP_INSTANCE_URL")),
    Flag.withSchema(Instance),
    Flag.withDescription("Instance base URL (or SCWRAP_INSTANCE_URL)")
  ),
  token: Flag.Redacted("token").pipe(
    Flag.withFallbackConfig(Config.Redacted("SCWRAP_INSTANCE_DEPLOYER_TOKEN")),
    Flag.withDescription(
      "Instance deployer token (prefer SCWRAP_INSTANCE_DEPLOYER_TOKEN to avoid shell history)"
    )
  ),
};

const root = Command.make("scwrap").pipe(
  Command.withSharedFlags(connection),
  Command.withDescription("Inspect and deploy Scwrap releases")
);

const deployer = Effect.fn("DeploymentCli.deployer")(function* deployer() {
  const { instance, token } = yield* root;

  return {
    client: createDeployer({
      instance: instance.href.replace(/\/$/u, ""),
      token,
    }),
    instance: instance.href.replace(/\/$/u, ""),
  };
});

const stateDirectory = Config.String("XDG_STATE_HOME").pipe(
  Config.orElse(() =>
    Config.String("HOME").pipe(Config.map((home) => `${home}/.local/state`))
  )
);

const newJournal = Effect.fn("DeploymentCli.newJournal")(
  function* newJournal() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const crypto = yield* Crypto.Crypto;
    const journals = path.join(yield* stateDirectory, "scwrap", "journals");

    yield* fs.makeDirectory(journals, { mode: 0o700, recursive: true });

    const started = DateTime.formatIso(yield* DateTime.now).replaceAll(
      /[:.]/gu,
      "-"
    );

    return path.join(
      journals,
      `${started}-${(yield* crypto.randomUUIDv4()).slice(0, 8)}`
    );
  }
);

const resume = Effect.fn("DeploymentCli.resume")(function* resume(
  directory: string
) {
  const { client, instance } = yield* deployer();
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* Crypto.Crypto;
  const plan = yield* readJson(path.join(directory, "plan.json"), Plan);

  if (plan.instance !== instance) {
    return yield* new DeploymentFailure({
      reason: "Journal belongs to another instance",
    });
  }

  let generation: typeof DeploymentCommand.Type.expectedGeneration = null;

  for (const [index, artifact] of plan.artifacts.entries()) {
    const file = path.join(directory, `${index + 1}.json`);
    let command: typeof DeploymentCommand.Type;

    if (yield* fs.exists(file)) {
      command = yield* readJson(file, DeploymentCommand);

      if (JSON.stringify(command.artifact) !== JSON.stringify(artifact)) {
        return yield* new DeploymentFailure({
          reason: "Journal command does not match its prepared artifact",
        });
      }
    } else {
      if (index === 0) {
        ({ generation } = yield* client.readDeployments());
      }

      command = {
        artifact,
        deploymentId: yield* crypto.randomUUIDv4(),
        expectedGeneration: generation,
      };

      yield* writeJson(file, command);
    }

    const status = yield* client.submit(command);
    yield* Console.log(
      JSON.stringify({
        digest: artifact.digest,
        id: artifact.id,
        ...(artifact.nodeDigest === undefined
          ? undefined
          : { nodeDigest: artifact.nodeDigest }),
        revision: artifact.revision,
        ...status,
      })
    );

    if (status.status === "pending") {
      return yield* new DeploymentFailure({
        reason: `Deployment pending; run \`scwrap retry --journal ${directory}\` to reconcile before continuing`,
      });
    }

    if (status.generation === null) {
      return yield* new DeploymentFailure({
        reason: "Active deployment returned no generation",
      });
    }

    ({ generation } = status);
  }

  return yield* Effect.void;
});

const list = Command.make(
  "deployments",
  {},
  Effect.fn(function* list() {
    const { client } = yield* deployer();
    yield* Console.log(
      JSON.stringify(yield* client.readDeployments(), null, 2)
    );
  })
).pipe(
  Command.withDescription("Show the instance generation and deployed releases")
);

const deploy = Command.make(
  "deploy",
  {
    catalog: Flag.String("catalog").pipe(
      Flag.withFallbackConfig(Config.String("SCWRAP_CATALOG")),
      Flag.withDescription(
        "Trusted project module exporting a release array (or SCWRAP_CATALOG)"
      )
    ),
    changed: Flag.Boolean("changed").pipe(
      Flag.withDescription(
        "Skip releases the instance already runs with the same identity; without scraper IDs, consider the whole catalog"
      ),
      Flag.withDefault(false)
    ),
    exportName: Flag.String("export").pipe(
      Flag.withDescription("Name of the exported release array"),
      Flag.withDefault("default")
    ),
    ids: Argument.String("scraper-id").pipe(Argument.atLeast(0)),
    journal: Flag.optional(
      Flag.String("journal").pipe(
        Flag.withDescription(
          "New journal directory; defaults to a new directory under the user's state directory. Contains code, never credentials"
        )
      )
    ),
  },
  Effect.fn(function* deploy({
    catalog,
    changed,
    exportName,
    ids: selected,
    journal: chosen,
  }) {
    const releases = yield* loadCatalog(catalog, exportName);

    const ids =
      changed && selected.length === 0
        ? releases.map((release) => release.id)
        : selected;

    if (
      ids.length === 0 ||
      new Set(ids).size !== ids.length ||
      ids.some((id) => !releases.some((release) => release.id === id))
    ) {
      return yield* new DeploymentFailure({
        reason: "Select distinct scraper IDs present in the catalog",
      });
    }

    const { client, instance } = yield* deployer();

    const artifacts = yield* Effect.forEach((id: string) => {
      const release = releases.find((candidate) => candidate.id === id);

      return Effect.fromNullishOr(release).pipe(
        Effect.orDie,
        Effect.flatMap(client.prepare),
        Effect.map((prepared) => prepared.artifact)
      );
    })(ids);

    const installed = changed ? (yield* client.readDeployments()).releases : [];

    const pending = artifacts.filter(
      (artifact) =>
        !installed.some(
          (release) =>
            release.id === artifact.id &&
            release.revision === artifact.revision &&
            release.digest === artifact.digest &&
            release.nodeDigest === artifact.nodeDigest
        )
    );

    if (pending.length === 0) {
      return yield* Console.log("Every selected release is already deployed");
    }

    const plan = yield* Schema.decodeUnknownEffect(Plan)({
      artifacts: pending,
      instance,
    });

    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const directory = Option.isSome(chosen)
      ? chosen.value
      : yield* newJournal();

    yield* fs.makeDirectory(directory, { mode: 0o700 });
    yield* writeJson(path.join(directory, "plan.json"), plan);
    yield* Console.error(`Journal: ${directory}`);

    return yield* resume(directory);
  })
).pipe(
  Command.withDescription(
    "Prepare selected releases, save commands, and deploy sequentially"
  )
);

const retry = Command.make(
  "retry",
  {
    journal: Flag.String("journal").pipe(
      Flag.withDescription("The journal directory of the deploy to continue")
    ),
  },
  ({ journal: directory }) => resume(directory)
).pipe(
  Command.withDescription(
    "Resubmit saved commands without rebuilding or replacing their generations"
  )
);

const remove = Command.make(
  "remove",
  {
    deploymentId: Flag.optional(
      Flag.String("deployment-id").pipe(
        Flag.withDescription(
          "Resubmit a pending removal under its deployment ID instead of starting a new one"
        )
      )
    ),
    id: Argument.String("scraper-id"),
  },
  Effect.fn(function* remove({ deploymentId: chosen, id }) {
    const { client } = yield* deployer();
    const crypto = yield* Crypto.Crypto;
    const { generation } = yield* client.readDeployments();

    const deploymentId = Option.isSome(chosen)
      ? chosen.value
      : yield* crypto.randomUUIDv4();

    const status = yield* client.submit({
      deploymentId,
      expectedGeneration: generation,
      remove: id,
    });

    yield* Console.log(JSON.stringify({ id, ...status }));

    if (status.status === "pending") {
      return yield* new DeploymentFailure({
        reason: `Removal pending; run \`scwrap remove ${id} --deployment-id ${deploymentId}\` to reconcile it`,
      });
    }

    return yield* Effect.void;
  })
).pipe(
  Command.withDescription(
    "Remove an installed release from the instance; its stored results stay"
  )
);

const setSecret = Command.make(
  "set",
  { name: Argument.String("name") },
  Effect.fn(function* setSecret({ name }) {
    const { client } = yield* deployer();

    const value = (yield* (yield* Stdio.Stdio).stdin.pipe(
      Stream.decodeText,
      Stream.mkString
    )).replace(/\r?\n$/u, "");

    if (value === "") {
      return yield* new DeploymentFailure({
        reason: `Pipe the new value of ${name} to standard input`,
      });
    }

    yield* Console.log(
      JSON.stringify(yield* client.rotateSecret(name, Redacted.make(value)))
    );

    return yield* Effect.void;
  })
).pipe(
  Command.withDescription(
    "Replace a secret of the release Worker with the value on standard input"
  )
);

const secrets = Command.make("secrets").pipe(
  Command.withDescription("Rotate the release Worker's secrets"),
  Command.withSubcommands([setSecret])
);

export const command = root.pipe(
  Command.withSubcommands([list, deploy, retry, remove, secrets])
);
