import * as Cloudflare from "@alchemy.run/cloudflare";
import type { ContainerExecOptions } from "@alchemy.run/cloudflare";
import { Effect, Schema, Semaphore } from "effect";

import { BuildBox, Toolchains } from "./instance-build-box.js";

export const CheckResult = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  diagnostics: Schema.String,
  ok: Schema.Boolean,
});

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

    const exec = Effect.fn("BuildChecker.exec")(function* exec(
      step: string,
      limit: `${number} seconds` | `${number} minutes`,
      command: string[],
      stdin?: ReadableStream
    ) {
      yield* Effect.annotateCurrentSpan({ step });
      yield* Effect.logInfo(`Build step ${step} started`);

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
                      `Build step ${step} did not finish within ${limit}`
                    )
                  )
                ),
          })
        );

      yield* Effect.logInfo(
        `Build step ${step} exited with ${output.exitCode}`
      );

      return {
        exitCode: output.exitCode,
        output: decoder.decode(output.stdout),
      };
    });

    const unpack = Effect.fn("BuildChecker.unpack")(function* unpack(
      toolchain: string
    ) {
      const ready = yield* exec("probe", "30 seconds", [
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

    // @effect-diagnostics-next-line returnEffectInGen:off -- Alchemy's Durable Object init returns the Effect that builds the object's methods.
    return Effect.map(Semaphore.make(1), (permit) => ({
      check: (
        toolchain: string,
        files: Readonly<Record<string, string>>,
        entry: string | null
      ) =>
        Effect.gen(function* check() {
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
                  Effect.die(
                    "The build container did not start within 1 minute"
                  ),
              })
            );
          yield* unpack(toolchain);

          const checked = yield* exec(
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

          return yield* Schema.decodeEffect(Schema.fromJsonString(CheckResult))(
            checked.output.trim().split("\n").at(-1) ?? ""
          );
        }).pipe(Effect.orDie, Semaphore.withPermit(permit)),
    }));
  }).pipe(Effect.provide(Cloudflare.R2.ReadBucketBinding))
) {}
