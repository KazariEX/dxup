import { forEachTouchingNode } from "@dxup/shared";
import { basename, dirname, extname, normalize, relative, resolve } from "pathe";
import type ts from "typescript";
import type { ComponentDir, Context } from "../types";

const uppercaseRE = /[A-Z]/;
const camelBoundaryRE = /([a-z])([A-Z])/g;
const acronymBoundaryRE = /([A-Z]+)([A-Z][a-z])/g;
const splitterRE = /[-_/.]/;

const groupingFolderRE = /^\(.*\)$/;
const modeSuffixRE = /(?:\.(?:client|server))?(?:\.global|\.island)*$/;
const quoteRE = /["']/g;
const declarationRE = /\.d\.(?:c|m)?ts$/;
const mixinRE = /(?:M|\.m|-m)ixin\.[jt]sx?$/;

export function postprocess(
  context: Context,
  languageService: ts.LanguageService,
  getEditsForFileRename: ts.LanguageService["getEditsForFileRename"],
): ts.LanguageService["getEditsForFileRename"] {
  const { data } = context;

  return (oldFilePath, newFilePath, formatOptions, preferences) => {
    const result = getEditsForFileRename(oldFilePath, newFilePath, formatOptions, preferences);
    if (!result?.length) {
      return result;
    }

    const buildDir = data.buildDir ? normalize(data.buildDir) : "";
    const editsByFile = new Map<string, Map<string, ts.TextChange>>();

    function addEdit(fileName: string, change: ts.TextChange) {
      if (buildDir && normalize(fileName).startsWith(buildDir)) {
        return;
      }
      let fileEdits = editsByFile.get(fileName);
      if (!fileEdits) {
        editsByFile.set(fileName, fileEdits = new Map());
      }
      const key = `${change.span.start}:${change.span.length}`;
      if (!fileEdits.has(key)) {
        fileEdits.set(key, change);
      }
    }

    for (const { fileName, textChanges } of result) {
      for (const change of textChanges) {
        addEdit(fileName, change);
      }
    }

    if (data.features.components && data.componentsDirs.length) {
      collectComponentEdits(
        context,
        languageService,
        result,
        normalize(oldFilePath),
        normalize(newFilePath),
        addEdit,
      );
    }

    return [...editsByFile].map(([fileName, fileEdits]) => ({
      fileName,
      textChanges: [...fileEdits.values()].sort((a, b) => a.span.start - b.span.start),
    }));
  };
}

function collectComponentEdits(
  context: Context,
  languageService: ts.LanguageService,
  result: readonly ts.FileTextChanges[],
  oldPath: string,
  newPath: string,
  addEdit: (fileName: string, change: ts.TextChange) => void,
) {
  const { ts, data } = context;
  const program = languageService.getProgram();
  if (!program) {
    return;
  }

  const extensions = new Set(data.componentsDirs.flatMap((dir) => dir.extensions));

  for (const { fileName, textChanges } of result) {
    if (!fileName.endsWith("components.d.ts")) {
      continue;
    }

    const sourceFile = program.getSourceFile(fileName);
    if (!sourceFile) {
      continue;
    }

    const dtsDir = dirname(fileName);

    for (const { span } of textChanges) {
      const target = findComponentDeclaration(ts, sourceFile, span.start);
      if (!target) {
        continue;
      }

      const renamed = resolveRenamedPath(resolve(dtsDir, target.specifier), oldPath, newPath, extensions);
      if (!renamed) {
        continue;
      }

      const newComponent = resolveComponentName(renamed.newFilePath, data.componentsDirs);
      if (!newComponent) {
        continue;
      }

      const formatPascal = (name: string) => (target.lazy ? `Lazy${name}` : name);
      if (target.symbolName === formatPascal(newComponent.pascalName)) {
        continue;
      }

      // Skip components whose name was customized outside standard directory scanning
      const oldComponent = resolveComponentName(renamed.oldFilePath, data.componentsDirs);
      if (target.symbolName && (!oldComponent || formatPascal(oldComponent.pascalName) !== target.symbolName)) {
        continue;
      }

      const refs = languageService.getReferencesAtPosition(fileName, target.position);
      for (const ref of refs ?? []) {
        const oldName = getSourceText(context, program, ref.fileName, ref.textSpan);
        if (!oldName) {
          continue;
        }

        const newName = uppercaseRE.test(oldName)
          ? formatPascal(newComponent.pascalName)
          : target.lazy ? `lazy-${newComponent.kebabName}` : newComponent.kebabName;

        if (oldName !== newName) {
          addEdit(ref.fileName, { span: ref.textSpan, newText: newName });
        }
      }
    }
  }
}

function findComponentDeclaration(
  ts: typeof import("typescript"),
  sourceFile: ts.SourceFile,
  position: number,
) {
  let decl: ts.PropertySignature | ts.VariableDeclaration | undefined;
  let specifier: string | undefined;

  for (const node of forEachTouchingNode(ts, sourceFile, position)) {
    if (ts.isPropertySignature(node) || ts.isVariableDeclaration(node)) {
      decl = node;
    }
    else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    ) {
      specifier = node.argument.literal.text;
    }
  }

  if (!decl || !specifier) {
    return;
  }

  return {
    specifier,
    position: decl.name.getStart(sourceFile),
    symbolName: ts.isIdentifier(decl.name) || ts.isStringLiteralLike(decl.name) ? decl.name.text : void 0,
    lazy: Boolean(
      decl.type &&
      ts.isTypeReferenceNode(decl.type) &&
      ts.isIdentifier(decl.type.typeName) &&
      decl.type.typeName.text === "LazyComponent",
    ),
  };
}

