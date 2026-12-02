import {
  Config,
  Console,
  DateTime,
  Effect,
  FileSystem,
  Option,
  Path,
  Redacted,
  Schema,
  Stdio,
  Stream,
} from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { SecureRandom } from "effect/crypto";

import { createDeployer } from "./client.js";
import { checkFile, loadRelease, Release } from "./one-file.js";
import {
  Artifact,
  DeploymentCommand,
  DeploymentFailure,
  sharedModule,
} from "./protocol.js";
import type { DeploymentState } from "./protocol.js";
import { deprecatedSharedExports } from "./shared.js";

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

const Plan = Schema.Struct({
  artifacts: Schema.NonEmptyArray(Artifact),
  force: Schema.optionalKey(Schema.Literal(true)),
  instance: Schema.String,
});

const forceFlag = Flag.Boolean("force").pipe(
  Flag.withDescription(
    "Stop the instance's active Runs before the deploy, each keeping the items it stored, instead of letting them finish on the version they started on"
  ),
  Flag.withDefault(false)
);

const announceActiveRuns = (
  activeRuns: typeof DeploymentState.Type.activeRuns,
  force: boolean
) => {
  if (activeRuns === undefined) {
    return Effect.void;
  }

  if (activeRuns === null) {
    return Console.error(
      "Warning: the instance could not count its active Runs."
    );
  }

  const total = activeRuns.reduce((sum, { count }) => sum + count, 0);

  if (total === 0) {
    return Effect.void;
  }

  const runs = `${total} ${total === 1 ? "Run is" : "Runs are"} active (${activeRuns.map(({ count, scraper }) => `${scraper}: ${count}`).join(", ")})`;

  return Console.error(
    force
      ? `${runs}. Stopping ${total === 1 ? "it" : "them"} before the deploy; each keeps the items it stored and records that a deploy stopped it.`
      : `${runs}. ${total === 1 ? "It finishes on the version it" : "They finish on the version they"} started on, for up to 15 minutes after the deploy. Pass --force to stop ${total === 1 ? "it" : "them"} now instead.`
  );
};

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
  instance: Flag.optional(
    Flag.String("instance").pipe(
      Flag.withFallbackConfig(Config.String("SCWRAP_INSTANCE_URL")),
      Flag.withSchema(Instance),
      Flag.withDescription("Instance base URL (or SCWRAP_INSTANCE_URL)")
    )
  ),
  token: Flag.optional(
    Flag.Redacted("token").pipe(
      Flag.withFallbackConfig(
        Config.Redacted("SCWRAP_INSTANCE_DEPLOYER_TOKEN")
      ),
      Flag.withDescription(
        "Instance deployer token (prefer SCWRAP_INSTANCE_DEPLOYER_TOKEN to avoid shell history)"
      )
    )
  ),
};

const root = Command.make("scwrap").pipe(
  Command.withSharedFlags(connection),
  Command.withDescription("Inspect and deploy Scwrap releases")
);

const deployer = Effect.fn("DeploymentCli.deployer")(function* deployer() {
  const flags = yield* root;

  if (Option.isNone(flags.instance) || Option.isNone(flags.token)) {
    return yield* new DeploymentFailure({
      reason:
        "Name the instance and its deployer token: set SCWRAP_INSTANCE_URL and SCWRAP_INSTANCE_DEPLOYER_TOKEN, or pass --instance and --token",
    });
  }

  const instance = flags.instance.value;
  const token = flags.token.value;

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
    const secureRandom = yield* SecureRandom.SecureRandom;
    const journals = path.join(yield* stateDirectory, "scwrap", "journals");

    yield* fs.makeDirectory(journals, { mode: 0o700, recursive: true });

    const started = DateTime.formatIso(yield* DateTime.now).replaceAll(
      /[:.]/gu,
      "-"
    );

    return path.join(
      journals,
      `${started}-${(yield* secureRandom.uuidV4()).slice(0, 8)}`
    );
  }
);

const resume = Effect.fn("DeploymentCli.resume")(function* resume(
  directory: string
) {
  const { client, instance } = yield* deployer();
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const secureRandom = yield* SecureRandom.SecureRandom;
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
        const state = yield* client.readDeployments();

        ({ generation } = state);
        yield* announceActiveRuns(state.activeRuns, plan.force === true);
      }

      command = {
        artifact,
        deploymentId: yield* secureRandom.uuidV4(),
        expectedGeneration: generation,
        ...(plan.force === true ? { force: true as const } : undefined),
      };

      yield* writeJson(file, command);
    }

    const status = yield* client.submit(command);
    yield* Console.log(
      JSON.stringify({
        digest: artifact.digest,
        id: artifact.id,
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
    const state = yield* client.readDeployments();

    yield* Console.log(JSON.stringify(state, null, 2));
  })
).pipe(
  Command.withDescription("Show the instance generation and deployed releases")
);

