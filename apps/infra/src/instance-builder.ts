import * as Cloudflare from "@alchemy.run/cloudflare";
import {
  BuildRequest,
  BuildStatus,
  digest,
  maxBuildSourceBytes,
} from "@scwrap/deploy/protocol";
import * as Workflows from "alchemy/Workflows";
import {
  Config,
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
  deploy: Schema.Boolean,
  entry: Schema.NullOr(Schema.String),
  files: Schema.Record(Schema.String, Schema.String),
  source: Sha256,
  toolchain: Sha256,
});

const CheckOutcome = Schema.Struct({
  ...CheckResult.fields,
  deploy: Schema.optionalKey(Schema.Boolean),
});

const Check = Workflow.make("Check", {
  idempotencyKey: ({ source, toolchain }) => `${toolchain}-${source}`,
  payload: CheckPayload,
  success: CheckOutcome,
});

const CheckLive = Workflows.layer(
  Check,
  Effect.gen(function* checkLive() {
    const checkers = yield* BuildChecker;

    return Effect.fn("Check")(function* check({
      deploy,
      entry,
      files,
      toolchain,
    }: typeof CheckPayload.Type) {
      const result = yield* Activity.make({
        execute: checkers.getByName("checker").check(toolchain, files, entry),
        name: "typecheck",
        success: CheckResult,
      });

      return CheckOutcome.make({ ...result, deploy });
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
          status: result.ok ? "passed" : "failed",
        }),
      Died: ({ defect }) =>
        failure(
          503,
          "unavailable",
          `Build ${buildId} ended without a result: ${decodeMessage(defect)
            .pipe(
              Option.match({
                onNone: () => String(defect),
                onSome: ({ message }) => message,
              })
            )
            .slice(0, 4000)}`
        ),
      Failed: () =>
        failure(503, "unavailable", `Build ${buildId} ended without a result`),
      Interrupted: () =>
        failure(503, "unavailable", `Build ${buildId} was interrupted`),
      NotStarted: () => failure(404, "not_found", `Unknown build ${buildId}`),
      Running: () => running(buildId),
    })
  );

const settled = (status: { readonly _tag: string }) =>
  !Predicate.isTagged(status, "Running") &&
  !Predicate.isTagged(status, "NotStarted");

const decodeRequest = Schema.decodeUnknownExit(
  Schema.fromJsonString(BuildRequest)
);

export default class InstanceBuilder extends Cloudflare.Worker<InstanceBuilder>()(
  "Builder",
  Effect.gen(function* props() {
    const stage = yield* Config.String("ALCHEMY_STAGE");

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
        const names = Object.keys(files).toSorted();

        const entry =
          decoded.value.entry ?? (names.length === 1 ? names[0] : null) ?? null;

        const source = yield* digest(
          JSON.stringify([
            deploy,
            entry,
            names.map((name) => [name, files[name]]),
          ])
        ).pipe(Effect.orDie);

        const run = yield* checks.start({
          deploy,
          entry,
          files,
          source,
          toolchain: toolchain.value,
        });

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
