import { Layer, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { OtlpSerialization, OtlpTracer } from "effect/observability";

export interface TraceTarget {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly token: Redacted.Redacted | undefined;
  readonly protocol: string | undefined;
}

export const traceExport = (target: TraceTarget, serviceName: string) =>
  OtlpTracer.layer({
    headers:
      target.token === undefined
        ? target.headers
        : {
            ...target.headers,
            authorization: `Bearer ${Redacted.value(target.token)}`,
          },
    resource: { serviceName },
    url: target.url,
  }).pipe(
    Layer.provide([
      target.protocol === "http/protobuf"
        ? OtlpSerialization.layerProtobuf
        : OtlpSerialization.layerJson,
      FetchHttpClient.layer,
    ])
  );
