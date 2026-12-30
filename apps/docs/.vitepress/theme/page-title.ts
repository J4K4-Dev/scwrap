import { useData } from "vitepress";
import { defineComponent, h } from "vue";

export const PageTitle = defineComponent({
  setup: () => {
    const { frontmatter } = useData();

    return () =>
      h("header", { class: "vp-doc scwrap-page-title" }, [
        h("h1", frontmatter.value.title),
        h("p", frontmatter.value.description),
      ]);
  },
});
