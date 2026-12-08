import type { ErrorBody } from "@scwrap/client/protocol";

export const errorResponse = (
  status: number,
  body: typeof ErrorBody.Type,
  headers: Readonly<Record<string, string>> = {}
): Response => Response.json(body, { headers, status });

const statusCodes = new Map([
  [400, "invalid_request"],
  [403, "out_of_scope"],
  [404, "not_found"],
  [409, "conflict"],
  [413, "too_large"],
  [503, "unavailable"],
]);

export const statusCode = (status: number) =>
  statusCodes.get(status) ?? "deployment_failed";

export const statusErrorResponse = (status: number, error: string): Response =>
  errorResponse(status, { code: statusCode(status), error });

export const notFound = (): Response =>
  errorResponse(404, { code: "not_found", error: "Not found" });

export const notInitialized = (): Response =>
  errorResponse(503, {
    code: "instance_not_initialized",
    error: "Instance not initialized",
  });

export const unauthorized = (): Response =>
  errorResponse(401, { code: "unauthorized", error: "Unauthorized" });
