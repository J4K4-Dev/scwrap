import {
  Config,
  Console,
  DateTime,
  Effect,
  FileSystem,
  Match,
  Option,
  Path,
  Redacted,
  Schedule,
  Schema,
  Stdio,
  Stream,
  Struct,
} from "effect";
import { Argument, Command, Flag, Prompt } from "effect/cli";
import { SecureRandom } from "effect/crypto";
import { HttpClient, HttpClientRequest } from "effect/http";

import { buildBundle } from "./bundle.js";
import { collectSource, createDeployer, Instance } from "./client.js";
import {
  BuildRequest,
  BundlePackage,
  ConnectionName,
  ConnectionProvider,
  connectionKey,
  connectionKeyCheck,
  connectionsDeclaration,
  connectionsFile,
  DeploymentFailure,
  TokenName,
  UserName,
  Users,
} from "./protocol.js";
import type {
  BuildStatus,
  DeploymentCommand,
  DeploymentState,
} from "./protocol.js";

const Release = Schema.Struct({
  id: Schema.NonEmptyString,
  module: Schema.NonEmptyString,
  revision: Schema.NonEmptyString,
});

const Plan = Schema.Struct({
  batchId: Schema.optionalKey(Schema.String),
  builds: Schema.NonEmptyArray(BuildRequest),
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
  value: typeof Plan.Type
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
      Flag.withFallbackConfig(Config.Redacted("SCWRAP_INSTANCE_TOKEN")),
      Flag.withDescription(
        "Instance token (prefer SCWRAP_INSTANCE_TOKEN to avoid shell history)"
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
        "Name the instance and a token: set SCWRAP_INSTANCE_URL and SCWRAP_INSTANCE_TOKEN, or pass --instance and --token. SCWRAP_INSTANCE_DEPLOYER_TOKEN was renamed to SCWRAP_INSTANCE_TOKEN in 0.14.0.",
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

const reportBuild = Effect.fn("DeploymentCli.reportBuild")(
  function* reportBuild(status: typeof BuildStatus.Type, what: string) {
    if (status.status === "failed") {
      return yield* new DeploymentFailure({
        reason: `${what} failed to build:\n${status.diagnostics}`,
      });
    }

    if (status.diagnostics !== "") {
      yield* Console.error(status.diagnostics);
    }

    return yield* Effect.void;
  }
);

const resume = Effect.fn("DeploymentCli.resume")(function* resume(
  directory: string
) {
  const { client, instance } = yield* deployer();
  const path = yield* Path.Path;
  const plan = yield* readJson(path.join(directory, "plan.json"), Plan);

  if (plan.instance !== instance) {
    return yield* new DeploymentFailure({
      reason: "Journal belongs to another instance",
    });
  }

  yield* announceActiveRuns(
    (yield* client.readDeployments()).activeRuns,
    plan.force === true
  );

  const build = Effect.fnUntraced(function* build(
    request: typeof BuildRequest.Type
  ) {
    const status = yield* client.build(request);

    yield* reportBuild(status, request.entry ?? "The Release");

    return status;
  });

  const report = Effect.fnUntraced(function* report(
    status: typeof BuildStatus.Type
  ) {
    yield* Console.log(JSON.stringify(Struct.omit(status, ["diagnostics"])));

    if (status.deployment?.status !== "active") {
      return yield* new DeploymentFailure({
        reason: `Deployment pending; run \`scwrap retry --journal ${directory}\` to reconcile before continuing`,
      });
    }

    return yield* Effect.void;
  });

  if (plan.batchId === undefined) {
    return yield* Effect.forEach(
      plan.builds,
      (request) => build(request).pipe(Effect.flatMap(report)),
      { discard: true }
    );
  }

  const statuses = yield* Effect.forEach(plan.builds, build, {
    concurrency: 4,
  });

  const [first, ...rest] = statuses;

  const deployment = yield* client.deployBatch({
    batchId: plan.batchId,
    buildIds: [first.buildId, ...rest.map(({ buildId }) => buildId)],
    ...(plan.force ? { force: true } : undefined),
  });

  return yield* Effect.forEach(
    statuses,
    (status) => report({ ...status, deployment }),
    { discard: true }
  );
});

const deploymentHistory = Command.make(
  "history",
  {},
  Effect.fn(function* deploymentHistory() {
    const { client } = yield* deployer();

    yield* Console.log(JSON.stringify(yield* client.readHistory(), null, 2));
  })
).pipe(
  Command.withDescription(
    "Show the retained platforms and, per Scraper, the Releases a later deploy replaced: the targets of rollback and platform rollback"
  )
);

const deploymentGet = Command.make(
  "get",
  { deploymentId: Argument.String("deploymentId") },
  Effect.fn(function* deploymentGet({ deploymentId }) {
    const { client } = yield* deployer();

    yield* Console.log(
      JSON.stringify(yield* client.readDeployment(deploymentId))
    );
  })
).pipe(
  Command.withDescription(
    "Show one deployment's status, reconciling a pending one with Cloudflare"
  )
);

const list = Command.make(
  "deployments",
  {},
  Effect.fn(function* list() {
    const { client } = yield* deployer();
    const state = yield* client.readDeployments();

    yield* Console.log(JSON.stringify(state, null, 2));
  })
).pipe(
  Command.withDescription("Show the instance generation and deployed releases"),
  Command.withSubcommands([deploymentHistory, deploymentGet])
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
        "Without scraper IDs, deploy the whole catalog; the instance skips every Release it already runs as built"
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
    journal,
  }) {
    const files =
      selected.length > 0 && selected.every((file) => file.endsWith(".ts"));

    const releases = files
      ? []
      : yield* loadCatalog(
          yield* Effect.fromOption(catalog).pipe(
            Effect.mapError(
              () =>
                new DeploymentFailure({
                  reason:
                    "Name a catalog with --catalog or SCWRAP_CATALOG, or deploy files: scwrap deploy <file.ts>…",
                })
            )
          ),
          exportName
        );

    const modules =
      changed && selected.length === 0
        ? releases.map((release) => release.module)
        : selected.map((id) =>
            files ? id : releases.find((release) => release.id === id)?.module
          );

    if (
      modules.length === 0 ||
      new Set(selected).size !== selected.length ||
      modules.includes(undefined)
    ) {
      return yield* new DeploymentFailure({
        reason: "Select distinct scraper IDs present in the catalog",
      });
    }

    const { instance } = yield* deployer();

    const builds = yield* Effect.forEach(
      modules.filter((module) => module !== undefined),
      (module) =>
        collectSource(module).pipe(
          Effect.map((source) =>
            BuildRequest.make({
              ...source,
              deploy: modules.length === 1,
              ...(force && modules.length === 1 ? { force: true } : undefined),
            })
          )
        )
    );

    const plan = yield* Schema.decodeUnknownEffect(Plan)({
      ...(modules.length > 1
        ? { batchId: yield* (yield* SecureRandom.SecureRandom).uuidV4() }
        : undefined),
      builds,
      instance,
      ...(force ? { force: true } : undefined),
    });

    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const directory = Option.isSome(journal)
      ? journal.value
      : yield* newJournal();

    yield* fs.makeDirectory(directory, { mode: 0o700 });
    yield* writeJson(path.join(directory, "plan.json"), plan);
    yield* Console.error(`Journal: ${directory}`);

    return yield* resume(directory);
  }, Effect.scoped)
).pipe(
  Command.withDescription(
    "Deprecated Cloud Build: build selected releases or .ts files on the instance and deploy through a journal. Use build and install instead."
  )
);

