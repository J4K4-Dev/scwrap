import type { MarkdownRenderer } from "vitepress";

export const mermaidFences = (md: MarkdownRenderer) => {
  const renderFence = md.renderer.rules.fence;

  md.renderer.rules.fence = (tokens, index, options, env, renderer) => {
    const token = tokens[index];

    if (token?.info.trim() === "mermaid") {
      return `<ClientOnly><Mermaid chart="${encodeURIComponent(token.content)}" /></ClientOnly>`;
    }

    return renderFence?.(tokens, index, options, env, renderer) ?? "";
  };
};
