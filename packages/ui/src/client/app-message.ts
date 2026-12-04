// @effect-diagnostics experimentalApiUsage:off -- @scwrap/ui is built on Effect UI, whose whole API is experimental.
import { UiSchema } from "@effect/ui";
import { Schema } from "effect";

import { AppRoute } from "./routes.js";

export const instanceKey = "scwrap.instance";

export const tokenKey = "scwrap.token";

export const Secret = Schema.Redacted(Schema.String);

export const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  ClickedDisconnect: {},
  CompletedProbeOrigin: { origin: Schema.NullOr(Schema.String) },
  FailedCheckConnection: { reason: Schema.String },
  SubmittedConnect: {},
  SucceededCheckConnection: { instance: Schema.String, token: Secret },
  UpdatedInstance: { value: Schema.String },
  UpdatedToken: { value: Secret },
});
