/**
 * What a module loader running on top of Bun's own reads from Bun's loader state.
 *
 * `bun:loader` is reachable only by its name: it is not in `require("node:module").builtinModules`.
 *
 * @example
 * ```ts
 * import { capabilities, registerLoad } from "bun:loader";
 * import { createRequire } from "node:module";
 *
 * if (capabilities.includes("keyed-load")) {
 *   const drop = registerLoad({
 *     queries: ["context=1"],
 *     boundModule: { default: {} },
 *     resolve: () => null,
 *     load: () => null,
 *     require: key => createRequire(key.slice(0, key.indexOf("?"))),
 *     compiled() {},
 *   });
 *   drop();
 * }
 * ```
 */
declare module "bun:loader" {
  /**
   * The loader capabilities of this build, by name.
   */
  export const capabilities: readonly (
    | "keyed-load"
    | "load-require"
    | "user-load-hooks"
    | "compile-commonjs"
    | "module-wrapper"
    | "plain-load"
    | "call-site"
  )[];

  type Loader = "js" | "jsx" | "ts" | "tsx";

  /**
   * Bun's own settled `onLoad` answer shapes: text with any loader Bun's load takes, or `exports` with loader `object`.
   */
  type Contents = import("bun").OnLoadResultSourceCode | import("bun").OnLoadResultObject;

  /**
   * Where an import from a module of a load goes: a key of that load, the load's own `node:module` record, or the key
   * of a module that Bun itself serves, such as `namespace:path` for a module that a `Bun.plugin()` `onLoad` hook of
   * that namespace serves (the key Bun gives an `onResolve` answer `{ namespace, path }`). Such a key binds the record
   * that Bun's own import of it binds, one per realm, never a copy per load.
   */
  type Resolved = { key: string } | { boundModule: true };

  /**
   * One load's answers for the modules that Bun runs under its keys: a key is a path, `?` and one of `queries`.
   */
  interface LoadTable {
    /**
     * Every query of the load's keys, such as `mtime=<rank>` and `omp-context=<rank>`; Bun copies them at `registerLoad`.
     */
    readonly queries: readonly string[];

    /**
     * The load's own `node:module`: Bun makes one module record of its properties per table, which every
     * `{ boundModule: true }` answer binds, for `module` and `node:module` alike, with no file load and no user hook.
     */
    readonly boundModule: Record<string, unknown>;

    /**
     * Where an import in the own text of a module under one of `queries` goes, given the path that the user's `file`
     * `onResolve` hooks returned (`user`; null when none matched). `referrer` is the importing module's plain path and
     * `type` its `type` import attribute. Null is Bun's own resolution.
     */
    resolve(specifier: string, referrer: string, type: string | null, user: string | null): Resolved | null;

    /**
     * What Bun loads for `key`, given the settled decision of the user's `file` hooks for the key's plain path,
     * unchanged (`user`; null when none matched). Null reads the key's plain path. `text` is the number Bun gives the
     * text this call settles, counted from 1 per key.
     */
    load(key: string, user: Contents | null, text: number): Contents | null;

    /**
     * The `require` of the ES module that runs under `key`: its lexical `require` and `import.meta.require`. Bun asks
     * once per module record whose text uses `require` or `import.meta`, synchronously, before the module's body runs.
     * Bun throws a TypeError for an answer that is not a function.
     */
    require(key: string): NodeJS.Require;

    /**
     * After a null `load` answer, the bytes Bun read from the key's plain path, before Bun compiles them under `key`
     * with `loader`, numbered `text` as `load` numbered them.
     */
    compiled(key: string, text: number, source: string, by: "import", loader: Loader): void;
  }

  /**
   * Bun answers through `table` for each module whose key's query is one of `table.queries`. It throws for empty
   * `queries` or for a query that a live table of the same realm holds. The returned function drops the table and
   * all its queries, and does nothing when called again.
   */
  export function registerLoad(table: LoadTable): () => void;
}
