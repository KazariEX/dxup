import { forEachTouchingNode } from "@dxup/shared";
import { basename, dirname, extname, normalize, relative, resolve } from "pathe";
import type ts from "typescript";
import type { ComponentDir, Context } from "../types";

const uppercaseRE = /[A-Z]/;
const NUMBER_CHAR_RE = /\d/;
const STR_SPLITTERS = ["-", "_", "/", "."];
const GROUPING_FOLDER_RE = /^\(.*\)$/;
const MODE_REPLACEMENT_RE = /(?:\.(?:client|server))?(?:\.global|\.island)*$/;
const QUOTE_RE = /["']/g;
const DECLARATION_RE = /\.d\.(?:c|m)?ts$/;
const MIXIN_RE = /(?:M|\.m|-m)ixin\.[jt]sx?$/;

export function postprocess(
  context: Context,
  languageService: ts.LanguageService,
  getEditsForFileRename: ts.LanguageService["getEditsForFileRename"],
): ts.LanguageService["getEditsForFileRename"] {
  const { ts, data } = context;

  return (oldFilePath, newFilePath, formatOptions, preferences) => {
    const result = getEditsForFileRename(oldFilePath, newFilePath, formatOptions, preferences);
    if (!result?.length) {
      return result;
    }

    const buildDir = data.buildDir ? normalize(data.buildDir) : "";
    const normalizedOldPath = normalize(oldFilePath);
    const normalizedNewPath = normalize(newFilePath);

    const editsByFile = new Map<string, Map<string, ts.TextChange>>();
    const newFiles = new Set<string>();

    function addEdit(fileName: string, change: ts.TextChange) {
      let fileEdits = editsByFile.get(fileName);
      if (!fileEdits) {
        fileEdits = new Map();
        editsByFile.set(fileName, fileEdits);
      }
      const key = `${change.span.start}:${change.span.length}`;
      if (!fileEdits.has(key)) {
        fileEdits.set(key, change);
      }
    }

    for (const { fileName, textChanges, isNewFile } of result) {
      if (buildDir && normalize(fileName).startsWith(buildDir)) {
        continue;
      }
      if (isNewFile) {
        newFiles.add(fileName);
      }
      for (const change of textChanges) {
        addEdit(fileName, change);
      }
    }

    if (data.features.components && data.componentsDirs.length) {
      const program = languageService.getProgram();
      if (program) {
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
            let targetNode: ts.PropertySignature | ts.VariableDeclaration | undefined;
            let specifier: string | undefined;

            for (const node of forEachTouchingNode(ts, sourceFile, span.start)) {
              if (ts.isPropertySignature(node) || ts.isVariableDeclaration(node)) {
                targetNode = node;
              }
              else if (
                ts.isImportTypeNode(node) &&
                ts.isLiteralTypeNode(node.argument) &&
                ts.isStringLiteralLike(node.argument.literal)
              ) {
                specifier = node.argument.literal.text;
              }
            }

            if (!targetNode || !specifier) {
              continue;
            }

            const renamed = resolveRenamedPath(
              resolve(dtsDir, specifier),
              normalizedOldPath,
              normalizedNewPath,
              program,
              ts,
              data.componentsDirs,
            );
            if (!renamed) {
              continue;
            }

            const newComponent = resolveComponentName(renamed.newFilePath, data.componentsDirs);
            if (!newComponent) {
              continue;
            }

            const lazy = Boolean(
              targetNode.type &&
              ts.isTypeReferenceNode(targetNode.type) &&
              ts.isIdentifier(targetNode.type.typeName) &&
              targetNode.type.typeName.text === "LazyComponent",
            );

            const oldSymbolName = ts.isIdentifier(targetNode.name) || ts.isStringLiteralLike(targetNode.name)
              ? targetNode.name.text
              : void 0;
            const expectedNewSymbolName = lazy
              ? `Lazy${newComponent.pascalName}`
              : newComponent.pascalName;

            if (oldSymbolName === expectedNewSymbolName) {
              continue;
            }

            // Skip components whose name was customized outside standard directory scanning
            const oldComponent = resolveComponentName(renamed.oldFilePath, data.componentsDirs);
            const expectedOldSymbolName = oldComponent
              ? lazy ? `Lazy${oldComponent.pascalName}` : oldComponent.pascalName
              : void 0;
            if (oldSymbolName && expectedOldSymbolName !== oldSymbolName) {
              continue;
            }

            const position = targetNode.name.getStart(sourceFile);
            const refs = languageService.getReferencesAtPosition(fileName, position);

            for (const ref of refs ?? []) {
              if (buildDir && normalize(ref.fileName).startsWith(buildDir)) {
                continue;
              }

              const oldName = getSourceText(context, program, ref.fileName, ref.textSpan);
              if (!oldName) {
                continue;
              }

              const newName = uppercaseRE.test(oldName)
                ? lazy ? `Lazy${newComponent.pascalName}` : newComponent.pascalName
                : lazy ? `lazy-${newComponent.kebabName}` : newComponent.kebabName;

              if (oldName === newName) {
                continue;
              }

              addEdit(ref.fileName, {
                span: ref.textSpan,
                newText: newName,
              });
            }
          }
        }
      }
    }

    const edits: ts.FileTextChanges[] = [];
    for (const [fileName, fileEdits] of editsByFile) {
      edits.push({
        fileName,
        textChanges: [...fileEdits.values()].sort((a, b) => a.span.start - b.span.start),
        ...newFiles.has(fileName) ? { isNewFile: true } : {},
      });
    }
    return edits;
  };
}

