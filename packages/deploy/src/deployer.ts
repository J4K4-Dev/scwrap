import { errorStatus } from "@scwrap/client/protocol";
import { HttpApiMiddleware, HttpApiSecurity } from "effect/http-api";

export class Deployer extends HttpApiMiddleware.Service<Deployer>()(
  "@scwrap/deploy/Deployer",
  {
    error: [
      errorStatus(400),
      errorStatus(401),
      errorStatus(403),
      errorStatus(404),
      errorStatus(409),
      errorStatus(410),
      errorStatus(413),
      errorStatus(422),
      errorStatus(503),
    ],
    security: { bearer: HttpApiSecurity.bearer },
  }
) {}
