import { cloudflarePlaywright } from "./cloudflare-playwright.js";
import { playwrightBrowser } from "./playwright.js";

export const browserRun = playwrightBrowser({
  // @effect-diagnostics-next-line asyncFunction:off -- Playwright's launch is the Promise boundary. @cloudflare/playwright and the Worker env load only when a Run opens a browser, so Node can import this provider.
  connect: async () => {
    const [{ launch }, { env }] = await Promise.all([
      cloudflarePlaywright(),
      import("cloudflare:workers"),
    ]);

    return await launch(env.BROWSER);
  },
});
