// @effect-diagnostics-next-line nodeBuiltinImport:off -- markdown-it runs this plugin synchronously in Node at docs build time, outside any Effect program
import { existsSync } from "node:fs";

import type { MarkdownRenderer } from "vitepress";

const repositoryUrl = "https://github.com/J4K4-Dev/scwrap";

const docsDirectory = "docs/";

const mermaidClickPattern = /(?<=click\s+\S+\s+")[^"]+(?=")/gu;

const repositoryRoot = new URL("file:///repository/");

const isDocsPage = (docsPath: string) =>
  docsPath.endsWith(".md") &&
  !docsPath.split("/").some((segment) => segment.startsWith("_"));

const docsPageUrl = (docsPath: string, hash: string) => {
  const name = docsPath.slice(0, -".md".length);

  return name === "README" ? `/${hash}` : `/${name}${hash}`;
};

const resolveRepositoryHref = (
  href: string,
  pagePath: string,
  repositoryDirectory: string
) => {
  if (URL.canParse(href) || href.startsWith("#") || href.startsWith("/")) {
    return href;
  }

  const target = new URL(
    href,
    new URL(`${docsDirectory}${pagePath}`, repositoryRoot)
  );

  const repositoryPath = target.pathname.slice(repositoryRoot.pathname.length);
  const docsPath = repositoryPath.slice(docsDirectory.length);

  if (repositoryPath.startsWith(docsDirectory) && isDocsPage(docsPath)) {
    return docsPageUrl(docsPath, target.hash);
  }

  if (
    !existsSync(`${repositoryDirectory}${decodeURIComponent(repositoryPath)}`)
  ) {
    throw new Error(`docs/${pagePath} links to missing ${repositoryPath}`);
  }

  const view = repositoryPath.endsWith("/") ? "tree" : "blob";

  return `${repositoryUrl}/${view}/main/${repositoryPath}${target.hash}`;
};

export const repositoryLinks = (docsRoot: string) => (md: MarkdownRenderer) => {
  md.core.ruler.push("scwrap_repository_links", (state) => {
    // oxlint-disable-next-line typescript/no-unsafe-assignment -- markdown-it types env as any; VitePress fills it with its MarkdownEnv, whose realPath is the source file before rewrites
    const env: { readonly realPath?: string } = state.env;

    if (env.realPath?.startsWith(docsRoot) !== true) {
      return;
    }

    const pagePath = env.realPath.slice(docsRoot.length);
    const repositoryDirectory = docsRoot.slice(0, -docsDirectory.length);

    for (const token of state.tokens) {
      if (token.type === "heading_open" && token.tag === "h1") {
        throw new Error(
          `docs/${pagePath}: use frontmatter title for the page heading, not an H1.`
        );
      }

      if (token.type === "fence" && token.info.trim() === "mermaid") {
        token.content = token.content.replaceAll(mermaidClickPattern, (href) =>
          resolveRepositoryHref(href, pagePath, repositoryDirectory)
        );
      }

      for (const child of token.children ?? []) {
        const href = child.type === "link_open" ? child.attrGet("href") : null;

        if (href !== null) {
          child.attrSet(
            "href",
            resolveRepositoryHref(href, pagePath, repositoryDirectory)
          );
        }
      }
    }
  });
};
