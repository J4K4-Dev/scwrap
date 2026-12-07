import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const settleAgainst = Effect.fn("settleAgainst")(function* settleAgainst(
  tries: number,
  answers: readonly string[]
) {
  const fs = yield* FileSystem.FileSystem;
  const file = `${yield* fs.makeTempDirectoryScoped()}/answers`;

  yield* fs.writeFileString(file, `${answers.join("\n")}\n`);

  const child = yield* (yield* ChildProcessSpawner.ChildProcessSpawner).spawn(
    ChildProcess.make("bash", [
      "-euo",
      "pipefail",
      "-c",
      `. "$1"
answers=$2
: >"$answers.asked"
edge() { echo >>"$answers.asked"; sed -n "$(wc -l <"$answers.asked")p" "$answers"; }
settle_seconds=0
if settle "$3" 200 edge; then settled=yes; else settled=no; fi
echo "$settled $(wc -l <"$answers.asked")"`,
      "settle",
      // oxlint-disable-next-line scwrap-boundaries/test-data-in-fixtures -- settle.sh is the program under test, not test data
      new URL("settle.sh", import.meta.url).pathname,
      file,
      String(tries),
    ])
  );

  const [stdout, code] = yield* Effect.all(
    [child.stdout.pipe(Stream.decodeText, Stream.mkString), child.exitCode],
    { concurrency: "unbounded" }
  );

  expect(code).toBe(0);

  const [settled, asked] = stdout.trim().split(" ");

  return { asked: Number(asked), settled: settled === "yes" };
});

it.effect(
  "waits past an edge that answers the new access table and then the old one",
  () =>
    Effect.gen(function* flapping() {
      expect(
        yield* settleAgainst(45, [
          "401",
          "200",
          "401",
          "200",
          "200",
          "200",
          "200",
          "200",
          "401",
        ])
      ).toEqual({ asked: 8, settled: true });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect("fails when the edge never answers five times in a row", () =>
  Effect.gen(function* unsettled() {
    expect(
      yield* settleAgainst(10, ["200", "200", "200", "200", "401", "200"])
    ).toEqual({ asked: 10, settled: false });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);