const check = Command.make(
  "check",
  { file: Argument.String("file") },
  Effect.fn(function* check({ file }) {
    const { client } = yield* deployer();
    const source = yield* collectSource(file);
    const status = yield* client.build(BuildRequest.make(source));

    yield* reportBuild(status, file);
    yield* Console.log(
      `${file} typechecks and builds as ${status.scraper?.id ?? "?"} ${status.scraper?.revision ?? "?"} in build ${status.buildId}`
    );
  })
).pipe(
  Command.withDescription(
    "Deprecated Cloud Build: typecheck and build a Release file on the instance without deploying it"
  )
);

const buildLog = Command.make(
  "log",
  { buildId: Argument.String("buildId") },
  Effect.fn(function* buildLog({ buildId }) {
    const { client } = yield* deployer();
    const { diagnostics, log, status } = yield* client.readBuildLog(buildId);

    yield* Console.log(
      [`Build ${buildId}: ${status}`, log, diagnostics]
        .filter((part) => part !== "")
        .join("\n\n")
    );
  })
).pipe(
  Command.withDescription(
    "Show a build's log: each step with its seconds, the bundler's output, why a broken build stopped, and the TypeScript diagnostics"
  )
);

const buildDeploy = Command.make(
  "deploy",
  {
    buildId: Argument.String("buildId"),
    force: forceFlag,
  },
  Effect.fn(function* buildDeploy({ buildId, force }) {
    const { client } = yield* deployer();

    yield* announceActiveRuns(
      (yield* client.readDeployments()).activeRuns,
      force
    );

    const status = yield* client.deployBuild(buildId, {
      ...(force ? { force: true as const } : undefined),
    });

    yield* reportBuild(status, `Build ${buildId}`);
    yield* Console.log(JSON.stringify(Struct.omit(status, ["diagnostics"])));

    if (status.deployment?.status !== "active") {
      return yield* new DeploymentFailure({
        reason: `Deployment pending; run \`scwrap builds deploy ${buildId}\` again to reconcile it`,
      });
    }

    return yield* Effect.void;
  })
).pipe(
  Command.withDescription(
    "Deploy the Release a passed build bundled, such as the one scwrap check names, without sending or building the source again"
  )
);

