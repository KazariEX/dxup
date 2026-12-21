import { readFile } from "node:fs/promises";
import { nextTick } from "node:process";
import { promisify } from "node:util";
import { join, relative } from "pathe";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { resolveComponentName } from "../packages/nuxt/src/typescript/features/getEditsForFileRename";
import { projectService } from "./shared";
import type { ComponentDir } from "../packages/nuxt/src/typescript/types";

const defaultExtensions = ["mjs", "js", "cjs", "mts", "ts", "cts", "tsx", "jsx", "vue"];

function createDirs(overrides: Partial<ComponentDir>[] = [{}]): ComponentDir[] {
  return overrides.map((dir) => ({
    path: "/app/components",
    extensions: defaultExtensions,
    ...dir,
  }));
}

function applyChanges(text: string, changes: readonly ts.TextChange[]) {
  let result = text;
  for (const { span, newText } of [...changes].sort((a, b) => b.span.start - a.span.start)) {
    result = result.slice(0, span.start) + newText + result.slice(span.start + span.length);
  }
  return result;
}

describe("resolveComponentName", () => {
  it("resolves basic component names", () => {
    const dirs = createDirs();
    expect(resolveComponentName("/app/components/foo-bar.vue", dirs)).toEqual({
      pascalName: "FooBar",
      kebabName: "foo-bar",
    });
    expect(resolveComponentName("/app/components/MyButton.vue", dirs)).toEqual({
      pascalName: "MyButton",
      kebabName: "my-button",
    });
    expect(resolveComponentName("/app/components/HTMLParser.vue", dirs)).toEqual({
      pascalName: "HTMLParser",
      kebabName: "html-parser",
    });
  });

  it("handles nested directories and deduplicates overlapping prefixes", () => {
    const dirs = createDirs();
    expect(resolveComponentName("/app/components/foo/bar.vue", dirs)).toEqual({
      pascalName: "FooBar",
      kebabName: "foo-bar",
    });
    expect(resolveComponentName("/app/components/foo/foo-bar.vue", dirs)).toEqual({
      pascalName: "FooBar",
      kebabName: "foo-bar",
    });
    expect(resolveComponentName("/app/components/foo/foo.vue", dirs)).toEqual({
      pascalName: "Foo",
      kebabName: "foo",
    });
    expect(resolveComponentName("/app/components/foo/bar/foo-bar-baz.vue", dirs)).toEqual({
      pascalName: "FooBarBaz",
      kebabName: "foo-bar-baz",
    });
  });

  it("handles index files and grouping folders", () => {
    const dirs = createDirs();
    expect(resolveComponentName("/app/components/foo/bar/index.vue", dirs)).toEqual({
      pascalName: "FooBar",
      kebabName: "foo-bar",
    });
    expect(resolveComponentName("/app/components/index.vue", dirs)).toBeUndefined();
    expect(resolveComponentName("/app/components/(marketing)/hero.vue", dirs)).toEqual({
      pascalName: "Hero",
      kebabName: "hero",
    });

    const noPathPrefix = createDirs([{ pathPrefix: false }]);
    expect(resolveComponentName("/app/components/foo/bar/index.vue", noPathPrefix)).toEqual({
      pascalName: "Bar",
      kebabName: "bar",
    });
  });

  it("supports custom prefix and pathPrefix: false", () => {
    const dirs = createDirs([
      { path: "/app/ui", prefix: "Ui", pathPrefix: false },
      { path: "/app/extra", prefix: "nuxt-test" },
    ]);
    expect(resolveComponentName("/app/ui/nested/button.vue", dirs)).toEqual({
      pascalName: "UiButton",
      kebabName: "ui-button",
    });
    expect(resolveComponentName("/app/extra/card/header.vue", dirs)).toEqual({
      pascalName: "NuxtTestCardHeader",
      kebabName: "nuxt-test-card-header",
    });
  });

  it("strips client/server/global/island suffixes", () => {
    const dirs = createDirs();
    for (const file of [
      "/app/components/foo-bar.client.vue",
      "/app/components/foo-bar.server.vue",
      "/app/components/foo-bar.global.vue",
      "/app/components/foo-bar.island.vue",
      "/app/components/foo-bar.client.global.vue",
      "/app/components/foo/bar/index.client.vue",
    ]) {
      expect(resolveComponentName(file, dirs)).toEqual({
        pascalName: "FooBar",
        kebabName: "foo-bar",
      });
    }
  });

  it("respects directory precedence (islands/global before components)", () => {
    const dirs = createDirs([
      { path: "/app/components/islands" },
      { path: "/app/components/global" },
      { path: "/app/components" },
    ]);
    expect(resolveComponentName("/app/components/global/alert.vue", dirs)).toEqual({
      pascalName: "Alert",
      kebabName: "alert",
    });
    expect(resolveComponentName("/app/components/islands/card.vue", dirs)).toEqual({
      pascalName: "Card",
      kebabName: "card",
    });
  });

  it("ignores non-component, declaration, mixin, and leading-dash files", () => {
    const dirs = createDirs();
    expect(resolveComponentName("/app/utils/foo-bar.vue", dirs)).toBeUndefined();
    expect(resolveComponentName("/app/components/style.css", dirs)).toBeUndefined();
    expect(resolveComponentName("/app/components/types.d.ts", dirs)).toBeUndefined();
    expect(resolveComponentName("/app/components/fooMixin.ts", dirs)).toBeUndefined();
    expect(resolveComponentName("/app/components/foo.mixin.js", dirs)).toBeUndefined();
    expect(resolveComponentName("/app/components/foo-mixin.ts", dirs)).toBeUndefined();
    expect(resolveComponentName("/app/components/-helper.vue", dirs)).toBeUndefined();
    expect(resolveComponentName("/app/components/-internal/foo.vue", dirs)).toBeUndefined();
  });
});

