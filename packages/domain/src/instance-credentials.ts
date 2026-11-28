import { Context, Option } from "effect";

import type { CountryCode, ProxyRoute } from "./proxied-http-client.js";

export type FrontDeskBrowserProvider = "browser-run" | "browser-use";

export interface FrontDeskBrowserSession {
  readonly fetch: (
    input: string,
    init?: { readonly headers?: Record<string, string> }
  ) => Promise<Response>;
  readonly close: () => Promise<void>;
}

export interface FrontDeskBrowser {
  readonly session: FrontDeskBrowserSession;
  readonly sessionId: string | null;
}

export interface InstanceCredentialsService {
  readonly proxyFetch: (
    request: Request,
    route: ProxyRoute
  ) => Promise<Response>;
  readonly browserOpen: (
    provider: FrontDeskBrowserProvider,
    options: {
      readonly country?: typeof CountryCode.Type | undefined;
      readonly timeoutMinutes?: number | undefined;
    }
  ) => Promise<FrontDeskBrowser>;
}

export const InstanceCredentials = Context.Reference<
  Option.Option<InstanceCredentialsService>
>("@scwrap/domain/InstanceCredentials", { defaultValue: Option.none });
