import assert from "node:assert/strict";
import { it } from "node:test";

import {
  createMarkdownRenderer,
  disposeMdItInstance,
  resolveConfig,
} from "vitepress";

const config = await resolveConfig(`${import.meta.dirname}/..`);

const page = {
  description: "An introduction to Scwrap.",
  filePath: "README.md",
  frontmatter: {
    description: "An introduction to Scwrap.",
    title: "Introduction",
  },
  headers: [],
  relativePath: "index.md",
  title: "Introduction",
};

await it("requires page metadata and a sidebar entry", () => {
  const check = config.transformPageData;

  assert.ok(check);

  const invalid = [
    ...(["title", "description"] as const).flatMap((field) =>
      ["", "  "].map((value) => ({
        error: new RegExp(`frontmatter ${field}`, "u"),
        page: {
          ...page,
          [field]: value,
          frontmatter: { ...page.frontmatter, [field]: value },
        },
      }))
    ),
    { error: /frontmatter title/u, page: { ...page, frontmatter: {} } },
    {
      error: /frontmatter description/u,
      page: { ...page, frontmatter: { title: page.title } },
    },
    {
      error: /add this page to the sidebar/u,
      page: { ...page, filePath: "orphan.md" },
    },
  ];

  assert.doesNotThrow(() => check(page, { siteConfig: config }));

  for (const candidate of invalid) {
    assert.throws(
      () => check(candidate.page, { siteConfig: config }),
      candidate.error
    );
  }
});

const md = await createMarkdownRenderer(config.srcDir, config.markdown);

await it("rejects H1 headings but allows headings inside code examples", () => {
  const env = { realPath: `${config.srcDir}/README.md` };

  try {
    for (const source of ["# Duplicate heading", "Setext heading\n==="]) {
      assert.throws(() => md.render(source, env), /not an H1/u);
    }

    for (const source of ["## Section", "```md\n# Code example\n```", "Text"]) {
      assert.doesNotThrow(() => md.render(source, env));
    }
  } finally {
    disposeMdItInstance();
  }
});