const builds = Command.make(
  "builds",
  {
    limit: Flag.Int("limit").pipe(
      Flag.withDescription("How many builds to list, 1 to 100"),
      Flag.withDefault(20)
    ),
  },
  Effect.fn(function* builds({ limit }) {
    const { client } = yield* deployer();
    const listed = yield* client.listBuilds(limit);

    yield* Console.log(
      [
        ["submitted", "build", "status", "token", "entry", "scraper"],
        ...listed.builds.map((build) => [
          DateTime.formatIso(DateTime.makeUnsafe(build.submittedAt)).slice(
            0,
            19
          ),
          build.buildId,
          build.deploy ? `${build.status} (deploy)` : build.status,
          build.token,
          build.entry ?? build.files.join(","),
          build.scraper === undefined
            ? ""
            : `${build.scraper.id} ${build.scraper.revision}`,
        ]),
      ]
        .map((row) => row.join("\t"))
        .join("\n")
    );
  })
).pipe(
  Command.withDescription(
    "List this token's recent builds, newest first; the admin token sees every token's"
  ),
  Command.withSubcommands([buildLog, buildDeploy])
);

const source = Command.make(
  "source",
  {
    digest: Flag.optional(
      Flag.String("digest").pipe(
        Flag.withDescription(
          "The Release to read by its digest; defaults to the installed one"
        )
      )
    ),
    id: Argument.String("scraper-id"),
    out: Flag.optional(
      Flag.String("out").pipe(
        Flag.withDescription(
          "A new directory to write the files to, instead of printing them as JSON"
        )
      )
    ),
  },
  Effect.fn(function* source({ digest: chosen, id, out }) {
    const { client } = yield* deployer();
    const kept = yield* client.readSource(id, Option.getOrUndefined(chosen));

    if (Option.isNone(out)) {
      return yield* Console.log(JSON.stringify(kept, null, 2));
    }

    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    if (yield* fs.exists(out.value)) {
      return yield* new DeploymentFailure({
        reason: `${out.value} already exists; name a new directory`,
      });
    }

    for (const [name, text] of Object.entries(kept.files)) {
      const file = path.join(out.value, name);

      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      yield* fs.writeFileString(file, text);
    }

    yield* Console.log(
      JSON.stringify(Struct.omit(kept, ["files", "releases"]))
    );

    return yield* Console.error(
      `Wrote ${Object.keys(kept.files).length} files of ${kept.id} ${kept.revision} to ${out.value}; check a change with \`scwrap check ${path.join(out.value, kept.entry)}\``
    );
  })
).pipe(
  Command.withDescription(
    "Print or write the source files the instance kept for a Scraper's installed Release, or an earlier one by digest"
  )
);

const runWait = "15 minutes";

