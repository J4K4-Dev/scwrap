import * as Cloudflare from "@alchemy.run/cloudflare";
import type { ContainerExecOptions } from "@alchemy.run/cloudflare";
import { Clock, Effect, Option, Schema, Semaphore } from "effect";

import { BuildBox, Toolchains } from "./instance-build-box.js";

export const CheckResult = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  crashed: Schema.optionalKey(Schema.String),
  diagnostics: Schema.String,
  log: Schema.optionalKey(Schema.String),
  ok: Schema.Boolean,
});

type Note = (line: string) => Effect.Effect<void>;

const maxLogLength = 32_000;

const logOf = (lines: readonly string[]) => {
  const log = lines.join("\n");

  return log.length > maxLogLength
    ? `[earlier lines cut]\n${log.slice(-maxLogLength)}`
    : log;
};

const decodeMessage = Schema.decodeUnknownOption(
  Schema.Struct({ message: Schema.String })
);

type Stdin = Exclude<NonNullable<ContainerExecOptions["stdin"]>, "pipe">;

const decoder = new TextDecoder();

const stdinOf = (stream: ReadableStream) =>
  // SAFETY: the stream is a byte stream from the Workers runtime, which is what a Container process reads on stdin.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- the DOM and Workers stream types describe the same runtime object and differ only in their declarations.
  stream as unknown as Stdin;

export class BuildChecker extends Cloudflare.DurableObject<BuildChecker>()(
  "BuildChecker",
  Effect.gen(function* buildChecker() {
    const box = yield* BuildBox;
    const toolchains = yield* Cloudflare.R2.ReadBucket(Toolchains);

    const live = new Map<string, string[]>();

    const exec = Effect.fn("BuildChecker.exec")(function* exec(
      note: Note,
      step: string,
      limit: `${number} seconds` | `${number} minutes`,
      command: string[],
      stdin?: ReadableStream
    ) {
      yield* Effect.annotateCurrentSpan({ step });
      yield* Effect.logInfo(`Build step ${step} started`);
      yield* note(`${step} started`);

      const output = yield* box
        .exec(
          command,
          stdin === undefined
            ? { stderr: "combined" }
            : { stderr: "combined", stdin: stdinOf(stdin) }
        )
        .pipe(
          Effect.flatMap((process) => process.output()),
          Effect.scoped,
          Effect.timeoutOrElse({
            duration: limit,
            orElse: () =>
              box
                .destroy()
                .pipe(
                  Effect.ignore,
                  Effect.andThen(
                    Effect.die(
                      `Build step ${step} did not finish within ${limit}; the build container was restarted`
                    )
                  )
                ),
          })
        );

      yield* Effect.logInfo(
        `Build step ${step} exited with ${output.exitCode}`
      );
      yield* note(`${step} exited with ${output.exitCode}`);

      return {
        exitCode: output.exitCode,
        output: decoder.decode(output.stdout),
      };
    });

    const unpack = Effect.fn("BuildChecker.unpack")(function* unpack(
      note: Note,
      toolchain: string
    ) {
      const ready = yield* exec(note, "probe", "30 seconds", [
        "test",
        "-f",
        `/toolchains/${toolchain}/.ready`,
      ]);

      if (ready.exitCode === 0) {
        return yield* Effect.void;
      }

      const archive = yield* toolchains.get(`toolchains/${toolchain}.tgz`);

      if (archive?.readable === undefined) {
        return yield* Effect.die(`Toolchain ${toolchain} is missing`);
      }

      const unpacked = yield* exec(
        note,
        "unpack",
        "3 minutes",
        [
          "sh",
          "-ec",
          `mkdir -p /toolchains; unpacking=$(mktemp -d /toolchains/.unpacking-XXXXXX); tar -xz -C "$unpacking"; touch "$unpacking/.ready"; mv -T "$unpacking" /toolchains/${toolchain} 2>/dev/null || rm -rf "$unpacking"`,
        ],
        archive.readable
      );

      if (unpacked.exitCode !== 0) {
        return yield* Effect.die(
          `Unpacking toolchain ${toolchain} failed: ${unpacked.output}`
        );
      }

      return yield* Effect.void;
    });

    const steps = Effect.fn("BuildChecker.steps")(function* steps(
      note: Note,
      toolchain: string,
      files: Readonly<Record<string, string>>,
      entry: string | null
    ) {
      yield* note("waiting for the build container");
      yield* box
        .start({
          enableInternet: false,
          entrypoint: ["sleep", "infinity"],
          image: "cloudflare/debian-trixie",
          instance: "basic",
        })
        .pipe(
          Effect.andThen(box.setInactivityTimeout(10 * 60 * 1000)),
          Effect.timeoutOrElse({
            duration: "1 minute",
            orElse: () =>
              Effect.die("The build container did not start within 1 minute"),
          })
        );
      yield* note("build container running");
      yield* unpack(note, toolchain);

      const checked = yield* exec(
        note,
        "check",
        "3 minutes",
        [
          "node",
          `/toolchains/${toolchain}/build-check.mjs`,
          ...(entry === null ? [] : [entry]),
        ],
        new Blob([JSON.stringify(files)]).stream()
      );

      if (checked.exitCode !== 0) {
        return yield* Effect.die(`Build check crashed: ${checked.output}`);
      }

      const lines = checked.output.trimEnd().split("\n");

      for (const line of lines.slice(0, -1)) {
        yield* note(`  ${line}`);
      }

      return yield* Schema.decodeEffect(Schema.fromJsonString(CheckResult))(
        lines.at(-1) ?? ""
      ).pipe(Effect.orDie);
    });

    // @effect-diagnostics-next-line returnEffectInGen:off -- Alchemy's Durable Object init returns the Effect that builds the object's methods.
    return Effect.map(Semaphore.make(1), (permit) => ({
      check: (
        buildId: string,
        toolchain: string,
        files: Readonly<Record<string, string>>,
        entry: string | null
      ) =>
        Effect.gen(function* check() {
          const started = yield* Clock.currentTimeMillis;
          const lines: string[] = [];

          const note: Note = (line) =>
            Clock.currentTimeMillis.pipe(
              Effect.map((now) =>
                lines.push(
                  `${((now - started) / 1000).toFixed(1).padStart(6)}s ${line}`
                )
              ),
              Effect.asVoid
            );

          live.set(buildId, lines);
          yield* note(
            "waiting for this build checker to finish the builds ahead of it"
          );

          const result = yield* steps(note, toolchain, files, entry).pipe(
            Semaphore.withPermit(permit),
            Effect.orDie,
            Effect.catchDefect((defect) => {
              const crashed = decodeMessage(defect).pipe(
                Option.match({
                  onNone: () => String(defect),
                  onSome: ({ message }) => message,
                })
              );

              return note(`crashed: ${crashed}`).pipe(
                Effect.as(
                  CheckResult.make({ crashed, diagnostics: "", ok: false })
                )
              );
            })
          );

          return CheckResult.make({ ...result, log: logOf(lines) });
        }).pipe(Effect.ensuring(Effect.sync(() => live.delete(buildId)))),
      progress: (buildId: string) =>
        Effect.sync(() => {
          const lines = live.get(buildId);

          return lines === undefined ? null : logOf(lines);
        }),
    }));
  }).pipe(Effect.provide(Cloudflare.R2.ReadBucketBinding))
) {}
