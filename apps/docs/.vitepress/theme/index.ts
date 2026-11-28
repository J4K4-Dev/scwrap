import type { Theme } from "vitepress";
import DefaultTheme from "vitepress/theme";
import { h } from "vue";

import { Mermaid } from "./mermaid.js";
import { PageTitle } from "./page-title.js";

import "./style.css";

const theme: Theme = {
  Layout: () =>
    h(DefaultTheme.Layout, null, { "doc-before": () => h(PageTitle) }),
  enhanceApp: ({ app }) => {
    app.component("Mermaid", Mermaid);
  },
  extends: DefaultTheme,
};

export default theme;
