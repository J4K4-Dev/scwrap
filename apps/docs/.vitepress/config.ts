// @effect-diagnostics-next-line nodeBuiltinImport:off -- VitePress loads this config in Node at build time, outside any Effect program
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitepress";

import { resolveGuideImportsFromApp } from "./guide-imports.js";
import { mermaidFromDist } from "./mermaid-dist.js";
import { mermaidFences } from "./mermaid-fences.js";
import { repositoryLinks } from "./repository-links.js";

const docsDirectory = new URL("../../../docs/", import.meta.url);

const pageTitle = /^(?:title:\s*|# )(?<title>.+)$/mu;

const sidebarPages = new Set(["README.md"]);

const page = (path: string) => {
  sidebarPages.add(`${path}.md`);

  return {
    link: `/${path}`,
    text:
      pageTitle.exec(
        readFileSync(new URL(`${path}.md`, docsDirectory), "utf-8")
      )?.groups?.title ?? path,
  };
};

const siteUrl = "https://scwrap.dev";

const section = (directory: string, names: readonly string[]) =>
  names.map((name) => page(`${directory}/${name}`));

export default defineConfig({
  cleanUrls: true,
  description:
    "Write Scrapers with Effect, deploy them into a private Cloudflare instance and call them over HTTPS or MCP.",
  head: [
    [
      "script",
      {
        async: "",
        src: "https://ampcode.com/w/pw_xGoNKg6gUyrPE17v5C5nhCUxrmggy5DqtFLLQj1eg9g.js",
      },
    ],
  ],
  markdown: {
    config: (md) => {
      md.use(repositoryLinks(fileURLToPath(docsDirectory))).use(mermaidFences);
    },
  },
  rewrites: { "README.md": "index.md" },
  sitemap: { hostname: siteUrl },
  srcDir: "../../docs",
  srcExclude: ["**/_*.md"],
  themeConfig: {
    nav: [
      {
        link: "/getting-started/how-scwrap-works",
        text: "Getting Started",
      },
      { link: "/domain/overview", text: "Packages" },
      { link: "/instance/overview", text: "Instance" },
      { link: "/catalog/scrapers", text: "Example Scrapers" },
    ],
    outline: [2, 3],
    search: { provider: "local" },
    sidebar: [
      {
        items: [
          { link: "/", text: "Introduction" },
          ...section("getting-started", [
            "how-scwrap-works",
            "installation",
            "your-first-scraper",
            "testing-your-scraper",
            "deploying-to-a-worker",
            "calling-your-scraper",
            "adding-a-proxy",
            "adding-a-browser",
            "porting-a-scraper",
            "effect-essentials",
          ]),
        ],
        text: "Getting Started",
      },
      {
        collapsed: false,
        items: section("domain", [
          "overview",
          "scraper",
          "errors",
          "http",
          "testing",
          "proxied-http-client",
          "captcha-solving",
        ]),
        text: "Domain",
      },
      {
        collapsed: false,
        items: section("browser", [
          "browser",
          "browser-implementations",
          "providing-a-browser",
        ]),
        text: "Browser",
      },
      {
        collapsed: false,
        items: section("deploy", [
          "releases",
          "one-file",
          "cli",
          "how-releases-are-built",
          "deploying-from-code",
        ]),
        text: "Deploy",
      },
      {
        collapsed: false,
        items: section("client", ["client"]),
        text: "Client",
      },
      {
        collapsed: false,
        items: section("instance", [
          "overview",
          "http-api",
          "scheduling",
          "mcp",
          "dashboard",
          "tracing",
          "deployment-service",
          "credentials",
          "infrastructure",
          "known-gaps",
        ]),
        text: "Instance",
      },
      {
        collapsed: false,
        items: section("providers", [
          "apify-proxy",
          "captcha-templates",
          "workers-ai",
          "firecrawl",
        ]),
        text: "Capability providers",
      },
      {
        collapsed: false,
        items: section("gym", ["overview", "hurdles"]),
        text: "Gym",
      },
      {
        collapsed: false,
        items: section("catalog", ["scrapers"]),
        text: "Example Scrapers",
      },
      {
        collapsed: false,
        items: section("project", [
          "vision",
          "shipping-safely",
          "database-stack",
        ]),
        text: "Project",
      },
    ],
    socialLinks: [
      { icon: "github", link: "https://github.com/J4K4-Dev/scwrap" },
    ],
  },
  title: "Scwrap docs",
  transformHead: ({ pageData }) => [
    [
      "link",
      {
        href: `${siteUrl}/${pageData.relativePath.replace(/(?:^|(?<=\/))index\.md$|\.md$/u, "")}`,
        rel: "canonical",
      },
    ],
  ],
  transformPageData: (pageData) => {
    if (!sidebarPages.has(pageData.filePath)) {
      throw new Error(
        `docs/${pageData.filePath}: add this page to the sidebar in apps/docs/.vitepress/config.ts.`
      );
    }

    for (const field of ["title", "description"] as const) {
      if (
        !Object.hasOwn(pageData.frontmatter, field) ||
        pageData[field].trim() === ""
      ) {
        throw new Error(
          `docs/${pageData.relativePath}: frontmatter ${field} must be a nonempty string.`
        );
      }
    }
  },
  vite: {
    plugins: [
      mermaidFromDist(),
      resolveGuideImportsFromApp(
        fileURLToPath(docsDirectory),
        import.meta.filename
      ),
    ],
    server: { allowedHosts: [".onamp.dev"] },
    ssr: { external: ["mermaid"] },
  },
});
