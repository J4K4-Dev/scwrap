import { Fetch, Render } from "./managed-page.js";
import type { ManagedPageOptions } from "./managed-page.js";
import { Extract, extract } from "./structured-extraction.js";

export const Scrape = {
  Extract,
  Fetch,
  Render,
  extract,
  fetch: (url: string, options?: Pick<ManagedPageOptions, "format">) =>
    Fetch.use((service) => service.fetch(url, options)),
  render: (url: string, options?: ManagedPageOptions) =>
    Render.use((service) => service.render(url, options)),
} as const;
