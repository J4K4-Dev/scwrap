import { Effect, Layer, Option, Redacted } from "effect";
import {
  FetchHttpClient,
  Headers,
  HttpClient,
  HttpClientRequest,
  HttpTraceContext,
} from "effect/http";
import { OtlpSerialization, OtlpTracer } from "effect/observability";

export interface TraceTarget {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly token: Redacted.Redacted | undefined;
  readonly protocol: string | undefined;
}

const exportHeaders = (target: TraceTarget) =>
  target.token === undefined
    ? target.headers
    : {
        ...target.headers,
        authorization: `Bearer ${Redacted.value(target.token)}`,
      };

const serialization = (protocol: string | undefined) =>
  protocol === "http/protobuf"
    ? OtlpSerialization.layerProtobuf
    : OtlpSerialization.layerJson;

export const traceExport = (target: TraceTarget, serviceName: string) =>
  OtlpTracer.layer({
    headers: exportHeaders(target),
    resource: { serviceName },
    url: target.url,
  }).pipe(
    Layer.provide([serialization(target.protocol), FetchHttpClient.layer])
  );

export interface TracesDesk {
  readonly fetch: (request: Request) => Promise<Response>;
}

export const sandboxTraceExport = (
  desk: TracesDesk,
  protocol: string | undefined
) =>
  OtlpTracer.layer({
    resource: { serviceName: "scwrap-instance" },
    url: "https://traces.invalid/v1/traces",
  }).pipe(
    Layer.provide([serialization(protocol), FetchHttpClient.layer]),
    Layer.provide(
      Layer.succeed(
        FetchHttpClient.Fetch,
        // oxlint-disable-next-line typescript/promise-function-async -- fetch is the front desk's RPC method, a Promise boundary.
        (...[input, init]: Parameters<typeof globalThis.fetch>) =>
          desk.fetch(new Request(input, init))
      )
    )
  );

export const forwardTraces = Effect.fnUntraced(
  function* forwardTraces(target: TraceTarget, body: Uint8Array) {
    const response = yield* HttpClient.execute(
      HttpClientRequest.post(target.url).pipe(
        HttpClientRequest.setHeaders(exportHeaders(target)),
        HttpClientRequest.bodyUint8Array(
          body,
          target.protocol === "http/protobuf"
            ? "application/x-protobuf"
            : "application/json"
        )
      )
    ).pipe(Effect.provideService(HttpClient.TracerPropagationEnabled, false));

    return response.status;
  },
  Effect.orElseSucceed(() => 502)
);

export const withinRun =
  (trace: Readonly<Record<string, string>> | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Option.match(HttpTraceContext.fromHeaders(Headers.fromInput(trace ?? {})), {
      onNone: () => effect,
      onSome: (parent) => Effect.withParentSpan(effect, parent),
    }).pipe(Effect.provideService(HttpClient.TracerPropagationEnabled, false));