const printResult = Effect.fn("DeploymentCli.printResult")(
  function* printResult(resultId: string) {
    const { client } = yield* deployer();

    const finished = yield* client.readResult(resultId).pipe(
      Effect.repeat({
        schedule: Schedule.spaced("2 seconds"),
        until: ({ status }) => status !== "running",
      }),
      Effect.timeoutOption(runWait)
    );

    if (Option.isNone(finished)) {
      return yield* new DeploymentFailure({
        reason: `Run ${resultId} is still running after ${runWait}; run \`scwrap results ${resultId}\` later`,
      });
    }

    const stdio = yield* Stdio.Stdio;

    yield* Console.error(JSON.stringify(finished.value.record));
    yield* client
      .streamItems(resultId)
      .pipe(Stream.run(stdio.stdout({ endOnDone: false })));

    if (finished.value.status === "failed") {
      return yield* new DeploymentFailure({
        reason: `Run ${resultId} failed; its record above says why`,
      });
    }

    return yield* Effect.void;
  }
);

const runCommand = Command.make(
  "run",
  {
    id: Argument.String("scraper-id"),
    input: Flag.String("input").pipe(
      Flag.withDescription("The Scraper's input as JSON"),
      Flag.withDefault("{}")
    ),
  },
  Effect.fn(function* runScraper({ id, input }) {
    const { client } = yield* deployer();

    const parsed = yield* Schema.decodeEffect(
      Schema.fromJsonString(Schema.Json)
    )(input).pipe(
      Effect.mapError(
        () => new DeploymentFailure({ reason: "--input must be JSON" })
      )
    );

    const { resultId } = yield* client.startRun(id, parsed);

    yield* Console.error(
      `Run ${resultId} started; it continues on the instance if you stop waiting, and \`scwrap results ${resultId}\` reads it`
    );

    return yield* printResult(resultId);
  })
).pipe(
  Command.withDescription(
    "Run a Scraper, wait for it to end, and print its result record on standard error and its items on standard output, one JSON line each"
  )
);

