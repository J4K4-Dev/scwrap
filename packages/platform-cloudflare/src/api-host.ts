import { Deployer } from "@scwrap/deploy/protocol";
import { Effect, Layer, Predicate } from "effect";
import type { Scope } from "effect";
import {
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { HttpApiError } from "effect/http-api";

import type { DeploymentError } from "./deployment-service.js";
import { notFound, statusCode } from "./error-body.js";

export const deployerCheckedBeforeRouting = Layer.succeed(Deployer, {
  bearer: (effect) => effect,
});

export const passThrough = (response: Response) =>
  HttpServerResponse.raw(response, { status: response.status });

const errorFor = <const Status extends number>(declared: readonly Status[]) => {
  const isDeclared = (status: number): status is Status =>
    declared.some((known) => known === status);

  return (status: number, code: string, error: string) =>
    isDeclared(status)
      ? Effect.fail({ code, error, status })
      : Effect.succeed(passThrough(Response.json({ code, error }, { status })));
};

export const serveApi = <E, R>(
  app: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    E,
    R | HttpServerRequest.HttpServerRequest | Scope.Scope
  >,
  request: Request,
  rejected: (kind: HttpApiError.HttpApiSchemaError["kind"]) => Response
): Effect.Effect<Response, never, Exclude<R, Scope.Scope>> =>
  app.pipe(
    Effect.provideService(
      HttpServerRequest.HttpServerRequest,
      HttpServerRequest.fromWeb(request)
    ),
    Effect.scoped,
    Effect.map((response) => HttpServerResponse.toWeb(response)),
    Effect.catchIf(
      (error) =>
        HttpServerError.isHttpServerError(error) &&
        Predicate.isTagged(error.reason, "RouteNotFound"),
      () => Effect.succeed(notFound())
    ),
    Effect.orDie,
    Effect.catchDefect((defect) =>
      HttpApiError.HttpApiSchemaError.is(defect)
        ? Effect.succeed(rejected(defect.kind))
        : Effect.die(defect)
    )
  );

const deployerError = errorFor([400, 401, 403, 404, 409, 410, 413, 422, 503]);

export const deployerFailure = ({ message, status }: DeploymentError) =>
  deployerError(status, statusCode(status), message);
