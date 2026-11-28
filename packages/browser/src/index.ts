import type { ProxyRoute } from "@scwrap/domain";
import { Context } from "effect";
import type { Effect, Scope } from "effect";
import type { Playwright } from "effect-playwright";

export interface BrowserOptions {
  readonly proxyRoute?: ProxyRoute;
  readonly timezoneId?: string;
  readonly userAgent?: string;
}

export class Browser extends Context.Service<
  Browser,
  {
    readonly open: (
      options?: BrowserOptions
    ) => Effect.Effect<
      Playwright.BrowserContext,
      Playwright.PlaywrightError,
      Scope.Scope
    >;
  }
>()("@scwrap/browser/Browser") {}

export { clickUntilChanged, navigate } from "./page.js";
