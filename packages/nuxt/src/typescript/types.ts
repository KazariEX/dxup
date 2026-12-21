import type { Language } from "@volar/language-core";
import type ts from "typescript";

export interface ComponentDir {
  path: string;
  prefix?: string;
  pathPrefix?: boolean;
  extensions: string[];
}

export interface Data {
  buildDir: string;
  publicDir: string;
  configFiles: string[];
  componentsDirs: ComponentDir[];
  layouts: {
    [name: string]: string;
  };
  middleware: {
    [name: string]: string;
  };
  nitroRoutes: {
    [route: string]: {
      [method: string]: string;
    };
  };
  typedPages: {
    [name: string]: string;
  };
  features: {
    components: boolean;
    importGlob: boolean;
    nitroRoutes: boolean;
    pageMeta: boolean;
    runtimeConfig: boolean;
    typedPages: boolean;
    unofficial: boolean;
  };
}

export interface Context {
  ts: typeof import("typescript");
  info: ts.server.PluginCreateInfo;
  data: Data;
  language?: Language;
}
