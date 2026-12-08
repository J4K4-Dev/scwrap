import * as Cloudflare from "@alchemy.run/cloudflare";
import {
  BuildRequest,
  BuildStatus,
  digest,
  maxBuildSourceBytes,
} from "@scwrap/deploy/protocol";
import { Stage } from "alchemy/Stage";
import * as Workflows from "alchemy/Workflows";
import {
  Cause,
  Effect,
  Exit,
  Layer,
  Match,
  Option,
  Predicate,
  Schedule,
  Schema,
} from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { Activity, Workflow } from "effect/workflow";

import { BuildChecker, CheckResult } from "./instance-build-checker.js";

const Sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

const CheckPayload = Schema.Struct({
  attempt: Schema.optionalKey(Schema.Int),
  deploy: Schema.Boolean,
  entry: Schema.NullOr(Schema.String),
  files: Schema.Record(Schema.String, Schema.String),
  force: Schema.optionalKey(Schema.Boolean),
  source: Sha256,
  toolchain: Sha256,
});

const CheckOutcome = Schema.Struct({
  ...CheckResult.fields,
  deploy: Schema.optionalKey(Schema.Boolean),
  force: Schema.optionalKey(Schema.Boolean),
});

const Check = Workflow.make("Check", {
  idempotencyKey: ({ attempt, source, toolchain }) =>
    attempt === undefined
      ? `${toolchain}-${source}`
      : `${toolchain}-${source}-${attempt}`,
  payload: CheckPayload,
  success: CheckOutcome,
});

const checkerCount = 4;

const CheckLive = Workflows.layer(
  Check,
  Effect.gen(function* checkLive() {
    const checkers = yield* BuildChecker;

    return Effect.fn("Check")(function* check({
      attempt,
      deploy,
      entry,
      files,
      force,
      source,
      toolchain,
    }: typeof CheckPayload.Type) {
      const checker =
        (Number.parseInt(source.slice(0, 8), 16) + (attempt ?? 0)) %
        checkerCount;

      const result = yield* Activity.make({
        execute: checkers
          .getByName(`checker-${checker}`)
          .check(toolchain, files, entry)
          .pipe(
            Effect.catchCauseIf(Cause.hasFails, (cause) =>
              Effect.die(Cause.squash(cause))
            )
          ),
        name: "typecheck",
        success: CheckResult,
      });

      return CheckOutcome.make({ ...result, deploy, force: force === true });
    });
  })
);

const failure = (status: number, code: string, error: string) =>
  HttpServerResponse.jsonUnsafe({ code, error }, { status });

const running = (buildId: string) =>
  HttpServerResponse.jsonUnsafe(
    BuildStatus.make({ buildId, diagnostics: "", status: "running" }),
    { status: 202 }
  );

const decodeMessage = Schema.decodeUnknownOption(
  Schema.Struct({ message: Schema.String })
);

const answer = (
  buildId: string,
  status: Workflows.Status<typeof CheckOutcome.Type, never>
) =>
  Match.value(status).pipe(
    Match.tagsExhaustive({
      Completed: ({ result }) =>
        HttpServerResponse.jsonUnsafe({
          buildId,
          code: result.code,
          deploy: result.deploy === true,
          diagnostics: result.diagnostics,
          force: result.force === true,
          status: result.ok ? "passed" : "failed",
        }),
      Died: ({ defect }) =>
        failure(
          503,
          "unavailable",
          `Build ${buildId} failed in the instance's build service, not in its source: ${decodeMessage(
            defect
          )
            .pipe(
              Option.match({
                onNone: () => String(defect),
                onSome: ({ message }) => message,
              })
            )
            .slice(
              0,
              4000
            )}. Submit the same files again to retry it as a new build.`
        ),
      Failed: () =>
        failure(503, "unavailable", `Build ${buildId} ended without a result`),
      Interrupted: () =>
        failure(503, "unavailable", `Build ${buildId} was interrupted`),
      NotStarted: () => failure(404, "not_found", `Unknown build ${buildId}`),
      Running: () => running(buildId),
    })
  );