function resolveRenamedPath(
  specifierPath: string,
  oldPath: string,
  newPath: string,
  extensions: Set<string>,
) {
  const oldExt = extname(oldPath);
  if (specifierPath === oldPath || (oldExt && specifierPath === oldPath.slice(0, -oldExt.length))) {
    return { oldFilePath: oldPath, newFilePath: newPath };
  }

  const oldPrefix = oldPath.endsWith("/") ? oldPath : `${oldPath}/`;
  if (!specifierPath.startsWith(oldPrefix)) {
    return;
  }

  const rel = specifierPath.slice(oldPrefix.length);
  const newPrefix = newPath.endsWith("/") ? newPath : `${newPath}/`;
  const ext = extname(specifierPath).slice(1);
  if (ext && extensions.has(ext)) {
    return { oldFilePath: specifierPath, newFilePath: `${newPrefix}${rel}` };
  }

  // Extensionless non-.vue specifier under a renamed directory
  const fallbackExt = [...extensions][0];
  if (fallbackExt) {
    return {
      oldFilePath: `${specifierPath}.${fallbackExt}`,
      newFilePath: `${newPrefix}${rel}.${fallbackExt}`,
    };
  }
}

export function resolveComponentName(filePath: string, dirs: ComponentDir[]) {
  const normalizedPath = normalize(filePath);

  for (const dir of dirs) {
    const dirPath = normalize(dir.path);
    const prefix = dirPath.endsWith("/") ? dirPath : `${dirPath}/`;
    if (!normalizedPath.startsWith(prefix)) {
      continue;
    }

    const relPath = normalizedPath.slice(prefix.length);
    const ext = extname(relPath).slice(1);
    if (
      !ext ||
      !dir.extensions.includes(ext) ||
      declarationRE.test(relPath) ||
      mixinRE.test(relPath) ||
      relPath.split("/").some((segment) => segment.startsWith("-"))
    ) {
      return;
    }

    const relDir = dirname(normalizedPath);
    const prefixParts = [
      ...dir.prefix ? splitByCase(dir.prefix) : [],
      ...dir.pathPrefix !== false ? splitByCase(relative(dirPath, relDir)) : [],
    ].filter((part) => part && !groupingFolderRE.test(part.trim()));

    let fileName = basename(normalizedPath, `.${ext}`).replace(modeSuffixRE, "");
    if (fileName.toLowerCase() === "index") {
      fileName = dir.pathPrefix === false ? basename(relDir) : "";
    }

    const fileParts = splitByCase(fileName.replace(quoteRE, "")).filter(Boolean);
    const segments = deduplicatePrefix(prefixParts, fileParts);
    if (!segments.length) {
      return;
    }

    return {
      pascalName: segments.map((part) => part[0].toUpperCase() + part.slice(1)).join(""),
      kebabName: segments.map((part) => part.toLowerCase()).join("-"),
    };
  }
}

function splitByCase(str: string) {
  return str
    ? str
      .replace(camelBoundaryRE, "$1-$2")
      .replace(acronymBoundaryRE, "$1-$2")
      .split(splitterRE)
    : [];
}

function deduplicatePrefix(prefixParts: string[], fileParts: string[]) {
  const prefixLower = prefixParts.map((part) => part.toLowerCase());
  const fileLower = fileParts.map((part) => part.toLowerCase());
  let end = prefixParts.length;

  for (let i = prefixParts.length - 1; i >= 0; i--) {
    const suffixLen = prefixParts.length - i;
    const matchesFilePrefix =
      suffixLen <= fileLower.length &&
      prefixLower.slice(i).every((part, j) => part === fileLower[j]);
    const matchesRepeatedParent =
      fileLower.length === 1 &&
      prefixLower[i] === fileLower[0] &&
      prefixParts[i + 1] === prefixParts[i];

    if (matchesFilePrefix || matchesRepeatedParent) {
      end = i;
    }
  }

  return [...prefixParts.slice(0, end), ...fileParts];
}

function getSourceText(
  context: Context,
  program: ts.Program,
  fileName: string,
  span: ts.TextSpan,
) {
  const snapshot =
    context.language?.scripts.get(fileName.replaceAll("\\", "/"))?.snapshot ??
    context.info.languageServiceHost.getScriptSnapshot(fileName);
  if (snapshot) {
    return snapshot.getText(span.start, span.start + span.length);
  }
  return program.getSourceFile(fileName)?.text.slice(span.start, span.start + span.length);
}