const deploy = Command.make(
  "deploy",
  {
    catalog: Flag.optional(
      Flag.String("catalog").pipe(
        Flag.withFallbackConfig(Config.String("SCWRAP_CATALOG")),
        Flag.withDescription(
          "Trusted project module exporting a release array (or SCWRAP_CATALOG)"
        )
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
    force: forceFlag,
    ids: Argument.String("scraper-id-or-file").pipe(Argument.atLeast(0)),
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
    force,
    ids: selected,
    journal: chosen,
  }) {
    const [only] = selected;
    const oneFile = selected.length === 1 && only?.endsWith(".ts") === true;

    const releases = oneFile
      ? [yield* loadRelease(only)]
      : yield* loadCatalog(
          yield* Effect.fromOption(catalog).pipe(
            Effect.mapError(
              () =>
                new DeploymentFailure({
                  reason:
                    "Name a catalog with --catalog or SCWRAP_CATALOG, or deploy one file: scwrap deploy <file.ts>",
                })
            )
          ),
          exportName
        );

    const ids =
      oneFile || (changed && selected.length === 0)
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
        Effect.tap(({ deprecated }) =>
          deprecated.length === 0
            ? Effect.void
            : Console.error(
                `Warning: ${id} imports ${deprecated.map((name) => `${name} (deprecated in @scwrap/deploy ${deprecatedSharedExports[name] ?? ""})`).join(", ")} from ${sharedModule}. A later platform removes them; rebuild against the replacement before upgrading.`
              )
        ),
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
            release.digest === artifact.digest
        )
    );

    if (pending.length === 0) {
      return yield* Console.log("Every selected release is already deployed");
    }

    const plan = yield* Schema.decodeUnknownEffect(Plan)({
      artifacts: pending,
      instance,
      ...(force ? { force: true } : undefined),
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
  }, Effect.scoped)
).pipe(
  Command.withDescription(
    "Prepare selected releases, or the one Release a .ts file exports, save commands, and deploy sequentially"
  )
);

const check = Command.make(
  "check",
  { file: Argument.String("file") },
  Effect.fn(function* check({ file }) {
    yield* checkFile(file);
    yield* Console.log(`${file} typechecks`);
  }, Effect.scoped)
).pipe(
  Command.withDescription(
    "Typecheck a one-file Scraper against the published SDKs, without a project"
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

const resubmission = Flag.optional(
  Flag.String("deployment-id").pipe(
    Flag.withDescription(
      "Resubmit a pending command under its deployment ID instead of starting a new one"
    )
  )
);

const submitOnce = Effect.fn("DeploymentCli.submitOnce")(function* submitOnce(
  chosen: Option.Option<string>,
  command: (
    deploymentId: string,
    expectedGeneration: typeof DeploymentCommand.Type.expectedGeneration
  ) => Parameters<ReturnType<typeof createDeployer>["submit"]>[0],
  label: Readonly<Record<string, string>>,
  again: string,
  force: boolean
) {
  const { client } = yield* deployer();
  const secureRandom = yield* SecureRandom.SecureRandom;
  const { activeRuns, generation } = yield* client.readDeployments();

  const deploymentId = Option.isSome(chosen)
    ? chosen.value
    : yield* secureRandom.uuidV4();

  yield* announceActiveRuns(activeRuns, force);

  const status = yield* client.submit({
    ...command(deploymentId, generation),
    ...(force ? { force: true as const } : undefined),
  });

  yield* Console.log(JSON.stringify({ ...label, ...status }));

  if (status.status === "pending") {
    return yield* new DeploymentFailure({
      reason: `Pending; run \`${again} --deployment-id ${deploymentId}\` to reconcile it`,
    });
  }

  return yield* Effect.void;
});

const remove = Command.make(
  "remove",
  {
    deploymentId: resubmission,
    force: forceFlag,
    id: Argument.String("scraper-id"),
  },
  ({ deploymentId, force, id }) =>
    submitOnce(
      deploymentId,
      (submitted, expectedGeneration) => ({
        deploymentId: submitted,
        expectedGeneration,
        remove: id,
      }),
      { id },
      `scwrap remove ${id}${force ? " --force" : ""}`,
      force
    )
).pipe(
  Command.withDescription(
    "Remove an installed release from the instance; its stored results stay"
  )
);

const rollback = Command.make(
  "rollback",
  {
    deploymentId: resubmission,
    force: forceFlag,
    id: Argument.String("scraper-id"),
    revision: Argument.String("revision").pipe(Argument.optional),
  },
  ({ deploymentId, force, id, revision }) =>
    submitOnce(
      deploymentId,
      (submitted, expectedGeneration) => {
        const command = {
          deploymentId: submitted,
          expectedGeneration,
          rollback: id,
        };

        return Option.isSome(revision)
          ? { ...command, revision: revision.value }
          : command;
      },
      { id },
      `scwrap rollback ${id}${Option.isSome(revision) ? ` ${revision.value}` : ""}${force ? " --force" : ""}`,
      force
    )
).pipe(
  Command.withDescription(
    "Reinstall the identity of a Release that a later deploy replaced: the latest one, or the latest with the given revision"
  )
);

const rollbackPlatform = Command.make(
  "rollback",
  {
    deploymentId: resubmission,
    force: forceFlag,
    platformDigest: Argument.String("platform-digest").pipe(Argument.optional),
  },
  ({ deploymentId, force, platformDigest }) =>
    submitOnce(
      deploymentId,
      (submitted, expectedGeneration) => ({
        deploymentId: submitted,
        expectedGeneration,
        rollbackPlatform: Option.getOrNull(platformDigest),
      }),
      { platform: Option.getOrElse(platformDigest, () => "previous") },
      `scwrap platform rollback${Option.isSome(platformDigest) ? ` ${platformDigest.value}` : ""}${force ? " --force" : ""}`,
      force
    )
).pipe(
  Command.withDescription(
    "Reinstall the platform a later upgrade replaced, or a retained platform by digest, keeping every installed Release"
  )
);

const platformCommand = Command.make("platform").pipe(
  Command.withDescription("Roll back the instance's platform"),
  Command.withSubcommands([rollbackPlatform])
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
  Command.withSubcommands([
    list,
    check,
    deploy,
    retry,
    remove,
    rollback,
    platformCommand,
    secrets,
  ])
);
