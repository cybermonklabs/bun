// Hardcoded module "bun:loader": what a module loader running on top of Bun's own reads from Bun's loader state.
// It is reachable only by its name and is left out of `builtinModules`.

const registerTable: (table: object) => number = $newCppFunction(
  "BunLoaderKeyedLoad.cpp",
  "jsBunLoader_registerLoad",
  1,
);
const dropTable: (id: number) => void = $newCppFunction("BunLoaderKeyedLoad.cpp", "jsBunLoader_dropLoad", 1);
const installPlainTable: (table: object) => number = $newCppFunction(
  "BunLoaderPlainLoad.cpp",
  "jsBunLoader_setPlainTable",
  1,
);
const dropPlainTable: (id: number) => void = $newCppFunction("BunLoaderPlainLoad.cpp", "jsBunLoader_dropPlainTable", 1);
const requireStep: (path: string, type?: string, referrer?: string) => object = $newCppFunction(
  "BunLoaderUserLoadHooks.cpp",
  "jsBunLoader_requireStep",
  3,
);
const requireUnderKey: (key: string, step: object) => unknown = $cpp(
  "BunLoaderUserLoadHooks.cpp",
  "createBunLoaderRequireUnderKey",
);
const compileCommonJS: (request: object) => object = $newCppFunction(
  "BunLoaderCompileCommonJS.cpp",
  "jsBunLoader_compileCommonJS",
  1,
);
const makeModuleRecord: (key: string, parent: object | null) => object = $newCppFunction(
  "BunLoaderCompileCommonJS.cpp",
  "jsBunLoader_makeModuleRecord",
  2,
);
const nativeRequireOf: (module: object) => Function = $newCppFunction(
  "BunLoaderCompileCommonJS.cpp",
  "jsBunLoader_nativeRequireOf",
  1,
);
const makeModuleOfKey: (key: string, parent?: unknown) => object = $newCppFunction(
  "BunLoaderCompileCommonJS.cpp",
  "jsBunLoader_makeModuleOfKey",
  2,
);
const moduleWrapper: () => readonly [start: string, end: string] | null = $newCppFunction(
  "BunLoaderModuleWrapper.cpp",
  "jsBunLoader_moduleWrapper",
  0,
);
const nativeOnlyResolveHook: (callback: Function) => Function = $newCppFunction(
  "BunLoaderResolveOrigin.cpp",
  "jsBunLoader_nativeOnlyResolveHook",
  1,
);
const ownHook: (callback: Function) => Function = $newCppFunction("BunLoaderOwnHooks.cpp", "jsBunLoader_ownHook", 1);
const requireWithOwner: (
  ownerKey: string,
  nativeRequire: Function,
  specifier: string,
  loadKey: (resolvedKey: string, load: object) => unknown,
  options?: unknown,
) => unknown = $cpp("BunLoaderResolveOrigin.cpp", "createBunLoaderRequireWithOwner");
const runText: (
  key: string,
  text: number,
) => { text: string; position(line: number, column: number): { line: number; column: number } } | null =
  $newCppFunction("BunLoaderCallSite.cpp", "jsBunLoader_runText", 2);
const bodyThrew: (value: unknown) => object = $newCppFunction("BunLoaderKeyedLoad.cpp", "jsBunLoader_bodyThrew", 1);

// The function that drops the table installed as `id` once, and does nothing when called again.
function dropOnce(drop: (id: number) => void, id: number): () => void {
  return () => {
    if (id === 0) return;
    drop(id);
    id = 0;
  };
}

function registerLoad(table: object): () => void {
  return dropOnce(dropTable, registerTable(table));
}

function setPlainTable(table: object): () => void {
  return dropOnce(dropPlainTable, installPlainTable(table));
}

export default {
  capabilities: Object.freeze([
    "keyed-load",
    "load-require",
    "user-load-hooks",
    "compile-commonjs",
    "module-wrapper",
    "plain-load",
    "call-site",
    "owned-load",
    "plain-record",
    "key-split",
    "mixed-form",
    "commonjs-answer",
    "own-hooks",
  ]),
  registerLoad,
  setPlainTable,
  requireStep,
  requireUnderKey,
  compileCommonJS,
  makeModuleRecord,
  nativeRequireOf,
  makeModuleOfKey,
  moduleWrapper,
  nativeOnlyResolveHook,
  ownHook,
  requireWithOwner,
  runText,
  bodyThrew,
};
