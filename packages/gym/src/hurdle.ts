import { Schema } from "effect";
import type { Effect } from "effect";
import type { HttpServerResponse } from "effect/http";

import type { ProductType } from "./product.js";

export const Verdict = Schema.Literals([
  "complete",
  "partial",
  "blocked",
  "rate-limited",
  "challenged",
  "expired",
  "timeout",
  "transport-error",
  "proxy-refused",
]);

export type VerdictType = typeof Verdict.Type;

export const Visit = Schema.Struct({
  at: Schema.Finite,
  edge: Schema.Boolean,
  hurdle: Schema.String,
  method: Schema.String,
  path: Schema.String,
  retryAfter: Schema.NullOr(Schema.Finite),
  status: Schema.Int,
});

export type VisitType = typeof Visit.Type;

export interface Request {
  readonly url: URL;
  readonly base: string;
  readonly path: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly form: URLSearchParams;
  readonly history: readonly VisitType[];
  readonly now: number;
  readonly turnstile: {
    readonly siteKey: string;
    readonly verify: (token: string) => Effect.Effect<boolean>;
  };
}

export type EdgeRule =
  | {
      readonly phase: "http_request_firewall_custom";
      readonly action: "block" | "managed_challenge" | "js_challenge";
      readonly when?: string;
    }
  | {
      readonly phase: "http_ratelimit";
      readonly requestsPerPeriod: number;
      readonly period: number;
      readonly mitigationTimeout: number;
    };

interface Expectation {
  readonly items: readonly ProductType[];
  readonly verdict: VerdictType;
}

export interface Hurdle {
  readonly id: string;
  readonly family: string;
  readonly title: string;
  readonly technique: string;
  readonly passes: string;
  readonly task?: string;
  readonly layer: "site" | "cloudflare";
  readonly requires?: "enterprise-bot-management";
  readonly budget: { readonly requests: number; readonly seconds: number };
  readonly forbidden?: (path: string) => boolean;
  readonly expect: Expectation;
  readonly edge?: {
    readonly rule?: EdgeRule;
    readonly verdict: VerdictType;
    readonly simulate?: (
      request: Request
    ) => HttpServerResponse.HttpServerResponse | undefined;
  };
  readonly respond: (
    request: Request
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse>;
}

export const hurdle = (definition: Hurdle) => definition;