describe("getEditsForFileRename (components)", async () => {
  const playgroundRoot = join(import.meta.dirname, "../playground");
  const buildDir = join(playgroundRoot, ".nuxt");
  const appVuePath = join(playgroundRoot, "app/app.vue");
  const oldCompPath = join(playgroundRoot, "app/components/foo-bar.vue");
  const testifyPath = join(playgroundRoot, "app/pages/testify.vue");

  const [fooBarText, testifyText] = await Promise.all([
    readFile(oldCompPath, "utf-8"),
    readFile(testifyPath, "utf-8"),
  ]);

  projectService.openClientFile(appVuePath);
  await promisify(nextTick)();

  const project = projectService.getDefaultProjectForFile(ts.server.toNormalizedPath(appVuePath), true)!;
  const languageService = project.getLanguageService();

  function getApplied(edits: readonly ts.FileTextChanges[], filePath: string, originalText: string) {
    const entry = edits.find((edit) => edit.fileName === filePath);
    expect(entry).toBeDefined();
    return applyChanges(originalText, entry!.textChanges);
  }

  it("updates template tags, lazy tags, and #components imports on file rename", () => {
    const edits = languageService.getEditsForFileRename(
      oldCompPath,
      join(playgroundRoot, "app/components/foo-baz.vue"),
      {},
      {},
    );

    expect(edits.every((edit) => !edit.fileName.startsWith(buildDir))).toBe(true);
    expect(edits.map((edit) => relative(playgroundRoot, edit.fileName)).sort()).toEqual([
      "app/components/foo-bar.vue",
      "app/pages/testify.vue",
    ]);

    const updatedFooBar = getApplied(edits, oldCompPath, fooBarText);
    expect(updatedFooBar).toContain("import { FooBaz } from \"#components\";");
    expect(updatedFooBar).toContain("void FooBaz;");

    const updatedTestify = getApplied(edits, testifyPath, testifyText);
    expect(updatedTestify).toContain("<FooBaz />");
    expect(updatedTestify).toContain("<lazy-foo-baz />");
  });

  it("handles moving into subdirectories, global/, and index.vue", () => {
    const nestedEdits = languageService.getEditsForFileRename(
      oldCompPath,
      join(playgroundRoot, "app/components/ui/card.vue"),
      {},
      {},
    );
    const nestedTestify = getApplied(nestedEdits, testifyPath, testifyText);
    expect(nestedTestify).toContain("<UiCard />");
    expect(nestedTestify).toContain("<lazy-ui-card />");

    const globalEdits = languageService.getEditsForFileRename(
      oldCompPath,
      join(playgroundRoot, "app/components/global/baz.vue"),
      {},
      {},
    );
    const globalTestify = getApplied(globalEdits, testifyPath, testifyText);
    expect(globalTestify).toContain("<Baz />");
    expect(globalTestify).toContain("<lazy-baz />");

    const indexEdits = languageService.getEditsForFileRename(
      oldCompPath,
      join(playgroundRoot, "app/components/my-card/index.vue"),
      {},
      {},
    );
    const indexTestify = getApplied(indexEdits, testifyPath, testifyText);
    expect(indexTestify).toContain("<MyCard />");
    expect(indexTestify).toContain("<lazy-my-card />");
  });

  it("skips edits when component name is unchanged or moved outside componentsDirs", () => {
    expect(languageService.getEditsForFileRename(
      oldCompPath,
      join(playgroundRoot, "app/components/foo-bar.client.vue"),
      {},
      {},
    )).toEqual([]);

    expect(languageService.getEditsForFileRename(
      oldCompPath,
      join(playgroundRoot, "app/components/foo/foo-bar.vue"),
      {},
      {},
    )).toEqual([]);

    expect(languageService.getEditsForFileRename(
      oldCompPath,
      join(playgroundRoot, "app/utils/foo-bar.vue"),
      {},
      {},
    )).toEqual([]);
  });

  it("handles directory rename", () => {
    const edits = languageService.getEditsForFileRename(
      join(playgroundRoot, "app/components"),
      join(playgroundRoot, "app/components/nested"),
      {},
      {},
    );

    const updatedTestify = getApplied(edits, testifyPath, testifyText);
    expect(updatedTestify).toContain("<NestedFooBar />");
    expect(updatedTestify).toContain("<lazy-nested-foo-bar />");
  });
});
