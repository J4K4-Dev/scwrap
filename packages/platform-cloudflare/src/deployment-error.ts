import { Schema } from "effect";

export class DeploymentError extends Schema.TaggedError<DeploymentError>()(
  "DeploymentError",
  { message: Schema.String, status: Schema.Int }
) {}
