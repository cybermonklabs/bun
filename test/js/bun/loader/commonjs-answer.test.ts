// commonjs-answer: a table's `load` answers `{ loader: "commonjs", exports, namespace }` for a key whose CommonJS body
// the loader on top of Bun has already run. The key's record is then a CommonJS record whose `module.exports` is
// `exports`, which Bun does not evaluate, and an import of it gets the namespace of `namespace`'s own enumerable
// names, as an object answer does. Each case runs a native twin on official Bun 1.4.5 and the capability child, each in
// its own process, and compares what they print: the twin requires and imports the CommonJS file r.cjs in the cap's
// order, and where the namespace is one the loader hands Bun, its namespace is that of n.js, whose user onLoad hook
// answers the same names as an object module. A commonjs answer with no namespace object, which no native request can
// give, runs the capability child alone. A case whose twin needs a table compares two paths of this build and says so.
import { describe, expect, test } from "bun:test";
import { bunEnv, bunExe, tempDir } from "harness";
import { officialTwinExe } from "./hook-answer-matrix";
import { symlinkSync } from "node:fs";
import { join } from "node:path";

const Q = "omp-context=1";

// Shared by both children: prints one JSON line with the temporary directory replaced by "<dir>".
const observe = String.raw`
const dir = import.meta.dir;
export function rel(value) {
  return JSON.parse(JSON.stringify(value ?? null, (_, v) => (typeof v === "string" ? v.replaceAll(dir, "<dir>") : v)));
}
export function report(record) {
  console.log(JSON.stringify(rel(record)));
}
export function describe(value) {
  if (value === undefined) return { type: "undefined" };
  if (typeof value === "function") return { type: "function", name: value.name };
  if (value === null || typeof value !== "object") return { type: typeof value, value };
  return { type: "object", json: JSON.stringify(value) };
}
// Each export of a namespace: its name, its value, and whether it is the value that the require gave.
export function namespaceOf(ns, required) {
  return Object.keys(ns).map(name => [name, describe(ns[name]), ns[name] === required]);
}
export function cacheEntryOf(cache, id, required) {
  const entry = cache[id];
  if (!entry) return null;
  return {
    id: entry.id,
    filename: entry.filename,
    loaded: entry.loaded,
    exportsAreRequired: entry.exports === required,
    children: entry.children.length,
  };
}
export async function failure(fn) {
  try {
    await fn();
    return null;
  } catch (error) {
    return { name: error?.name ?? null, message: error?.message ?? String(error) };
  }
}
`;

// The cap's load table: its load answers each key with what answer(key, text) gives, its resolve each import with what
// resolve(specifier) gives (null by default), and each call of each of its functions is noted, so a case's `calls`
// shows every table call that the request made.
const capTable = String.raw`
import { registerLoad } from "bun:loader";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
export const calls = [];
// The loader on top of Bun runs the file's CommonJS body itself, once per answer.
export function evaluate(path) {
  const module = { exports: {} };
  new Function("module", "exports", readFileSync(path, "utf8"))(module, module.exports);
  return module.exports;
}
export function register(answer, resolve = () => null) {
  registerLoad({
    queries: ["omp-context=1"],
    boundModule: { default: {} },
    resolve(specifier) {
      calls.push({ fn: "resolve", specifier });
      return resolve(specifier);
    },
    load(key, user, text) {
      calls.push({ fn: "load", key, text });
      return answer(key, text);
    },
    require(key) {
      calls.push({ fn: "require", key });
      return createRequire(key.split("?")[0]);
    },
    compiled(key, text) {
      calls.push({ fn: "compiled", key, text });
    },
    keyOf(path) {
      calls.push({ fn: "keyOf", path });
      return null;
    },
    builtin(key, text) {
      calls.push({ fn: "builtin", key, text });
      return false;
    },
  });
}
`;

type Rec = { readonly [key: string]: unknown };
type Run = { record: Rec; stderr: string; exitCode: number | null };