export function resolveComponentName(
  filePath: string,
  dirs: ComponentDir[],
) {
  const normalizedPath = normalize(filePath);

  for (const dir of dirs) {
    const dirPath = normalize(dir.path);
    const prefix = dirPath.endsWith("/") ? dirPath : `${dirPath}/`;
    if (!normalizedPath.startsWith(prefix)) {
      continue;
    }

    // First matching directory wins (matching Nuxt's `scannedPaths` precedence)
    const relPath = normalizedPath.slice(prefix.length);
    if (
      !relPath ||
      DECLARATION_RE.test(relPath) ||
      MIXIN_RE.test(relPath) ||
      relPath.split("/").some((segment) => segment.startsWith("-"))
    ) {
      return;
    }

    const ext = extname(relPath).slice(1);
    if (!ext || !dir.extensions.includes(ext)) {
      return;
    }

    const relDir = dirname(normalizedPath);
    const prefixParts = [
      ...dir.prefix ? splitByCase(dir.prefix) : [],
      ...dir.pathPrefix !== false ? splitByCase(relative(dirPath, relDir)) : [],
    ];

    let fileName = basename(normalizedPath, `.${ext}`).replace(MODE_REPLACEMENT_RE, "");
    if (fileName.toLowerCase() === "index") {
      fileName = dir.pathPrefix === false ? basename(relDir) : "";
    }

    const segments = resolveComponentNameSegments(fileName.replace(QUOTE_RE, ""), prefixParts);
    const pascalName = pascalCase(segments);
    if (!pascalName) {
      return;
    }

    return {
      pascalName,
      kebabName: kebabCase(segments),
    };
  }
}

