import { useData } from "vitepress";
import { defineComponent, h } from "vue";

export const PageTitle = defineComponent({
  setup: () => {
    const { frontmatter } = useData();

    return () =>
      frontmatter.value.title === undefined
        ? null
        : h("header", { class: "vp-doc scwrap-page-title" }, [
            h("h1", frontmatter.value.title),
            h("p", frontmatter.value.description),
          ]);
  },
});
