import * as Cloudflare from "@alchemy.run/cloudflare";
import {
  BuildLog,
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
import {
  FindMyWay,
  HttpRouter,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { Activity, Workflow } from "effect/workflow";

import { BuildChecker, CheckResult } from "./instance-build-checker.js";

const Sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

const BuildPath = Schema.Struct({
  buildId: Schema.String.check(Schema.isPattern(/^[\w-]{1,128}$/u)),
});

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

    return Effect.fn("Check")(function* check(
      {
        attempt,
        deploy,
        entry,
        files,
        force,
        source,
        toolchain,
      }: typeof CheckPayload.Type,
      executionId: string
    ) {
      const checker =
        (Number.parseInt(source.slice(0, 8), 16) + (attempt ?? 0)) %
        checkerCount;

      const result = yield* Activity.make({
        execute: checkers
          .getByName(`checker-${checker}`)
          .check(executionId, toolchain, files, entry)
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

type CheckStatus = Workflows.Status<typeof CheckOutcome.Type, never>;

const crash = (buildId: string, reason: string) =>
  failure(
    503,
    "unavailable",
    `Build ${buildId} failed in the instance's build service, not in its source: ${reason.slice(0, 4000)}. Submit the same files again to retry it as a new build; its build log shows the steps it got through.`
  );

const defectReason = ({ defect }: Extract<CheckStatus, { _tag: "Died" }>) =>
  decodeMessage(defect).pipe(
    Option.match({
      onNone: () => String(defect),
      onSome: ({ message }) => message,
    })
  );

const answer = (buildId: string, status: CheckStatus) =>
  Match.value(status).pipe(
    Match.tagsExhaustive({
      Completed: ({ result }) =>
        result.crashed === undefined
          ? HttpServerResponse.jsonUnsafe({
              buildId,
              code: result.code,
              deploy: result.deploy === true,
              diagnostics: result.diagnostics,
              force: result.force === true,
              status: result.ok ? "passed" : "failed",
            })
          : crash(buildId, result.crashed),
      Died: (dead) => crash(buildId, defectReason(dead)),
      Failed: () =>
        failure(503, "unavailable", `Build ${buildId} ended without a result`),
      Interrupted: () =>
        failure(503, "unavailable", `Build ${buildId} was interrupted`),
      NotStarted: () => failure(404, "not_found", `Unknown build ${buildId}`),
      Running: () => running(buildId),
    })
  );

const buildLog = (
  buildId: string,
  status: CheckStatus,
  progress: Effect.Effect<string | null>
) => {
  const entry = (
    state: typeof BuildLog.Type.status,
    log: string,
    diagnostics = ""
  ) =>
    Effect.succeed(
      HttpServerResponse.jsonUnsafe(
        BuildLog.make({ buildId, diagnostics, log, status: state })
      )
    );

  return Match.value(status).pipe(
    Match.tagsExhaustive({
      Completed: ({ result: { crashed, diagnostics, log = "", ok } }) =>
        crashed === undefined
          ? entry(ok ? "passed" : "failed", log, diagnostics)
          : entry("unavailable", log),
      Died: (dead) =>
        entry("unavailable", `ended without a result: ${defectReason(dead)}`),
      Failed: () => entry("unavailable", "ended without a result"),
      Interrupted: () => entry("unavailable", "was interrupted"),
      NotStarted: () =>
        Effect.succeed(failure(404, "not_found", `Unknown build ${buildId}`)),
      Running: () =>
        progress.pipe(
          Effect.flatMap((log) =>
            entry(
              "running",
              log ?? "The build has not reached a build checker yet."
            )
          )
        ),
    })
  );
};

const lastAttempt = 3;

const died = (status: CheckStatus) =>
  Predicate.isTagged(status, "Died") ||
  Predicate.isTagged(status, "Interrupted") ||
  (Predicate.isTagged(status, "Completed") &&
    status.result.crashed !== undefined);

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
    const checkers = yield* BuildChecker;

    const report = (log: boolean) =>
      Effect.gen(function* reportBuild() {
        const path = yield* HttpRouter.schemaPathParams(BuildPath).pipe(
          Effect.option
        );

        if (Option.isNone(path)) {
          return failure(404, "not_found", "Not found");
        }

        const id = path.value.buildId;

        const status = yield* checks.get(id).status;

        return log
          ? yield* buildLog(
              id,
              status,
              Effect.forEach(
                Array.from(
                  { length: checkerCount },
                  (_, index) => `checker-${index}`
                ),
                (name) =>
                  checkers
                    .getByName(name)
                    .progress(id)
                    .pipe(
                      Effect.timeoutOption("5 seconds"),
                      Effect.map(Option.getOrNull),
                      Effect.orElseSucceed(() => null)
                    ),
                { concurrency: "unbounded" }
              ).pipe(
                Effect.map(
                  (logs) => logs.find((found) => found !== null) ?? null
                )
              )
            )
          : answer(id, status);
      });

    const submit = Effect.gen(function* submit() {
      const request = yield* HttpServerRequest.HttpServerRequest;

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
    });

    const router = yield* HttpRouter.make.pipe(
      Effect.provideService(HttpRouter.RouterConfig, {
        ...FindMyWay.strictConfig,
        maxParamLength: 128,
      })
    );

    yield* router.add("GET", "/builds/:buildId", report(false));
    yield* router.add("GET", "/builds/:buildId/log", report(true));
    yield* router.add("POST", "/builds", submit);

    return {
      // @effect-diagnostics-next-line anyUnknownInErrorContext:off -- asHttpEffect types route errors as unknown; orDie below ends them.
      fetch: router.asHttpEffect().pipe(
        Effect.catchIf(
          (error) =>
            HttpServerError.isHttpServerError(error) &&
            Predicate.isTagged(error.reason, "RouteNotFound"),
          () => Effect.succeed(failure(404, "not_found", "Not found"))
        ),
        Effect.orDie,
        Effect.scoped
      ),
    };
  }).pipe(
    Effect.provide(
      CheckLive.pipe(
        Layer.provideMerge(Cloudflare.Workflows.layerDurableObjectEngine())
      )
    )
  )
) {}
