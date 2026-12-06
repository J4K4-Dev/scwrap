// @effect-diagnostics nodeBuiltinImport:off -- This Oxlint plugin runs as Node tooling and reads repository paths directly.
import path from "node:path";

import { definePlugin, defineRule } from "@oxlint/plugins";
import type { Context, ESTree } from "@oxlint/plugins";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

const workspacePath = (filename: string) => {
  const relative = path
    .relative(repoRoot, path.resolve(filename))
    .split(path.sep)
    .join("/");

  const match = /(?:^|\/)(?<workspace>(?:apps|packages)\/.+)$/u.exec(relative);

  return match?.groups?.workspace ?? relative;
};

const isWithin = (filename: string, directory: string) =>
  filename === directory || filename.startsWith(`${directory}/`);

const workspaceDirectories = new Map([
  ["@scwrap/docs", "apps/docs"],
  ["@scwrap/infra", "apps/infra"],
]);

const targetOf = (filename: string, specifier: string): string | null => {
  if (specifier.startsWith(".")) {
    return path.posix.normalize(
      path.posix.join(path.posix.dirname(filename), specifier)
    );
  }

  const workspacePackage = /^(?<name>@scwrap\/[^/]+)(?<suffix>\/.*)?$/u.exec(
    specifier
  );

  const name = workspacePackage?.groups?.name;

  if (name === undefined) {
    return null;
  }

  const directory =
    workspaceDirectories.get(name) ??
    path.posix.join("packages", name.slice("@scwrap/".length));

  return `${directory}${workspacePackage?.groups?.suffix ?? ""}`;
};

const moduleSource = (node: ESTree.Expression): string | null =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- ESTree Literal also represents numbers and booleans, so module sources need a string boundary check.
  node.type === "Literal" && typeof node.value === "string" ? node.value : null;

const moduleSourceVisitors = (
  report: (node: ESTree.Node, source: ESTree.Expression) => void
) => ({
  ExportAllDeclaration(node: ESTree.ExportAllDeclaration) {
    report(node, node.source);
  },
  ExportNamedDeclaration(node: ESTree.ExportNamedDeclaration) {
    if (node.source !== null) {
      report(node, node.source);
    }
  },
  ImportDeclaration(node: ESTree.ImportDeclaration) {
    report(node, node.source);
  },
  ImportExpression(node: ESTree.ImportExpression) {
    report(node, node.source);
  },
  TSExternalModuleReference(node: ESTree.TSExternalModuleReference) {
    report(node, node.expression);
  },
  TSImportType(node: ESTree.TSImportType) {
    report(node, node.source);
  },
});

const importsIn = (
  context: Context,
  check: (filename: string, specifier: string, node: ESTree.Node) => void
) => {
  const filename = workspacePath(context.filename);

  return moduleSourceVisitors((node, source) => {
    const specifier = moduleSource(source);

    if (specifier !== null) {
      check(filename, specifier, node);
    }
  });
};

const noCrossLayerImports = defineRule({
  create(context) {
    return importsIn(context, (filename, specifier, node) => {
      const target = targetOf(filename, specifier);

      if (target === null) {
        return;
      }

      if (isWithin(filename, "packages") && isWithin(target, "apps")) {
        context.report({ messageId: "packageApp", node });
      }

      if (!isWithin(filename, "apps/infra") && isWithin(target, "apps/infra")) {
        context.report({ messageId: "infraOwner", node });
      }

      if (
        (isWithin(filename, "packages/earthquakes") ||
          isWithin(filename, "packages/kitchen-sink")) &&
        isWithin(target, "packages/deploy")
      ) {
        context.report({ messageId: "scraperDeployment", node });
      }
    });
  },
  meta: {
    docs: {
      description:
        "Keep dependency direction apps → packages, with apps/infra as the only Stack owner.",
    },
    messages: {
      infraOwner:
        "apps/infra owns the Alchemy Stack; import the resource's own module instead.",
      packageApp: "Packages cannot import application code.",
      scraperDeployment:
        "A Scraper owns its Definition and Implementation, not its Release. Move deployment wiring to apps/infra.",
    },
    type: "problem",
  },
});

const coreLibrary = /^effect(?:\/|$)/u;

const httpApiModule = /^effect\/http-api(?:\/|$)/u;

const noCoreAdapters = defineRule({
  create(context) {
    if (!isWithin(workspacePath(context.filename), "packages/domain/src")) {
      return {};
    }

    return importsIn(context, (filename, specifier, node) => {
      const target = targetOf(filename, specifier);

      const ownModule = target !== null && isWithin(target, "packages/domain");

      const allowedLibrary =
        coreLibrary.test(specifier) && !httpApiModule.test(specifier);

      if (!(ownModule || allowedLibrary)) {
        context.report({ messageId: "domainAdapter", node });
      }
    });
  },
  meta: {
    docs: {
      description: "Domain owns schemas and ports without adapters.",
    },
    messages: {
      domainAdapter:
        "packages/domain may import only effect (minus effect/http-api) and its own modules. Put vendor and transport code in an adapter package and provide it at the composition root.",
    },
    type: "problem",
  },
});

const isRuntimeSource = (filename: string) =>
  /^(?:apps|packages)\/[^/]+\/src\/.+/u.test(filename);

const noModuleLevelMutableState = defineRule({
  create(context) {
    if (!isRuntimeSource(workspacePath(context.filename))) {
      return {};
    }

    return {
      VariableDeclaration(node) {
        if (node.kind !== "let" && node.kind !== "var") {
          return;
        }

        const scope = context.sourceCode.getScope(node);

        if (scope.type === "module" || scope.type === "global") {
          context.report({ messageId: "moduleState", node });
        }
      },
    };
  },
  meta: {
    docs: {
      description: "Keep state out of module-level let and var bindings.",
    },
    messages: {
      moduleState:
        "Module-level let and var are shared by every request a Worker isolate handles. Keep state in a Ref inside a Layer, a Durable Object, or the database.",
    },
    type: "problem",
  },
});

const isTestSource = (filename: string) =>
  /^(?:apps|packages)\/[^/]+\/(?:test\/.+|.+\.test\.[cm]?tsx?)$/u.test(
    filename
  );

const isModuleUrl = (node: ESTree.Node | undefined) =>
  node?.type === "MemberExpression" &&
  node.object.type === "MetaProperty" &&
  node.property.type === "Identifier" &&
  node.property.name === "url";

const testDataInFixtures = defineRule({
  create(context) {
    if (!isTestSource(workspacePath(context.filename))) {
      return {};
    }

    return {
      NewExpression(node) {
        const [target, base] = node.arguments;

        if (
          node.callee.type !== "Identifier" ||
          node.callee.name !== "URL" ||
          target === undefined ||
          target.type === "SpreadElement" ||
          !isModuleUrl(base)
        ) {
          return;
        }

        const file = moduleSource(target);

        if (file !== null && !/^(?:\.\/)?fixtures\//u.test(file)) {
          context.report({ messageId: "testData", node: target });
        }
      },
    };
  },
  meta: {
    docs: {
      description: "Keep the files a test loads in a fixtures folder.",
    },
    messages: {
      testData:
        "A test loads files only from the fixtures/ folder next to it. Move this file there, so the test folder holds test code and fixtures/ holds test data.",
    },
    type: "problem",
  },
});

export default definePlugin({
  meta: { name: "scwrap-boundaries" },
  rules: {
    "no-core-adapters": noCoreAdapters,
    "no-cross-layer-imports": noCrossLayerImports,
    "no-module-level-mutable-state": noModuleLevelMutableState,
    "test-data-in-fixtures": testDataInFixtures,
  },
});
