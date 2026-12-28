/**
 * What a module loader running on top of Bun's own reads from Bun's loader state.
 *
 * `bun:loader` is reachable only by its name: it is not in `require("node:module").builtinModules`.
 *
 * @example
 * ```ts
 * import { capabilities, nativeRequireOf, registerLoad } from "bun:loader";
 * import { createRequire } from "node:module";
 *
 * if (capabilities.includes("keyed-load")) {
 *   const drop = registerLoad({
 *     queries: ["context=1"],
 *     boundModule: { default: {} },
 *     resolve: () => null,
 *     load: () => null,
 *     require: (key, module) => (module ? nativeRequireOf(module) : createRequire(key.slice(0, key.lastIndexOf("?")))),
 *     compiled() {},
 *     keyOf: () => null,
 *     builtin: () => false,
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
    | "owned-load"
    | "plain-record"
    | "key-split"
    | "mixed-form"
    | "commonjs-answer"
    | "own-hooks"
  )[];

  /**
   * A distinct wrapper of `callback`, reusable, that a call forwards to `callback` with the same receiver and
   * arguments, giving its result or throw. An `onResolve` registration of the wrapper registers `callback` itself,
   * marked: Bun skips that registration for an import in the own text of a module under a registered key, a
   * {@link requireWithOwner} request of a live owner, and an import or `require` from one of the plain table's
   * `paths`, and runs it as any other for every other request. A marked registration leaves the module type of an
   * import as {@link ownHook} says. A registration of `callback` itself is never marked. Throws a TypeError for a value
   * that is not a function.
   */
  export function nativeOnlyResolveHook<This, Args extends unknown[], Result>(
    callback: (this: This, ...args: Args) => Result,
  ): (this: This, ...args: Args) => Result;

  /**
   * A distinct wrapper of `callback`, reusable, that a call forwards to `callback` with the same receiver and
   * arguments, giving its result or throw. An `onLoad` or `onResolve` registration of the wrapper, in any namespace,
   * registers `callback` itself, marked as a load's own. A marked hook runs as any other for every request its filter
   * matches, the requests that a load routes included; those skip only {@link nativeOnlyResolveHook} registrations.
   * While user code holds any registration, Bun's own import compiles a file on the JS thread with the module type of
   * its extension, so a `.cjs` or `.cts` file with no module syntax runs as CommonJS where with no registration it
   * runs as an ES module; a key whose load answers null gets the module type that way too. Registrations marked here
   * or by {@link nativeOnlyResolveHook} do not count, since Bun without the load holds none. A registration of
   * `callback` itself is never marked. Throws a TypeError for a value that is not a function.
   */
  export function ownHook<This, Args extends unknown[], Result>(
    callback: (this: This, ...args: Args) => Result,
  ): (this: This, ...args: Args) => Result;

  /**
   * A call-scoped operation selector for an owned require. Each method refuses reentry or a second successful
   * selection before reading operation properties. A throwing operation permits reselection without rolling back
   * its native effects. Every retained selector refuses after its callback exits.
   */
  export interface OwnedLoad {
    /**
     * {@link requireUnderKey} for this request, with its parent and arguments. A data file that it reads with no
     * decision is Bun's own read of the file (see {@link registerLoad}), which the module-level {@link requireUnderKey}
     * is not. While no live load holds the key's query, it is this request's own `require` of `key`, as the id the
     * request wrote, which is a second operation: Bun reads the parent's `filename` again, then the request's
     * `options.paths`. It resolves `key`, running the `onResolve` hooks, then loads it, whatever the step, and calls no
     * supplier.
     */
    requireUnderKey(key: string, step: OwnedStep | ((type: string | undefined, referrer: string) => OwnedStep)): unknown;
    /** Captures native child state before the optional continuation and reads exports after the child phase. */
    cachedCommonJS(module: NodeJS.Module, evaluate?: () => void): unknown;
    noChild(): void;
  }

  export type OwnedStep =
    | { decision: unknown; loader?: never; handler?: never; evaluate?: never }
    | { loader: string; evaluate?: (module: NodeJS.Module) => () => void; decision?: never; handler?: never }
    | { handler: (this: NodeJS.Module, module: NodeJS.Module, filename: string) => unknown; decision?: never; loader?: never; evaluate?: never };

  /**
   * Resolves once through the owner's table, preserving native filename, paths, type and argument-count order.
   * A present native cache entry bypasses the callback. Otherwise `loadKey` receives the resolved file key and a
   * selector; its original result, including undefined, is returned. Selected operations apply child effects at
   * their native point. A later callback throw neither replays nor reverses them.
   * An answered file key whose file Bun's own resolution of its plain path finds at another path, such as a symlink's
   * target or the file of an extensionless or directory key, uses that path with its load query when that path holds no
   * `?`, including the same-file `options.paths` case; an import that such a key serves gets the same name. Bun records
   * that name as a made key. Where that path holds `?`, the request keeps the answered key; a table answers the
   * real-path key for such a file, since Bun's own `require` of a key that is a link to it fails (see
   * {@link registerLoad}).
   *
   * Without a successful selection, only the exact marked module made or reused by Bun's cache writer supplies a
   * default child. Unmarked incidental records supply none. Explicit no-child and namespace selections take precedence.
   * After a {@link OwnedLoad.requireUnderKey} of the resolved key itself returns, an empty entry under that key stays
   * empty, as Bun's own `require` of that key leaves it.
   * A fresh owned fill publishes before its filename/type prelude and supplier; fill failure removes the requested
   * key unconditionally, except on termination. Namespace assignment, child append and final exports reads occur
   * outside that region. Supplied-record operations remove nothing. The original callback exception propagates
   * after marked-synthetic cleanup, without late resolution-error substitution.
   *
   * `nativeRequire` must be an unbound-argument require of this realm. No live owner, a virtual owner, a graph
   * parent, or a replaced Module.prototype.require keeps its native bypass. A missing-file resolution failure
   * calls no callback. Where the owner's table answers a file key and the request passes `options.paths`, an empty
   * array included, Bun resolves the specifier natively under those paths, once, with the request's one `onResolve`
   * answer, before it admits the key: a failure throws that native error; the answered key's own file loads that key;
   * any other file loads the key that the owner's `keyOf` gives it, or, where `keyOf` gives none, Bun's own `require`
   * of that file. The owned-load capability replaces resolve-origin; mixed versions refuse by missing name.
   *
   * Where the owner's table answers a file key whose file Bun's resolution does not find, and Bun admits the request
   * because its written specifier resolves, {@link OwnedLoad.requireUnderKey} of that key is this request's own
   * `require` of it, as for a dropped load, but resolved by Bun alone: the plain table's `resolve` is not asked. Bun
   * resolves the key again, running the `onResolve` hooks, so a file still missing throws Bun's own resolution error.
   * A native cache entry already under such a key answers only after that same resolution of the key, which Bun's own
   * `require` makes first, so a file still missing throws there too and the callback is not called.
   */
  export function requireWithOwner(
    ownerKey: string,
    nativeRequire: NodeJS.Require,
    specifier: string,
    loadKey: (resolvedKey: string, load: OwnedLoad) => unknown,
    options?: unknown,
  ): unknown;

  type Loader = "js" | "jsx" | "ts" | "tsx";

  /**
   * Bun's own settled `onLoad` answer shapes: text with any loader Bun's load takes, or `exports` with loader `object`.
   */
  type Contents = import("bun").OnLoadResultSourceCode | import("bun").OnLoadResultObject;

  /**
   * What {@link LoadTable.load} may answer: Bun's own settled `onLoad` answer shapes ({@link Contents}), or, for a key
   * whose CommonJS body the loader has already run, `{ loader: "commonjs", exports, namespace }`. The key's record
   * then becomes a CommonJS record whose `module.exports` is `exports`, any value, and whose body Bun does not run: a
   * `require` of it gets `exports`. With `namespace`, an import gets an ES namespace of exactly the own enumerable
   * string names of `namespace`, whose names and values Bun both reads when it makes the module record, as an `object`
   * answer's `exports` gives them. Bun reads `namespace` once, when it makes an import's record, and never when `load`
   * answers or at a `require`, so a names object may derive its names on that first read. With no `namespace`, or
   * `undefined`, an import gets the namespace that Bun's own import of a CommonJS file gives for that
   * `module.exports`: `default` is `exports`, with the names Bun derives from it. Handed
   * names hold until Bun's own handling runs a body in the record, as `module._compile()` does; an import made after
   * that gets the names Bun derives from `module.exports`. An import made after `mock.module()` of the key gets the
   * mock's module, as in Bun's own load (see {@link registerLoad}).
   *
   * | Request | Placer and moment | Record |
   * | --- | --- | --- |
   * | Direct require | Its own published target | The target takes the answer. |
   * | A require's binder fetch | The require's exact record before its fetch | The binder takes the answer. |
   * | Import whose pending fetch a qualifying take finished | Its exact captured JavaScript entry, or its key for an untyped dynamic import with no entry yet, during its live fetch, where no user hook decided that fetch | The module that Bun's require cache holds when the import's record is made; where the cache holds none when `load` returns, Bun reads the key's file itself, under the key and `load`'s text number, and does not ask `load` again. |
   * | Other import | A cached module with matching exports at record making | That exact module; a record that Bun's own `require` placed, or whose body Bun has not run yet, is marked loaded, and any other record (including one user code made or {@link makeModuleRecord} made) keeps its `loaded`. |
   * | Other import | A cached module with different exports at record making, and no qualifying take finished the import | A separate record; cache, exports and loaded stay unchanged. |
   * | Other import | No cached module at record making | A new module published under the key. |
   *
   * For an import of an unmade key, the order is the user's `onLoad` hooks, then a real `Module` already in Bun's
   * require cache (plain objects are ignored and run the file), then `table.load`. A matching user `onLoad` hook wins
   * directly without asking `table.load` and leaves the placed module unchanged; with no matching hook, the placed
   * module binds before `table.load` is asked where Bun's own read of the file gives CommonJS, as Bun's own import
   * takes it, and one that is not marked loaded and holds no text fails the import and leaves the cache. Any other file
   * goes on to `table.load` as if nothing were placed, so with no table answer a data file gives its value and an ES
   * file its own module, and the placed module stays in the cache unchanged, loaded or not.
   * Placement during `load`, including nested loads, does not itself select a record. A qualifying `require` take while
   * the import is pending does: the import then gets the module that Bun's require cache holds when its record is made,
   * whoever put it there, or Bun's own keyed file read when the cache is empty. An unmarked adopted record with no
   * source stays unloaded, so a later fresh import fails as native does.
   * Ordinary pre-table reuse remains separate and may avoid `load`. A take qualifies only where that `require`'s record
   * gets a table's own CommonJS answer, through the `require`'s own fetch or its binder fetch, and only for a fetch that
   * no user hook decided. An import that a user's hook holds while a `require` of the key runs ends as Bun's own does:
   * through a static importer it settles inside a `require` that made an ES module; otherwise it waits for its hook,
   * whose error fails it, and then, at a key that a load made, a record of the key that stands answers, a body's error
   * included, as {@link registerLoad} says, or else the hook's answer does. A table's null answer makes no key. CommonJS
   * text, data and handler takes do not qualify.
   * For a made key, a module in Bun's require cache that is not the load's current own module follows this order at
   * the reach: the user's hook; then, for a module already placed before the request, Bun's own read of the file, which
   * takes that module where the file is CommonJS, as Bun's own import does; then the table. This includes a
   * module user code made or moved from another key. A user's decision gives way where a `require` finished the
   * pending import's entry. It also gives way to the load's current own module, by identity, also once the import's
   * registry entry is gone. That record answers while the hook still runs and its errors fail the reach. An empty cache
   * entry follows the delete case. See {@link registerLoad}.
   * A typed entry, removed replacement entry or retired lease receives no other entry's take; a provisional untyped
   * dynamic root receives only a qualifying take for its key. An already-captured live entry can still receive its own
   * take after removal.
   * Only load tables may answer this shape; invalid namespaces refuse before loading.
   */
  type TableAnswer = Contents | { loader: "commonjs"; exports: unknown; namespace?: Record<string, unknown> } | BodyThrew;

  /** The answer that {@link bodyThrew} makes; nothing else makes one. */
  interface BodyThrew {
    readonly "~bodyThrew": never;
  }

  /**
   * Where an import from a module of a load goes: a key of that load, the load's own `node:module` record, or the key
   * of a module that Bun itself serves, such as `namespace:path` for a module that a `Bun.plugin()` `onLoad` hook of
   * that namespace serves (the key Bun gives an `onResolve` answer `{ namespace, path }`). Such a key binds the record
   * that Bun's own import of it binds, one per realm, never a copy per load.
   */
  type Resolved = { key: string } | { boundModule: true };

  /**
   * Where an `import()` is in a text that a load numbered: the text's number, as `load` numbers texts, and the line and
   * column that a stack trace shows for the frame that calls it, as {@link LoadTable.builtin} is asked.
   */
  type ImportSite = { text: number; line: number; column: number };

  /**
   * One load's answers for the modules that Bun runs under its keys: a key is a path, `?` and one of `queries`. The
   * path of a key that a load made may hold `?` itself (see {@link registerLoad}).
   */
  interface LoadTable {
    /**
     * Every query of the load's keys, such as `mtime=<rank>` and `omp-context=<rank>`, none of which holds `?`; Bun
     * copies them at `registerLoad`.
     */
    readonly queries: readonly string[];

    /**
     * The load's own `node:module`: Bun makes one module record of its properties per table, which every
     * `{ boundModule: true }` answer binds, for `module` and `node:module` alike, with no file load and no user hook.
     */
    readonly boundModule: Record<string, unknown>;

    /**
     * Where a request of the load goes: an import in the own text of a module under one of `queries` (`mode`
     * `"import"`), or a {@link requireWithOwner} request whose owner's query is one of them (`mode` `"require"`); given
     * the path that the user's `file` `onResolve` hooks returned (`user`; null when none matched). `specifier` is what
     * the importing text wrote, also where Bun renames a builtin's specifier; for an `import()` of a computed
     * specifier, it is the string the call passed. `referrer` is the importing module's plain path, or the base of the
     * `require` as a string: the requiring module's `filename`, which user code can set to any value, such as a
     * relative path, a `file:` URL or a non-string, which Bun gives in its string form. Bun's own resolution cuts a
     * `file://` prefix from a base, with no decoding, and takes the base's directory from its text alone, with no
     * symlink followed: the part before its last separator that is not at the end, where a separator is `/` on POSIX
     * and `/` or `\` on Windows. A drive such as `C:` stays in front of that part, so on Windows `C:\x.cjs` resolves
     * from `C:\`. Where that part is empty, as for `/x.cjs` (or `\x.cjs` on Windows), or is not an absolute path, Bun
     * resolves from the working directory that `path.resolve` uses. A base of `bun:main` or a `macro:` path resolves
     * from that directory too. In a compiled binary, a base under `/$bunfs/` is first looked up among the executable's
     * own files and otherwise resolves from that directory. `type` is the import's `type` attribute (null for a
     * `require`). `site` is the {@link ImportSite} of an `import()`; null for a static import and a `require`. An
     * `import()` whose calling frame runs other code under the key than a text that this load numbered, such as eval
     * or `new Function` code or a text that another load or realm numbered, is not asked about: it resolves from the
     * importing module's plain path, as Bun's own import does. Null is Bun's own resolution, in `mode`.
     *
     * So a literal `import()` of a builtin that Bun renames, such as `"fs"`, is asked about the renamed form, such as
     * `"node:fs"`, where its call runs a text older than the last one that this table numbered, and where a string or a
     * comment before its `import` keyword itself holds text such as `import (//`, which can make Bun place the call at
     * that text instead of at its own keyword.
     *
     * A specifier that the importing text requests with two or more `type`s, one of them maybe none, is asked about
     * once, with a null `type`, since Bun is not told which request it resolves. Every request of it then gets one
     * module. An answer's key whose plain path is an absolute path serves when the file that Bun's own resolution of
     * that path finds (the path itself where the key holds no load's query or that resolution finds no file), with
     * symlinks resolved, is the file of Bun's own resolution of `specifier`, or when that resolution fails. Bun's own
     * resolution serves otherwise, also for a `{ boundModule: true }` answer, a key of another namespace, an answer
     * that Bun refuses and a throw of `resolve`.
     *
     * It is not asked about a request whose user `onResolve` hook answered another namespace or the name of a
     * `build.module()` or `mock.module()` module: that answer decides, as in Bun's own resolution.
     *
     * An answer whose key, or else whose key's plain path, is the name of a `build.module()` or `mock.module()` module
     * when `resolve` answers resolves the request to that name, as Bun's own import of the name does, and that module
     * serves it. Bun makes no key of that answer, and `keyOf` is not asked to claim it. A key that a load already made
     * keeps its own name where only its plain path is such a name.
     *
     * Before loading any other answered absolute file key, Bun rejects the request when both the key's plain path and
     * the written specifier fail native resolution. The key's query must belong to this resolving table, captured
     * before hooks run, or to another live load. Bun uses the request's import or require mode. Only the written
     * specifier uses the captured `onResolve` answer and the require's `options.paths`. The error is that written
     * request's native resolution error, with the importing key or the require's effective parent as its referrer.
     * An import that such a key serves, whose file Bun's own resolution of the key's plain path finds at another path
     * that holds no `?`, loads under that path with the key's query, the name that {@link requireWithOwner} gives it.
     *
     * When a require that passes `options.paths`, an empty array included, gets an answered file key, Bun resolves its
     * written specifier natively under those paths, once, with the captured `onResolve` answer, before it admits the
     * key. A failure throws that native error. A file that is the answered key's own loads the key. Any other file
     * loads the key that `keyOf` gives it, or, where `keyOf` gives none, Bun's own `require` of that file. A require
     * without `options.paths` keeps the rule above.
     *
     * For a rejected request, none of these later capabilities runs:
     * 1. `load` serving text, data or an object without a file. Use a plugin namespace provider, or publish the file
     *    inside `resolve` before answering. A namespace provider does not retain file metadata, typed-file assets,
     *    per-load identity, CommonJS cache semantics or `loadKey` calls.
     * 2. A `commonjs` answer without a file. Publish the file before resolution.
     * 3. An `onLoad` hook serving, throwing or remaining pending. Return a native-accepted target from `onResolve`.
     * 4. `loadKey` returning a value or throwing its own error. Use a virtual module or publish the file first.
     * 5. A `Module._extensions` handler running. Publish the file first; a separate `requireStep` handler call stays.
     * 6. A callback creating the file or registering a provider after resolution. Publish inside `resolve`.
     * 7. An unresolved alias reaching a live generated record. Use virtual or file-backed resolution; a live record
     *    alone does not admit the alias.
     * 8. Errors or side effects of `load` or `loadKey` replacing the resolution error. Throw from `onResolve` or
     *    `resolve` instead.
     *
     * The rule does not change no-resolve `requireStep` or `requireUnderKey`, bound-module or namespace keys, virtual
     * keys, a key whose plain path resolves, a request whose written specifier resolves, or the read error of a file
     * that vanishes after its request resolved. Native refusal of an unsupported type still precedes resolution.
     */
    resolve(
      specifier: string,
      referrer: string,
      type: string | null,
      user: string | null,
      mode: "require" | "import",
      site: ImportSite | null,
    ): Resolved | null;

    /**
     * What Bun loads for `key`, given the settled decision of the user's `file` hooks for the request's resolved file,
     * unchanged (`user`; null when none matched): Bun runs those hooks once, in registration order, and the first
     * match decides. Bun serves the answer as it serves a hook's answer for the request's target, except that its own
     * answer of a data loader gives every `require` the parsed value as its `module.exports` and an import the data
     * module, as a file holding that text would. Null is no answer: Bun does what it does with no table, so a hook's
     * decision stands, served as Bun serves it, and with none Bun reads the request's resolved file, following the
     * native symlink flag. For a `require`, a function that user code assigned to `Module._extensions` runs in its place,
     * given the resolved file path and the `require`'s module bound to the load, so that a saved builtin handler or
     * `_compile` that it calls compiles under the key; a file of an extension Bun has no loader for compiles as
     * TypeScript, a CommonJS body runs in the `require`'s module inside an overriding `Module.wrapper`, and a data
     * file's value is the `require`'s `module.exports`; {@link registerLoad} says what a later import of the key gets.
     * A failed native read or transpile propagates its original error. The missing-file rule in `resolve` rejects
     * qualifying requests before any load callback runs.
     * Bun asks synchronously: an answer that is a promise is refused with a TypeError, and nothing is loaded. Table
     * text without a loader uses the resolved file's default where the native counterpart reads a file, with the
     * request's query and type precedence. A user's hook answer keeps native hook-answer defaults and errors.
     * Text that `load` answers while no hook decided gets the module type of the request's resolved file,
     * so a CommonJS text is a CommonJS module whose body runs, for a `require` in the `require`'s module inside an
     * overriding `Module.wrapper`, as Bun's own `require` runs a file's body; with a decision, Bun serves the text as
     * it serves a hook's text: one ES record of what Bun printed, whose CommonJS body does not run. Bun reads a hook's
     * answer once: `user` is that answer object, and when `load` answers that same object Bun serves it from that
     * read. `text` is the number Bun gives the text this call settles, counted from 1 per key. Bun asks only for a
     * request with no `type` attribute: a typed request of a key gets what Bun's own import of its resolved file with
     * that `type` gives, the hooks' decision first. A `require` given a `type` is a typed request of its key too: it
     * gets what Bun's own `require` gives for that asset, one asset per key and type. For a key whose CommonJS body the
     * loader has run itself, `load` may answer the commonjs shape of {@link TableAnswer}. Where that body threw, `load`
     * answers {@link bodyThrew} of the thrown value. Any other exception from `load` fails the request's fetch, and Bun
     * does not keep it: the key's next request asks `load` again.
     *
     * `record` is the module of the `require` that this call serves, whatever `require.cache` holds under `key` then:
     * the module that Bun's own `require` made and placed for the request, also where that `require` binds the key's
     * import entry by a fetch of its own that reads the file. It is null for an import, and for the fetch by which a
     * `require` that a user hook already decided binds the import entry, which does not read. A getter that Bun's
     * `require` reads after it placed its module, such as `type` of its second argument, can remove or replace the
     * cache entry under `key`. Where no user hook decides and the key has no import entry, or one that is still being
     * fetched, that `require` then reads the file into its own module, which `record` is, as Bun's own does; where the
     * import entry is past fetching, the `require` binds it as Bun's own does, and `load` is not asked.
     *
     * Bun does not ask about a key that is the name of a `build.module()` or `mock.module()` module, also one that a
     * load already made: that module serves the key for every request without calling `keyOf` or `load`, also where
     * the name ends in one of `queries`, as in Bun's own load, and the module's own imports and `require` resolve as
     * Bun's own do. A `resolve` answer that is such a name when `resolve` answers makes no key, and that module serves
     * it without calling `keyOf` (see `resolve`). A record of the key that Bun's module loader holds when the name is
     * registered still answers an import, as in Bun's own load: an import, then `mock.module()`, then an import gets
     * the first namespace. Once a request of the key finds the name registered, the key is Bun's own for the realm,
     * also once this table is dropped or the module is removed: no table is asked about it again. Nor does Bun ask
     * again about a key that a load made while it keeps the record that a request of the key made (see
     * {@link registerLoad}).
     */
    load(key: string, user: Contents | null, text: number, record: NodeJS.Module | null): TableAnswer | null;

    /**
     * The `require` of the module that runs under `key`: an ES module's lexical `require` and `import.meta.require`,
     * asked once per module record whose text uses either, and a keyed CommonJS body's `require` and `module.require`,
     * asked at each evaluation. For a CommonJS body Bun passes the body's module as `module`. An answer that calls
     * {@link requireWithOwner} with {@link nativeRequireOf}`(module)` resolves as Bun's own `require` of that module:
     * from the module's `filename` at each call, whatever value user code assigns, and through the load. Bun asks
     * synchronously, before the body runs, and throws a TypeError for an answer that is not a function.
     */
    require(key: string, module?: NodeJS.Module): NodeJS.Require;

    /**
     * Bun compiled `source` under `key`, numbered `text` as `load` numbers texts, and the key's entry takes it; Bun
     * reports it before that module runs. A text that no entry takes, because it does not compile or because the entry
     * it goes to is still loading or already holds a record, is not reported and changes no written-specifier answer of
     * the key; one that `load` answered keeps the number that `load` was asked with, and any other takes none. An
     * `import` or a `require` reports the text Bun's own read of the resolved file gives after a null `load` answer, under
     * that load's number, and the JavaScript-family text that a request with a `type` attribute, which `load` is not
     * asked about, runs under the next number: the code that a user `file` hook decided for it, or else the text Bun's
     * own read of the resolved file gives with the loader of Bun's own import or `require` with that `type`; each with
     * `by` naming the request. A user hook's decision that `load` returns unchanged, as that same object, or
     * leaves standing with a null answer is reported when its text is JavaScript-family, from Bun's one read of the
     * answer, under `load`'s number, with `by` naming Bun's path that compiles it: `"require"` where Bun's own
     * `require` of the key compiles it for its CommonJS module, which it does when the module loader holds nothing for
     * the key, and `"import"` everywhere else, also where the module loader fetches an ES module that a `require`
     * loads, or one of that module's imports. A `require` reports a JavaScript-family text from `requireUnderKey` or a
     * saved builtin extension handler that an entry takes, with its loader and next text number. Bun's own `_compile`
     * reports its untranspiled content with `"compile"` and no loader.
     */
    compiled(
      key: string,
      text: number,
      source: string,
      ...reach: [by: "compile"] | [by: "import" | "require", loader: Loader]
    ): void;

    /**
     * The key of a plain path in this load's graph, or null outside it. A saved builtin extension handler asks when
     * its filename argument differs from the bound record's own path. An owned require asks about the file that its
     * caller's `options.paths` resolve to when that file is not its answered key's own (see `resolve`); a key it gives
     * must end in one of `queries` and have that file as its plain path. A pre-registered `build.module()` or
     * `mock.module()` name is never offered to `keyOf`.
     */
    keyOf(path: string): string | null;

    /**
     * Whether this load owns the `process.getBuiltinModule` call at `line`:`column` of text number `text` of `key`.
     * Bun asks, synchronously, about a call of `module` or `node:module` whose calling frame, the first one below the
     * call that is not builtin code, runs that text; `line` and `column` are the ones a stack trace shows for that
     * frame. While user code has replaced `process.getBuiltinModule`, only the replacement's own frame is asked about.
     * For a true answer the call gives the default export of the record made from `boundModule`; otherwise, and for
     * every other call, Bun's own result.
     */
    builtin(key: string, text: number, line: number, column: number): boolean;
  }

  /**
   * Bun answers through `table` for each module whose key's query is one of `table.queries`. It throws for empty
   * `queries`, for a query that holds `?`, or for a query that a live table of the same realm holds. The returned
   * function drops the table and all its queries, and does nothing when called again. A hook's answer that is still
   * pending when the table that would get it is dropped or replaced is served, once it settles, as Bun serves a hook's
   * answer under a key whose query no live table holds.
   *
   * Bun records each key that a load makes and whose text after its final `?` is a query that a load of the realm
   * registered: each such key that a table answers, unless the key or its plain path is the name of a `build.module()`
   * or `mock.module()` module when the table answers (see {@link LoadTable.resolve}), and each such key given to a
   * `bun:loader` function. A recorded key's path ends at its final `?`. Bun splits a string equal to a recorded key
   * there, also after the load is dropped: in loading, in resolution, in `import.meta`, in `require.cache`, in stack
   * traces and in messages. It splits every other string at its first `?`, as its own loading does: a key whose final
   * query no load of the realm registered, and every specifier that a source writes and that equals no recorded key.
   * Bun's own `require` of a recorded key whose path is a link to a file whose real path holds `?` is the exception:
   * it resolves to that real path with the key's query, a string that equals no recorded key, so Bun reads the real
   * path as its own loading does, cut at its first `?`, and the `require` fails as Bun's own read of that path fails.
   *
   * A module that Bun makes under a key that a load made or recorded (a CommonJS or data module, an ES module's
   * `require.cache` entry, or a hook's object answer) gives the key's path without its query as `module.filename`, and
   * keeps the key as `module.id`. For a CommonJS module, that is the same path as its body's `__filename` when the key
   * was recorded before the body ran; a body that ran before a later request recorded its key keeps the key as its
   * `__filename`, while `module.filename` gives the path from then on. Bun's require cache holds the module under the
   * key, so `require.cache[module.id] === module`, and deleting that entry makes the next `require` of the key build
   * the module again.
   *
   * A recorded key is a load's for the realm, also once its table is dropped. A `build.module()` or `mock.module()`
   * module registered under it, also after Bun recorded the key, is asked about it as in Bun's own load: after the
   * record that Bun's module loader holds, for an import, or that Bun's require cache holds, for a `require`, and
   * before any other record or table of the load (see {@link LoadTable.load}). Otherwise, while Bun's module loader
   * keeps the key's record, or Bun's require cache holds the load's current own CommonJS record for the key, every
   * later request without a `type` attribute gets that record, and no table is asked about it: neither the table that
   * made it, nor a later table of the same query. The current own CommonJS record is the latest record Bun published
   * for the key, the fresh target of its no-decision require, or a `require` target that the table's own answer or a
   * user hook's answer filled, where a load had made the key by the time that answer filled it. It excludes a module
   * merely adopted from the cache, one that user code made or moved there, a record that `makeModuleRecord` returned,
   * and a record that a user hook's answer filled while no load had made the key. A second genuine run replaces the
   * current own record. Replacing that earlier record afterward does not restore current own identity.
   * The made-key selection rule is stated above in {@link TableAnswer}. A user's `file` `onLoad`
   * hooks still run where Bun's own load would run them, about the native resolved file while a live load holds its
   * query and about the key itself with none. The native symlink flag applies. Their answer goes through Bun's own
   * handling for that request. Any error fails the request as it fails Bun's own: a throw, a rejected answer,
   * an answer that Bun refuses, code that does not compile, a throwing `__esModule` or `default` getter of an object
   * that a `require` meets, or for a `require` any promise. Otherwise the answer's value is not used, and it gets no
   * text number, `compiled` report or table call. An ES record whose module body threw is the exception for a
   * `require`, which goes on as Bun's own `require` does: a hook's object answer is the `require`'s exports, in a
   * module of its own that Bun's require cache then holds, and any other answer, or no matching hook, throws the body's
   * error again. A record that is not marked loaded and holds no text, such as one
   * that a `require` of the key has not filled yet, one that a replaced `Module._extensions` handler finished without
   * running the file, or one that user code marked not loaded, fails an import that a hook decided with Bun's error;
   * Bun's require cache keeps the record only when Bun's own `require` placed it, so a record user code made leaves the
   * cache on failure, as in Bun's own import. A request with a `type` attribute gets its asset, as `table.load` says.
   * Once a record is deleted, the next request loads the key again through its query's table or Bun's own load. Where
   * no hook decides the import, Bun reads the file for itself where the cache holds a record that is not the load's
   * current own CommonJS record, or holds that record and one of these conditions holds: Bun's own read produced it, it
   * is a require-placed record with neither a body nor source, or it is not marked loaded and holds no text. The import
   * asks no table. A CommonJS result gets that record, which fails the import and leaves the cache if it is not marked
   * loaded and holds no text. Any other result is the import's own module. The load's own record that meets none of
   * these conditions binds the import.
   * An owned `require`'s {@link OwnedLoad.requireUnderKey} of a data file, a file whose loader gives a value (JSON, TOML
   * and the like) and not code, with no decision, is Bun's own read of that file, as the owner's own `require` of it
   * is: an import after it parses the file again and gets a second value, and a `require` after an import gets the
   * import's module namespace, whose `default` is the import's value, as in Bun without a load. The module-level
   * {@link requireUnderKey} of such a file, which has no parent, is not Bun's own read: its record answers a later
   * import. Code that `requireUnderKey` serves is never Bun's own read: an ES file is the key's one ES record, and a
   * CommonJS body that the step's `evaluate` runs is the record that every later request of the key gets, so the body
   * runs once.
   * A record that user code made and put in
   * `require.cache` before an import of an unmade key follows the same native order: a matching user `onLoad` hook
   * wins without asking the table and leaves the placed module unchanged, and with no matching hook the placed module
   * binds or fails without asking the table where Bun's own read of the file gives CommonJS, while any other file goes
   * on to the table as if nothing were placed and leaves the placed module unchanged; a plain object in
   * `require.cache` is ignored by `import`. An answer that made the load's current own record, a load's or a user
   * hook's, and a later writer of it, such as `module._compile()`, leave the import that record; a record that a user
   * hook's answer filled while no load had made the key follows Bun's own read of the file, as above. After
   * `mock.module()` of the key, the import gets the mock's module, as above.
   */
  export function registerLoad(table: LoadTable): () => void;

  /**
   * The answer of `LoadTable.load` for a key whose CommonJS body the loader ran in that call and which threw `value`.
   * For an import's fetch, the key's record fails with `value` as Bun's own CommonJS body's throw fails it: Bun keeps
   * the failure for the key, and the key's later imports and `require`s throw `value` without asking `load`, until
   * `delete require.cache[key]` removes the key's entry. For a `require`'s fetch, the `require` throws `value` and Bun
   * keeps nothing; where that `require` binds the entry of an import still fetching, the import goes on with its own
   * fetch. Only `load` may give it; elsewhere it is refused with a TypeError.
   */
  export function bodyThrew(value: unknown): BodyThrew;

  /**
   * call-site, read-only step: for text number
   * `text` of `key`, the text Bun runs (its transpile output, which its source provider holds, or the content itself
   * for `_compile` and for a text that opens with `// @bun`) and `position`, which maps a line and column of that text
   * to the line and column a stack trace shows; null for a text no load numbered. It reads only what Bun holds for
   * that text and changes nothing Bun runs.
   */
  export function runText(
    key: string,
    text: number,
  ): { text: string; position(line: number, column: number): { line: number; column: number } } | null;

  /**
   * The host copy of a host-served package: the key of the record that every importer of the package binds, in the
   * form of {@link Resolved}'s `{ key }`.
   */
  type HostCopy = { key: string };

  /**
   * A realm's one table for plain paths.
   */
  interface PlainTable {
    /**
     * Exactly the plain paths Bun asks about; Bun copies them at `setPlainTable`.
     */
    readonly paths: ReadonlySet<string>;

    /**
     * What Bun loads for one of `paths`, by `import` or `require`, given the settled decision of the user's `file`
     * hooks for it, unchanged (`user`; null when none matched): Bun runs those hooks first, in registration order, and
     * the first match decides. Bun serves the answer as it serves a hook's decision, except that for a `require` of a
     * path whose ES module the module loader already fetched, its own text answer is neither parsed nor compiled and
     * Bun's own `require` binds that module, and otherwise its own answer of a data loader gives a `require` the parsed
     * value as its `module.exports` and an import the data module, as the file would; null loads the file as Bun's own
     * load does. Bun asks
     * synchronously: an answer that is a promise is refused with a TypeError, and nothing is loaded. Bun does not ask
     * about a path that is the name of a `build.module()` or `mock.module()` module, which that module serves, as in
     * Bun's own load. A table that defines {@link PlainTable.record} is never asked.
     */
    load(path: string, user: Contents | null): Contents | null;

    /**
     * Where an import goes whose effective referrer is one of `paths`: a static import or an `import()` in the own
     * text of that path's record (`mode` `"import"`), the record's `require`, or a `createRequire` function based on
     * that path (`mode` `"require"`); given the path that the user's `file` `onResolve` hooks returned (`user`; null
     * when none matched). A hook that answers another namespace, or the name of a `build.module()` or `mock.module()`
     * module, decides alone, apart from {@link PlainTable.record} for such a name that is one of `paths`. `type` is the
     * import's `type` attribute. Null is Bun's own resolution from `referrer`, in
     * `mode`. Code that `eval` or `new Function` made, `import.meta.resolve`, `require.resolve`, a `require` given
     * `paths`, which resolves from those paths, and the second resolution of an owned request's own key that had no
     * file when its written specifier admitted it ({@link requireWithOwner}) are not asked.
     */
    resolve(
      specifier: string,
      referrer: string,
      type: string | null,
      user: string | null,
      mode: "require" | "import",
    ): HostCopy | null;

    /**
     * Which record an unowned `import` or `require` of one of `paths` binds (`mode`), asked only of a table that
     * defines `record`, which Bun reads at `setPlainTable`: when Bun's own resolution, after the user's `file`
     * `onResolve` hooks, gives `path`, and before any user `onLoad` hook runs for it. `type` is the import's `type`
     * attribute: null for none, for a `require`, and for a static import whose importer requests the same specifier
     * with two types, as Bun cannot tell those requests apart. `{ key }` must name a key of a registered load: Bun
     * binds that key's record, for `import` and `require` alike, and makes it through that load's table, as a keyed
     * import does, when it does not exist yet. The user's `file` `onLoad` hooks run for `path` once when Bun makes the
     * record, and once for a `require` of a record that exists or that an import is fetching, as Bun's own `require`
     * runs them before its registry check; a `require` gives what Bun's `require` of that record gives. When a
     * `require` makes the record and the load gives a CommonJS text with no decision of the user's `onLoad` hooks,
     * the record is that CommonJS module. While it lives, an import gets that record where a user hook decides it,
     * the answer handled for its errors alone, and where the text was the load's; where the text was Bun's own read of
     * the file, after the load's null answer, an import that no hook decides reads the file for itself (see
     * {@link registerLoad}). With a decision, the text goes to the module loader as an ES module, as Bun's own
     * `require` serves a hook's text, so a CommonJS body does not run and an import makes no further hook call. Any
     * other answer, or a key whose query no live load holds, throws a TypeError, and nothing is loaded. Null is Bun's
     * own load of `path`. A `path` that is also the name of a `build.module()` or `mock.module()` module is asked
     * about too, whether the request names it or a user `onResolve` hook answers it: the table's routing of its
     * `paths` comes first, and null leaves the request to that module, as in Bun's own resolution. An owned request,
     * an import in the own text of a module under a registered key or a
     * {@link requireWithOwner} request, is not asked: when its owner's table leaves it to Bun, it too gets Bun's own load
     * of `path`.
     */
    record?(path: string, mode: "require" | "import", type: string | null): { key: string } | null;
  }

  /**
   * Installs `table` as the realm's plain table in place of the one before. The returned function drops it, and does
   * nothing once another table replaced it or once it was called. A hook's answer that is still pending when the plain
   * table is replaced or dropped goes, once it settles, to the plain table installed then; when none holds the path, Bun
   * serves it as with no table.
   */
  export function setPlainTable(table: PlainTable): () => void;

  /**
   * The loaders Bun's `require` can compile a file with.
   */
  type BunLoaderName =
    | Loader
    | "json"
    | "jsonc"
    | "toml"
    | "yaml"
    | "json5"
    | "md"
    | "xml"
    | "text"
    | "file"
    | "napi"
    | "wasm"
    | "css"
    | "html"
    | "base64"
    | "dataurl"
    | "bunsh"
    | "sqlite"
    | "sqlite_embedded";

  /**
   * What Bun's own `require` of the plain path `path` does next, from Bun's own state: the settled decision of the
   * user's `file` `onLoad` hooks, which run here, once (a pending answer throws Bun's own error, as does an answer Bun
   * refuses, and, as with Bun's own `require`, its value is then validated and its contents compiled, but not run, so
   * that a refused value, contents that do not compile or its rejection is a rejection that nothing handles); else the
   * function that user code assigned to `Module._extensions`, which Bun's `require` would call; else the loader Bun's
   * `require` would compile the file with, from its extension registry, its loader map (bunfig `[loader]`, `--loader`)
   * and the path's default. `path` is all path in this call: a `?` in it is part of the path. Nothing is recorded for
   * it, so Bun splits the same string elsewhere as it splits any other (see {@link registerLoad}).
   * A nonempty string `type` goes to Bun's native selector; only strings count. `referrer` names the importer when
   * a pending hook answer is refused and later compiled. Omission keeps the empty referrer.
   */
  export function requireStep(
    path: string,
    type?: string,
    referrer?: string,
  ):
    | { decision: Contents }
    | { handler: (module: NodeJS.Module, filename: string) => unknown }
    | { loader: BunLoaderName };

  /**
   * Bun's own `require` of the key's plain path, served under `key` from the step that `requireStep` gave, running no
   * hook. A `decision` that `requireStep` gave is served from `requireStep`'s read of it. An ES module is the key's ES
   * record, and the result is its `module.exports ?? namespace`, with `__esModule` set, as Bun's `require` gives it; it
   * puts that module in Bun's require map under `key` when the module's evaluation starts, as Bun's own `require` does,
   * so a `require` of the key during that evaluation gets the module as it stands and a later one gets it from there,
   * running no hook; deleting `require.cache[key]` ends the record; a request that throws leaves nothing there.
   *
   * While no live load holds the key's query, `requireUnderKey` is Bun's own `require` of `key`, with no parent, and
   * reads no step: Bun resolves `key`, running the `onResolve` hooks, then its `require` answers from its require map
   * or loads the file, so a missing file throws Bun's own resolution error.
   *
   * While a live load holds the key's query, the step's shape is checked first: a step with both `decision` and
   * `loader`, or neither, throws a TypeError. Then, while Bun's require map holds a truthy entry for `key`, any
   * `requireUnderKey` of the key, a nested one too, gives that entry's `exports`, as Bun's own `require` does: it reads
   * no decision and runs no hook, a module whose body has not run yet runs it first, as Bun's `require` runs it, and
   * the entry need not be a module object; a falsy entry counts as none, as for Bun's `require`. Otherwise an ES record
   * of the key that
   * already exists serves the require, but a decision first goes to Bun's own handling of a hook's answer, as with
   * Bun's `require`: a refusal, a compile error
   * or a throwing getter is thrown, and for a key that no load made an object answer's `__esModule` default is the
   * result, in a module of the `require`'s own, which an import of the key already loading does not get unless another
   * import of the key bound it first, as imports of one key share one module, as with Bun's `require`; for a key that a
   * load made, whose record an import still loading also serves, the decision is handled for its errors alone (see
   * {@link registerLoad}). A decision's text is one ES record of what Bun printed, whatever its kind, as Bun's
   * `require` serves a hook's text, so a CommonJS body in it never runs. A file's own CommonJS body is refused before
   * it runs. Any other loader's result is what Bun's `require` gives. Each JavaScript-family text that it compiles
   * into the key's module goes to `table.compiled` with `by` `"require"`, before that module runs; a text that does
   * not compile, a file's own CommonJS body, and a text that goes to an entry of the key still being loaded go
   * nowhere.
   * With a live load, this operation does not resolve a written specifier. A failed file read keeps Bun's original read
   * error.
   */
  export function requireUnderKey(
    key: string,
    step: { decision: Contents; loader?: never } | { loader: BunLoaderName; decision?: never },
  ): unknown;

  /**
   * Bun's own compile of one CommonJS file, under `key`, with Bun's retained transpiler settings and the text's own
   * pragmas. No hook, extension handler or `_compile` replacement runs, no module record or cache entry is made, and
   * the module body does not run; a custom wrapper's outer program runs, as Bun's loading runs it to obtain `fn`.
   * A null loader is the loader map's pick for the key's plain path, never the extension registry. `reach` wraps the
   * text as Bun's `require` or `import` does, with `wrapper` in place of an overridden `Module.wrapper`; null or Bun's
   * own pair keeps Bun's wrapper. A parse or transform failure throws Bun's own error. Its aggregate error message
   * names the native file path; each parse message's `position.file` keeps `key`. The text compiles as CommonJS
   * whatever module type Bun's resolver gives the key's plain path: its `.mjs` or `.mts` extension, or the
   * `package.json` Bun read for it. Text that Bun gives an ES module both under that CommonJS type and with no type,
   * where its contents alone decide, throws a TypeError: text with an `export` statement or a top-level `await`, an
   * `import` statement with no use of `module` or `exports`, `import.meta` with no use of `module`, `exports`,
   * `require`, `__filename` or `__dirname` and no `"use strict"`, and text that parses empty. `text` is the key's
   * next text number, kept with the compiled source, or null for a key whose query no live table holds.
   */
  export function compileCommonJS(request: {
    key: string;
    source: string;
    loader: Loader | null;
    reach: "require" | "import";
    wrapper: readonly [start: string, end: string] | null;
  }): { fn: (...args: unknown[]) => unknown; argumentCount: 5 | 6; text: number | null };

  /**
   * Bun's own module record for the key's plain path, with Bun's own `id`, `filename` and `parent`, bound to the live
   * load that holds the key's query; it throws for a key that no live load holds. Bun's own `_compile` and
   * `Module._extensions` handlers called on the record run under the key: `table.compiled` first, then
   * `table.require(key, module)` as the body's `require`, with this record as `module`. Once the load is dropped, the
   * record is Bun's own. Because this record is neither placed by `require` nor holds source, CommonJS-answer adoption
   * keeps its `loaded`.
   */
  export function makeModuleRecord(key: string, parent: NodeJS.Module | null): NodeJS.Module;

  /**
   * Bun's own `require` of a CommonJS module object, as Bun gives it to a body that no table serves: it resolves from
   * the module's `filename` at each call, whatever value user code assigns, and so do its `resolve` and
   * `resolve.paths`. It is not put on the module. {@link requireWithOwner} takes it as the module's own `require`, with
   * the module as the parent. Throws a TypeError for a value that is not a CommonJS module object.
   */
  export function nativeRequireOf(module: NodeJS.Module): NodeJS.Require;

  /**
   * A CommonJS module object as Bun makes one for a key of a live load: `module.id` is the key, and `module.filename`
   * shows the key's path, without its query, until user code assigns it. It is not loaded, not in `require.cache` and
   * bound to no load. `module.parent` is `parent`, or undefined when it is omitted. A `parent` that is a CommonJS
   * module gives it that module's `Bun.ModuleGraph`; with no such `parent` it has none, also when it is made inside
   * `graph.run()`. Throws a TypeError for a key that is not a string or that no live load holds.
   */
  export function makeModuleOfKey(key: string, parent?: NodeJS.Module): NodeJS.Module;

  /**
   * The strings user code assigned to `Module.wrapper`, which Bun's CommonJS loading compiles around each module, or
   * null while no assignment has overridden Bun's own pair.
   */
  export function moduleWrapper(): readonly [start: string, end: string] | null;
}
