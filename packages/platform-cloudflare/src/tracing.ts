import { Layer, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { OtlpSerialization, OtlpTracer } from "effect/observability";

export interface TraceTarget {
  readonly url: string;
  readonly dataset: string;
  readonly token: Redacted.Redacted;
}

export const traceExport = (target: TraceTarget, serviceName: string) =>
  OtlpTracer.layer({
    headers: {
      authorization: `Bearer ${Redacted.value(target.token)}`,
      "x-axiom-dataset": target.dataset,
    },
    resource: { serviceName },
    url: target.url,
  }).pipe(Layer.provide([OtlpSerialization.layerJson, FetchHttpClient.layer]));
