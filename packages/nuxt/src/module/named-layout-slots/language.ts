import type { TemplateChildNode } from "@vue/compiler-dom";
import type { IRTemplate, VueLanguagePlugin } from "@vue/language-core";
import type ts from "typescript";
import { isInDir } from "./utils";

interface Config {
  options: {
    dirs: string[];
  };
}

// Append a real component for Vue's tag lookup without moving any authored offsets.
// Its numeric literal is a single mapped token in both JS and TS service scripts.
const wrapper = `<component :is="0"/>`;
const directiveRE = /\s(?:#|v-slot\b)/;
const serviceScriptRE = /^script_[jt]sx?$/;

function getWrapperOffset(template: IRTemplate) {
  const offset = template.endTagStart - template.startTagEnd;
  return template.content.slice(offset) === wrapper ? offset : -1;
}

const plugin: VueLanguagePlugin<Config> = ({
  modules: {
    typescript: ts,
    "@vue/compiler-dom": CompilerDOM,
    "@vue/language-core": LanguageCore,
  },
  config: { options },
}) => [{
  version: 2.2,
  order: -1,
  parseSFC2(fileName, languageId, content) {
    if (
      languageId !== "vue" ||
      !directiveRE.test(content) ||
      !options.dirs.some((dir) => isInDir(fileName, dir))
    ) {
      return;
    }

    const result = LanguageCore.parse(content);
    const { template } = result.descriptor;
    if (
      !result.errors.length && template &&
      (!template.lang || template.lang === "html") &&
      directiveRE.test(template.content)
    ) {
      template.content += wrapper;
      return result;
    }
  },
  resolveEmbeddedCode(fileName, sfc, embeddedCode) {
    const template = sfc.template;
    if (!serviceScriptRE.test(embeddedCode.id) || !template?.ast) {
      return;
    }

    const { children } = template.ast;
    const component = children.at(-1);
    if (
      component?.type === CompilerDOM.NodeTypes.ELEMENT &&
      !component.children.length &&
      component.loc.start.offset === getWrapperOffset(template)
    ) {
      children.pop();
      if (children.some(isLayoutSlot)) {
        component.children = children;
        template.ast.children = [component];
      }
    }

    // Vue wraps v-if and v-for in structural nodes during template compilation.
    function isLayoutSlot(node: TemplateChildNode): boolean {
      if (node.type === CompilerDOM.NodeTypes.IF) {
        return node.branches.some((branch) => branch.children.some(isLayoutSlot));
      }
      if (node.type === CompilerDOM.NodeTypes.FOR) {
        return node.children.some(isLayoutSlot);
      }
      return CompilerDOM.isTemplateNode(node) && node.props.some(CompilerDOM.isVSlot);
    }
  },
}, {
  version: 2.2,
  order: 1,
  resolveEmbeddedCode(fileName, sfc, embeddedCode) {
    const { id } = embeddedCode;
    const isServiceScript = serviceScriptRE.test(id);
    // The wrapper appears in the HTML document, the service script, and the
    // inline TS document Vue creates for the :is expression.
    if (id !== "template" && !isServiceScript && !id.startsWith("template_inline_ts_")) {
      return;
    }
    const template = sfc.template;
    if (!template) {
      return;
    }
    const offset = getWrapperOffset(template);
    if (offset < 0) {
      return;
    }

    if (id === "template") {
      for (const code of embeddedCode.content) {
        if (typeof code !== "string" && code[1] === template.name) {
          code[0] = code[0].slice(0, Math.max(0, offset - code[2]));
        }
      }
      return;
    }

    const expressionOffset = offset + wrapper.indexOf("0");
    embeddedCode.content = embeddedCode.content.map((code) => {
      if (typeof code === "string" || code[1] !== template.name || code[2] < offset) {
        return code;
      }
      if (isServiceScript && code[2] === expressionOffset && code[0] === "0") {
        const layout = getLayoutName(ts, sfc.scriptSetup?.ast) ?? "default";
        const type = `import("#build/dxup/layouts").Layouts[${JSON.stringify(layout).replaceAll("*/", "*\\u002f")}]`;
        return embeddedCode.lang.startsWith("js") ? `/** @type {${type}} */ ({})` : `{} as ${type}`;
      }
      return code[0];
    });
  },
}];

export default plugin;

function getLayoutName(ts: typeof import("typescript"), ast?: ts.SourceFile) {
  function property(node: ts.Expression | undefined, name: string) {
    if (node && ts.isObjectLiteralExpression(node)) {
      for (const prop of node.properties) {
        if (
          ts.isPropertyAssignment(prop) &&
          (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
          prop.name.text === name
        ) {
          return prop.initializer;
        }
      }
    }
  }

  function visit(node: ts.Node): string | undefined {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "definePageMeta") {
      const layout = property(node.arguments[0], "layout");
      const name = layout && ts.isStringLiteralLike(layout) ? layout : property(layout, "name");
      return name && ts.isStringLiteralLike(name) ? name.text : void 0;
    }
    return ts.forEachChild(node, visit);
  }

  return ast && visit(ast);
}
