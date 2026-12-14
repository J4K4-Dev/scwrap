import type { ConnectionProvider } from "./connection.js";

export { decodeScrapedRecord } from "./decode-scraped-record.js";

export {
  cleanText,
  clockTime,
  localTimeToUtc,
  numericDate,
} from "./scraped-text.js";

export {
  httpFailure,
  httpStatusFailure,
  isTransientHttpFailure,
  retryHttpClient,
} from "./http-failure.js";

export { Download } from "./download.js";

export { Scrape } from "./scrape.js";

export { scrapeFetch, scrapeRender } from "./managed-page.js";

export type {
  ManagedPageAction,
  ManagedPageError,
  ManagedPageOptions,
  ManagedPageProvider,
  ManagedPageResult,
} from "./managed-page.js";

export {
  WebSearch,
  oxylabsWebSearch,
  scraperApiWebSearch,
} from "./web-search.js";

export type { WebSearchHit, WebSearchOptions } from "./web-search.js";

export type { WebRequestError } from "./web-search-request.js";

export {
  oxylabsExtraction,
  scraperApiExtraction,
} from "./structured-extraction.js";

export type {
  ClientDefinition,
  CollectionDefinition,
  FolderDefinition,
  WorkerDefinition,
} from "./collection.js";

export { Scraper } from "./scraper-definition.js";

export type {
  ScraperDefinition,
  ScraperHandler,
  ScraperRpc,
} from "./scraper-definition.js";

export { Blocked } from "./blocked.js";

export { InvalidInput } from "./invalid-input.js";

export { QuotaExhausted } from "./quota-exhausted.js";

export { RateLimited } from "./rate-limited.js";

export { RequestLimitExceeded } from "./request-limit-exceeded.js";

export { RunTimeout } from "./run-timeout.js";

export { SchemaDrift } from "./schema-drift.js";

export { UpstreamDown } from "./upstream-down.js";

export { ProxiedHttpClient } from "./proxied-http-client.js";

export {
  oxylabsResidential,
  OxylabsResidentialCountry,
} from "./oxylabs-residential.js";

export { Browser, clickUntilChanged, navigate } from "./browser.js";

export { BrowserError } from "./browser-error.js";

export type { BrowserOptions, NavigationOptions, Page } from "./browser.js";

export type { Coverage, ProviderOptions } from "./fallback.js";

export { CountryCode } from "./proxied-http-client.js";

export { Connection, ConnectionUnavailable } from "./connection.js";

export type {
  AnyConnection,
  BrowserOpenOptions,
  ConnectionCalls,
  ConnectionProvider,
} from "./connection.js";

// oxlint-disable-next-line typescript/no-empty-interface, typescript/no-empty-object-type -- scwrap-connections.d.ts augments it.
export interface Connections {}

export type ConnectionName<P extends ConnectionProvider> = [
  keyof Connections,
] extends [never]
  ? string
  : P extends keyof Connections
    ? Connections[P] & string
    : never;

export type ConnectedLayer<
  P extends ConnectionProvider,
  Name extends string,
  L,
> = [Name] extends [ConnectionName<P>]
  ? L
  : {
      readonly "scwrap connections lists the ones it can use": `The instance has no ${P} connection named "${Name}"`;
    };

export {
  frontDeskHttpClient,
  InstanceCredentials,
} from "./legacy-instance-credentials.js";

export type { LegacyInstanceCredentialsService } from "./legacy-instance-credentials.js";

export type {
  FrontDeskBrowser,
  FrontDeskBrowserProvider,
  FrontDeskBrowserSession,
  InstanceCredentialsService,
  ManagedProvider,
} from "./instance-credentials.js";

export type { ProxyRoute } from "./proxied-http-client.js";

export { CaptchaUnreadable } from "./captcha-unreadable.js";

export { TextCaptcha } from "./text-captcha.js";

export { TextCaptchaReading } from "./text-captcha-reading.js";

export type { TextCaptchaReadingType } from "./text-captcha-reading.js";

export { TextCaptchaSolver, firstConfident } from "./text-captcha-solver.js";

export type {
  ConfidenceStage,
  DecisionModelSolverOptions,
} from "./text-captcha-solver.js";
