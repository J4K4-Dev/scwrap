import type { BrowserOpenOptions } from "./connection.js";
import type { ProxyRoute } from "./proxied-http-client.js";

export type FrontDeskBrowserProvider =
  | "browser-run"
  | "browser-use"
  | "oxylabs-browser"
  | "surfsky";

export type ManagedProvider =
  | "surfsky"
  | "scraperapi"
  | "oxylabs-web"
  | "oxylabs-scraper";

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
  readonly managedFetch: (
    provider: ManagedProvider,
    connection: string,
    request: Request
  ) => Promise<Response>;
  readonly proxyFetch: (
    connection: string,
    request: Request,
    route: ProxyRoute,
    provider?: "apify-proxy" | "oxylabs-residential"
  ) => Promise<Response>;
  readonly browserOpen: (
    provider: FrontDeskBrowserProvider,
    connection: string,
    options: BrowserOpenOptions
  ) => Promise<FrontDeskBrowser>;
  readonly aiFetch: (connection: string, request: Request) => Promise<Response>;
  readonly firecrawlFetch: (
    connection: string,
    request: Request
  ) => Promise<Response>;
}
