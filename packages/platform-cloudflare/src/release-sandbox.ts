// @effect-diagnostics asyncFunction:off -- requestLimit wraps the sandbox's fetch and front-desk RPC calls, which are Promise boundaries the runtime calls.
import {
  Connection,
  InstanceCredentials,
  InvalidInput,
  RequestLimitExceeded,
  RunTimeout,
  SchemaDrift,
} from "@scwrap/domain";
import type {
  AnyConnection,
  InstanceCredentialsService,
  LegacyInstanceCredentialsService,
} from "@scwrap/domain";
import { Cause, ConfigProvider, Effect, Option, Schema, Stream } from "effect";
import {
  FetchHttpClient,
  Headers,
  HttpClient,
  HttpTraceContext,
} from "effect/http";

import {
  firstRequest,
  runLimitMillis,
  withinRunLimit,
} from "./release-contract.js";
import type { ReleaseDefinition } from "./release-contract.js";
import { encodeFrames, RunnerFailure } from "./runner-protocol.js";
import { sandboxTraceExport } from "./tracing.js";
import type { TracesDesk } from "./tracing.js";

export interface ReleaseModule {
  readonly definition: ReleaseDefinition;
  readonly maxRunDuration?: number | undefined;
  readonly stream?: (
    input: Schema.Json
  ) => Stream.Stream<unknown, unknown, AnyConnection>;
}

export interface SandboxRun {
  readonly credentials: InstanceCredentialsService;
  readonly runId: string;
  readonly settings: Readonly<Record<string, string>>;
  readonly stopRequested?: (() => Promise<void>) | undefined;
  readonly requestLimit?: RequestLimit | undefined;
  readonly traces?:
    | {
        readonly desk: TracesDesk;
        readonly protocol: string | undefined;
        readonly parent: Readonly<Record<string, string>>;
      }
    | undefined;
}

type RequestLimit = ReturnType<typeof requestLimit>;

const limitRefusal = /Too many (?:subrequests|API requests)/u;

export const requestLimit = () => {
  const state = { refusal: "" };

  const watching =
    <Args extends unknown[], A>(call: (...args: Args) => Promise<A>) =>
    async (...args: Args) => {
      try {
        return await call(...args);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);

        if (limitRefusal.test(message)) {
          state.refusal = message;
        }

        throw error;
      }
    };

  return {
    credentials: (
      credentials: InstanceCredentialsService
    ): InstanceCredentialsService => ({
      aiFetch: watching(
        // oxlint-disable-next-line typescript/promise-function-async -- aiFetch is the front desk's RPC method, a Promise boundary.
        (connection, request) => credentials.aiFetch(connection, request)
      ),
      browserOpen: watching(
        // oxlint-disable-next-line typescript/promise-function-async -- browserOpen is the front desk's RPC method, a Promise boundary.
        (provider, connection, options) =>
          credentials.browserOpen(provider, connection, options)
      ),
      firecrawlFetch: watching(
        // oxlint-disable-next-line typescript/promise-function-async -- firecrawlFetch is the front desk's RPC method, a Promise boundary.
        (connection, request) => credentials.firecrawlFetch(connection, request)
      ),
      managedFetch: watching(
        // oxlint-disable-next-line typescript/promise-function-async -- the front desk is an RPC stub.
        (provider, connection, request) =>
          credentials.managedFetch(provider, connection, request)
      ),
      proxyFetch: watching(
        // oxlint-disable-next-line typescript/promise-function-async -- proxyFetch is the front desk's RPC method, a Promise boundary.
        (connection, request, route, provider) =>
          credentials.proxyFetch(connection, request, route, provider)
      ),
    }),
    exceeded: () =>
      state.refusal === ""
        ? undefined
        : new RequestLimitExceeded({
            reason: `The Run reached Cloudflare's limit on outgoing requests from one Run, 10,000 by default: ${state.refusal.split("\n")[0] ?? ""} Split the work into Runs of fewer requests.`,
          }),
    watching,
  };
};

const legacyDesk = (
  desk: InstanceCredentialsService
): LegacyInstanceCredentialsService => ({
  // oxlint-disable-next-line typescript/promise-function-async -- the front desk is an RPC stub, a Promise boundary.
  aiFetch: (request) => desk.aiFetch("default", request),
  // oxlint-disable-next-line typescript/promise-function-async -- the front desk is an RPC stub, a Promise boundary.
  browserOpen: (provider, options) =>
    desk.browserOpen(provider, "default", options),
  // oxlint-disable-next-line typescript/promise-function-async -- the front desk is an RPC stub, a Promise boundary.
  firecrawlFetch: (_provider, request) =>
    desk.firecrawlFetch("default", request),
  // oxlint-disable-next-line typescript/promise-function-async -- the front desk is an RPC stub, a Promise boundary.
  proxyFetch: (request, route) => desk.proxyFetch("default", request, route),
});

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
          Stream.provide(Connection.frontDesk(options.credentials)),
          Stream.provideService(
            InstanceCredentials,
            Option.some(legacyDesk(options.credentials))
          ),
          Stream.provideService(
            FetchHttpClient.Fetch,
            options.requestLimit?.watching(globalThis.fetch.bind(globalThis)) ??
              globalThis.fetch
          ),
          Stream.catchCause((cause) => {
            const exceeded = options.requestLimit?.exceeded();

            return exceeded === undefined
              ? Stream.failCause(cause)
              : Stream.fail(exceeded);
          })
        );

        const { stopRequested, traces } = options;

        const bounded = withinRunLimit(
          items,
          runLimitMillis(release.maxRunDuration)
        ).pipe(
          Stream.interruptWhen(
            stopRequested === undefined
              ? Effect.never
              : Effect.tryPromise(
                  // oxlint-disable-next-line typescript/promise-function-async -- stopRequested is the Run owner's RPC stub, a Promise boundary.
                  () => stopRequested()
                ).pipe(
                  Effect.catchTag("UnknownError", (lost) =>
                    Effect.logWarning(
                      "The Run owner's stop request was lost; a forced deploy may not stop this Run",
                      Cause.fail(lost)
                    ).pipe(Effect.andThen(Effect.never))
                  )
                )
          ),
          Stream.provideService(HttpClient.TracerPropagationEnabled, false)
        );

        const errors = Schema.Union([
          RunTimeout,
          RequestLimitExceeded,
          SchemaDrift,
          InvalidInput,
          rpc.successSchema.error,
        ]);

        return traces === undefined
          ? encodeFrames(bounded, errors)
          : encodeFrames(
              bounded.pipe(
                Stream.withSpan("Sandbox.run", {
                  attributes: { "scwrap.result.id": options.runId },
                  parent: Option.getOrUndefined(
                    HttpTraceContext.fromHeaders(
                      Headers.fromInput(traces.parent)
                    )
                  ),
                })
              ),
              errors
            ).pipe(
              Stream.provide(sandboxTraceExport(traces.desk, traces.protocol))
            );
      }),
      Effect.catchTag("ReleaseUnavailable", ({ reason }) =>
        Effect.succeed(
          encodeFrames(Stream.fail(new RunnerFailure({ reason })), Schema.Never)
        )
      )
    )
  );