const lastAttempt = 3;

const died = (status: { readonly _tag: string }) =>
  Predicate.isTagged(status, "Died") ||
  Predicate.isTagged(status, "Interrupted");

const settled = (status: { readonly _tag: string }) =>
  !Predicate.isTagged(status, "Running") &&
  !Predicate.isTagged(status, "NotStarted");

const decodeRequest = Schema.decodeUnknownExit(
  Schema.fromJsonString(BuildRequest)
);

export default class InstanceBuilder extends Cloudflare.Worker<InstanceBuilder>()(
  "Builder",
  Effect.gen(function* props() {
    const stage = yield* Stage;

    return {
      main: import.meta.url,
      name: `scwrap-instance-${stage}-builder`,
      workersDev: false,
    };
  }),
  Effect.gen(function* builder() {
    const checks = yield* Workflows.RunWorkflow(Check);

    return {
      fetch: Effect.gen(function* fetch() {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const path = new URL(request.url, "https://builder.invalid").pathname;
        const id = /^\/builds\/(?<id>[\w-]{1,128})$/u.exec(path)?.groups?.id;

        if (request.method === "GET" && id !== undefined) {
          return answer(id, yield* checks.get(id).status);
        }

        if (request.method !== "POST" || path !== "/builds") {
          return failure(404, "not_found", "Not found");
        }

        const toolchain = Schema.decodeUnknownOption(Sha256)(
          request.headers["x-scwrap-toolchain"]
        );

        if (Option.isNone(toolchain)) {
          return failure(503, "unavailable", "The instance has no toolchain");
        }

        const body = yield* request.text.pipe(Effect.orDie);

        if (new TextEncoder().encode(body).byteLength > maxBuildSourceBytes) {
          return failure(
            413,
            "too_large",
            `A build's source is at most ${maxBuildSourceBytes} bytes`
          );
        }

        const decoded = decodeRequest(body);

        if (Exit.isFailure(decoded)) {
          return failure(400, "invalid_request", String(decoded.cause));
        }

        const { files } = decoded.value;
        const deploy = decoded.value.deploy === true;
        const force = decoded.value.force === true;
        const names = Object.keys(files).toSorted();

        const entry =
          decoded.value.entry ?? (names.length === 1 ? names[0] : null) ?? null;

        const sources = names.map((name) => [name, files[name]]);

        const source = yield* digest(
          JSON.stringify(
            force ? [deploy, entry, sources, force] : [deploy, entry, sources]
          )
        ).pipe(Effect.orDie);

        const payload = {
          deploy,
          entry,
          files,
          force,
          source,
          toolchain: toolchain.value,
        };

        const startAttempt = (
          attempt: number
        ): Effect.Effect<Effect.Success<ReturnType<typeof checks.start>>> =>
          checks
            .start(attempt === 0 ? payload : { ...payload, attempt })
            .pipe(
              Effect.flatMap((started) =>
                attempt < lastAttempt
                  ? started.status.pipe(
                      Effect.flatMap((status) =>
                        died(status)
                          ? startAttempt(attempt + 1)
                          : Effect.succeed(started)
                      )
                    )
                  : Effect.succeed(started)
              )
            );

        const run = yield* startAttempt(0);

        const status = yield* run.status.pipe(
          Effect.repeat({
            schedule: Schedule.spaced("500 millis"),
            until: settled,
          }),
          Effect.timeoutOption("20 seconds")
        );

        return Option.match(status, {
          onNone: () => running(run.executionId),
          onSome: (ended) => answer(run.executionId, ended),
        });
      }),
    };
  }).pipe(
    Effect.provide(
      CheckLive.pipe(
        Layer.provideMerge(Cloudflare.Workflows.layerDurableObjectEngine())
      )
    )
  )
) {}
