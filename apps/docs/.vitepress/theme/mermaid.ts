import type { MermaidConfig } from "mermaid";
import { useData } from "vitepress";
import { defineComponent, h, onMounted, ref, useId, watch } from "vue";

const mermaidConfig = (dark: boolean, fontFamily: string): MermaidConfig => ({
  fontFamily,
  securityLevel: "loose",
  startOnLoad: false,
  theme: dark ? "dark" : "default",
});

// @effect-diagnostics-next-line asyncFunction:off -- Mermaid is a browser Promise API loaded with dynamic import outside any Effect program
const renderMermaid = async (
  container: HTMLElement,
  id: string,
  chart: string,
  dark: boolean
) => {
  const { default: mermaid } = await import("mermaid");

  await document.fonts.ready;

  mermaid.initialize(
    mermaidConfig(dark, getComputedStyle(container).fontFamily)
  );

  const { bindFunctions, svg } = await mermaid.render(id, chart);

  container.innerHTML = svg;
  bindFunctions?.(container);
};

export const Mermaid = defineComponent({
  props: { chart: { required: true, type: String } },
  setup: (props) => {
    const container = ref<HTMLElement | null>(null);
    const { isDark } = useData();
    const id = `mermaid-${useId().replaceAll(/[^\w-]/gu, "")}`;

    const render = () => {
      if (container.value !== null) {
        void renderMermaid(
          container.value,
          id,
          decodeURIComponent(props.chart),
          isDark.value
        );
      }
    };

    onMounted(render);
    watch(isDark, render);

    return () => h("div", { class: "scwrap-mermaid", ref: container });
  },
});
