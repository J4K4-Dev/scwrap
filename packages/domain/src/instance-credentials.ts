import { Context, Option } from "effect";

import type { ProxyRoute } from "./proxied-http-client.js";

export interface InstanceCredentialsService {
  readonly proxyFetch: (
    request: Request,
    route: ProxyRoute
  ) => Promise<Response>;
}

export const InstanceCredentials = Context.Reference<
  Option.Option<InstanceCredentialsService>
>("@scwrap/domain/InstanceCredentials", { defaultValue: Option.none });