async function run(cwd: string, file: string, exe: string, flags: readonly string[] = []): Promise<Run> {
  await using proc = Bun.spawn({ cmd: [exe, ...flags, file], cwd, env: bunEnv, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  const records = stdout
    .split("\n")
    .filter(line => line.startsWith("{"))
    .map((line): Rec => JSON.parse(line));
  if (records.length === 0) throw new Error(`${file} wrote no record (exit code ${exitCode}):\n${stderr}`);
  return { record: records[records.length - 1], stderr, exitCode };
}

/**
 * Runs twin.mjs and cap.mjs at once, each in its own copy of the files; each getter throws what its child threw. The
 * twin runs on official Bun 1.4.5 (officialTwinExe), or with `twin` "this build" on the build under test. Each copy
 * holds each of `links` as a symlink to its target in that copy, the cap's `capLinks` in their place where given, the
 * cap's copy also `capFiles`, and both children run with `flags`.
 */
async function pair(
  files: Record<string, string>,
  twin: "official" | "this build" = "official",
  {
    links = {},
    flags = [],
    capFiles = {},
    capLinks = links,
  }: {
    links?: Record<string, string>;
    flags?: readonly string[];
    capFiles?: Record<string, string>;
    capLinks?: Record<string, string>;
  } = {},
) {
  using twinDir = tempDir("commonjs-answer", { "observe.mjs": observe, "table.mjs": capTable, ...files });
  using capDir = tempDir("commonjs-answer", { "observe.mjs": observe, "table.mjs": capTable, ...files, ...capFiles });
  for (const [dir, linked] of [
    [String(twinDir), links],
    [String(capDir), capLinks],
  ] as const)
    for (const [link, target] of Object.entries(linked)) symlinkSync(join(dir, target), join(dir, link));
  const twinExe = twin === "official" ? await officialTwinExe() : bunExe();
  const [t, c] = await Promise.allSettled([
    run(String(twinDir), "twin.mjs", twinExe, flags),
    run(String(capDir), "cap.mjs", bunExe(), flags),
  ]);
  const settled = (result: PromiseSettledResult<Run>) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  };
  return { twin: () => settled(t), cap: () => settled(c) };
}

/** The capability child's values with the registered query taken off every key, to compare with the twin's paths. */
function unkeyed<T>(value: T): T {
  return JSON.parse(JSON.stringify(value).replaceAll("?" + Q, ""));
}

const body = (exports: string) =>
  `globalThis.evaluations = (globalThis.evaluations ?? 0) + 1;\nmodule.exports = ${exports};\n`;

const orders = {
  "require first": (request: { require: string; import: string }, between = "") =>
    `const required = ${request.require};\n${between}\nconst ns = ${request.import};`,
  "import first": (request: { require: string; import: string }, between = "") =>
    `const ns = ${request.import};\n${between}\nconst required = ${request.require};`,
};

const values = {
  "an object": `{ a: 1, b: "two" }`,
  "a function": `function f() { return "called"; }`,
  "null": `null`,
  "undefined": `undefined`,
  "a primitive": `42`,
};

// The namespace the loader hands Bun is the one Bun's own import of the file gives: copy.cjs, the same body less its
// count, gives Bun's own names, whose values the cap reads from its own module.exports.
describe.concurrent("commonjs answer of table.load, with the namespace of Bun's own import of the file", () => {
  for (const [valueName, exports] of Object.entries(values)) {
    for (const [order, sequence] of Object.entries(orders)) {
      test(`module.exports ${valueName}, ${order}: a require of the key gives module.exports, an import gives that namespace, one record, and Bun evaluates nothing, as Bun's own require and import of the file give`, async () => {
        const result = await pair({
          "r.cjs": body(exports),
          "copy.cjs": `module.exports = ${exports};\n`,
          "twin.mjs": `
            import { cacheEntryOf, describe, namespaceOf, report } from "./observe.mjs";
            const path = import.meta.dir + "/r.cjs";
            // As the cap does: Bun names the first module that an import puts in an empty require map ".", so both
            // maps hold copy.cjs's module when r.cjs's record is made.
            await import(import.meta.dir + "/copy.cjs");
            ${sequence({ require: "require(path)", import: "await import(path)" })}
            report({
              required: describe(required),
              namespace: namespaceOf(ns, required),
              again: require(path) === required,
              cache: cacheEntryOf(require.cache, path, required),
              evaluations: globalThis.evaluations ?? 0,
            });
          `,
          "cap.mjs": `
            import { cacheEntryOf, describe, namespaceOf, report } from "./observe.mjs";
            import { calls, evaluate, register } from "./table.mjs";
            const path = import.meta.dir + "/r.cjs";
            const key = path + "?${Q}";
            const native = await import(import.meta.dir + "/copy.cjs");
            register(() => {
              const exports = evaluate(path);
              const names = Object.fromEntries(Object.keys(native).map(name => [name, name === "default" ? exports : exports[name]]));
              return { loader: "commonjs", exports, namespace: names };
            });
            ${sequence({ require: "require(key)", import: "await import(key)" })}
            report({
              required: describe(required),
              namespace: namespaceOf(ns, required),
              again: require(key) === required,
              cache: cacheEntryOf(require.cache, key, required),
              evaluations: globalThis.evaluations ?? 0,
              calls,
            });
          `,
        });
        const twin = result.twin();
        expect(twin.record.evaluations).toBe(1);
        expect(twin.record.again).toBe(true);
        expect(twin.exitCode).toBe(0);
        const cap = result.cap();
        const { calls, ...got } = cap.record;
        expect(unkeyed(got)).toEqual(twin.record);
        expect(calls).toEqual([{ fn: "load", key: `<dir>/r.cjs?${Q}`, text: 1 }]);
        expect(cap.exitCode).toBe(0);
      });
    }
  }
});

// The names the loader hands Bun: an import gets each own enumerable property of the names object, read when the
// module record is made, as an object answer's exports give them; the twin imports n.js, whose user onLoad hook answers
// the same names object as an object module.
const names = {
  "__esModule true": { build: `{ __esModule: true, default: { from: "names" }, a: 1 }`, between: "" },
  "a getter": {
    build: `{ default: { from: "names" }, get g() { globalThis.reads = (globalThis.reads ?? 0) + 1; return "got"; } }`,
    between: "",
  },
  "a non-enumerable property": {
    build: `Object.defineProperty({ default: { from: "names" } }, "hidden", { value: 1, enumerable: false })`,
    between: "",
  },
  "a property added later": { build: `{ default: { from: "names" } }`, between: `names.late = "late";` },
};

describe.concurrent("commonjs answer of table.load, with a names object", () => {
  for (const [shape, { build, between }] of Object.entries(names)) {
    for (const [order, sequence] of Object.entries(orders)) {
      test(`a names object with ${shape}, ${order}: an import gets the names that Bun's object answer of that object gives, and a require gets module.exports, one record`, async () => {
        const result = await pair({
          "r.cjs": body(`{ a: 1 }`),
          "n.js": `throw new Error("n.js runs only through its hook");\n`,
          "twin.mjs": `
            import { cacheEntryOf, describe, namespaceOf, report } from "./observe.mjs";
            const path = import.meta.dir + "/r.cjs";
            const names = ${build};
            Bun.plugin({
              name: "names",
              setup(build) {
                build.onLoad({ filter: /\\/n\\.js$/ }, () => ({ loader: "object", exports: names }));
              },
            });
            ${sequence({ require: "require(path)", import: '(await import(path), await import(import.meta.dir + "/n.js"))' }, between)}
            report({
              required: describe(required),
              namespace: namespaceOf(ns, required),
              again: require(path) === required,
              cache: cacheEntryOf(require.cache, path, required),
              evaluations: globalThis.evaluations ?? 0,
              reads: globalThis.reads ?? 0,
            });
          `,
          "cap.mjs": `
            import { cacheEntryOf, describe, namespaceOf, report } from "./observe.mjs";
            import { calls, evaluate, register } from "./table.mjs";
            const path = import.meta.dir + "/r.cjs";
            const key = path + "?${Q}";
            const names = ${build};
            register(() => ({ loader: "commonjs", exports: evaluate(path), namespace: names }));
            ${sequence({ require: "require(key)", import: "await import(key)" }, between)}
            report({
              required: describe(required),
              namespace: namespaceOf(ns, required),
              again: require(key) === required,
              cache: cacheEntryOf(require.cache, key, required),
              evaluations: globalThis.evaluations ?? 0,
              reads: globalThis.reads ?? 0,
              calls,
            });
          `,
        });
        const twin = result.twin();
        expect(twin.record.evaluations).toBe(1);
        expect(twin.exitCode).toBe(0);
        const cap = result.cap();
        const { calls, ...got } = cap.record;
        expect(unkeyed(got)).toEqual(twin.record);
        expect(calls).toEqual([{ fn: "load", key: `<dir>/r.cjs?${Q}`, text: 1 }]);
        expect(cap.exitCode).toBe(0);
      });
    }
  }
});

// Bun's own import of a CommonJS file drops a non-enumerable getter of module.exports from its namespace; a names
// object that holds it as its own enumerable property keeps it, as the object answer does.
test.concurrent(
  "a commonjs answer whose namespace the native derivation would drop a name of: the import keeps that name of the names object",
  async () => {
    const exports = `Object.defineProperty({ a: 1 }, "g", { get: () => "got", enumerable: false })`;
    const result = await pair({
      "r.cjs": body(exports),
      "twin.mjs": `
      import { namespaceOf, report } from "./observe.mjs";
      const ns = await import(import.meta.dir + "/r.cjs");
      report({ namespace: namespaceOf(ns, require(import.meta.dir + "/r.cjs")) });
    `,
      "cap.mjs": `
      import { namespaceOf, report } from "./observe.mjs";
      import { evaluate, register } from "./table.mjs";
      const path = import.meta.dir + "/r.cjs";
      register(() => {
        const exports = evaluate(path);
        return { loader: "commonjs", exports, namespace: { default: exports, a: exports.a, g: exports.g } };
      });
      const ns = await import(path + "?${Q}");
      report({ namespace: namespaceOf(ns, require(path + "?${Q}")) });
    `,
    });
    const twin = result.twin();
    expect(twin.record.namespace).toEqual([
      ["a", { type: "number", value: 1 }, false],
      ["default", { type: "object", json: `{"a":1}` }, true],
    ]);
    const cap = result.cap();
    expect(cap.record.namespace).toEqual([
      ["a", { type: "number", value: 1 }, false],
      ["default", { type: "object", json: `{"a":1}` }, true],
      ["g", { type: "string", value: "got" }, false],
    ]);
    expect(cap.exitCode).toBe(0);
  },
);

// The key's one record: where Bun's require map holds a module of the key whose module.exports is the answered value,
// as one that the loader published under the key once it ran the body, or a module that a require in progress placed,
// the answer fills that module, as Bun's own load of a CommonJS file fills the module it placed. A module there with
// another module.exports, one that the loader published before the import included, keeps its exports, and the
// import's record is one of its own outside the require cache, as Bun's own import of the file gives where its body puts
// that module under its filename.
describe.concurrent("a commonjs answer for a key whose module Bun's require map holds", () => {
  const twinAfterRequire = `
    import { cacheEntryOf, describe, namespaceOf, report } from "./observe.mjs";
    const path = import.meta.dir + "/r.cjs";
    const required = require(path);
    const ns = await import(path);
    report({
      required: describe(required),
      namespace: namespaceOf(ns, required),
      cache: cacheEntryOf(require.cache, path, required),
      evaluations: globalThis.evaluations ?? 0,
    });
  `;
  // The loader's own module of the key, as it publishes it under the key: once the body ran (loaded), or before.
  const published = (exports: string, loaded = true) => `
    import Module from "node:module";
    import { cacheEntryOf, describe, namespaceOf, report } from "./observe.mjs";
    import { calls, evaluate, register } from "./table.mjs";
    const path = import.meta.dir + "/r.cjs";
    const key = path + "?${Q}";
    const native = await import(import.meta.dir + "/copy.cjs");
    const answered = evaluate(path);
    const module = new Module(key);
    module.filename = path;
    module.id = path;
    ${loaded ? "module.loaded = true;" : ""}
    module.exports = ${exports};
    require.cache[key] = module;
    register(() => ({
      loader: "commonjs",
      exports: answered,
      namespace: Object.fromEntries(Object.keys(native).map(name => [name, name === "default" ? answered : answered[name]])),
    }));
    const ns = await import(key);
    const required = require(key);
    report({
      required: describe(required),
      namespace: namespaceOf(ns, required),
      cache: cacheEntryOf(require.cache, key, required),
      evaluations: globalThis.evaluations ?? 0,
      calls,
      same: require.cache[key] === module,
      answeredIsRequired: answered === required,
    });
  `;
  const files = { "r.cjs": body(`{ a: 1 }`), "copy.cjs": `module.exports = { a: 1 };\n`, "twin.mjs": twinAfterRequire };
  // The twin's body puts a module of its own under its filename, with the exports and `loaded` of the cap's published
  // module, before it sets module.exports.
  const twinBodyReplaces = (exports: string, loaded: boolean) => `
    import Module from "node:module";
    import { cacheEntryOf, describe, namespaceOf, report } from "./observe.mjs";
    const path = import.meta.dir + "/r.cjs";
    let module;
    globalThis.beforeBody = () => {
      module = new Module(path);
      module.filename = path;
      module.id = path;
      ${loaded ? "module.loaded = true;" : ""}
      module.exports = ${exports};
      require.cache[path] = module;
    };
    const ns = await import(path);
    const required = require(path);
    report({
      required: describe(required),
      namespace: namespaceOf(ns, required),
      cache: cacheEntryOf(require.cache, path, required),
      evaluations: globalThis.evaluations ?? 0,
      same: require.cache[path] === module,
      answeredIsRequired: globalThis.answered === required,
    });
  `;
  const bodyReplaces = (exports: string, loaded: boolean) => ({
    "r.cjs": `globalThis.evaluations = (globalThis.evaluations ?? 0) + 1;\nglobalThis.beforeBody?.();\nmodule.exports = { a: 1 };\nglobalThis.answered = module.exports;\n`,
    "copy.cjs": `module.exports = { a: 1 };\n`,
    "twin.mjs": twinBodyReplaces(exports, loaded),
    "cap.mjs": published(exports, loaded),
  });

  test("a module that the loader published under the key, whose exports is the answered value: an import keeps that module as the key's one record and gets the handed names, and a require gets module.exports, as Bun's own import of the file after its require gives", async () => {
    const result = await pair({ ...files, "cap.mjs": published("answered") });
    const twin = result.twin();
    expect(twin.record.evaluations).toBe(1);
    const cap = result.cap();
    const { calls, same, answeredIsRequired, ...got } = cap.record;
    expect(unkeyed(got)).toEqual(twin.record);
    expect({ calls, same, answeredIsRequired }).toEqual({
      calls: [{ fn: "load", key: `<dir>/r.cjs?${Q}`, text: 1 }],
      same: true,
      answeredIsRequired: true,
    });
  });

  test("a module that the loader published under the key before the import, whose exports is another value: it keeps that module.exports in the require cache, which a later require gets, and the import gets the handed names from a record outside the require cache, as Bun's own import of the file gives where its body puts that module under its filename", async () => {
    const result = await pair(bodyReplaces(`{ from: "before the answer" }`, true));
    const twin = result.twin();
    expect(twin.record).toMatchObject({ same: true, answeredIsRequired: false, evaluations: 1 });
    const { calls, ...got } = result.cap().record;
    expect(unkeyed(got)).toEqual(twin.record);
    expect(calls).toEqual([{ fn: "load", key: `<dir>/r.cjs?${Q}`, text: 1 }]);
  });

  test("a module that the loader published under the key before the import, not loaded, whose exports is another value: it keeps that module.exports and stays not loaded in the require cache, which a later require gets, and the import gets the handed names from a record outside the require cache, as Bun's own import of the file gives where its body puts that module under its filename", async () => {
    const result = await pair(bodyReplaces("{}", false));
    const twin = result.twin();
    expect(twin.record).toMatchObject({ same: true, answeredIsRequired: false, cache: { loaded: false } });
    const { calls, ...got } = result.cap().record;
    expect(unkeyed(got)).toEqual(twin.record);
    expect(calls).toEqual([{ fn: "load", key: `<dir>/r.cjs?${Q}`, text: 1 }]);
  });

  test("a require in progress: the record that the require placed in Bun's require map is filled in place and loaded, as Bun's own require of the file fills the module it placed", async () => {
    const result = await pair({
      "r.cjs": `globalThis.placed = module;\n${body(`{ a: 1 }`)}`,
      "twin.mjs": `
        import { cacheEntryOf, describe, report } from "./observe.mjs";
        const path = import.meta.dir + "/r.cjs";
        const required = require(path);
        report({
          required: describe(required),
          same: require.cache[path] === globalThis.placed,
          cache: cacheEntryOf(require.cache, path, required),
          evaluations: globalThis.evaluations ?? 0,
        });
      `,
      "cap.mjs": `
        import { cacheEntryOf, describe, report } from "./observe.mjs";
        import { calls, evaluate, register } from "./table.mjs";
        const path = import.meta.dir + "/r.cjs";
        const key = path + "?${Q}";
        let placed;
        register(() => {
          placed = require.cache[key];
          const exports = evaluate(path);
          return { loader: "commonjs", exports, namespace: { default: exports } };
        });
        const required = require(key);
        report({
          required: describe(required),
          same: require.cache[key] === placed,
          cache: cacheEntryOf(require.cache, key, required),
          evaluations: globalThis.evaluations ?? 0,
          calls,
        });
      `,
    });
    const twin = result.twin();
    expect(twin.record.same).toBe(true);
    const cap = result.cap();
    const { calls, ...got } = cap.record;
    expect(unkeyed(got)).toEqual(twin.record);
    expect(calls).toEqual([{ fn: "load", key: `<dir>/r.cjs?${Q}`, text: 1 }]);
  });
});

// While a request of the key is in progress, user code puts B, a module of its own as `new Module` makes one, under the
// key in Bun's require map. Module._extensions has a built-in handler for .js and none for .cjs, so the file is r.js,
// in a package with no type. Each child's `entryOf` names what the map holds: B, the module that the request placed,
// or another.
type Replacement = { loaded: boolean; filenameIsKey: boolean };
const replace = ({ loaded, filenameIsKey }: Replacement, notKey: string) => `
          B = new Module(id);
          B.filename = ${filenameIsKey ? "id" : notKey};
          B.loaded = ${loaded};
          B.exports = stale = { stale: true };
          require.cache[id] = B;`;
const mapEntryOf = `
          function entryOf(entry) {
            if (!entry) return null;
            return {
              is: entry === B ? "B" : entry === placed ? "placed" : "other",
              filenameIsKey: entry.filename === id,
              loaded: entry.loaded,
              exports: describe(entry.exports),
              staleKept: B !== null && entry.exports === stale,
              holdsAnswer: entry.exports === globalThis.answered,
            };
          }`;
const replaced = `globalThis.evaluations = (globalThis.evaluations ?? 0) + 1;\nglobalThis.beforeBody?.(module);\nmodule.exports = { answer: true };\nglobalThis.answered = module.exports;\n`;
const replacements: Record<string, Replacement & { outcome: string }> = {
  "marked loaded, whose filename is the key": {
    loaded: true,
    filenameIsKey: true,
    outcome: "an import gets that module's exports",
  },
  "marked loaded, whose filename is not the key": {
    loaded: true,
    filenameIsKey: false,
    outcome: "an import gets that module's exports",
  },
  "not marked loaded, whose filename is the key": {
    loaded: false,
    filenameIsKey: true,
    outcome: "an import fails with Bun's error and takes that module out of the require cache",
  },
  // Bun takes a failed module out of its require map by the module's filename.
  "not marked loaded, whose filename is not the key": {
    loaded: false,
    filenameIsKey: false,
    outcome: "an import fails with Bun's error and leaves that module in the require cache",
  },
};

// A require of the key, with B put under it by `load` while it runs (`swapsIn` "load"), or by a user onLoad hook of the
// file before `load` is asked ("hook"), whose answer of the file's text `load` replaces with its commonjs answer. The
// require has placed its own module under the key by then (CommonJS.ts). The twin's Module._extensions handler puts B
// under the file's path while Bun's own require of the file runs, then calls the original handler.
const requireRouteChild = (cap: boolean, swap: string, swapsIn: "load" | "hook") => `
        import Module from "node:module";
        import { readFileSync } from "node:fs";
        import { describe, failure, namespaceOf, report } from "./observe.mjs";
        ${cap ? `import { calls, evaluate, register } from "./table.mjs";` : ""}
        const path = import.meta.dir + "/r.js";
        const id = path${cap ? ` + "?${Q}"` : ""};
        let placed = null;
        let B = null;
        let stale;
        ${mapEntryOf}
        ${
          !cap
            ? `const original = Module._extensions[".js"];
        Module._extensions[".js"] = function (module, filename) {
          if (filename === path && placed === null) {
            placed = require.cache[id];
            ${swap}
          }
          return original(module, filename);
        };`
            : swapsIn === "load"
              ? `register(() => {
          if (placed === null) {
            placed = require.cache[id];
            ${swap}
          }
          return { loader: "commonjs", exports: evaluate(path) };
        });`
              : `Bun.plugin({
          name: "r.js",
          setup(build) {
            build.onLoad({ filter: /\\/r\\.js$/ }, () => {
              if (placed === null) {
                placed = require.cache[id];
                ${swap}
              }
              return { contents: readFileSync(path, "utf8"), loader: "js" };
            });
          },
        });
        register(() => ({ loader: "commonjs", exports: evaluate(path) }));`
        }
        const required = require(id);
        const later = require(id);
        const cache = entryOf(require.cache[id]);
        let ns;
        const imported = await failure(async () => {
          ns = await import(id);
        });
        report({
          required: describe(required),
          requiredIsPlaced: required === placed.exports,
          later: describe(later),
          laterIsB: B !== null && later === B.exports,
          laterIsRequired: later === required,
          cache,
          placed: { loaded: placed.loaded, exports: describe(placed.exports) },
          imported,
          namespace: ns === undefined ? null : namespaceOf(ns, required),
          defaultIsB: ns !== undefined && B !== null && ns.default === B.exports,
          cacheAfterImport: entryOf(require.cache[id]),
          evaluations: globalThis.evaluations ?? 0,
          ${cap ? "calls," : ""}
        });
  `;
async function requireRouteCell(twinSwap: string, capSwap: string, swapsIn: "load" | "hook" = "load") {
  const result = await pair({
    "package.json": "{}",
    "r.js": replaced,
    "twin.mjs": requireRouteChild(false, twinSwap, swapsIn),
    "cap.mjs": requireRouteChild(true, capSwap, swapsIn),
  });
  const twin = result.twin();
  expect(twin.exitCode).toBe(0);
  const cap = result.cap();
  const { calls, ...got } = cap.record;
  expect(unkeyed(got)).toEqual(twin.record);
  expect(calls).toEqual([{ fn: "load", key: `<dir>/r.js?${Q}`, text: 1 }]);
  expect(cap.exitCode).toBe(0);
  return twin.record;
}

// That module takes the answer whatever `load` puts in the require cache, as Bun's own require fills the module it
// placed and returns its module.exports, and a later request reads the require cache (CommonJS.ts).
describe.concurrent("a commonjs answer for a require of the key while load puts another module under the key", () => {
  test("load puts nothing under the key: the require and a later require get the answer, which the module that the require placed holds in the require cache, and an import gets its namespace, as Bun's own require of the file gives", async () => {
    const twin = await requireRouteCell("", "");
    expect(twin).toMatchObject({ requiredIsPlaced: true, laterIsRequired: true, cache: { is: "placed" } });
  });

  for (const [shapeName, shape] of Object.entries(replacements)) {
    test(`load puts a module of its own under the key, ${shapeName}: the require gets the answer from the module that it placed, which leaves the require cache, a later require gets that other module's exports, unchanged, and ${shape.outcome}, as Bun's own require of the file gives where a Module._extensions handler puts that module there`, async () => {
      const twin = await requireRouteCell(replace(shape, `path + ".b"`), replace(shape, "path"));
      expect(twin).toMatchObject({
        requiredIsPlaced: true,
        laterIsB: true,
        cache: { is: "B", loaded: shape.loaded, staleKept: true },
        defaultIsB: shape.loaded,
        cacheAfterImport: shape.loaded || !shape.filenameIsKey ? { is: "B", staleKept: true } : null,
      });
    });
  }
});

// A user onLoad hook of the file is asked before `load`, after the require placed its module, so what the hook puts in
// the require cache is there when `load` begins: the module that the require placed still takes the answer.
describe.concurrent(
  "a commonjs answer for a require of the key whose user onLoad hook puts another module under the key before load is asked",
  () => {
    test("the hook puts nothing under the key: the require and a later require get the answer, which the module that the require placed holds in the require cache, and an import gets its namespace, as Bun's own require of the file gives", async () => {
      const twin = await requireRouteCell("", "", "hook");
      expect(twin).toMatchObject({ requiredIsPlaced: true, laterIsRequired: true, cache: { is: "placed" } });
    });

    test("the hook puts a module of its own under the key, marked loaded, whose filename is the key: the require gets the answer from the module that it placed, which leaves the require cache, a later require gets that other module's exports, unchanged, and an import gets that module's exports, as Bun's own require of the file gives where a Module._extensions handler puts that module there", async () => {
      const shape = { loaded: true, filenameIsKey: true };
      const twin = await requireRouteCell(replace(shape, `path + ".b"`), replace(shape, "path"), "hook");
      expect(twin).toMatchObject({
        requiredIsPlaced: true,
        laterIsB: true,
        cache: { is: "B", loaded: true, staleKept: true },
        defaultIsB: true,
        cacheAfterImport: { is: "B", staleKept: true },
      });
    });
  },
);

// The first request of the key is an import, and the answer stands for the file's body, which the loader ran. The
// record is the module that Bun's require map holds for the key when `load` answers where its module.exports is the
// answer's exports, or else one of its own outside the require cache, as Bun's own record of a CommonJS file is the
// module that Bun placed before the body ran: what user code or a hook puts in the require cache stays there, with its
// exports and `loaded`, and a later require gets it. The twin is Bun's own import of r.js, whose body runs
// `beforeBody` with the module that Bun placed, then sets module.exports.
describe.concurrent("a commonjs answer for an import of the key while load puts another module under the key", () => {
  // `before` runs before the import; `swap` runs in the twin's body before module.exports is set, and in the cap's
  // `load` before its answer, which `answer` returns; `hook` runs in the cap's user onLoad hook of r.js, which Bun asks
  // before `load` and whose answer of the file's text `load` replaces.
  type Side = { before?: string; swap?: string; answer?: string; hook?: string };
  const child = (cap: boolean, { before = "", swap = "", answer = "", hook = "" }: Side) => `
        import Module from "node:module";
        import { readFileSync } from "node:fs";
        import { describe, failure, namespaceOf, report } from "./observe.mjs";
        ${cap ? `import { calls, evaluate, register } from "./table.mjs";` : ""}
        const path = import.meta.dir + "/r.js";
        const id = path${cap ? ` + "?${Q}"` : ""};
        const placed = null;
        let B = null;
        let stale;
        ${mapEntryOf}
        ${before}
        ${
          hook
            ? `Bun.plugin({
          name: "r.js",
          setup(build) {
            build.onLoad({ filter: /\\/r\\.js$/ }, () => {
              if (B === null) {
                ${hook}
              }
              return { contents: readFileSync(path, "utf8"), loader: "js" };
            });
          },
        });`
            : ""
        }
        ${
          cap
            ? `register(() => {
          ${swap}
          ${answer || 'return { loader: "commonjs", exports: evaluate(path) };'}
        });`
            : swap
              ? `globalThis.beforeBody = () => {
          ${swap}
        };`
              : ""
        }
        let ns;
        const imported = await failure(async () => {
          ns = await import(id);
        });
        const cache = entryOf(require.cache[id]);
        let later;
        const required = await failure(async () => {
          later = require(id);
        });
        let again;
        const importedAgain = await failure(async () => {
          again = await import(id);
        });
        report({
          imported,
          namespace: ns === undefined ? null : namespaceOf(ns, globalThis.answered),
          cache,
          bHoldsAnswer: B !== null && B.exports === globalThis.answered,
          required,
          later: describe(later),
          laterIsB: B !== null && later === B.exports,
          laterIsAnswer: later === globalThis.answered,
          importedAgain,
          sameNamespace: again !== undefined && again === ns,
          cacheAtEnd: entryOf(require.cache[id]),
          evaluations: globalThis.evaluations ?? 0,
          ${cap ? "calls," : ""}
        });
  `;
  const cell = async (twinSide: Side, capSide: Side) => {
    const result = await pair({
      "package.json": "{}",
      "r.js": replaced,
      "twin.mjs": child(false, twinSide),
      "cap.mjs": child(true, capSide),
    });
    const twin = result.twin();
    expect(twin.exitCode).toBe(0);
    const cap = result.cap();
    const { calls, ...got } = cap.record;
    expect(calls).toEqual([{ fn: "load", key: `<dir>/r.js?${Q}`, text: 1 }]);
    expect(cap.exitCode).toBe(0);
    return { twin: twin.record, cap: unkeyed(got) };
  };
  // The answer's names, which an import gets exactly in place of the names of Bun's own import of the file.
  const handed = `return { loader: "commonjs", exports: evaluate(path), namespace: { answer: true } };`;

  for (const loaded of [true, false]) {
    const marked = loaded ? "marked loaded" : "not marked loaded";
    const shape = { loaded, filenameIsKey: true };
    test(`load puts a module of its own under the key, ${marked}; the answer hands no namespace: the import gets the namespace of Bun's own import of the file from a record outside the require cache, which keeps that module with its exports and loaded unchanged, and a later require gets that module's exports, as Bun's own import of the file gives where its body puts that module under its filename`, async () => {
      const { twin, cap } = await cell({ swap: replace(shape, "") }, { swap: replace(shape, "") });
      expect(twin).toMatchObject({ cache: { is: "B", loaded, staleKept: true }, bHoldsAnswer: false, laterIsB: true });
      expect(cap).toEqual(twin);
    });

    test(`load puts a module of its own under the key, ${marked}; the answer hands names: the import gets exactly the handed names from a record outside the require cache, which keeps that module with its exports and loaded unchanged, and a later require gets that module's exports, as Bun's own import of the file gives where its body puts that module under its filename`, async () => {
      const { twin, cap } = await cell({ swap: replace(shape, "") }, { swap: replace(shape, ""), answer: handed });
      const { namespace, ...got } = cap;
      expect(namespace).toEqual([["answer", { type: "boolean", value: true }, false]]);
      const { namespace: _, ...native } = twin;
      expect(got).toEqual(native);
    });
  }

  test("a user onLoad hook of the file puts a module of its own under the key before load is asked, marked loaded, and load answers in place of the hook's text: the import gets the namespace of Bun's own import of the file from a record outside the require cache, which keeps that module with its exports and loaded unchanged, and a later require gets that module's exports, as Bun's own import of the file gives where its body puts that module under its filename", async () => {
    const shape = { loaded: true, filenameIsKey: true };
    const { twin, cap } = await cell({ swap: replace(shape, "") }, { hook: replace(shape, "") });
    expect(twin).toMatchObject({
      cache: { is: "B", loaded: true, staleKept: true },
      bHoldsAnswer: false,
      laterIsB: true,
    });
    expect(cap).toEqual(twin);
  });

  test("a module that the loader published under the key before the import, which load replaces with a module of its own: the import gets the answer's namespace from a record outside the require cache, which keeps the other module, and a later require gets that module's exports, as Bun's own import of the file gives where its body puts that module under its filename", async () => {
    const shape = { loaded: true, filenameIsKey: true };
    const { twin, cap } = await cell(
      { swap: replace(shape, "") },
      {
        before: `const published = new Module(id);\n        published.filename = id;\n        require.cache[id] = published;`,
        swap: replace(shape, ""),
      },
    );
    expect(cap).toEqual(twin);
  });

  test("a module that the loader publishes under the key while load runs and runs the body into, so that its module.exports is the answer's exports: it stays the key's one record in the require cache, which the import and a later require get, as Bun's own import of the file gives", async () => {
    const { twin, cap } = await cell(
      {},
      {
        answer: `const module = new Module(id);
          module.filename = id;
          require.cache[id] = module;
          new Function("module", "exports", readFileSync(path, "utf8"))(module, module.exports);
          return { loader: "commonjs", exports: module.exports };`,
      },
    );
    expect(twin).toMatchObject({ cache: { is: "other", holdsAnswer: true }, laterIsAnswer: true });
    expect(cap).toEqual(twin);
  });

  test("nothing under the key: the answer's record goes in the require cache, which the import and a later require get, as Bun's own import of the file gives", async () => {
    const { twin, cap } = await cell({}, {});
    expect(cap).toEqual(twin);
  });

  test("a value under the key that is no module, put there before the import: the answer's record replaces it in the require cache, as Bun's own import of the file replaces it with the module it makes", async () => {
    const before = `require.cache[id] = { from: "user" };`;
    const { twin, cap } = await cell({ before }, { before });
    expect(twin).toMatchObject({ cache: { is: "other", holdsAnswer: true } });
    expect(cap).toEqual(twin);
  });
});

// With no namespace, or an undefined one, an import of the record gets the namespace Bun's own import of the file gives
// for that module.exports: `default` is the value, with the named exports Bun derives from it.
describe.concurrent("a commonjs answer of table.load with no namespace", () => {
  const cases = [
    ...Object.entries(values).map(([valueName, exports]) => ({ valueName, exports, given: "absent", namespace: "" })),
    { valueName: "an object", exports: values["an object"], given: "undefined", namespace: ", namespace: undefined" },
  ];
  for (const { valueName, exports, given, namespace } of cases) {
    for (const [order, sequence] of Object.entries(orders)) {
      test(`namespace ${given}, module.exports ${valueName}, ${order}: an import gets the namespace Bun's own import of the file gives, a require gets module.exports, one record, and Bun evaluates nothing`, async () => {
        const result = await pair({
          "r.cjs": body(exports),
          "copy.cjs": `module.exports = ${exports};\n`,
          "twin.mjs": `
            import { cacheEntryOf, describe, namespaceOf, report } from "./observe.mjs";
            const path = import.meta.dir + "/r.cjs";
            // As the cap does: Bun names the first module that an import puts in an empty require map ".".
            await import(import.meta.dir + "/copy.cjs");
            ${sequence({ require: "require(path)", import: "await import(path)" })}
            report({
              required: describe(required),
              namespace: namespaceOf(ns, required),
              again: require(path) === required,
              cache: cacheEntryOf(require.cache, path, required),
              evaluations: globalThis.evaluations ?? 0,
            });
          `,
          "cap.mjs": `
            import { cacheEntryOf, describe, namespaceOf, report } from "./observe.mjs";
            import { calls, evaluate, register } from "./table.mjs";
            const path = import.meta.dir + "/r.cjs";
            const key = path + "?${Q}";
            await import(import.meta.dir + "/copy.cjs");
            register(() => ({ loader: "commonjs", exports: evaluate(path)${namespace} }));
            ${sequence({ require: "require(key)", import: "await import(key)" })}
            report({
              required: describe(required),
              namespace: namespaceOf(ns, required),
              again: require(key) === required,
              cache: cacheEntryOf(require.cache, key, required),
              evaluations: globalThis.evaluations ?? 0,
              calls,
            });
          `,
        });
        const twin = result.twin();
        expect(twin.record.evaluations).toBe(1);
        expect(twin.exitCode).toBe(0);
        const cap = result.cap();
        const { calls, ...got } = cap.record;
        expect(unkeyed(got)).toEqual(twin.record);
        expect(calls).toEqual([{ fn: "load", key: `<dir>/r.cjs?${Q}`, text: 1 }]);
        expect(cap.exitCode).toBe(0);
      });
    }
  }
});

// A names object may derive its names on its first read, so Bun reads it only when it makes an import's record: not
// when load answers, which a microtask that load queues marks, nor at a require, and once. Each trap of a Proxy over the
// names logs its read; a run of reads shows as one "read".
describe.concurrent("a commonjs answer's namespace read", () => {
  const expected = {
    "require first": ["require", "answer", "import", "microtask after the answer", "read", "import again", "end"],
    "import first": ["import", "answer", "microtask after the answer", "read", "require", "import again", "end"],
  };
  for (const [order, sequence] of Object.entries(orders)) {
    test(`${order}: Bun reads the namespace when it makes the import's record, not at the answer or at a require, and once, and the import gets its names`, async () => {
      using dir = tempDir("commonjs-answer", {
        "observe.mjs": observe,
        "table.mjs": capTable,
        "r.cjs": body(`{ a: 1 }`),
        "cap.mjs": `
          import { report } from "./observe.mjs";
          import { calls, evaluate, register } from "./table.mjs";
          const path = import.meta.dir + "/r.cjs";
          const key = path + "?${Q}";
          const log = [];
          const names = new Proxy(
            { default: "the default", a: 1, b: "two" },
            Object.fromEntries(
              ["ownKeys", "get", "getOwnPropertyDescriptor", "has"].map(trap => [
                trap,
                (...args) => (log.push("read"), Reflect[trap](...args)),
              ]),
            ),
          );
          register(() => {
            const exports = evaluate(path);
            log.push("answer");
            queueMicrotask(() => log.push("microtask after the answer"));
            return { loader: "commonjs", exports, namespace: names };
          });
          ${sequence({ require: `(log.push("require"), require(key))`, import: `(log.push("import"), await import(key))` })}
          log.push("import again");
          const again = await import(key);
          log.push("end");
          report({
            log: log.filter((entry, i) => entry !== "read" || log[i - 1] !== "read"),
            names: Object.keys(ns).sort(),
            values: [ns.default, ns.a, ns.b],
            same: again === ns,
            loads: calls.filter(call => call.fn === "load").length,
          });
        `,
      });
      const cap = await run(String(dir), "cap.mjs", bunExe());
      expect(cap.record).toEqual({
        log: expected[order as keyof typeof expected],
        names: ["a", "b", "default"],
        values: ["the default", 1, "two"],
        same: true,
        loads: 1,
      });
      expect(cap.exitCode).toBe(0);
    });
  }
});

// A namespace that is neither an object nor undefined is no namespace a commonjs answer may hand Bun: the answer is
// refused with a TypeError, and nothing is loaded.
describe.concurrent("a commonjs answer of table.load whose namespace is not an object", () => {
  for (const [given, namespace] of [
    ["a number", ", namespace: 42"],
    ["null", ", namespace: null"],
  ] as const) {
    test(`namespace ${given}: an import and a require of the key throw a TypeError, and nothing is loaded`, async () => {
      using dir = tempDir("commonjs-answer", {
        "observe.mjs": observe,
        "table.mjs": capTable,
        "r.cjs": body(`{ a: 1 }`),
        "cap.mjs": `
          import { failure, report } from "./observe.mjs";
          import { calls, register } from "./table.mjs";
          const key = import.meta.dir + "/r.cjs?${Q}";
          register(() => ({ loader: "commonjs", exports: { a: 1 }${namespace} }));
          const imported = await failure(async () => await import(key));
          const required = await failure(async () => require(key));
          report({ imported, required, cached: Object.hasOwn(require.cache, key), evaluations: globalThis.evaluations ?? 0, calls });
        `,
      });
      const cap = await run(String(dir), "cap.mjs", bunExe());
      const refusal = {
        name: "TypeError",
        message: "table.load's commonjs answer has a namespace that is not an object",
      };
      expect(cap.record).toEqual({
        imported: refusal,
        required: refusal,
        cached: false,
        evaluations: 0,
        calls: [
          { fn: "load", key: `<dir>/r.cjs?${Q}`, text: 1 },
          { fn: "load", key: `<dir>/r.cjs?${Q}`, text: 2 },
        ],
      });
    });
  }
});

// The record keeps the handed names: with no other reference to the names object, a collection between the require
// and the import leaves them to the import.
test.concurrent(
  "a commonjs answer whose names object only the record holds, require first, with a collection before the import: the import gets those names, as Bun's own require and import of the file give",
  async () => {
    const result = await pair({
      "r.cjs": body(`{ a: 1, b: "two" }`),
      "copy.cjs": `module.exports = { a: 1, b: "two" };\n`,
      "twin.mjs": `
        import { describe, namespaceOf, report } from "./observe.mjs";
        const path = import.meta.dir + "/r.cjs";
        await import(import.meta.dir + "/copy.cjs");
        const required = require(path);
        Bun.gc(true);
        const ns = await import(path);
        report({ required: describe(required), namespace: namespaceOf(ns, required) });
      `,
      "cap.mjs": `
        import { describe, namespaceOf, report } from "./observe.mjs";
        import { calls, evaluate, register } from "./table.mjs";
        const path = import.meta.dir + "/r.cjs";
        const key = path + "?${Q}";
        const names = Object.keys(await import(import.meta.dir + "/copy.cjs"));
        register(() => {
          const exports = evaluate(path);
          const namespace = Object.fromEntries(names.map(name => [name, name === "default" ? exports : exports[name]]));
          return { loader: "commonjs", exports, namespace };
        });
        const required = require(key);
        Bun.gc(true);
        const ns = await import(key);
        report({ required: describe(required), namespace: namespaceOf(ns, required), calls });
      `,
    });
    const twin = result.twin();
    const cap = result.cap();
    const { calls, ...got } = cap.record;
    expect(got).toEqual(twin.record);
    expect(calls).toEqual([{ fn: "load", key: `<dir>/r.cjs?${Q}`, text: 1 }]);
  },
);

// Bun's own handling that replaces the record's module.exports, as mock.module() does, ends the handed names: an import
// after it gets the names that Bun derives from module.exports. The twin's table answers the file's text, so its key is
// a key that a load made, whose CommonJS record Bun made itself and an import gets as that record, mock or not. A table
// needs this build, so the twin runs here: the case compares two paths of this build, not this build with native Bun.
test.concurrent(
  "two paths of this build, a commonjs answer and a code answer, then mock.module() of the key: an import gets the names Bun derives from the mock's exports for both",
  async () => {
    const child = (answer: string) => `
      import { mock } from "bun:test";
      import { readFileSync } from "node:fs";
      import { describe, namespaceOf, report } from "./observe.mjs";
      import { evaluate, register } from "./table.mjs";
      const path = import.meta.dir + "/r.cjs";
      const key = path + "?${Q}";
      register(() => ${answer});
      const required = require(key);
      mock.module(key, () => ({ mocked: 1 }));
      const ns = await import(key);
      report({ required: describe(required), namespace: namespaceOf(ns, require(key)) });
    `;
    const result = await pair(
      {
        "r.cjs": body(`{ a: 1 }`),
        "twin.mjs": child(`({ contents: readFileSync(path, "utf8"), loader: "js" })`),
        "cap.mjs": child(`{
        const exports = evaluate(path);
        return { loader: "commonjs", exports, namespace: { from: "names", default: exports } };
      }`),
      },
      "this build",
    );
    const twin = result.twin();
    expect(twin.record.namespace).toEqual([
      ["default", { type: "object", json: `{"mocked":1}` }, true],
      ["mocked", { type: "number", value: 1 }, false],
    ]);
    expect(result.cap().record).toEqual(twin.record);
  },
);

// Once user code marks the answered record not loaded, the record holds no text and is not marked loaded. With no hook
// deciding it, the import reads the file for itself and asks no table (loader.d.ts, registerLoad), and binds the record
// as Bun's own import binds the record of a file that a require loaded, so it fails with Bun's error and the body does
// not run again. No hook decides the import, so the record leaves the require cache, as Bun's own import evicts it.
test.concurrent(
  "a commonjs answer, then module.loaded = false and an import: the import fails with Bun's error, the body does not run again, load is asked once and the record leaves the require cache, as Bun's own require and import of the file give",
  async () => {
    const child = (cap: boolean) => `
      import { failure, report } from "./observe.mjs";
      ${cap ? `import { readFileSync } from "node:fs";\nimport { calls, evaluate, register } from "./table.mjs";` : ""}
      const path = import.meta.dir + "/r.cjs";
      const id = path${cap ? ` + "?${Q}"` : ""};
      ${
        cap
          ? `register((_, text) =>
        text === 1
          ? { loader: "commonjs", exports: evaluate(path), namespace: { from: "names" } }
          : { contents: readFileSync(path, "utf8"), loader: "js" },
      );`
          : ""
      }
      require(id);
      const record = require.cache[id];
      record.loaded = false;
      const imported = await failure(() => import(id));
      report({
        imported,
        evaluations: globalThis.evaluations,
        cached: require.cache[id] !== undefined,
        loaded: record.loaded,
        ${cap ? "calls," : ""}
      });
    `;
    const result = await pair({ "r.cjs": body(`{ a: 1 }`), "twin.mjs": child(false), "cap.mjs": child(true) });
    const twin = result.twin();
    expect(twin.record).toEqual({
      imported: { name: "Error", message: "Failed to evaluate module" },
      evaluations: 1,
      cached: false,
      loaded: false,
    });
    const { calls, ...cap } = result.cap().record;
    expect(cap).toEqual(twin.record);
    expect(calls).toEqual([{ fn: "load", key: `<dir>/r.cjs?${Q}`, text: 1 }]);
  },
);

// The shape is a load table's only: the plain table's answer of it is refused as Bun refuses a loader it does not know.
describe.concurrent("the plain table's load that answers a commonjs answer", () => {
  for (const reach of ["import", "require"] as const) {
    test(`for ${reach === "import" ? "an import" : "a require"} of a path of the plain table: it is refused as Bun's own ${reach} of the file refuses a user onLoad hook's answer of it`, async () => {
      const reaching = reach === "import" ? "await import(path)" : "require(path)";
      const result = await pair({
        "r.cjs": body(`{ a: 1 }`),
        "twin.mjs": `
          import { failure, report } from "./observe.mjs";
          const path = import.meta.dir + "/r.cjs";
          Bun.plugin({
            name: "commonjs hook",
            setup(build) {
              build.onLoad({ filter: /\\/r\\.cjs$/ }, () => ({ loader: "commonjs", exports: { from: "hook" }, namespace: {} }));
            },
          });
          const failed = await failure(async () => ${reaching});
          report({ failed, evaluations: globalThis.evaluations ?? 0, asked: 1 });
        `,
        "cap.mjs": `
          import { setPlainTable } from "bun:loader";
          import { failure, report } from "./observe.mjs";
          const path = import.meta.dir + "/r.cjs";
          let asked = 0;
          setPlainTable({
            paths: new Set([path]),
            load: () => {
              asked++;
              return { loader: "commonjs", exports: { from: "table" }, namespace: {} };
            },
            resolve: () => null,
          });
          const failed = await failure(async () => ${reaching});
          report({ failed, evaluations: globalThis.evaluations ?? 0, asked });
        `,
      });
      const twin = result.twin();
      expect(twin.record.failed).not.toBeNull();
      expect(result.cap().record).toEqual(twin.record);
    });
  }
});

// The names that the loader on top of Bun hands Bun for a module.exports `exports`: the names of Bun's own import of
// copy.cjs, the same body less its count, with `default` the module.exports where Bun's own default is copy.cjs's, and
// each own non-enumerable getter that Bun's own import leaves out, with its value.
const handedNamesModule = String.raw`
const dir = import.meta.dir;
const copy = require(dir + "/copy.cjs");
const native = await import(dir + "/copy.cjs");
export function handedNames(exports) {
  const names = {};
  for (const name of Object.keys(native)) names[name] = native[name] === copy ? exports : exports[name];
  for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(exports)))
    if (descriptor.get && !descriptor.enumerable && !Object.hasOwn(names, name)) names[name] = exports[name];
  return names;
}
`;

const marked = `Object.defineProperty(exports, "__esModule", { value: true });\nexports.default = "chosen";\nexports.named = 1;\n`;
type AnswerLayout = {
  packages: Record<string, string>;
  file: string;
  links: Record<string, string>;
  at: string;
  real: string;
  flags: readonly string[];
  // The cap's own copy of the target where its directory holds `?`, which Bun's own load of the twin's file cannot have.
  cap?: { packages: Record<string, string>; file: string; links: Record<string, string> };
};
type AnswerShape = { type: string | null; body: string; named: readonly string[]; layout?: AnswerLayout };
const answerShapes: Record<string, AnswerShape> = {
  "a non-enumerable getter": {
    type: null,
    body: `Object.defineProperty(exports, "hidden", { enumerable: false, get: () => 4 });\nexports.shown = 2;\n`,
    named: [],
  },
  "a defineProperty export that a static named import reads": {
    type: null,
    body: `Object.defineProperty(exports, "local", { enumerable: false, get: () => "local-ok" });\nexports.shown = 2;\n`,
    named: ["local"],
  },
  "an exportStar re-export that a static named import reads": {
    type: null,
    body: `const other = { value: "star-ok", more: 3 };\nObject.keys(other).forEach(k => Object.defineProperty(exports, k, { enumerable: true, get: () => other[k] }));\nexports.shown = 2;\n`,
    named: ["value"],
  },
  "__esModule in a type: module package": { type: "module", body: marked, named: [] },
  "__esModule in a package with no type": { type: null, body: marked, named: [] },
};
// The linked shapes: `marked` in r.cjs of the package `real`, of type `to`, which the requests name (`at`) through a
// symlink in the package `link`, of type `from`: link/r.cjs links to real/r.cjs, or with "directory" link/lib links to
// real/lib. Bun's own record of that path is named by the path that Bun's own resolution of it gives (`real`), whose
// package type it takes, but --preserve-symlinks keeps the path of a symlinked directory, and with it the link's
// package type; a symlinked file it follows still. Both children run with `flags`.
function throughLink(from: string, to: string, linked: "file" | "directory", flags: readonly string[] = []) {
  const lib = linked === "directory" ? "lib/" : "";
  const kept = linked === "directory" && flags.includes("--preserve-symlinks");
  const shape: AnswerShape = {
    type: null,
    body: marked,
    named: [],
    layout: {
      packages: {
        "link/package.json": JSON.stringify({ name: "link", type: from }),
        "real/package.json": JSON.stringify({ name: "real", type: to }),
      },
      file: `real/${lib}r.cjs`,
      links: linked === "directory" ? { "link/lib": "real/lib" } : { "link/r.cjs": "real/r.cjs" },
      at: `link/${lib}r.cjs`,
      real: kept ? `link/${lib}r.cjs` : `real/${lib}r.cjs`,
      flags,
    },
  };
  return shape;
}
const linkedShapes: Record<string, AnswerShape> = {
  "__esModule, read through a symlink in a type: commonjs package to r.cjs in a type: module package": throughLink(
    "commonjs",
    "module",
    "file",
  ),
  "__esModule, read through a symlink in a type: module package to r.cjs in a type: commonjs package": throughLink(
    "module",
    "commonjs",
    "file",
  ),
  "__esModule, read through a symlink in a type: module package to r.cjs in another type: module package": throughLink(
    "module",
    "module",
    "file",
  ),
  "__esModule, read through a symlink in a type: commonjs package to r.cjs in another type: commonjs package":
    throughLink("commonjs", "commonjs", "file"),
  "__esModule, read through a symlinked directory in a type: commonjs package to r.cjs in a type: module package":
    throughLink("commonjs", "module", "directory"),
  "__esModule, read through a symlinked directory in a type: commonjs package to r.cjs in a type: module package, under --preserve-symlinks":
    throughLink("commonjs", "module", "directory", ["--preserve-symlinks"]),
  "__esModule, read through a symlink in a type: commonjs package to r.cjs in a type: module package, under --preserve-symlinks":
    throughLink("commonjs", "module", "file", ["--preserve-symlinks"]),
  // The cap's target sits in real/q?x, whose `?` belongs to the path that Bun's own resolution of the link gives; the
  // twin's in real/qx.
  "__esModule, read through a symlink in a type: commonjs package to r.cjs in a directory q?x of a type: module package":
    {
      type: null,
      body: marked,
      named: [],
      layout: {
        packages: {
          "link/package.json": JSON.stringify({ name: "link", type: "commonjs" }),
          "real/package.json": JSON.stringify({ name: "real", type: "commonjs" }),
          "real/qx/package.json": JSON.stringify({ name: "qx", type: "module" }),
        },
        file: "real/qx/r.cjs",
        links: { "link/r.cjs": "real/qx/r.cjs" },
        at: "link/r.cjs",
        real: "real/qx/r.cjs",
        flags: [],
        cap: {
          packages: { "real/q?x/package.json": JSON.stringify({ name: "qx", type: "module" }) },
          file: "real/q?x/r.cjs",
          links: { "link/r.cjs": "real/q?x/r.cjs" },
        },
      },
    },
};
// The loader's own module of the key, as it publishes it before it runs the body; a require in progress has placed one
// already.
const published = (loaded: boolean) => `
          let module = require.cache[key];
          if (!module) {
            module = new Module(key);
            module.filename = path;
            module.id = key;
            require.cache[key] = module;
          }
          ${loaded ? "module.loaded = true;" : ""}
          new Function("module", "exports", readFileSync(path, "utf8"))(module, module.exports);
          exports = module.exports;
          placed = module;`;
// Where Bun's own require of r.cjs fills the module, it does so before any hook is registered, so that the module is the
// one Bun's own read of the file gives on every route.
const bunRequire = "the module that Bun's own require of r.cjs filled from the file, which it puts under the key";
// `load` requires the key while the request's fetch of it runs; that require's own `load` answers null, so Bun's own
// require reads the file into the module it placed, which then takes the answer (loader.d.ts, TableAnswer).
const loadRequire = "the module that its own require of the key filled from the file";
type AnswerLeave = { before: string; load: string };
const answerLeaves: Record<string, AnswerLeave> = {
  "a module that it published, marked loaded": { before: "", load: published(true) },
  "a module that it published, not marked loaded": { before: "", load: published(false) },
  [bunRequire]: {
    before: "const filled = require(path);",
    load: `
          exports = filled;
          placed = require.cache[path];
          require.cache[key] = placed;`,
  },
  [loadRequire]: {
    before: "",
    load: `
          if (text !== 1) return null;
          exports = require(key);
          placed = require.cache[key];`,
  },
  "nothing": { before: "", load: "exports = evaluate(path);" },
};
// `entry`: the module that the cap requests, whose imports of r.cjs reach the key.
type AnswerRoute = { hook: "" | "settled" | "pending"; request: string; requireFirst: boolean; entry: string };
const entryOf = (from: string, named: readonly string[]) =>
  `import * as ns from "${from}";\n` +
  (named.length ? `import { ${named.join(", ")} } from "${from}";\n` : "") +
  `export { ${["ns", ...named].join(", ")} };\n`;

// For each of `shapes` of module.exports, with handed names and without as `handedForms` gives, each of `leaves` on each
// of `routes`: an import gets exactly the answer's names, or with no namespace the names that Bun's own import of the
// file gives for its module.exports, the body runs once, and a require gets that record's module.exports. A hook
// decides the import with the file's own text, which the table's answer replaces. The twin requests e.mjs, or en.mjs
// where the answer hands names, with no table and no hook on official Bun 1.4.5: en.mjs imports n.js, whose user onLoad
// hook answers those names as an object module, and e.mjs imports r.cjs itself. A shape's files are where its `layout`
// puts them, or else r.cjs is in the one package, of the shape's `type`.
function answerCells(
  routes: Record<string, AnswerRoute>,
  leaves: Record<string, AnswerLeave>,
  shapes: Record<string, AnswerShape> = answerShapes,
  handedForms: readonly boolean[] = [true, false],
) {
  for (const [shapeName, shape] of Object.entries(shapes)) {
    const layout: AnswerLayout = shape.layout ?? {
      packages: { "package.json": JSON.stringify(shape.type ? { type: shape.type } : {}) },
      file: "r.cjs",
      links: {},
      at: "r.cjs",
      real: "r.cjs",
      flags: [],
    };
    const resolvesToKey = layout.real === layout.at;
    for (const handed of handedForms) {
      for (const [leaveName, leave] of Object.entries(leaves)) {
        for (const [routeName, route] of Object.entries(routes)) {
          // A require of the key in progress already holds the key's place in Bun's require map, and a hook would
          // decide `load`'s own require of the key too.
          if (leaveName === bunRequire && route.requireFirst) continue;
          if (leaveName === loadRequire && (route.requireFirst || route.hook)) continue;
          const report = (id: string) => `
            report({
              imported,
              namespace: entry ? namespaceOf(entry.ns, required) : null,
              named: entry ? Object.fromEntries(${JSON.stringify(shape.named)}.map(name => [name, describe(entry[name])])) : null,
              required: describe(required),
              cache: cacheEntryOf(require.cache, ${id}, required),
              evaluations: globalThis.evaluations ?? 0,
              ${id === "key" ? "same: placed === null || require.cache[key] === placed," : ""}
            });`;
          const fileBody = `globalThis.evaluations = (globalThis.evaluations ?? 0) + 1;\n${shape.body}`;
          test(`${routeName}; load leaves ${leaveName}; module.exports with ${shapeName}; ${handed ? "the answer hands names" : "the answer hands no namespace"}: an import gets ${handed ? "exactly the handed names" : "the names Bun's own import of the file gives"}, the body runs once, and ${resolvesToKey ? "a require gets the import's record" : "Bun's require map holds the import's record under the key"}, as official Bun 1.4.5 gives`, async () => {
            const result = await pair(
              {
                ...layout.packages,
                [layout.file]: fileBody,
                "copy.cjs": shape.body,
                "names.mjs": handedNamesModule,
                "e.mjs": entryOf(`./${layout.at}`, shape.named),
                "s.mjs": entryOf(`./${layout.at}?${Q}`, shape.named),
                "en.mjs": entryOf("./n.js", shape.named),
                "n.js": `throw new Error("n.js runs only through its hook");\n`,
                "twin.mjs": `
                import { cacheEntryOf, describe, failure, namespaceOf, report } from "./observe.mjs";
                import { handedNames } from "./names.mjs";
                const path = import.meta.dir + "/${layout.at}";
                const real = import.meta.dir + "/${layout.real}";
                ${
                  handed
                    ? `const names = handedNames(require(path));
                Bun.plugin({
                  name: "names",
                  setup(build) {
                    build.onLoad({ filter: /\\/n\\.js$/ }, () => ({ loader: "object", exports: names }));
                  },
                });`
                    : route.requireFirst
                      ? "require(path);"
                      : ""
                }
                let entry;
                const imported = await failure(async () => {
                  entry = ${route.request}(import.meta.dir + "/${handed ? "en" : "e"}.mjs");
                });
                const required = require(path);
                ${report("real")}
              `,
                "cap.mjs": `
                import Module from "node:module";
                import { readFileSync } from "node:fs";
                import { cacheEntryOf, describe, failure, namespaceOf, report } from "./observe.mjs";
                import { evaluate, register } from "./table.mjs";
                import { handedNames } from "./names.mjs";
                const path = import.meta.dir + "/${layout.at}";
                const key = path + "?${Q}";
                ${leave.before}
                ${
                  route.hook
                    ? `Bun.plugin({
                  name: "r.cjs",
                  setup(build) {
                    build.onLoad({ filter: /\\/r\\.cjs$/ }, ${route.hook === "pending" ? "async " : ""}() => ({ contents: readFileSync(path, "utf8"), loader: "js" }));
                  },
                });`
                    : ""
                }
                let placed = null;
                register(
                  (answered, text) => {
                    if (answered !== key) return null;
                    let exports;
                    ${leave.load}
                    return { loader: "commonjs", exports${handed ? ", namespace: handedNames(exports)" : ""} };
                  },
                  specifier => (specifier === "./${layout.at}" ? { key } : null),
                );
                ${route.requireFirst ? "require(key);" : ""}
                let entry;
                const imported = await failure(async () => {
                  entry = ${route.request}(import.meta.dir + "/${route.entry}");
                });
                const required = ${resolvesToKey ? "require(key)" : "require.cache[key]?.exports"};
                ${report("key")}
              `,
              },
              "official",
              {
                ...layout,
                capFiles: layout.cap && { ...layout.cap.packages, [layout.cap.file]: fileBody },
                capLinks: layout.cap?.links,
              },
            );
            const twin = result.twin();
            expect(twin.record.evaluations).toBe(1);
            expect(twin.exitCode).toBe(0);
            const cap = result.cap();
            const { same, ...got } = cap.record;
            const native = JSON.parse(
              JSON.stringify(twin.record).replaceAll(`<dir>/${layout.real}`, `<dir>/${layout.at}`),
            );
            expect(unkeyed(got)).toEqual(native);
            expect(same).toBe(true);
            expect(cap.exitCode).toBe(0);
          });
        }
      }
    }
  }
}

// A key that the table's resolve made is a made key before `load` answers: the cap requests e.mjs under the key, whose
// imports of ./r.cjs the table resolves to r.cjs's key, and `load` runs r.cjs's body and answers commonjs. Each leave
// puts in Bun's require map for the key a module whose module.exports is the answer's exports, or none, and the answer
// fills that module, or a new one where there is none, as the key's one record (loader.d.ts, TableAnswer). The routes
// reach `load` from an import, from a require of an ES module that imports the key (the module loader's synchronous
// fetch), each with a user onLoad hook of r.cjs deciding or not, from an import whose hook's answer is pending, and from
// a require of the key before the import.
describe.concurrent("a commonjs answer for a key that the table's resolve made", () => {
  const entry = `e.mjs?${Q}`;
  answerCells(
    {
      "an import": { hook: "", request: "await import", requireFirst: false, entry },
      "a require of an ES module": { hook: "", request: "require", requireFirst: false, entry },
      "an import whose user onLoad hook decides": {
        hook: "settled",
        request: "await import",
        requireFirst: false,
        entry,
      },
      "a require of an ES module whose user onLoad hook decides": {
        hook: "settled",
        request: "require",
        requireFirst: false,
        entry,
      },
      "an import whose user onLoad hook's answer is pending": {
        hook: "pending",
        request: "await import",
        requireFirst: false,
        entry,
      },
      "a require of the key, then an import": { hook: "", request: "await import", requireFirst: true, entry },
    },
    answerLeaves,
  );
});

// A static import of the key itself, from a module under no key, leaves the key unmade until `load` answers, and the
// module loader marks the key's entry Fetching only once that first fetch returns: `load`'s own require of the key meets
// that entry still New.
describe.concurrent("a commonjs answer for a key that a static import names itself, unmade", () => {
  answerCells(
    {
      "an import": { hook: "", request: "await import", requireFirst: false, entry: "s.mjs" },
      "a require of an ES module": { hook: "", request: "require", requireFirst: false, entry: "s.mjs" },
    },
    { [loadRequire]: answerLeaves[loadRequire], "nothing": answerLeaves["nothing"] },
  );
});

// A key whose plain path reaches r.cjs through a symlink: the record takes an `__esModule` marker as Bun's own record of
// that path does, by the package type of the path that Bun's own resolution of it gives, with the resolution's own
// handling of --preserve-symlinks. The answer hands no namespace, so that an import's names show how the record takes
// the marker. Only a key that the table's resolve made keeps the link's path: a static import of the key itself, and a
// require of it, get the key of the path that Bun's own resolution gives. Where that path is the target's, the cap
// reads the key's record from Bun's require map, where the import left it, and Bun's own record, which that path
// names, is compared as the key's record.
describe.concurrent("a commonjs answer for a key that the table's resolve made, whose plain path is a symlink", () => {
  const entry = `e.mjs?${Q}`;
  answerCells(
    {
      "an import": { hook: "", request: "await import", requireFirst: false, entry },
      "a require of an ES module": { hook: "", request: "require", requireFirst: false, entry },
    },
    {
      "a module that it published, marked loaded": answerLeaves["a module that it published, marked loaded"],
      "nothing": answerLeaves["nothing"],
    },
    linkedShapes,
    [false],
  );
});
