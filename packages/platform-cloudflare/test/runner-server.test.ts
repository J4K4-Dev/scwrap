import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { digest } from "@scwrap/deploy/protocol";
import { Effect, FileSystem, Schedule, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";

const runnerToken = "runner-test-token";

const release = `export const browser = false;
export async function* run(input, browser) {
  yield { browser, input };
  if (input.oversized) yield { padding: "x".repeat(1100000) };
}`;

const Frame = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ item: Schema.Json }),
    Schema.Struct({ done: Schema.Literal(true) }),
    Schema.Struct({ error: Schema.String }),
  ])
);

const call = (body: Schema.Json, authorization: string) =>
  HttpClientRequest.post("http://127.0.0.1:8080/run").pipe(
    HttpClientRequest.setHeader("authorization", authorization),
    HttpClientRequest.bodyJsonUnsafe(body),
    HttpClient.execute,
    Effect.timeout("10 seconds"),
    Effect.flatMap((response) =>
      response.text.pipe(
        Effect.map((text) => ({ status: response.status, text }))
      )
    )
  );

const frames = (text: string) =>
  Effect.forEach(
    text.split("\n").filter((line) => line !== ""),
    (line) => Schema.decodeUnknownEffect(Frame)(line)
  );

const startRunner = Effect.gen(function* startRunner() {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const directory = yield* fs.makeTempDirectoryScoped();

  yield* spawner.spawn(
    ChildProcess.make(
      "node",
      // oxlint-disable-next-line scwrap-boundaries/test-data-in-fixtures -- the built Runner server is the program under test, not test data
      [new URL("../dist/runner-server.js", import.meta.url).pathname],
      {
        cwd: directory,
        env: { BROWSER_USE_API_KEY: "never-used", RUNNER_TOKEN: runnerToken },
        extendEnv: true,
        stderr: "inherit",
        stdout: "ignore",
      }
    )
  );

  yield* HttpClient.get("http://127.0.0.1:8080/health").pipe(
    Effect.filterOrFail((response) => response.status === 200),
    Effect.timeout("2 seconds"),
    Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 150 })
  );
});

describe("Runner server", () => {
  it.effect(
    "runs a release only for the Runner token and its digest, without a browser it did not ask for, and refuses an item above 1 MiB",
    () =>
      Effect.gen(function* runnerServer() {
        yield* startRunner;

        const invocation = (input: Schema.Json, code = release) =>
          Effect.map(digest(release), (hex) => ({
            code,
            digest: hex,
            input,
          }));

        const valid = yield* invocation({ date: "2026-11-27" });

        expect((yield* call(valid, "Bearer wrong")).status).toBe(401);
        expect((yield* call(valid, runnerToken)).status).toBe(401);

        const tampered = yield* invocation({}, `${release}\n`);

        expect(yield* call(tampered, `Bearer ${runnerToken}`)).toMatchObject({
          status: 400,
          text: "Digest mismatch",
        });

        const accepted = yield* call(valid, `Bearer ${runnerToken}`);

        expect(accepted.status).toBe(200);
        expect(yield* frames(accepted.text)).toStrictEqual([
          { item: { browser: {}, input: { date: "2026-11-27" } } },
          { done: true },
        ]);

        const oversized = yield* call(
          yield* invocation({ oversized: true }),
          `Bearer ${runnerToken}`
        );

        const [first, last] = yield* frames(oversized.text);

        expect(first).toStrictEqual({
          item: { browser: {}, input: { oversized: true } },
        });
        expect(JSON.stringify(last)).toContain("Output item exceeds 1 MiB");
      }).pipe(
        Effect.scoped,
        Effect.provide([NodeServices.layer, FetchHttpClient.layer]),
        TestClock.withLive
      )
  );
});
