import { Schema, SchemaTransformation } from "effect";
import {
  HttpApiMiddleware,
  HttpApiSchema,
  HttpApiSecurity,
} from "effect/http-api";

export const ErrorBody = Schema.Struct({
  code: Schema.String,
  error: Schema.String,
  reason: Schema.optionalKey(Schema.String),
});

export const errorStatus = <const Status extends number>(status: Status) =>
  ErrorBody.pipe(
    Schema.decodeTo(
      Schema.Struct({ ...ErrorBody.fields, status: Schema.Literal(status) }),
      SchemaTransformation.transform({
        decode: (body) => ({ ...body, status }),
        encode: ({ status: _status, ...body }) => body,
      })
    ),
    HttpApiSchema.status(status)
  );

export class RunToken extends HttpApiMiddleware.Service<RunToken>()(
  "@scwrap/client/RunToken",
  {
    error: [
      errorStatus(400),
      errorStatus(401),
      errorStatus(403),
      errorStatus(404),
      errorStatus(409),
      errorStatus(422),
      errorStatus(500),
      errorStatus(503),
    ],
    security: { bearer: HttpApiSecurity.bearer },
  }
) {}