const resultsCommand = Command.make(
  "results",
  { resultId: Argument.String("resultId") },
  ({ resultId }) => printResult(resultId)
).pipe(
  Command.withDescription(
    "Wait for a Run to end, then print its result record on standard error and its items on standard output, one JSON line each"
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

const printLink = Effect.fn("DeploymentCli.printLink")(
  function* printLink(link: {
    readonly expiresAt: number;
    readonly token: string;
    readonly url: string;
  }) {
    yield* Console.error(
      `Open this link once, within 24 hours, to see ${link.token}; the instance keeps only its digest:`
    );
    yield* Console.log(link.url);
  }
);

const usersList = Command.make(
  "list",
  {},
  Effect.fn(function* usersList() {
    const { client } = yield* deployer();

    yield* Console.log(JSON.stringify(yield* client.readUsers(), null, 2));
  })
).pipe(
  Command.withDescription(
    "Show who this token is and the instance's users with their token names; admins see everyone"
  )
);

const usersAdd = Command.make(
  "add",
  {
    admin: Flag.Boolean("admin").pipe(
      Flag.withDescription("Make the user an admin"),
      Flag.withDefault(false)
    ),
    name: Argument.String("name").pipe(Argument.withSchema(UserName)),
  },
  Effect.fn(function* usersAdd({ admin, name }) {
    const { client } = yield* deployer();

    yield* printLink(yield* client.addUser(name, admin));
  })
).pipe(
  Command.withDescription(
    "Add a person and print a one-time link to their first token, <name>/default; needs an admin token"
  )
);

const usersApply = Command.make(
  "apply",
  {
    deploymentId: resubmission,
    file: Argument.String("file"),
  },
  Effect.fn(function* usersApply({ deploymentId, file }) {
    const users = yield* readJson(file, Users);

    return yield* submitOnce(
      deploymentId,
      (submitted, expectedGeneration) => ({
        deploymentId: submitted,
        expectedGeneration,
        users,
      }),
      { users: file },
      `scwrap users apply ${file}`,
      false
    );
  })
).pipe(
  Command.withDescription(
    "Replace the instance's users with the JSON file of users, admin flags and token digests; needs an admin token. For migrations: add_user and create_token cover everyday changes"
  )
);

const usersCommand = Command.make("users").pipe(
  Command.withDescription("Manage the people who use the instance"),
  Command.withSubcommands([usersList, usersAdd, usersApply])
);

const tokensCreate = Command.make(
  "create",
  {
    name: Argument.String("name").pipe(Argument.withSchema(TokenName)),
    user: Flag.optional(
      Flag.String("user").pipe(
        Flag.withSchema(UserName),
        Flag.withDescription("Make it for another user; needs an admin token")
      )
    ),
  },
  Effect.fn(function* tokensCreate({ name, user }) {
    const { client } = yield* deployer();

    yield* printLink(
      yield* client.createToken(name, Option.getOrUndefined(user))
    );
  })
).pipe(
  Command.withDescription(
    "Make another token for yourself, such as ci or hermes, and print a one-time link to it"
  )
);

const tokensRevoke = Command.make(
  "revoke",
  {
    name: Argument.String("name").pipe(Argument.withSchema(TokenName)),
    user: Flag.optional(
      Flag.String("user").pipe(
        Flag.withSchema(UserName),
        Flag.withDescription(
          "Revoke another user's token; needs an admin token"
        )
      )
    ),
  },
  Effect.fn(function* tokensRevoke({ name, user }) {
    const { client } = yield* deployer();

    const me = Option.isSome(user)
      ? user.value
      : (yield* client.readUsers()).user;

    yield* Console.log(JSON.stringify(yield* client.revokeToken(me, name)));
  })
).pipe(Command.withDescription("Revoke one of your tokens by name"));

const tokensCommand = Command.make("tokens").pipe(
  Command.withDescription("Make and revoke your tokens"),
  Command.withSubcommands([tokensCreate, tokensRevoke])
);

const providerArgument = Argument.Literals(
  "provider",
  ConnectionProvider.literals
);

const readKey = Effect.fn("DeploymentCli.readKey")(function* readKey(
  asked: string | null
) {
  if (asked === null) {
    return "";
  }

  const stdio = yield* Stdio.Stdio;

  if (yield* stdio.stdinIsTerminal) {
    return Redacted.value(
      yield* Prompt.run(Prompt.Password({ message: `Enter ${asked}` }))
    );
  }

  return (yield* stdio.stdin.pipe(Stream.decodeText, Stream.mkString)).replace(
    /\r?\n$/u,
    ""
  );
});

const verified = Effect.fn("DeploymentCli.verifyKey")(function* verified(
  provider: typeof ConnectionProvider.Type,
  secret: Readonly<Record<string, string>>
) {
  const http = yield* HttpClient.HttpClient;

  const probe = (request: HttpClientRequest.HttpClientRequest) =>
    http.execute(request).pipe(
      Effect.map((response) => response.status),
      Effect.orElseSucceed(() => 0)
    );

  const keyCheck = connectionKeyCheck(provider, secret);

  const status =
    keyCheck === null
      ? null
      : yield* probe(
          HttpClientRequest.get(keyCheck.url).pipe(
            HttpClientRequest.setHeaders(keyCheck.headers)
          )
        );

  if (status === 401 || status === 403) {
    return yield* new DeploymentFailure({
      reason: `${provider} refused the key (HTTP ${status}); nothing was stored`,
    });
  }

  if (status === null || status < 200 || status >= 300) {
    yield* Console.error(
      `The key was not checked with ${provider}${status === null ? "" : ` (HTTP ${status})`}; the first call that uses it will tell.`
    );
  }

  return yield* Effect.void;
});

const connect = Command.make(
  "connect",
  {
    name: Flag.optional(
      Flag.String("name").pipe(
        Flag.withSchema(ConnectionName),
        Flag.withDescription(
          "The connection's name; default, then default-2, default-3 and so on"
        )
      )
    ),
    provider: providerArgument,
    settings: Flag.KeyValuePair("set").pipe(
      Flag.withDescription(
        "A setting besides the key, such as --set url=https://firecrawl.example for a self-hosted Firecrawl, --set account=<id> for workers-ai, or --set groups=RESIDENTIAL for apify-proxy"
      ),
      Flag.withDefault({})
    ),
  },
  Effect.fn(function* connect({ name, provider, settings }) {
    const { client } = yield* deployer();
    const key = yield* readKey(connectionKey[provider]);

    const secret = {
      ...settings,
      ...(key === "" ? undefined : { key }),
    };

    yield* verified(provider, secret);

    const entry = yield* client.connect({
      provider,
      secret,
      ...(Option.isSome(name) ? { name: name.value } : undefined),
    });

    yield* Console.log(JSON.stringify(entry));
  })
).pipe(
  Command.withDescription(
    "Store a provider's key on the instance as a connection; the key is entered at a prompt or piped to standard input and never printed"
  )
);

const connectionsPull = Command.make(
  "pull",
  {
    out: Flag.String("out").pipe(
      Flag.withDescription("Where to write the declaration"),
      Flag.withDefault(connectionsFile)
    ),
  },
  Effect.fn(function* connectionsPull({ out }) {
    const { client } = yield* deployer();
    const fs = yield* FileSystem.FileSystem;

    yield* fs.writeFileString(
      out,
      connectionsDeclaration(yield* client.readConnections())
    );
    yield* Console.error(
      `Wrote ${out}: the type checker now refuses a connection this token cannot use`
    );
  })
).pipe(
  Command.withDescription(
    `Write ${connectionsFile}, the connections this token's Releases can use, for the type checker`
  )
);

const connectionsCommand = Command.make(
  "connections",
  {},
  Effect.fn(function* connections() {
    const { client } = yield* deployer();
    const reachable = yield* client.readConnections();

    yield* Console.log(
      [
        ["provider", "name", "added by", "key", "key set at"],
        ...reachable.connections.map((entry) => [
          entry.provider,
          entry.name,
          entry.owner,
          Match.value(entry.keySet).pipe(
            Match.when(true, () => "set"),
            Match.when(false, () => "none"),
            Match.orElse(() => "unknown")
          ),
          entry.keySetAt === undefined || entry.keySetAt === null
            ? "-"
            : DateTime.formatIso(DateTime.makeUnsafe(entry.keySetAt)),
        ]),
      ]
        .map((row) =>
          row
            .map((cell) => cell.padEnd(14))
            .join("")
            .trimEnd()
        )
        .join("\n")
    );
  })
).pipe(
  Command.withDescription(
    "List the instance's connections, which every Release can use, with whether each holds a key and since when; never the key itself"
  ),
  Command.withSubcommands([connectionsPull])
);

const disconnect = Command.make(
  "disconnect",
  {
    name: Flag.String("name").pipe(
      Flag.withSchema(ConnectionName),
      Flag.withDefault("default")
    ),
    provider: providerArgument,
  },
  Effect.fn(function* disconnect({ name, provider }) {
    const { client } = yield* deployer();

    yield* Console.log(
      JSON.stringify(yield* client.disconnect({ name, provider }))
    );
  })
).pipe(
  Command.withDescription(
    "Remove a connection and its key; Releases that used it switch on their next call"
  )
);

const secrets = Command.make("secrets").pipe(
  Command.withDescription("Rotate the release Worker's secrets"),
  Command.withSubcommands([setSecret])
);

const build = Command.make(
  "build",
  { out: Flag.String("out") },
  Effect.fn(function* build({ out }) {
    const fs = yield* FileSystem.FileSystem;
    const bundle = yield* buildBundle("index.ts");
    yield* fs.writeFileString(out, JSON.stringify(bundle));
    yield* Console.log(`${out}: ${bundle.bundles.length} bundles`);
  })
).pipe(
  Command.withDescription("Bundle the Collections exported by index.ts locally")
);

const sources = Command.make("sources").pipe(
  Command.withSubcommands([
    Command.make(
      "reconnect",
      {
        name: Argument.String("name").pipe(Argument.withSchema(ConnectionName)),
      },
      Effect.fn(function* reconnect({ name }) {
        const { client } = yield* deployer();

        yield* Console.log(JSON.stringify(yield* client.reconnectSource(name)));
      })
    ).pipe(
      Command.withDescription(
        "Issue a private link to replace a GitHub source's read token without rotating its deploy token"
      )
    ),
    Command.make(
      "update-token",
      { clear: Flag.Boolean("clear").pipe(Flag.withDefault(false)) },
      Effect.fn(function* updateToken({ clear }) {
        const { client } = yield* deployer();

        const token = clear
          ? null
          : Redacted.make(
              yield* readKey("GitHub token for public repositories (read-only)")
            );

        yield* Console.log(JSON.stringify(yield* client.setUpdateToken(token)));
      })
    ).pipe(
      Command.withDescription(
        "Set the instance's GitHub read token for public update checks from a hidden prompt or stdin, or remove it with --clear"
      )
    ),
    Command.make(
      "add",
      {
        connection: Flag.optional(Flag.String("connection")),
        name: Argument.String("name").pipe(Argument.withSchema(ConnectionName)),
        repository: Argument.String("github:owner/repo"),
      },
      Effect.fn(function* addSource({ name, repository, connection: github }) {
        if (!repository.startsWith("github:")) {
          return yield* new DeploymentFailure({
            reason: "Expected github:owner/repo",
          });
        }

        const { client } = yield* deployer();

        const added = yield* client.addSource({
          name,
          repository: repository.slice("github:".length),
          ...(Option.isSome(github) ? { connection: github.value } : undefined),
        });

        return yield* Console.log(JSON.stringify(added));
      })
    ).pipe(
      Command.withDescription(
        "Register a GitHub repository and issue or rotate its deploy token. Keep the output private."
      )
    ),
  ])
);

const install = Command.make(
  "install",
  {
    name: Flag.optional(
      Flag.String("name").pipe(Flag.withSchema(ConnectionName))
    ),
    rollback: Flag.Boolean("rollback").pipe(Flag.withDefault(false)),
    target: Argument.String("file-or-source@commit"),
  },
  Effect.fn(function* install({ target, name, rollback: restore }) {
    const { client } = yield* deployer();
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const local = !restore && target.endsWith(".scwrap");
    const at = target.lastIndexOf("@");

    if (
      !local &&
      (Option.isSome(name) ||
        (!restore && (at < 1 || !/^[a-f0-9]{40}$/u.test(target.slice(at + 1)))))
    ) {
      return yield* new DeploymentFailure({
        reason:
          "Use a .scwrap file, source@<full commit SHA>, or --rollback <installation>. --name applies only to files.",
      });
    }

    const sourceName = restore ? target : target.slice(0, at);

    const installation = yield* Schema.decodeEffect(ConnectionName)(
      local
        ? Option.getOrElse(name, () => path.basename(target, ".scwrap"))
        : sourceName
    );

    const { generation } = yield* client.readDeployments();

    const command = {
      deploymentId: yield* random.uuidV4(),
      expectedGeneration: generation,
      installation,
    };

    const remote = restore
      ? { rollbackInstallation: true as const }
      : { commit: target.slice(at + 1) };

    const fields = local
      ? { package: yield* readJson(target, BundlePackage) }
      : remote;

    const status = yield* client.install({ ...command, ...fields });
    yield* Console.log(JSON.stringify({ installation, ...status }));

    if (status.status === "pending") {
      return yield* new DeploymentFailure({
        reason: `Pending; check scwrap deployments get ${status.deploymentId}`,
      });
    }

    return yield* Effect.void;
  })
).pipe(
  Command.withDescription(
    "Replace an entire installation from a package or GitHub Release, or restore its previous version"
  )
);

const update = Command.make(
  "update",
  {
    check: Flag.Boolean("check"),
    name: Argument.String("source").pipe(Argument.withSchema(ConnectionName)),
  },
  Effect.fn(function* update({ name, check: checkOnly }) {
    if (!checkOnly) {
      return yield* new DeploymentFailure({
        reason: "Use --check to compare published commits without installing",
      });
    }

    const { client } = yield* deployer();

    return yield* Console.log(JSON.stringify(yield* client.checkUpdate(name)));
  })
);

export const command = root.pipe(
  Command.withSubcommands([
    build,
    install,
    sources,
    update,
    list,
    check,
    builds,
    deploy,
    source,
    runCommand,
    resultsCommand,
    retry,
    remove,
    rollback,
    platformCommand,
    usersCommand,
    tokensCommand,
    connect,
    connectionsCommand,
    disconnect,
    secrets,
  ])
);
