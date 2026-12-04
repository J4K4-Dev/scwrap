import type * as Playwright from "playwright-core";

export interface BrowserBinding {
  readonly fetch: (
    input: string,
    init?: { readonly headers?: Record<string, string> }
  ) => Promise<Response>;
}

interface CloudflarePlaywright {
  readonly connect: (
    endpoint: BrowserBinding,
    sessionId: string
  ) => Promise<Playwright.Browser>;
  readonly launch: (endpoint: BrowserBinding) => Promise<Playwright.Browser>;
}

// @effect-diagnostics-next-line asyncFunction:off -- a dynamic import is a Promise; @cloudflare/playwright loads only when a Run opens a browser, so Node can import its providers.
export const cloudflarePlaywright = async () => {
  const loaded: object = await import("@cloudflare/playwright");

  // SAFETY: @cloudflare/playwright's index.d.ts imports './types/types' without an extension, which NodeNext cannot resolve, so its Browser types are lost there and differ under Bundler resolution; its connect and launch return Playwright's Browser.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the package's own declarations do not resolve under NodeNext.
  return loaded as CloudflarePlaywright;
};
