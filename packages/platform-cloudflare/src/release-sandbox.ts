import { InstanceCredentials, RunTimeout, SchemaDrift } from "@scwrap/domain";
import type { InstanceCredentialsService } from "@scwrap/domain";
import { ConfigProvider, Effect, Option, Schema, Stream } from "effect";

import {
  firstRequest,
  runLimitMillis,
  withinRunLimit,
} from "./release-contract.js";
import { encodeFrames, RunnerFailure } from "./runner-protocol.js";
import type { ReleaseModule } from "./runtime.js";

export interface SandboxRun {
  readonly credentials: InstanceCredentialsService;
  readonly runId: string;
  readonly settings: Readonly<Record<string, string>>;
}

export const sandboxFrames = (
  release: ReleaseModule,
  input: Schema.Json,
  options: SandboxRun
) =>
  Stream.unwrap(
    firstRequest(release.definition).pipe(
      Effect.map((rpc) => {
        const validate = Schema.decodeUnknownEffect(
          Schema.toEncoded(rpc.successSchema.success),
          { onExcessProperty: "error" }
        );

        const items = (
          release.stream?.(input) ?? Stream.die("Worker release has no stream")
        ).pipe(
          Stream.mapEffect((item) =>
            validate(item).pipe(
              Effect.mapError(
                (issue) =>
                  new SchemaDrift({
                    reason: "Output schema rejected item",
                    sample: String(issue).slice(0, 500),
                  })
              )
            )
          ),
          Stream.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({
              ...options.settings,
              SCWRAP_RUN_ID: options.runId,
            })
          ),
          Stream.provideService(
            InstanceCredentials,
            Option.some(options.credentials)
          )
        );

        return encodeFrames(
          withinRunLimit(items, runLimitMillis(release.maxRunDuration)),
          Schema.Union([RunTimeout, rpc.successSchema.error])
        );
      }),
      Effect.catchTag("ReleaseUnavailable", ({ reason }) =>
        Effect.succeed(
          encodeFrames(Stream.fail(new RunnerFailure({ reason })), Schema.Never)
        )
      )
    )
  );
