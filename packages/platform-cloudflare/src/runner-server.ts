// @effect-diagnostics nodeBuiltinImport:off -- NodeHttpServer requires the native Node server constructor.
import { createServer } from "node:http";

import {
  NodeHttpServer,
  NodeRuntime,
  NodeServices,
} from "@effect/platform-node";
import {
  Cause,
  Config,
  ConfigProvider,
  Context,
  Crypto,
  Effect,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Schema,
  Stream,
} from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpMiddleware,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { OtlpExporter } from "effect/observability";

import { acceptsSecret } from "./bearer.js";
import { runBrowser } from "./browser-use.js";
import {
  describeFailure,
  encodedFailure,
  RunnerFailure,
} from "./runner-protocol.js";
import type { InstalledRelease } from "./runtime.js";
import { traceExport } from "./tracing.js";

const Invocation = Schema.Struct({
  code: Schema.String.check(Schema.isMaxLength(16 * 1024 * 1024)),
  digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  input: Schema.Json,
  runId: Schema.optionalKey(Schema.String),
});

type NodeRun = (
  input: Schema.Json,
  browser: {
    readonly endpoint?: string;
    readonly headers?: Readonly<Record<string, string>>;
  },
  context: Context.Context<never>
) => AsyncIterable<Schema.Json>;

const NodeRelease = Schema.Struct({
  browser: Schema.Literals([true, false, "browser-use", "browser-run"]),
  run: Schema.declare((value): value is NodeRun => Predicate.isFunction(value)),
  scraper: Schema.optionalKey(
    Schema.declare(
      (value): value is InstalledRelease["release"]["definition"] =>
        Predicate.hasProperty(value, "requests") &&
        value.requests instanceof Map
    )
  ),
});

const importRelease = (path: string) =>
  Effect.tryPromise({
    catch: (cause) => new RunnerFailure({ reason: String(cause) }),
    // oxlint-disable-next-line typescript/promise-function-async -- Dynamic import is the native asynchronous module loader.
    try: () => import(path),
  }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(NodeRelease)));

const routes = Effect.gen(function* runnerRoutes() {
  const router = yield* HttpRouter.HttpRouter;
  const fs = yield* FileSystem.FileSystem;
  const crypto = yield* Crypto.Crypto;
  const token = yield* Config.String("RUNNER_TOKEN");

  const flusher = yield* OtlpExporter.Flusher;
  const directory = yield* fs.realPath(".");
  yield* router.add("GET", "/health", HttpServerResponse.text("ready"));
  yield* router.add(
    "POST",
    "/run",
    Effect.gen(function* runNode() {
      const request = yield* HttpServerRequest.HttpServerRequest;

      if (!(yield* acceptsSecret(request.headers.authorization, token))) {
        return HttpServerResponse.empty({ status: 401 });
      }

      const invocation = yield* request.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Invocation))
      );

      const digest = yield* crypto.digest(
        "SHA-256",
        new TextEncoder().encode(invocation.code)
      );

      const hex = Array.from(digest, (byte) =>
        byte.toString(16).padStart(2, "0")
      ).join("");

      if (hex !== invocation.digest) {
        return HttpServerResponse.text("Digest mismatch", { status: 400 });
      }

      const path = `${directory}/release-${hex}.mjs`;
      const partial = `${path}.${yield* crypto.randomUUIDv4()}`;
      yield* fs.writeFileString(partial, invocation.code);
      yield* fs.rename(partial, path);
      const release = yield* importRelease(path);

      const errorSchema =
        release.scraper?.requests.values().next().value?.successSchema.error ??
        Schema.Never;

      const output = Stream.unwrap(
        Effect.gen(function* runWithBrowser() {
          const browser = yield* runBrowser(release.browser);

          const context = yield* Effect.context();
          const configs = Context.get(context, ConfigProvider.ConfigProvider);

          const runConfig =
            invocation.runId === undefined
              ? configs
              : ConfigProvider.fromUnknown({
                  SCWRAP_RUN_ID: invocation.runId,
                }).pipe(ConfigProvider.orElse(configs));

          return Stream.fromAsyncIterable(
            release.run(
              invocation.input,
              browser,
              context.pipe(
                Context.add(HttpClient.TracerPropagationEnabled, false),
                Context.add(ConfigProvider.ConfigProvider, runConfig)
              )
            ),
            (cause) => {
              const reason = describeFailure(Cause.fail(cause));
              const failure = encodedFailure(errorSchema, Cause.fail(cause));

              return failure === undefined
                ? new RunnerFailure({ reason })
                : new RunnerFailure({ failure, reason });
            }
          );
        })
      ).pipe(
        Stream.provide(FetchHttpClient.layer),
        Stream.withSpan("Runner.run", {
          attributes: { "scwrap.release.node_digest": hex },
        }),
        Stream.mapEffect((item) =>
          Effect.gen(function* encodeItem() {
            const json = yield* Schema.decodeUnknownEffect(Schema.Json)(item);
            const line = `${JSON.stringify({ item: json })}\n`;

            if (new TextEncoder().encode(line).byteLength > 1024 * 1024) {
              return yield* new RunnerFailure({
                reason: "Output item exceeds 1 MiB",
              });
            }

            return line;
          })
        ),
        Stream.concat(Stream.succeed('{"done":true}\n')),
        Stream.catchCause((cause) =>
          Stream.succeed(
            `${JSON.stringify({
              error: describeFailure(cause),
              failure: encodedFailure(errorSchema, cause),
            })}\n`
          )
        ),
        Stream.ensuring(flusher.flush),
        Stream.encodeText
      );

      return HttpServerResponse.stream(output, {
        contentType: "application/x-ndjson",
      });
    }).pipe(
      Effect.catchCause(() =>
        Effect.succeed(HttpServerResponse.empty({ status: 500 }))
      )
    )
  );
});

const traces = Layer.unwrap(
  Effect.gen(function* tracesFromEnvironment() {
    const target = yield* Config.option(
      Config.all({
        dataset: Config.String("TRACES_DATASET"),
        token: Config.Redacted("TRACES_TOKEN"),
        url: Config.String("TRACES_URL"),
      })
    );

    return Option.match(target, {
      onNone: () => OtlpExporter.layerFlusher,
      onSome: (value) => traceExport(value, "scwrap-runner"),
    });
  })
);

NodeRuntime.runMain(
  Layer.launch(
    HttpRouter.serve(Layer.effectDiscard(routes)).pipe(
      Layer.provide(
        NodeHttpServer.layer(createServer, { host: "0.0.0.0", port: 8080 })
      ),
      Layer.provide(traces),
      Layer.provide(HttpMiddleware.layerTracerDisabledForUrls(["/health"])),
      Layer.provide(NodeServices.layer)
    )
  )
);
