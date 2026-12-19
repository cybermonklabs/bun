// Hardcoded module "bun:loader": what a module loader running on top of Bun's own reads from Bun's loader state.
// It is reachable only by its name and is left out of `builtinModules`.

const registerTable: (table: object) => number = $newCppFunction(
  "BunLoaderKeyedLoad.cpp",
  "jsBunLoader_registerLoad",
  1,
);
const dropTable: (id: number) => void = $newCppFunction("BunLoaderKeyedLoad.cpp", "jsBunLoader_dropLoad", 1);

function registerLoad(table: object): () => void {
  let id = registerTable(table);
  return () => {
    if (id === 0) return;
    dropTable(id);
    id = 0;
  };
}

export default {
  capabilities: Object.freeze(["keyed-load", "load-require"]),
  registerLoad,
};