function resolveRenamedPath(
  specifierPath: string,
  oldPath: string,
  newPath: string,
  program: ts.Program,
  ts: typeof import("typescript"),
  dirs: ComponentDir[],
): { oldFilePath: string; newFilePath: string } | undefined {
  if (specifierPath === oldPath) {
    return { oldFilePath: oldPath, newFilePath: newPath };
  }

  // Nuxt strips non-.vue extensions (e.g. .ts, .tsx, .js, .jsx) in components.d.ts
  const oldExt = extname(oldPath);
  if (oldExt && specifierPath === oldPath.slice(0, -oldExt.length)) {
    return { oldFilePath: oldPath, newFilePath: newPath };
  }

  const oldPrefix = oldPath.endsWith("/") ? oldPath : `${oldPath}/`;
  if (specifierPath.startsWith(oldPrefix)) {
    const suffix = specifierPath.slice(oldPrefix.length);
    const newPrefix = newPath.endsWith("/") ? newPath : `${newPath}/`;
    const extensions = new Set(dirs.flatMap((dir) => dir.extensions));
    const currentExt = extname(specifierPath).slice(1);

    if (currentExt && extensions.has(currentExt)) {
      return {
        oldFilePath: specifierPath,
        newFilePath: `${newPrefix}${suffix}`,
      };
    }

    for (const ext of extensions) {
      const oldCandidate = `${specifierPath}.${ext}`;
      const newCandidate = `${newPrefix}${suffix}.${ext}`;
      if (program.getSourceFile(oldCandidate) || ts.sys.fileExists(newCandidate) || ts.sys.fileExists(oldCandidate)) {
        return {
          oldFilePath: oldCandidate,
          newFilePath: newCandidate,
        };
      }
    }
  }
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

function isUppercase(char: string) {
  if (NUMBER_CHAR_RE.test(char)) {
    return void 0;
  }
  return char !== char.toLowerCase();
}

function splitByCase(str: string): string[] {
  const parts: string[] = [];
  if (!str) {
    return parts;
  }

  let buff = "";
  let previousUpper: boolean | undefined;
  let previousSplitter: boolean | undefined;

  for (const char of str) {
    const isSplitter = STR_SPLITTERS.includes(char);
    if (isSplitter) {
      parts.push(buff);
      buff = "";
      previousUpper = void 0;
      continue;
    }

    const isUpper = isUppercase(char);
    if (previousSplitter === false) {
      if (previousUpper === false && isUpper === true) {
        parts.push(buff);
        buff = char;
        previousUpper = isUpper;
        continue;
      }
      if (previousUpper === true && isUpper === false && buff.length > 1) {
        const lastChar = buff.at(-1)!;
        parts.push(buff.slice(0, -1));
        buff = lastChar + char;
        previousUpper = isUpper;
        continue;
      }
    }

    buff += char;
    previousUpper = isUpper;
    previousSplitter = isSplitter;
  }

  parts.push(buff);
  return parts;
}

function resolveComponentNameSegments(fileName: string, prefixParts: string[]) {
  const fileNameParts = splitByCase(fileName);
  const fileNamePartsContent = fileNameParts.join("/").toLowerCase();
  const componentPrefixParts = prefixParts.filter((part) => !GROUPING_FOLDER_RE.test(part.trim()));
  const componentNameParts = componentPrefixParts.flatMap((part) => splitByCase(part));

  let index = componentPrefixParts.length - 1;
  const matchedSuffix: string[] = [];
  while (index >= 0) {
    const prefixPart = componentPrefixParts[index];
    matchedSuffix.unshift(...splitByCase(prefixPart).map((part) => part.toLowerCase()));
    const matchedSuffixContent = matchedSuffix.join("/");
    if (
      fileNamePartsContent === matchedSuffixContent ||
      fileNamePartsContent.startsWith(`${matchedSuffixContent}/`) ||
      (prefixPart.toLowerCase() === fileNamePartsContent && componentPrefixParts[index + 1] === prefixPart)
    ) {
      componentNameParts.length = index;
    }
    index--;
  }

  return [...componentNameParts, ...fileNameParts];
}

function pascalCase(parts: string[]) {
  return parts.map((part) => (part ? part[0].toUpperCase() + part.slice(1) : "")).join("");
}

function kebabCase(parts: string[]) {
  return parts.map((part) => part.toLowerCase()).join("-");
}
