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

async function run(
  cwd: string,
  file: string,
  exe: string,
  flags: readonly string[] = [],
  args: readonly string[] = [],
): Promise<Run> {
  await using proc = Bun.spawn({ cmd: [exe, ...flags, file, ...args], cwd, env: bunEnv, stdout: "pipe", stderr: "pipe" });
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
 * holds each of `links` as a symlink to its target in that copy, and both children run with `flags`.
 */
async function pair(
  files: Record<string, string>,
  twin: "official" | "this build" = "official",
  { links = {}, flags = [] }: { links?: Record<string, string>; flags?: readonly string[] } = {},
) {
  using twinDir = tempDir("commonjs-answer", { "observe.mjs": observe, "table.mjs": capTable, ...files });
  using capDir = tempDir("commonjs-answer", { "observe.mjs": observe, "table.mjs": capTable, ...files });
  for (const dir of [String(twinDir), String(capDir)])
    for (const [link, target] of Object.entries(links)) symlinkSync(join(dir, target), join(dir, link));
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

describe.concurrent("a commonjs answer for a key whose module Bun's require map holds", () => {
  const published = (cap: boolean) => `
    import Module from "node:module";
    import { cacheEntryOf, describe, namespaceOf, report } from "./observe.mjs";
    ${cap ? 'import { calls, register } from "./table.mjs";' : ""}
    const path = import.meta.dir + "/r.cjs";
    const key = path + ${JSON.stringify(cap ? `?${Q}` : "")};
    const answered = { a: 1 };
    const module = new Module(key);
    module.filename = path;
    module.id = path;
    module.loaded = true;
    module.exports = answered;
    require.cache[key] = module;
    ${cap ? 'register(() => ({ loader: "commonjs", exports: answered, namespace: { tableOnly: true } }));' : ""}
    const ns = await import(key);
    const required = require(key);
    report({
      required: describe(required),
      namespace: namespaceOf(ns, required),
      cache: cacheEntryOf(require.cache, key, required),
      evaluations: globalThis.evaluations ?? 0,
      ${cap ? "calls," : ""}
      same: require.cache[key] === module,
      answeredIsRequired: answered === required,
    });
  `;
  test("a module that the loader published under the key, whose exports is the answered value: an import keeps that module as the key's one record and gets native names without asking load", async () => {
    const result = await pair({
      "r.cjs": body(`{ from: "disk" }`),
      "twin.mjs": published(false),
      "cap.mjs": published(true),
    });
    const twin = result.twin();
    expect(twin.record.evaluations).toBe(0);
    expect(twin.exitCode).toBe(0);
    const cap = result.cap();
    const { calls, same, answeredIsRequired, ...got } = cap.record;
    const { same: nativeSame, answeredIsRequired: nativeAnswered, ...native } = twin.record;
    expect({ same: nativeSame, answeredIsRequired: nativeAnswered }).toEqual({ same: true, answeredIsRequired: true });
    expect(unkeyed(got)).toEqual(native);
    expect({ calls, same, answeredIsRequired }).toEqual({
      calls: [],
      same: true,
      answeredIsRequired: true,
    });
    expect(cap.exitCode).toBe(0);
  });

  for (const loaded of [true, false]) {
    test(`a placed module ${loaded ? "marked loaded" : "not marked loaded"} before an unmade-key import with a matching user onLoad hook: the hook wins once, load is not asked, and the placed module is unchanged`, async () => {
      const child = (cap: boolean) => `
        import Module from "node:module";
        import { describe, namespaceOf, report } from "./observe.mjs";
        ${cap ? 'import { calls, register } from "./table.mjs";' : ""}
        const path = import.meta.dir + "/r.cjs";
        const key = path + ${JSON.stringify(cap ? `?${Q}` : "")};
        const placed = new Module(key);
        placed.filename = path;
        placed.loaded = ${loaded};
        const exports = placed.exports = { from: "placed" };
        require.cache[key] = placed;
        const hookValue = { from: "hook" };
        let hookCalls = 0;
        Bun.plugin({
          name: "placed-module import",
          setup(build) {
            build.onLoad({ filter: /\\/r\\.cjs(?:\\?omp-context=1)?$/ }, () => {
              hookCalls++;
              return { loader: "object", exports: { from: hookValue } };
            });
          },
        });
        ${cap ? 'register(() => ({ loader: "commonjs", exports: { from: "table" }, namespace: { tableOnly: true } }));' : ""}
        const ns = await import(key);
        report({
          namespace: namespaceOf(ns, hookValue),
          hookCalls,
          evaluations: globalThis.evaluations ?? 0,
          cacheIsPlaced: require.cache[key] === placed,
          placed: { loaded: placed.loaded, filename: placed.filename, exports: describe(placed.exports), sameExports: placed.exports === exports },
          ${cap ? "calls," : ""}
        });
      `;
      const result = await pair({
        "r.cjs": body(`{ from: "disk" }`),
        "twin.mjs": child(false),
        "cap.mjs": child(true),
      });
      const twin = result.twin();
      expect(twin.record).toEqual({
        namespace: [["from", { type: "object", json: '{"from":"hook"}' }, true]],
        hookCalls: 1,
        evaluations: 0,
        cacheIsPlaced: true,
        placed: { loaded, filename: "<dir>/r.cjs", exports: { type: "object", json: '{"from":"placed"}' }, sameExports: true },
      });
      expect(twin.exitCode).toBe(0);
      const cap = result.cap();
      const { calls, ...got } = cap.record;
      expect(got).toEqual(twin.record);
      expect(calls).toEqual([]);
      expect(cap.exitCode).toBe(0);
    });
  }

  test("a plain-object require.cache entry before an unmade-key import: require returns its exports, import ignores it and runs the file", async () => {
    const child = (cap: boolean) => `
      import { describe, namespaceOf, report } from "./observe.mjs";
      ${cap ? 'import { calls, register } from "./table.mjs";' : ""}
      const path = import.meta.dir + "/r.cjs";
      const key = path + ${JSON.stringify(cap ? `?${Q}` : "")};
      const exports = { from: "placed" };
      const placed = { id: key, filename: path, loaded: true, exports };
      ${cap ? "register(() => null);" : ""}
      require.cache[key] = placed;
      const before = require(key);
      const ns = await import(key);
      const after = require(key);
      report({
        before: describe(before),
        beforeIsPlaced: before === exports,
        namespace: namespaceOf(ns, after),
        after: describe(after),
        cacheIsPlaced: require.cache[key] === placed,
        cacheExportsAreAfter: require.cache[key].exports === after,
        cacheLoaded: require.cache[key].loaded,
        placedLoaded: placed.loaded,
        placedExportsUnchanged: placed.exports === exports,
        evaluations: globalThis.evaluations ?? 0,
        ${cap ? "calls," : ""}
      });
    `;
    const result = await pair({
      "r.cjs": body(`{ from: "disk" }`),
      "twin.mjs": child(false),
      "cap.mjs": child(true),
    });
    const twin = result.twin();
    expect(twin.record).toEqual({
      before: { type: "object", json: '{"from":"placed"}' },
      beforeIsPlaced: true,
      namespace: [
        ["default", { type: "object", json: '{"from":"disk"}' }, true],
        ["from", { type: "string", value: "disk" }, false],
      ],
      after: { type: "object", json: '{"from":"disk"}' },
      cacheIsPlaced: false,
      cacheExportsAreAfter: true,
      cacheLoaded: true,
      placedLoaded: true,
      placedExportsUnchanged: true,
      evaluations: 1,
    });
    expect(twin.exitCode).toBe(0);
    const cap = result.cap();
    const { calls, ...got } = cap.record;
    expect(got).toEqual(twin.record);
    expect(calls).toEqual([
      { fn: "load", key: `<dir>/r.cjs?${Q}`, text: 1 },
      { fn: "compiled", key: `<dir>/r.cjs?${Q}`, text: 1 },
      { fn: "require", key: `<dir>/r.cjs?${Q}` },
    ]);
    expect(cap.exitCode).toBe(0);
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

// mock.module() of the key registers a module that serves a later import of the key, as in Bun's own load, so the import
// gets the mock's own namespace and not the handed names or the names Bun derives from the replaced exports, whether the
// table answered commonjs or the file's text. The twin is official Bun's require of the file, then mock.module() of the
// key and an import of it.
for (const [answered, answer] of [
  [
    "a commonjs answer",
    `{ const exports = evaluate(path); return { loader: "commonjs", exports, namespace: { from: "names", default: exports } }; }`,
  ],
  ["a code answer", `({ contents: readFileSync(path, "utf8"), loader: "js" })`],
] as const)
  test.concurrent(
    `${answered}, then mock.module() of the key: an import gets the mock's own namespace, as Bun's own import after mock.module() does`,
    async () => {
      const prelude = `
        import { mock } from "bun:test";
        import { describe, namespaceOf, report } from "./observe.mjs";
        const path = import.meta.dir + "/r.cjs";
        const key = path + "?${Q}";
      `;
      const steps = `
        const required = require(key);
        mock.module(key, () => ({ mocked: 1 }));
        const ns = await import(key);
        report({ required: describe(required), namespace: namespaceOf(ns, require(key)) });
      `;
      const result = await pair({
        "r.cjs": body(`{ a: 1 }`),
        "twin.mjs": `${prelude}${steps}`,
        "cap.mjs": `${prelude}
          import { readFileSync } from "node:fs";
          import { evaluate, register } from "./table.mjs";
          register(() => ${answer});
          ${steps}`,
      });
      const twin = result.twin();
      expect(twin.record.namespace).toEqual([["mocked", { type: "number", value: 1 }, false]]);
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
type AnswerLeave = { before: string; load: string; loaded?: boolean };
const answerLeaves: Record<string, AnswerLeave> = {
  "a module that it published, marked loaded": { before: "", load: published(true) },
  "a module that it published, not marked loaded": { before: "", load: published(false), loaded: false },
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
          test(`${routeName}; load leaves ${leaveName}; module.exports with ${shapeName}; ${handed ? "the answer hands names" : "the answer hands no namespace"}: an import gets ${handed ? "exactly the handed names" : "the names Bun's own import of the file gives"}, the body runs once, and a require gets the import's record, as official Bun 1.4.5 gives`, async () => {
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
                const path = import.meta.dir + "/${layout.real}";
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
                  specifier => (specifier === "./${layout.at}" ? { key: import.meta.dir + "/${layout.at}?${Q}" } : null),
                );
                ${route.requireFirst ? "require(key);" : ""}
                let entry;
                const imported = await failure(async () => {
                  entry = ${route.request}(import.meta.dir + "/${route.entry}");
                });
                const required = require(key);
                ${report("key")}
              `,
              },
              "official",
              layout,
            );
            const twin = result.twin();
            expect(twin.record.evaluations).toBe(1);
            expect(twin.exitCode).toBe(0);
            const cap = result.cap();
            const { same, ...got } = cap.record;
            const native = JSON.parse(JSON.stringify(twin.record));
            // Adoption preserves `loaded` on user-placed sourceless records; requireFirst reuses Bun's require-placed record.
            if (leave.loaded === false && !route.requireFirst) native.cache.loaded = false;
            expect(unkeyed(got)).toEqual(native);
            expect(same).toBe(true);
            expect(cap.exitCode).toBe(0);
          });
        }
      }
    }
  }
}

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
// the marker. A key that the table's resolve made through the link loads under the key of the path that Bun's own
// resolution gives, as a static import of the key itself and a require of it do, so the cap's `load` answers that key
// and Bun's own record of that path is compared as its record.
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

type PendingTake =
  "invalid-json" | "success" | "delete-success" | "throw" | "delete-throw" | "file-read" | "es-text" | "es-parse-fail";

function pendingTakeFiles(
  mode: PendingTake,
  cap = true,
  release: "answers" | "fails" = "answers",
  via: "static" | "direct" = "static",
): Record<string, string> {
  const fileRead = mode === "file-read";
  const throws = mode === "throw" || mode === "delete-throw";
  const deletes = mode === "delete-success" || mode === "delete-throw";
  const esText = mode === "es-text";
  const parseFail = mode === "es-parse-fail";
  const ns = via === "direct" ? "" : ".ns";
  const text = parseFail
    ? "globalThis.evaluations++;\nexport const broken = ;\n"
    : esText
      ? `
    globalThis.evaluations++;
    export default { answer: true };
  `
      : `
    globalThis.evaluations++;
    globalThis.bodyModule = module;
    module.exports = { ${throws ? 'partial: "kept"' : "answer: true"} };
    ${deletes ? "delete require.cache[globalThis.subjectId];" : ""}
    ${throws ? "throw globalThis.bodyError;" : ""}
  `;
  return {
    "observe.mjs": observe,
    "package.json": "{}",
    "r.js": fileRead || !cap ? text : 'throw new Error("the table text must replace the file");\n',
    "e.mjs": `import * as ns from "./r.js";\n${esText ? "globalThis.importerRan = true;\n" : ""}export { ns };\n`,
    "requirer.cjs": "module.exports = { load: id => require(id), children: () => module.children };\n",
    "cap.mjs": `
      import { createRequire } from "node:module";
      import { setImmediate } from "node:timers/promises";
      import { report } from "./observe.mjs";
      ${cap ? 'import { registerLoad } from "bun:loader";' : ""}
      const require = createRequire(import.meta.url);
      const requirer = require("./requirer.cjs");
      requirer.children();
      const id = import.meta.dir + "/r.js${cap ? `?${Q}` : ""}";
      globalThis.subjectId = id;
      globalThis.evaluations = 0;
      globalThis.bodyError = new Error("consumed body error");
      const loads = [];
      let A;
      ${
        cap
          ? `registerLoad({
        queries: ["${Q}"],
        boundModule: { default: {} },
        resolve: specifier => specifier === "./r.js" ? { key: id } : null,
        load(key, user, text) {
          if (key !== id) return null;
          loads.push({ user: user === null ? null : user.loader, text });
          if (user !== null) return null;
          A = require.cache[id];
          return ${fileRead ? "null" : `{ contents: ${JSON.stringify(mode === "invalid-json" ? "{bad" : text)}, loader: "${mode === "invalid-json" ? "json" : "js"}" }`};
        },
        require: () => require,
        compiled() {},
        keyOf: () => null,
        builtin: () => false,
      });`
          : ""
      }
      const ready = Promise.withResolvers();
      const held = Promise.withResolvers();
      let hookCalls = 0;
      Bun.plugin({
        name: "pending subject",
        setup(build) {
          build.onLoad({ filter: /\\/r\\.js$/ }, () => {
            hookCalls++;
            ready.resolve();
            return held.promise;
          });
        },
      });
      let state = "pending";
      let request;
      let requestErr;
      const outer = import(import.meta.dir + "/${via === "direct" ? "r.js" : "e.mjs"}${cap ? `?${Q}` : ""}").then(
        value => { state = "fulfilled"; request = value; },
        error => { state = "rejected"; requestErr = error; },
      );
      if (!await Promise.race([ready.promise.then(() => true), outer.then(() => false)]))
        throw new Error("the outer import did not reach the pending subject hook");
      const premise = { state, hookCalls, cacheAbsent: require.cache[id] === undefined, loads: loads.slice() };
      Bun.plugin.clearAll();
      let required;
      let innerErr;
      try { required = requirer.load(id); }
      catch (error) { innerErr = error; }
      ${!cap ? "A = globalThis.bodyModule;" : ""}
      const loadsAtRequireReturn = loads.slice();
      const children = () => requirer.children().map(child => ({ id: child.id, isA: child === A }));
      const immediate = {
        errorName: innerErr?.name ?? null,
        syntaxError: innerErr instanceof SyntaxError,
        errorIsBodyError: innerErr !== undefined && Object.is(innerErr, globalThis.bodyError),
        required: required ?? null,
        cacheAbsent: require.cache[id] === undefined,
        cacheIsA: A !== undefined && require.cache[id] === A,
        loaded: A?.loaded ?? null,
        exports: A?.exports ?? null,
        bodyIsA: A !== undefined && globalThis.bodyModule === A,
        evaluations: globalThis.evaluations,
        children: children(),${esText ? "\n        importerInRequire: globalThis.importerRan === true," : ""}
      };
      let repeatIsRequired = null;
      ${mode === "success" ? "repeatIsRequired = requirer.load(id) === required;" : ""}
      await setImmediate();
      const beforeRelease = state;
      ${release === "answers" ? `held.resolve({ contents: 'export default "original hook";', loader: "js" });` : 'held.reject(globalThis.hookError = new Error("hook failed"));'}
      await outer;
      await setImmediate();
      let later = null;
      ${
        throws || parseFail
          ? `let laterReqErr;
      let laterImpErr;
      try { requirer.load(id); } catch (error) { laterReqErr = error; }
      try { await import(id); } catch (error) { laterImpErr = error; }
      later = {
        requireErrorName: laterReqErr?.name ?? null,
        importErrorName: laterImpErr?.name ?? null,
        requireIsInner: laterReqErr !== undefined && Object.is(laterReqErr, innerErr),
        importIsInner: laterImpErr !== undefined && Object.is(laterImpErr, innerErr),
      };`
          : ""
      }
      report({
        premise,
        immediate,
        loadsAtRequireReturn,
        repeatIsRequired,
        beforeRelease,
        request: {
          state,
          errorName: requestErr?.name ?? null,
          syntaxError: requestErr instanceof SyntaxError,
          errorIsInner: requestErr !== undefined && Object.is(requestErr, innerErr),
          value: request?${ns}.default ?? null,
          defaultIsRequired: request !== undefined && request${ns}.default === required,${esText ? "\n          nsIsRequired: request !== undefined && request.ns === required," : ""}${
            release === "fails"
              ? `
          errorIsHookError: requestErr !== undefined && Object.is(requestErr, globalThis.hookError),
          errorMessage: requestErr?.message ?? null,`
              : ""
          }
        },
        later,
        after: {
          cacheAbsent: require.cache[id] === undefined,
          cacheIsA: A !== undefined && require.cache[id] === A,
          loaded: A?.loaded ?? null,
          exports: A?.exports ?? null,
          evaluations: globalThis.evaluations,
          children: children(),
          loads,
          hookCalls,
        },
      });
    `,
  };
}

async function runPendingTake(
  mode: PendingTake,
  release: "answers" | "fails" = "answers",
  via: "static" | "direct" = "static",
) {
  using dir = tempDir("commonjs-answer-pending-take", pendingTakeFiles(mode, true, release, via));
  return await run(String(dir), "cap.mjs", bunExe());
}

// Each value is official Bun 1.4.5's for the same held import and require with no table, r.js holding the text that the
// cap's table answers (pendingTakeFiles(mode, false)), or r.json holding its data, with the twin's paths given the key.
// Where the require's own record still stands, as in success, the import gets that record, not the hook's answer.
const pendingChildren = [{ id: `<dir>/r.js?${Q}`, isA: true }];
const pendingImmediate = {
  "invalid-json": { errorName: "SyntaxError", syntaxError: true, cacheAbsent: true, evaluations: 0, children: [] },
  "es-parse-fail": {
    errorName: "BuildMessage",
    syntaxError: false,
    errorIsBodyError: false,
    required: null,
    cacheAbsent: true,
    evaluations: 0,
    children: [],
  },
  "success": {
    errorName: null,
    syntaxError: false,
    errorIsBodyError: false,
    required: { answer: true },
    cacheAbsent: false,
    cacheIsA: true,
    loaded: true,
    exports: { answer: true },
    bodyIsA: true,
    evaluations: 1,
    children: pendingChildren,
  },
  "delete-success": {
    errorName: null,
    syntaxError: false,
    errorIsBodyError: false,
    required: { answer: true },
    cacheAbsent: true,
    cacheIsA: false,
    loaded: true,
    exports: { answer: true },
    bodyIsA: true,
    evaluations: 1,
    children: pendingChildren,
  },
  ...Object.fromEntries(
    (["throw", "delete-throw"] as const).map(mode => [
      mode,
      {
        errorName: "Error",
        syntaxError: false,
        errorIsBodyError: true,
        required: null,
        cacheAbsent: true,
        cacheIsA: false,
        loaded: true,
        exports: { partial: "kept" },
        bodyIsA: true,
        evaluations: 1,
        children: [],
      },
    ]),
  ),
} as Record<string, Rec>;
const hookAnswer = {
  state: "fulfilled",
  errorName: null,
  syntaxError: false,
  errorIsInner: false,
  value: "original hook",
  defaultIsRequired: false,
};
// A load that the hook's answer asks again, once no record of the require stands, answers null.
const hookAnswerLoads = [
  { user: null, text: 1 },
  { user: "js", text: 2 },
];

describe.concurrent("carrier N2 table text and data during Fetching/Pending", () => {
  test("invalid JSON table-data throws SyntaxError and removes the cache entry, and the outer import stays pending until originalRelease and takes the hook's answer, as official Bun does", async () => {
    const cap = await runPendingTake("invalid-json");
    expect(cap.record.premise).toEqual({ state: "pending", hookCalls: 1, cacheAbsent: true, loads: [] });
    expect(cap.record.immediate).toMatchObject(pendingImmediate["invalid-json"]);
    expect(cap.record.beforeRelease).toBe("pending");
    expect(cap.record.request).toEqual(hookAnswer);
    expect(cap.record.after).toMatchObject({
      cacheAbsent: false,
      evaluations: 0,
      children: [],
      loads: hookAnswerLoads,
      hookCalls: 1,
    });
    expect(cap.record.loadsAtRequireReturn).toEqual([{ user: null, text: 1 }]);
    expect(cap.stderr).toBe("");
    expect(cap.exitCode).toBe(0);
  });

  for (const mode of ["success", "delete-success"] as const) {
    const deleted = mode === "delete-success";
    test(`lazy CommonJS-text ${mode}: appends the captured module to parent.children once, does not resurrect a deleted cache entry, and leaves the outer import pending until originalRelease, which then takes ${deleted ? "the hook's answer, as official Bun does" : "the require's module that still stands"}`, async () => {
      const cap = await runPendingTake(mode);
      expect(cap.record.premise).toEqual({ state: "pending", hookCalls: 1, cacheAbsent: true, loads: [] });
      expect(cap.record.immediate).toEqual(pendingImmediate[mode]);
      expect(cap.record.repeatIsRequired).toBe(deleted ? null : true);
      expect(cap.record.beforeRelease).toBe("pending");
      expect(cap.record.request).toEqual(
        deleted
          ? hookAnswer
          : {
              state: "fulfilled",
              errorName: null,
              syntaxError: false,
              errorIsInner: false,
              value: { answer: true },
              defaultIsRequired: true,
            },
      );
      expect(cap.record.after).toEqual({
        cacheAbsent: false,
        cacheIsA: !deleted,
        loaded: true,
        exports: { answer: true },
        evaluations: 1,
        children: pendingChildren,
        loads: deleted ? hookAnswerLoads : [{ user: null, text: 1 }],
        hookCalls: 1,
      });
      expect(cap.stderr).toBe("");
      expect(cap.exitCode).toBe(0);
    });
  }

  for (const mode of ["throw", "delete-throw"] as const) {
    test(`lazy CommonJS-text ${mode}: preserves partial exports on the loaded module, removes it from require.cache and keeps it out of parent.children, and leaves the outer import pending until originalRelease, which then takes the hook's answer with no later error and no other evaluation, as official Bun does`, async () => {
      const cap = await runPendingTake(mode);
      expect(cap.record.premise).toEqual({ state: "pending", hookCalls: 1, cacheAbsent: true, loads: [] });
      expect(cap.record.immediate).toEqual(pendingImmediate[mode]);
      expect(cap.record.beforeRelease).toBe("pending");
      expect(cap.record.request).toEqual(hookAnswer);
      expect(cap.record.later).toEqual({
        requireErrorName: null,
        importErrorName: null,
        requireIsInner: false,
        importIsInner: false,
      });
      expect(cap.record.after).toEqual({
        cacheAbsent: false,
        cacheIsA: false,
        loaded: true,
        exports: { partial: "kept" },
        evaluations: 1,
        children: [],
        loads: hookAnswerLoads,
        hookCalls: 1,
      });
      expect(cap.stderr).toBe("");
      expect(cap.exitCode).toBe(0);
    });
  }

  for (const via of ["static", "direct"] as const) {
    test(`table ES text that fails to parse, ${via === "static" ? "imported through a static importer" : "imported directly"}: the require throws BuildMessage and makes no record, and the outer import stays pending until originalRelease and takes the hook's answer with no later error, as official Bun does`, async () => {
      const cap = await runPendingTake("es-parse-fail", "answers", via);
      expect(cap.record.premise).toEqual({ state: "pending", hookCalls: 1, cacheAbsent: true, loads: [] });
      expect(cap.record.immediate).toMatchObject(pendingImmediate["es-parse-fail"]);
      expect(cap.record.beforeRelease).toBe("pending");
      expect(cap.record.request).toEqual(hookAnswer);
      expect(cap.record.later).toEqual({
        requireErrorName: null,
        importErrorName: null,
        requireIsInner: false,
        importIsInner: false,
      });
      expect(cap.record.after).toMatchObject({
        cacheAbsent: false,
        evaluations: 0,
        children: [],
        loads: hookAnswerLoads,
        hookCalls: 1,
      });
      expect(cap.record.loadsAtRequireReturn).toEqual([{ user: null, text: 1 }]);
      expect(cap.stderr).toBe("");
      expect(cap.exitCode).toBe(0);
    });
  }

  for (const mode of ["invalid-json", "success", "delete-success", "throw", "delete-throw"] as const) {
    test(`${mode} with a failing hook: the import stays pending and is rejected with the hook's error, as official Bun does`, async () => {
      const cap = await runPendingTake(mode, "fails");
      const throws = mode === "throw" || mode === "delete-throw";
      expect(cap.record.premise).toEqual({ state: "pending", hookCalls: 1, cacheAbsent: true, loads: [] });
      if (mode === "invalid-json") expect(cap.record.immediate).toMatchObject(pendingImmediate[mode]);
      else expect(cap.record.immediate).toEqual(pendingImmediate[mode]);
      expect(cap.record.beforeRelease).toBe("pending");
      expect(cap.record.request).toEqual({
        state: "rejected",
        errorName: "Error",
        syntaxError: false,
        errorIsInner: false,
        errorIsHookError: true,
        errorMessage: "hook failed",
        value: null,
        defaultIsRequired: false,
      });
      expect(cap.record.later).toEqual(
        throws
          ? { requireErrorName: "Error", importErrorName: "Error", requireIsInner: false, importIsInner: false }
          : null,
      );
      const after = {
        cacheAbsent: mode !== "success",
        evaluations: mode === "invalid-json" ? 0 : 1,
        children: mode === "success" || mode === "delete-success" ? pendingChildren : [],
        loads: [{ user: null, text: 1 }],
        hookCalls: 1,
      };
      if (mode === "invalid-json") expect(cap.record.after).toMatchObject(after);
      else
        expect(cap.record.after).toEqual({
          ...after,
          cacheIsA: mode === "success",
          loaded: true,
          exports: throws ? { partial: "kept" } : { answer: true },
        });
      expect(cap.record.loadsAtRequireReturn).toEqual([{ user: null, text: 1 }]);
      expect(cap.stderr).toBe("");
      expect(cap.exitCode).toBe(0);
    });
  }
});

// A require that makes an ES module settles a held import through a static importer inside the require, so the held
// hook's later failure changes nothing. The module that the cap's table load sees (A) has no twin counterpart, since the
// twin's ES body has no `module` to name, so only the import's, the require's and the cache's own fields are compared.
test.concurrent("carrier ES text table answer with a failing hook: the static importer's held import settles inside the require with the require's module, as official Bun does", async () => {
  const twinFiles = pendingTakeFiles("es-text", false, "fails");
  const result = await pair({
    ...pendingTakeFiles("es-text", true, "fails"),
    // With no table, the twin's r.js holds the text that the cap's table answers; the cap's r.js must not be read.
    "twin.mjs": `import { writeFileSync } from "node:fs";\nwriteFileSync(import.meta.dir + "/r.js", ${JSON.stringify(twinFiles["r.js"])});\n${twinFiles["cap.mjs"]}`,
  });
  const twin = result.twin();
  const cap = result.cap();
  const settled = {
    state: "fulfilled",
    errorName: null,
    syntaxError: false,
    errorIsInner: false,
    value: { answer: true },
    defaultIsRequired: false,
    nsIsRequired: true,
    errorIsHookError: false,
    errorMessage: null,
  };
  const compared = (record: Rec) => {
    const immediate = record.immediate as Rec;
    const after = record.after as Rec;
    return {
      premise: record.premise,
      immediate: {
        errorName: immediate.errorName,
        required: immediate.required,
        cacheAbsent: immediate.cacheAbsent,
        evaluations: immediate.evaluations,
        children: immediate.children,
        importerInRequire: immediate.importerInRequire,
      },
      beforeRelease: record.beforeRelease,
      request: record.request,
      later: record.later,
      after: {
        cacheAbsent: after.cacheAbsent,
        evaluations: after.evaluations,
        children: after.children,
        hookCalls: after.hookCalls,
      },
    };
  };
  expect(compared(twin.record)).toEqual({
    premise: { state: "pending", hookCalls: 1, cacheAbsent: true, loads: [] },
    immediate: {
      errorName: null,
      required: { default: { answer: true } },
      cacheAbsent: false,
      evaluations: 1,
      children: [],
      importerInRequire: true,
    },
    beforeRelease: "fulfilled",
    request: settled,
    later: null,
    after: { cacheAbsent: false, evaluations: 1, children: [], hookCalls: 1 },
  });
  expect(compared(cap.record)).toEqual(compared(twin.record));
  expect(cap.record.loadsAtRequireReturn).toEqual([{ user: null, text: 1 }]);
  expect((cap.record.after as Rec).loads).toEqual([{ user: null, text: 1 }]);
  expect({ stderr: twin.stderr, exitCode: twin.exitCode }).toEqual({ stderr: "", exitCode: 0 });
  expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
});

test.concurrent("carrier N2 FileRead boundary: an undecided require whose table.load returns null leaves the outer import pending until originalRelease, as official Bun does", async () => {
  const result = await pair({
    ...pendingTakeFiles("file-read"),
    "twin.mjs": pendingTakeFiles("file-read", false)["cap.mjs"],
  });
  const twin = result.twin();
  const cap = result.cap();
  expect(twin.record.premise).toEqual({ state: "pending", hookCalls: 1, cacheAbsent: true, loads: [] });
  expect(cap.record.premise).toEqual(twin.record.premise);
  expect(twin.record.beforeRelease).toBe("pending");
  expect(cap.record.beforeRelease).toBe(twin.record.beforeRelease);
  expect(twin.record.immediate).toEqual({
    errorName: null,
    syntaxError: false,
    errorIsBodyError: false,
    required: { answer: true },
    cacheAbsent: false,
    cacheIsA: true,
    loaded: true,
    exports: { answer: true },
    bodyIsA: true,
    evaluations: 1,
    children: [{ id: "<dir>/r.js", isA: true }],
  });
  expect(unkeyed(cap.record.immediate)).toEqual(twin.record.immediate);
  expect(twin.record.request).toMatchObject({ state: "fulfilled", value: "original hook", defaultIsRequired: false });
  expect(cap.record.request).toMatchObject({ state: "fulfilled", value: { answer: true }, defaultIsRequired: true });
  const { loads, ...after } = cap.record.after as Rec;
  const { loads: nativeLoads, ...nativeAfter } = twin.record.after as Rec;
  expect(unkeyed(after)).toEqual(nativeAfter);
  expect(nativeLoads).toEqual([]);
  expect(loads).toEqual([{ user: null, text: 1 }]);
  expect({ stderr: twin.stderr, exitCode: twin.exitCode }).toEqual({ stderr: "", exitCode: 0 });
  expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
});

test.concurrent("compiled-builtin Condition 2: plain-named embedded CommonJS import and require bypass a catch-all user onLoad hook with a live null-answering table, from the embedded runner and a keyed module, as official Bun does", async () => {
  const host = async (cap: boolean, exe: string) => {
    using dir = tempDir("commonjs-answer-compiled-builtin", {
      "r.js": body("{ answer: true }"),
      "embedded-runner.cjs": `
        const { dirname } = require("node:path");
        const { pathToFileURL } = require("node:url");
        globalThis.embedded = {
          root: dirname(Bun.main).replaceAll("\\\\", "/"),
          async run(target) {
            const ns = await import(target);
            const required = require(target);
            return { ns, required };
          },
        };
        import(pathToFileURL(process.argv.at(-2)).href).catch(error => {
          console.error(error);
          process.exitCode = 1;
        });
      `,
      "keyed.mjs": `
        import { createRequire } from "node:module";
        const require = createRequire(import.meta.url);
        export async function run(target) {
          const ns = await import(target);
          const required = require(target);
          return { ns, required };
        }
      `,
      "child.mjs": `
        import { createRequire } from "node:module";
        ${cap ? 'import { registerLoad } from "bun:loader";' : ""}
        const require = createRequire(import.meta.url);
        ${
          cap
            ? `registerLoad({
          queries: ["${Q}"],
          boundModule: { default: {} },
          resolve: () => null,
          load: () => null,
          require: () => require,
          compiled() {},
          keyOf: () => null,
          builtin: () => false,
        });`
            : ""
        }
        const keyed = await import(import.meta.dir + "/keyed.mjs${cap ? `?${Q}` : ""}");
        let hookCalls = 0;
        Bun.plugin({
          name: "unexpected embedded load",
          setup(build) {
            build.onLoad({ filter: /.*/ }, () => {
              hookCalls++;
              return { loader: "object", exports: { unexpectedHookAnswer: true } };
            });
          },
        });
        const target = globalThis.embedded.root + "/r.js";
        const route = process.argv.at(-1);
        const { ns, required } = await (route === "runner" ? globalThis.embedded : keyed).run(target);
        const cached = require.cache[target];
        console.log(JSON.stringify({
          route,
          target,
          hookCalls,
          evaluations: globalThis.evaluations ?? 0,
          required,
          namespace: { keys: Object.keys(ns).sort(), answer: ns.answer, defaultIsRequired: ns.default === required },
          cache: cached ? {
            id: cached.id,
            filename: cached.filename,
            loaded: cached.loaded,
            exportsAreRequired: cached.exports === required,
          } : null,
        }));
      `,
    });
    const cwd = String(dir);
    await using compiler = Bun.spawn({
      cmd: [exe, "build", "--compile", "--format=cjs", "--outfile", "./embedded-runner", "./embedded-runner.cjs", "./r.js"],
      cwd,
      env: bunEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      compiler.stdout.text(),
      compiler.stderr.text(),
      compiler.exited,
    ]);
    expect({ stderr, exitCode }, stdout).toEqual({ stderr: "", exitCode: 0 });
    const records: Run[] = [];
    for (const route of ["runner", "keyed"])
      records.push(await run(cwd, join(cwd, "child.mjs"), join(cwd, "embedded-runner"), [], [route]));
    return records;
  };
  const twin = await host(false, await officialTwinExe());
  const cap = await host(true, bunExe());
  for (const [index, route] of ["runner", "keyed"].entries()) {
    const native = twin[index];
    const target = native.record.target;
    expect(native.record).toEqual({
      route,
      target,
      hookCalls: 0,
      evaluations: 1,
      required: { answer: true },
      namespace: { keys: ["answer", "default"], answer: true, defaultIsRequired: true },
      cache: { id: target, filename: target, loaded: true, exportsAreRequired: true },
    });
    expect(cap[index].record).toEqual(native.record);
    expect({ stderr: native.stderr, exitCode: native.exitCode }).toEqual({ stderr: "", exitCode: 0 });
    expect({ stderr: cap[index].stderr, exitCode: cap[index].exitCode }).toEqual({ stderr: "", exitCode: 0 });
  }
});

test.concurrent("qualifying take with deleted cache entry runs Bun's own keyed file read under load's text number, preserves table.require dependency identity, and does not ask load again", async () => {
  const result = await pair({
    "dep.cjs": `globalThis.depRuns = (globalThis.depRuns ?? 0) + 1;\nmodule.exports = { dep: true, run: globalThis.depRuns };\n`,
    "r.cjs": `globalThis.targetRuns = (globalThis.targetRuns ?? 0) + 1;\nconst dep = require("./dep.cjs");\nmodule.exports = { run: globalThis.targetRuns, dep };\n`,
    "twin.mjs": `
      import { createRequire } from "node:module";
      import { report } from "./observe.mjs";
      const require = createRequire(import.meta.url);
      const rPath = import.meta.dir + "/r.cjs";
      const depPath = import.meta.dir + "/dep.cjs";
      const pending = import(rPath);
      const inner = require(rPath);
      delete require.cache[rPath];
      const ns = await pending;
      const directDep = require(depPath);
      report({
        targetRuns: globalThis.targetRuns ?? 0,
        depRuns: globalThis.depRuns ?? 0,
        names: Object.keys(ns).sort(),
        innerRun: inner.run,
        importedRun: ns.default?.run,
        defaultIsInner: ns.default === inner,
        importedDepIsInnerDep: ns.default?.dep === inner.dep,
        importedDepIsDirectDep: ns.default?.dep === directDep,
        cacheHasEntry: rPath in require.cache,
        cacheExportsAreDefault: require.cache[rPath]?.exports === ns.default,
      });
    `,
    "cap.mjs": `
      import { registerLoad } from "bun:loader";
      import { readFileSync } from "node:fs";
      import { createRequire } from "node:module";
      import { report } from "./observe.mjs";
      const require = createRequire(import.meta.url);
      const rPath = import.meta.dir + "/r.cjs";
      const depPath = import.meta.dir + "/dep.cjs";
      const rKey = rPath + "?${Q}";
      const depKey = depPath + "?${Q}";
      const tableCalls = [];
      let inner = null;
      const boundRequire = specifier => require(specifier === "./dep.cjs" ? depKey : specifier);
      const runCjs = file => {
        const module = { exports: {} };
        new Function("module", "exports", "require", readFileSync(file, "utf8"))(module, module.exports, boundRequire);
        return module.exports;
      };
      registerLoad({
        queries: ["${Q}"],
        boundModule: { default: {} },
        resolve: specifier => (specifier === "./dep.cjs" ? { key: depKey } : null),
        load(key, user, text) {
          tableCalls.push({ fn: "load", key, text, user: user ? (user.loader ?? "decision") : null });
          if (key === depKey) return { loader: "commonjs", exports: runCjs(depPath) };
          if (key !== rKey) return null;
          if (text === 1) {
            inner = require(rKey);
            delete require.cache[rKey];
            return { loader: "commonjs", exports: inner, namespace: { handedOnly: true } };
          }
          return { loader: "commonjs", exports: runCjs(rPath) };
        },
        require(key) {
          tableCalls.push({ fn: "require", key });
          return boundRequire;
        },
        compiled(key, text) {
          tableCalls.push({ fn: "compiled", key, text });
        },
        keyOf: () => null,
        builtin: () => false,
      });
      const ns = await import(rKey);
      const directDep = require(depKey);
      report({
        targetRuns: globalThis.targetRuns ?? 0,
        depRuns: globalThis.depRuns ?? 0,
        names: Object.keys(ns).sort(),
        innerRun: inner.run,
        importedRun: ns.default?.run,
        defaultIsInner: ns.default === inner,
        importedDepIsInnerDep: ns.default?.dep === inner.dep,
        importedDepIsDirectDep: ns.default?.dep === directDep,
        cacheHasEntry: rKey in require.cache,
        cacheExportsAreDefault: require.cache[rKey]?.exports === ns.default,
        tableCalls,
      });
    `,
  });
  const twin = result.twin();
  const cap = result.cap();
  const { tableCalls, ...capRecord } = cap.record;
  expect(twin.record).toEqual({
    targetRuns: 2,
    depRuns: 1,
    names: ["default", "dep", "run"],
    innerRun: 1,
    importedRun: 2,
    defaultIsInner: false,
    importedDepIsInnerDep: true,
    importedDepIsDirectDep: true,
    cacheHasEntry: true,
    cacheExportsAreDefault: true,
  });
  expect(capRecord).toEqual(twin.record);
  expect(tableCalls).toEqual([
    { fn: "load", key: `<dir>/r.cjs?${Q}`, text: 1, user: null },
    { fn: "load", key: `<dir>/r.cjs?${Q}`, text: 2, user: null },
    { fn: "load", key: `<dir>/dep.cjs?${Q}`, text: 1, user: null },
    { fn: "compiled", key: `<dir>/r.cjs?${Q}`, text: 1 },
    { fn: "require", key: `<dir>/r.cjs?${Q}` },
  ]);
  expect({ stderr: twin.stderr, exitCode: twin.exitCode }).toEqual({ stderr: "", exitCode: 0 });
  expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
});

// Control only: under a forwarding table, a user hook's answer stands on an empty cache entry (unmade or deleted made
// key) without entering the commonjs-answer take own-read branch.
describe.concurrent("deleted-entry user-hook control under a forwarding load table", () => {
  const cases = [
    { name: "unmade key, settled hook", makeFirst: false, pending: false },
    { name: "made key after delete, settled hook", makeFirst: true, pending: false },
    { name: "made key after delete, pending hook", makeFirst: true, pending: true },
  ] as const;

  for (const { name, makeFirst, pending } of cases) {
    test(name, async () => {
      const child = (cap: boolean) => `
        ${cap ? 'import { registerLoad } from "bun:loader";' : ""}
        import { readFileSync } from "node:fs";
        import { createRequire } from "node:module";
        import { report } from "./observe.mjs";
        const require = createRequire(import.meta.url);
        const rPath = import.meta.dir + "/r.cjs";
        const id = rPath${cap ? ` + "?${Q}"` : ""};
        const tableCalls = [];
        let hookCalls = 0;
        ${
          cap
            ? `const runCjs = file => {
          const module = { exports: {} };
          new Function("module", "exports", readFileSync(file, "utf8"))(module, module.exports);
          return module.exports;
        };
        registerLoad({
          queries: ["${Q}"],
          boundModule: { default: {} },
          resolve: () => null,
          load(key, user, text) {
            tableCalls.push({ fn: "load", key, text, user: user ? (user.loader ?? "decision") : null });
            if (user !== null) return user;
            if (key !== id) return null;
            return { loader: "commonjs", exports: runCjs(rPath) };
          },
          require: key => createRequire(key.split("?")[0]),
          compiled(key, text) {
            tableCalls.push({ fn: "compiled", key, text });
          },
          keyOf: () => null,
          builtin: () => false,
        });`
            : ""
        }
        let first = null;
        ${makeFirst ? "first = require(id);\ndelete require.cache[id];" : ""}
        const hookEntered = Promise.withResolvers();
        const hookAnswer = Promise.withResolvers();
        Bun.plugin({
          name: "deleted-entry-user-hook-control",
          setup(build) {
            build.onLoad({ filter: /\\/r\\.cjs(\\?${Q})?$/ }, () => {
              hookCalls++;
              hookEntered.resolve();
              return ${pending ? "hookAnswer.promise" : '{ loader: "object", exports: { from: "hook" } }'};
            });
          },
        });
        const request = import(id);
        ${pending ? 'await hookEntered.promise;\nhookAnswer.resolve({ loader: "object", exports: { from: "hook" } });' : ""}
        const ns = await request;
        report({
          first,
          evaluations: globalThis.evaluations ?? 0,
          hookCalls,
          names: Object.keys(ns).sort(),
          from: ns.from,
          defaultValue: ns.default,
          ${cap ? "tableCalls," : ""}
        });
      `;
      const result = await pair({
        "r.cjs": body('{ from: "file" }'),
        "twin.mjs": child(false),
        "cap.mjs": child(true),
      });
      const twin = result.twin();
      const cap = result.cap();
      const { tableCalls, ...capRecord } = cap.record;
      expect(twin.record).toEqual({
        first: makeFirst ? { from: "file" } : null,
        evaluations: makeFirst ? 1 : 0,
        hookCalls: 1,
        names: ["from"],
        from: "hook",
      });
      expect(capRecord).toEqual(twin.record);
      expect(tableCalls).toEqual(
        makeFirst
          ? [
              { fn: "load", key: `<dir>/r.cjs?${Q}`, text: 1, user: null },
              { fn: "load", key: `<dir>/r.cjs?${Q}`, text: 2, user: "object" },
            ]
          : [{ fn: "load", key: `<dir>/r.cjs?${Q}`, text: 1, user: "object" }],
      );
      expect({ stderr: twin.stderr, exitCode: twin.exitCode }).toEqual({ stderr: "", exitCode: 0 });
      expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
    });
  }
});

// A user's hook holds an import of r.cjs; during the hold a require of the same file runs, and then the held hook
// answers or fails. Each ask of the hook gets its own numbered answer. The cap's load table hands a user hook's decision
// back unchanged and answers an undecided fetch with commonjs of the file's body, as Oh My Pi's loadForLoad does, or,
// where the cell says so, with null, so that Bun reads the file itself.
const heldImportChild = String.raw`
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { report } from "./observe.mjs";
const { cap, via, kind, release, removal = "none", table = "forward" } = globalThis.cell;
const require = createRequire(import.meta.url);
const path = import.meta.dir + "/r.cjs";
const id = path + (cap ? "?omp-context=1" : "");
const trace = (globalThis.trace = []);
const loads = [];
if (cap) {
  const { registerLoad } = await import("bun:loader");
  registerLoad({
    queries: ["omp-context=1"],
    boundModule: { default: {} },
    resolve: () => null,
    load(key, user) {
      loads.push(user === null ? null : (user.loader ?? "decision"));
      if (user !== null) return user;
      if (key !== id || table === "null") return null;
      const module = { exports: {} };
      new Function("module", "exports", readFileSync(path, "utf8"))(module, module.exports);
      return { loader: "commonjs", exports: module.exports };
    },
    require: key => createRequire(key.split("?")[0]),
    compiled() {},
    keyOf: () => null,
    builtin: () => false,
  });
}
let entry = id;
if (via === "static") {
  entry = import.meta.dir + "/e.mjs";
  writeFileSync(entry, "import * as ns from " + JSON.stringify(id) + ';\nglobalThis.trace.push("importer body");\nexport { ns };\n');
}
let asks = 0;
let held;
const asked = Promise.withResolvers();
Bun.plugin({
  name: "held import",
  setup(build) {
    build.onLoad({ filter: /\/r\.cjs(\?.*)?$/ }, () => {
      const n = ++asks;
      trace.push("ask" + n);
      if (n === 1) {
        held = Promise.withResolvers();
        asked.resolve();
        return held.promise;
      }
      const thrown = kind === "textthrow" ? "throw new Error(" + JSON.stringify("hook" + n + " body") + ");\n" : "";
      return {
        contents: "globalThis.trace.push(" + JSON.stringify("run" + n) + ");\n" + thrown + "export const from = " + JSON.stringify("hook" + n) + ";\n",
        loader: "js",
      };
    });
  },
});
// build.module() with clearAll() removes both the key's registry entry and its require.cache entry: no plugin can
// remove the entry alone.
const removeEntry = () => {
  Bun.plugin({
    name: "remove",
    setup(build) {
      build.module(id, () => ({ exports: { virtual: true }, loader: "object" }));
    },
  });
  Bun.plugin.clearAll();
};
const failure = error => ({ name: error?.name ?? null, message: String(error?.message ?? error) });
let state = "pending";
let outcome = null;
let namespace;
const request = import(entry).then(
  ns => {
    namespace = via === "static" ? ns.ns : ns;
    state = "fulfilled";
    outcome = { from: namespace.from };
    trace.push("settled");
  },
  error => {
    state = "rejected";
    outcome = { error: failure(error) };
    trace.push("settled");
  },
);
await asked.promise;
if (removal === "before") removeEntry();
if (kind === "body") Bun.plugin.clearAll();
trace.push("require(");
let required;
let requireOutcome;
try {
  required = require(id);
  requireOutcome = { from: required.from };
} catch (error) {
  requireOutcome = { error: failure(error) };
}
trace.push(")");
if (removal === "after") removeEntry();
if (removal === "delete") delete require.cache[id];
// No event marks an import that is still pending; one task turn lets a settlement that the require caused run first.
const turn = Promise.withResolvers();
setTimeout(turn.resolve, 0);
await turn.promise;
const beforeRelease = state;
const cacheAtRelease = id in require.cache;
trace.push("release");
if (release === "answers")
  held.resolve({ contents: 'globalThis.trace.push("run1");\nexport const from = "hook1";\n', loader: "js" });
else held.reject(new Error("hook1 failed"));
await request;
report({
  require: requireOutcome,
  beforeRelease,
  state,
  outcome,
  sameObject: required !== undefined && (required === namespace || required === namespace?.default),
  asks,
  trace,
  ...(removal === "none" ? {} : { cacheAtRelease }),
  loads,
});
`;

function heldImport(cell: Record<string, string>) {
  return pair({
    "r.cjs": 'globalThis.trace.push("body");\nmodule.exports = { from: "body" };\n',
    "held.mjs": heldImportChild,
    "twin.mjs": `globalThis.cell = ${JSON.stringify({ ...cell, cap: false })};\nawait import("./held.mjs");\n`,
    "cap.mjs": `globalThis.cell = ${JSON.stringify({ ...cell, cap: true })};\nawait import("./held.mjs");\n`,
  });
}

// The require's hook answer makes an ES module: a static importer settles inside the require, and a direct import
// waits for its own hook, as in official Bun. Bun's own module loader gives each of these values.
describe.concurrent("a require that a user's hook answers while that hook holds an import, under a forwarding load table", () => {
  const directTrace = ["ask1", "require(", "ask2", "run2", ")", "release", "settled"];
  const cases = [
    {
      name: "direct import, the held hook fails after the require: the import is rejected with the held hook's error",
      cell: { via: "direct", kind: "text", release: "fails" },
      record: {
        require: { from: "hook2" },
        beforeRelease: "pending",
        state: "rejected",
        outcome: { error: { name: "Error", message: "hook1 failed" } },
        sameObject: false,
        asks: 2,
        trace: directTrace,
      },
    },
    {
      name: "direct import, the require's body throws and the held hook answers: the import is rejected with the body's error",
      cell: { via: "direct", kind: "textthrow", release: "answers" },
      record: {
        require: { error: { name: "Error", message: "hook2 body" } },
        beforeRelease: "pending",
        state: "rejected",
        outcome: { error: { name: "Error", message: "hook2 body" } },
        sameObject: false,
        asks: 2,
        trace: directTrace,
      },
    },
    {
      name: "static importer, the held hook fails after the require: the import is fulfilled with the require's module",
      cell: { via: "static", kind: "text", release: "fails" },
      record: {
        require: { from: "hook3" },
        beforeRelease: "fulfilled",
        state: "fulfilled",
        outcome: { from: "hook3" },
        sameObject: true,
        asks: 3,
        trace: ["ask1", "require(", "ask2", "ask3", "run3", "importer body", ")", "settled", "release"],
      },
    },
  ] as const;

  for (const { name, cell, record } of cases) {
    test(name, async () => {
      const result = await heldImport(cell);
      const twin = result.twin();
      const cap = result.cap();
      const { loads: twinLoads, ...twinRecord } = twin.record;
      const { loads, ...capRecord } = cap.record;
      expect(twinLoads).toEqual([]);
      expect(twinRecord).toEqual(record);
      expect(capRecord).toEqual(twinRecord);
      expect((loads as unknown[]).length > 0 && (loads as unknown[]).every(user => user === "js")).toBe(true);
      expect({ stderr: twin.stderr, exitCode: twin.exitCode }).toEqual({ stderr: "", exitCode: 0 });
      expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
    });
  }
});

// No hook answers the require, so the table's commonjs answer makes the load's own record, a CommonJS module: the held
// import takes its own hook's answer or error, as in official Bun, except that a load's own record standing at settle
// answers in place of the hook's value. build.module() drops the record with the entry, so only a removal before the
// require leaves it standing; there official Bun still gives the hook's value. The require's take does not reach the
// held import, so once its entry is removed its hook's decision is served without asking `load` again. A table's null
// answer makes no key, so the record of the same require read by Bun itself is no load's record, and the held hook's
// answer stands, as in official Bun: the two removals before the require differ only in that answer.
describe.concurrent("a static import that a user's hook holds, a require that reads the file, and build.module() removing the key's entry", () => {
  const hookTrace = ["ask1", "require(", "body", ")", "release", "run1", "importer body", "settled"];
  const failedTrace = ["ask1", "require(", "body", ")", "release", "settled"];
  const answered = { state: "fulfilled", outcome: { from: "hook1" }, trace: hookTrace };
  const failed = { state: "rejected", outcome: { error: { name: "Error", message: "hook1 failed" } }, trace: failedTrace };
  const cases = [
    {
      name: "removal after the require made the record: the record is gone and the held hook's answer stands",
      cell: { via: "static", kind: "body", release: "answers", removal: "after" },
      twin: { ...answered, cacheAtRelease: false },
      cap: {},
      loads: [null],
    },
    {
      name: "removal after the require made the record, the held hook fails: the import is rejected with the hook's error",
      cell: { via: "static", kind: "body", release: "fails", removal: "after" },
      twin: { ...failed, cacheAtRelease: false },
      cap: {},
      loads: [null],
    },
    {
      name: "the record deleted from require.cache after the require made it, the table answering, so a load made the key: no record stands at release and the held hook's answer stands",
      cell: { via: "static", kind: "body", release: "answers", removal: "delete" },
      twin: { ...answered, cacheAtRelease: false },
      cap: {},
      loads: [null, "js"],
    },
    {
      name: "removal before the require made the record, the table answering, so a load made the key: the load's own record stands and answers in place of the held hook's value",
      cell: { via: "static", kind: "body", release: "answers", removal: "before" },
      twin: { ...answered, cacheAtRelease: true },
      cap: { outcome: { from: "body" }, sameObject: true, trace: ["ask1", "require(", "body", ")", "release", "importer body", "settled"] },
      loads: [null],
    },
    {
      name: "removal before a require that Bun's own read answered, the table answering null, which makes no key: the held hook's answer stands, as in Bun",
      cell: { via: "static", kind: "body", release: "answers", removal: "before", table: "null" },
      twin: { ...answered, cacheAtRelease: true },
      cap: {},
      loads: [null],
    },
    {
      name: "removal before the require made the record, the held hook fails: the import is rejected with the hook's error",
      cell: { via: "static", kind: "body", release: "fails", removal: "before" },
      twin: { ...failed, cacheAtRelease: true },
      cap: {},
      loads: [null],
    },
  ] as const;

  for (const { name, cell, twin: twinWant, cap: capWant, loads: loadsWant } of cases) {
    test(name, async () => {
      const result = await heldImport(cell);
      const twin = result.twin();
      const cap = result.cap();
      const { loads: twinLoads, ...twinRecord } = twin.record;
      const { loads, ...capRecord } = cap.record;
      const twinExpected = {
        require: { from: "body" },
        beforeRelease: "pending",
        sameObject: false,
        asks: 1,
        ...twinWant,
      };
      expect(twinLoads).toEqual([]);
      expect(twinRecord).toEqual(twinExpected);
      expect(capRecord).toEqual({ ...twinExpected, ...capWant });
      expect(loads).toEqual(loadsWant);
      expect({ stderr: twin.stderr, exitCode: twin.exitCode }).toEqual({ stderr: "", exitCode: 0 });
      expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
    });
  }
});

// Only the load's current own CommonJS module of a made key answers in place of a user hook's decision, by identity
// (loader.d.ts, TableAnswer and registerLoad). Any other module in Bun's require cache, one that user code made, moved
// from another key or let an answer adopt, or one that makeModuleRecord gave, follows Bun's own order: the hook's
// module answers and that module stays. The cap's table forwards a user decision and otherwise answers the commonjs
// shape of the key's file, which it runs itself; each case installs its user hook after the requests that make its
// modules, so that no hook decides them.
const ownHook = String.raw`
export const rFilter = /\/r\.cjs(?:\?omp-context=1)?$/;
export const dFilter = /\/d\.json(?:\?omp-context=1)?$/;
export const tFilter = /\/t\.(?:cjs|mjs)(?:\?omp-context=1)?$/;
export const hookPaths = [];
export function decide(answer, filter = rFilter) {
  Bun.plugin({
    name: "deciding hook",
    setup(build) {
      build.onLoad({ filter }, args => {
        hookPaths.push(args.path);
        return answer();
      });
    },
  });
}
export const failure = error => ({ error: { name: error?.name ?? null, message: error?.message ?? String(error) } });
export async function outcome(promise) {
  try {
    const ns = await promise;
    return { names: Object.keys(ns).sort(), from: ns.from ?? null, value: ns.default };
  } catch (error) {
    return failure(error);
  }
}
`;
const ownTable = String.raw`
import { registerLoad } from "bun:loader";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
export const calls = [];
export function evaluate(path) {
  const module = { exports: {} };
  new Function("module", "exports", readFileSync(path, "utf8"))(module, module.exports);
  return module.exports;
}
export function register(answer = key => ({ loader: "commonjs", exports: evaluate(key.split("?")[0]) }), resolve = () => null) {
  return registerLoad({
    queries: ["omp-context=1"],
    boundModule: { default: {} },
    resolve,
    load(key, user, text) {
      calls.push({ fn: "load", key, text, user: user ? (user.loader ?? "decision") : null });
      return user !== null ? user : answer(key, text);
    },
    require: key => createRequire(key.split("?")[0]),
    compiled(key, text) {
      calls.push({ fn: "compiled", key, text });
      globalThis.atCompiled?.();
    },
    keyOf: () => null,
    builtin: () => false,
  });
}
`;
const ownFiles = {
  "r.cjs": `globalThis.evaluations = (globalThis.evaluations ?? 0) + 1;\nmodule.exports = { from: "file", run: globalThis.evaluations };\n`,
  "o.cjs": `module.exports = { from: "other" };\n`,
  "hook.mjs": ownHook,
  "own-table.mjs": ownTable,
};
type OwnLoadCall = { fn: "load"; key: string; text: number; user: string | null };
const ownLoad = (file: string, text: number, user: string | null = null): OwnLoadCall => ({
  fn: "load",
  key: `<dir>/${file}?${Q}`,
  text,
  user,
});

/** Runs cap.mjs alone, for a case of the load's contract that Bun's own requests, which have no table, cannot make. */
async function capAlone(files: Record<string, string>) {
  using dir = tempDir("commonjs-answer", { "observe.mjs": observe, "table.mjs": capTable, ...files });
  return await run(String(dir), "cap.mjs", bunExe());
}

describe.concurrent("a made key's hook-decided import beside another module than the load's own", () => {
  type OtherModuleCase = {
    name: string;
    prepare: (cap: boolean) => string;
    during?: string;
    table?: string;
    evaluations: number;
    loaded: boolean;
    calls: OwnLoadCall[];
  };
  const cases: OtherModuleCase[] = [
    {
      name: "a module user code made, marked loaded and placed before the import",
      prepare: () => "require(id);\nplaced = placeB(true);",
      evaluations: 1,
      loaded: true,
      calls: [ownLoad("r.cjs", 1)],
    },
    {
      name: "a module user code made, not marked loaded and placed before the import",
      prepare: () => "require(id);\nplaced = placeB(false);",
      evaluations: 1,
      loaded: false,
      calls: [ownLoad("r.cjs", 1)],
    },
    {
      name: "a module user code made, marked loaded and placed over the load's own while the hook's answer is pending",
      prepare: () => "require(id);",
      during: "placed = placeB(true);",
      evaluations: 1,
      loaded: true,
      calls: [ownLoad("r.cjs", 1)],
    },
    {
      name: "a module user code made, not marked loaded and placed over the load's own while the hook's answer is pending",
      prepare: () => "require(id);",
      during: "placed = placeB(false);",
      evaluations: 1,
      loaded: false,
      calls: [ownLoad("r.cjs", 1)],
    },
    {
      name: "a module user code made and placed after the load's own was deleted, while the hook's answer is pending",
      prepare: () => "require(id);\ndelete require.cache[id];",
      during: "placed = placeB(true);",
      evaluations: 1,
      loaded: true,
      calls: [ownLoad("r.cjs", 1), ownLoad("r.cjs", 2, "object")],
    },
    {
      name: "another key's require-made module moved under the key after the load's own was deleted, while the hook's answer is pending",
      prepare: () => "require(id);\nrequire(otherId);\ndelete require.cache[id];",
      during: "placed = require.cache[otherId];\nrequire.cache[id] = placed;",
      evaluations: 1,
      loaded: true,
      calls: [ownLoad("r.cjs", 1), ownLoad("o.cjs", 1), ownLoad("r.cjs", 2, "object")],
    },
    {
      name: "the load's first module put back after the key was deleted and a second require made another",
      prepare: () =>
        "require(id);\nconst first = require.cache[id];\ndelete require.cache[id];\nrequire(id);\nplaced = first;\nrequire.cache[id] = first;",
      evaluations: 2,
      loaded: true,
      calls: [ownLoad("r.cjs", 1), ownLoad("r.cjs", 2)],
    },
    {
      name: "another key's require-made module that an import's matching exports adopted, deleted and put back",
      prepare: () =>
        "require(otherId);\nplaced = require.cache[otherId];\nrequire.cache[id] = placed;\nawait import(id);\ndelete require.cache[id];\nrequire.cache[id] = placed;",
      table: 'key => ({ loader: "commonjs", exports: key === id ? require.cache[id].exports : evaluate(key.split("?")[0]) })',
      evaluations: 0,
      loaded: true,
      calls: [ownLoad("o.cjs", 1), ownLoad("r.cjs", 1)],
    },
    {
      name: "a makeModuleRecord record, marked loaded and placed (the twin places a module user code made)",
      prepare: cap =>
        cap
          ? "placed = makeModuleRecord(id, null);\nplaced.exports = { stale: true };\nplaced.loaded = true;\nrequire.cache[id] = placed;"
          : "placed = placeB(true);",
      evaluations: 0,
      loaded: true,
      calls: [],
    },
  ];
  const child = (cap: boolean, c: OtherModuleCase) => `
    import Module, { createRequire } from "node:module";
    import { report } from "./observe.mjs";
    import { decide, hookPaths, outcome } from "./hook.mjs";
    ${cap ? 'import { makeModuleRecord } from "bun:loader";\nimport { calls, evaluate, register } from "./own-table.mjs";' : ""}
    const require = createRequire(import.meta.url);
    const query = ${JSON.stringify(cap ? `?${Q}` : "")};
    const path = import.meta.dir + "/r.cjs";
    const id = path + query;
    const otherId = import.meta.dir + "/o.cjs" + query;
    ${cap ? `register(${c.table ?? ""});` : ""}
    let placed = null;
    const placeB = loaded => {
      const B = new Module(id);
      B.filename = path;
      B.exports = { stale: true };
      B.loaded = loaded;
      require.cache[id] = B;
      return B;
    };
    ${c.prepare(cap)}
    const entered = Promise.withResolvers();
    const answer = Promise.withResolvers();
    decide(() => {
      entered.resolve();
      return ${c.during ? "answer.promise" : '{ loader: "object", exports: { from: "hook" } }'};
    });
    const request = outcome(import(id));
    ${c.during ? `await entered.promise;\n${c.during}\nanswer.resolve({ loader: "object", exports: { from: "hook" } });` : ""}
    const result = await request;
    report({
      names: result.names ?? null,
      from: result.from ?? null,
      error: result.error ?? null,
      hookCalls: hookPaths.length,
      evaluations: globalThis.evaluations ?? 0,
      cacheIsPlaced: require.cache[id] === placed,
      placedLoaded: placed?.loaded ?? null,
      ${cap ? "calls," : ""}
    });
  `;
  for (const c of cases) {
    test(`${c.name}: the hook's module answers and the placed module stays, as in Bun`, async () => {
      const result = await pair({ ...ownFiles, "twin.mjs": child(false, c), "cap.mjs": child(true, c) });
      const expected = {
        names: ["from"],
        from: "hook",
        error: null,
        hookCalls: 1,
        evaluations: c.evaluations,
        cacheIsPlaced: true,
        placedLoaded: c.loaded,
      };
      const twin = result.twin();
      expect(twin.record).toEqual(expected);
      const cap = result.cap();
      const { calls, ...got } = cap.record;
      expect(got).toEqual(expected);
      expect(calls).toEqual(c.calls);
      expect({ stderr: twin.stderr, exitCode: twin.exitCode }).toEqual({ stderr: "", exitCode: 0 });
      expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
    });
  }
});

// Where the record is the load's current own module, the hook still runs and its errors fail the import, but the record
// answers and no table is asked; Bun's own import, which has no load, gets the hook's module.
describe.concurrent("a made key's hook-decided import of the load's current own CommonJS module", () => {
  const hooks = {
    "an object answer": {
      answer: '({ loader: "object", exports: { from: "hook" } })',
      native: { names: ["from"], from: "hook", error: null },
    },
    "ES module text": {
      answer: `({ contents: 'export const from = "hook";', loader: "js" })`,
      native: { names: ["from"], from: "hook", error: null },
    },
    "a throw": {
      answer: '(() => { throw new Error("hook threw"); })()',
      native: { names: null, from: null, error: { name: "Error", message: "hook threw" } },
    },
  } as const;
  type OwnRecordCase = {
    name: string;
    prepare: (cap: boolean) => string;
    evaluations: number;
    hooks: (keyof typeof hooks)[];
  };
  const cases: OwnRecordCase[] = [
    {
      name: "the record of a require that no hook decided",
      prepare: () => "require(id);\nown = require.cache[id];",
      evaluations: 1,
      hooks: ["an object answer", "ES module text", "a throw"],
    },
    {
      name: "that record deleted from require.cache and put back",
      prepare: () => "require(id);\nown = require.cache[id];\ndelete require.cache[id];\nrequire.cache[id] = own;",
      evaluations: 1,
      hooks: ["an object answer"],
    },
    {
      name: "that record after makeModuleRecord made a record of the key that it did not place",
      prepare: cap => `require(id);\nown = require.cache[id];${cap ? "\nmakeModuleRecord(id, null);" : ""}`,
      evaluations: 1,
      hooks: ["an object answer"],
    },
    {
      name: "the record of Bun's own require of the key once the load was dropped and the key deleted",
      prepare: cap =>
        `require(id);\n${cap ? "drop();\n" : ""}delete require.cache[id];\nrequire(id);\nown = require.cache[id];`,
      evaluations: 2,
      hooks: ["an object answer"],
    },
    {
      name: "the record of Bun's own import of the key once the load was dropped and the key deleted, deleted and put back",
      prepare: cap =>
        `require(id);\n${cap ? "drop();\n" : ""}delete require.cache[id];\nawait import(id);\nown = require.cache[id];\ndelete require.cache[id];\nrequire.cache[id] = own;`,
      evaluations: 2,
      hooks: ["an object answer"],
    },
  ];
  const child = (cap: boolean, prepare: string, answer: string) => `
    import { createRequire } from "node:module";
    import { report } from "./observe.mjs";
    import { decide, hookPaths, outcome } from "./hook.mjs";
    ${cap ? 'import { makeModuleRecord } from "bun:loader";\nimport { calls, register } from "./own-table.mjs";' : ""}
    const require = createRequire(import.meta.url);
    const path = import.meta.dir + "/r.cjs";
    const id = path + ${JSON.stringify(cap ? `?${Q}` : "")};
    ${cap ? "const drop = register();" : ""}
    let own = null;
    ${prepare}
    decide(() => ${answer});
    const result = await outcome(import(id));
    report({
      names: result.names ?? null,
      from: result.from ?? null,
      error: result.error ?? null,
      ownDefault: result.value !== undefined && result.value === own?.exports,
      ownStays: require.cache[id] === own,
      hookCalls: hookPaths.length,
      evaluations: globalThis.evaluations ?? 0,
      ${cap ? "calls," : ""}
    });
  `;
  for (const c of cases) {
    for (const hookName of c.hooks) {
      test(`${c.name}, ${hookName}: the record answers the import, or the hook's error fails it, and no table is asked`, async () => {
        const hook = hooks[hookName];
        const result = await pair({
          ...ownFiles,
          "twin.mjs": child(false, c.prepare(false), hook.answer),
          "cap.mjs": child(true, c.prepare(true), hook.answer),
        });
        const shared = { hookCalls: 1, evaluations: c.evaluations, ownStays: true };
        const twin = result.twin();
        expect(twin.record).toEqual({ ...hook.native, ownDefault: false, ...shared });
        const cap = result.cap();
        const { calls, ...got } = cap.record;
        expect(got).toEqual(
          hook.native.error
            ? { ...hook.native, ownDefault: false, ...shared }
            : { names: ["default", "from", "run"], from: "file", error: null, ownDefault: true, ...shared },
        );
        expect(calls).toEqual([ownLoad("r.cjs", 1)]);
        expect({ stderr: twin.stderr, exitCode: twin.exitCode }).toEqual({ stderr: "", exitCode: 0 });
        expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
      });
    }
  }

  test("the record that a require binding a waiting import of a made data key read once the load was dropped, deleted and put back, with an object answer: the record answers the import", async () => {
    const child = (cap: boolean) => `
      import { createRequire } from "node:module";
      import { report } from "./observe.mjs";
      import { dFilter, decide, hookPaths, outcome } from "./hook.mjs";
      ${cap ? 'import { runText } from "bun:loader";\nimport { calls, register } from "./own-table.mjs";' : ""}
      const require = createRequire(import.meta.url);
      const id = import.meta.dir + "/d.json" + ${JSON.stringify(cap ? `?${Q}` : "")};
      ${cap ? "const drop = register(() => null);\nrunText(id, 1);" : ""}
      const entered = Promise.withResolvers();
      const settle = Promise.withResolvers();
      Bun.plugin({
        name: "pending hook",
        setup(build) {
          build.onLoad({ filter: dFilter }, () => {
            entered.resolve();
            return settle.promise;
          });
        },
      });
      const importing = import("./parent-${cap ? "cap" : "twin"}.mjs").catch(() => null);
      await entered.promise;
      Bun.plugin.clearAll();
      ${cap ? "drop();" : ""}
      require(id);
      settle.resolve({ loader: "object", exports: { from: "pending" } });
      await importing;
      const own = require.cache[id];
      delete require.cache[id];
      require.cache[id] = own;
      decide(() => ({ loader: "object", exports: { from: "hook" } }), dFilter);
      const result = await outcome(import(id));
      report({
        names: result.names ?? null,
        from: result.from ?? null,
        error: result.error ?? null,
        ownDefault: result.value !== undefined && result.value === own?.exports,
        hookCalls: hookPaths.length,
        ${cap ? "calls," : ""}
      });
    `;
    const result = await pair({
      "d.json": `{ "d": 1 }\n`,
      "parent-twin.mjs": `import value from "./d.json";\nexport { value };\n`,
      "parent-cap.mjs": `import value from "./d.json?${Q}";\nexport { value };\n`,
      "hook.mjs": ownHook,
      "own-table.mjs": ownTable,
      "twin.mjs": child(false),
      "cap.mjs": child(true),
    });
    const twin = result.twin();
    expect(twin.record).toEqual({
      names: ["from"],
      from: "hook",
      error: null,
      ownDefault: false,
      hookCalls: 1,
    });
    const cap = result.cap();
    const { calls, ...got } = cap.record;
    expect(got).toEqual({ names: ["d", "default"], from: null, error: null, ownDefault: true, hookCalls: 1 });
    expect(calls).toEqual([]);
    expect({ stderr: twin.stderr, exitCode: twin.exitCode }).toEqual({ stderr: "", exitCode: 0 });
    expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
  });
});

// A request of a made key while the load's own require fills its record meets that record: the require's own fetch,
// an owned direct step and an owned supplier's step record it as soon as they know that no hook decided, before `load`,
// its answer's validation, `table.compiled`, a handler or the body runs. A deciding hook is asked for its errors, then
// a record whose body has not run fails with Bun's error, and a running body's record answers with its exports so far.
const windowFiles = {
  "r.cjs": `globalThis.evaluations = (globalThis.evaluations ?? 0) + 1;\nmodule.exports = { early: true };\nglobalThis.atBody?.(module);\n`,
  "importer.mjs": `import * as ns from "./r.cjs?${Q}";\nexport const names = Object.keys(ns).sort();\nexport const from = ns.from ?? null;\nexport const value = ns.default;\n`,
  "owner.cjs": "exports.require = require;\nexports.module = module;\n",
  "hook.mjs": ownHook,
  "own-table.mjs": ownTable,
};
const windowChild = (setup: string) => `
  import { createRequire } from "node:module";
  import * as loader from "bun:loader";
  import { report } from "./observe.mjs";
  import { decide, failure, hookPaths, rFilter } from "./hook.mjs";
  import { calls, evaluate, register } from "./own-table.mjs";
  const require = createRequire(import.meta.url);
  const path = import.meta.dir + "/r.cjs";
  const id = path + "?${Q}";
  let seen = null;
  let asks = 0;
  const importKey = module => {
    try {
      const imported = require("./importer.mjs");
      seen = { names: imported.names, from: imported.from, own: module ? imported.value === module.exports : null };
    } catch (error) {
      seen = failure(error);
    }
  };
  globalThis.atWindow = module => {
    if (seen) return;
    decide(() => ({ loader: "object", exports: { from: "hook" } }));
    importKey(module);
    Bun.plugin.clearAll();
  };
  const owned = step => {
    const native = createRequire(import.meta.dir + "/entry.mjs");
    const owner = native("./owner.cjs");
    register(() => null, specifier => (specifier === "./r.cjs" ? { key: id } : null));
    return loader.requireWithOwner(import.meta.dir + "/owner.cjs?${Q}", owner.require, "./r.cjs", (key, load) => load.requireUnderKey(key, step));
  };
  let request = null;
  try {
    ${setup}
  } catch (error) {
    request = failure(error);
  }
  report({ seen, request, hookCalls: hookPaths.length + asks, calls });
`;

describe.concurrent("a made key's hook-decided import while the load's own require fills its record", () => {
  const unfilled = { error: { name: "Error", message: "Failed to evaluate module" } };
  const running = { names: ["default", "early"], from: null, own: true };
  const body = "module.exports = { early: true };\nglobalThis.atWindow(module);";
  const cases = [
    {
      name: "inside table.load",
      setup: `register(() => {\nglobalThis.atWindow(null);\nreturn { loader: "commonjs", exports: evaluate(path) };\n});\nloader.runText(id, 1);\nrequire(id);`,
      seen: unfilled,
      calls: [ownLoad("r.cjs", 1)],
    },
    {
      name: "inside the validation of load's answer",
      setup: `register(() => ({\nget loader() {\nglobalThis.atWindow(null);\nreturn "commonjs";\n},\nexports: evaluate(path),\n}));\nloader.runText(id, 1);\nrequire(id);`,
      seen: unfilled,
      calls: [ownLoad("r.cjs", 1)],
    },
    {
      name: "inside table.compiled",
      setup: "register(() => null);\nglobalThis.atCompiled = () => globalThis.atWindow(null);\nloader.runText(id, 1);\nrequire(id);",
      seen: unfilled,
      calls: [ownLoad("r.cjs", 1), { fn: "compiled", key: `<dir>/r.cjs?${Q}`, text: 1 }],
    },
    {
      name: "inside the running body",
      setup: "register(() => null);\nglobalThis.atBody = module => globalThis.atWindow(module);\nloader.runText(id, 1);\nrequire(id);",
      seen: running,
      calls: [ownLoad("r.cjs", 1), { fn: "compiled", key: `<dir>/r.cjs?${Q}`, text: 1 }],
    },
    {
      name: "inside the handler of an owned direct step",
      setup: "owned({ handler(module) {\nglobalThis.atWindow(null);\nmodule.exports = { handled: true };\n} });",
      seen: unfilled,
      calls: [],
    },
    {
      name: "inside the body of an owned direct step's evaluate",
      setup: `owned({ loader: "js", evaluate: module => () => {\n${body}\n} });`,
      seen: running,
      calls: [],
    },
    {
      name: "inside the body of an owned supplier step's evaluate",
      setup: `owned(() => ({ loader: "js", evaluate: module => () => {\n${body}\n} }));`,
      seen: running,
      calls: [],
    },
  ];
  for (const c of cases) {
    test(`${c.name}: the import meets the require's record as the key's own`, async () => {
      const cap = await capAlone({ ...windowFiles, "cap.mjs": windowChild(c.setup) });
      expect(cap.record).toEqual({ seen: c.seen, request: null, hookCalls: 1, calls: c.calls });
      expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
    });
  }
});

// Until a require's own decision is known, its placed record is not yet the load's own: an import of the key from the
// require's own user hook, or from an owned supplier before it gives its step, gets the deciding hook's module, and no
// table is asked for it.
describe.concurrent("a made key's hook-decided import before the load's own require knows its decision", () => {
  const hooked = { names: ["from"], from: "hook", own: null };
  test("inside an owned supplier, before it gives its step: the hook's module answers", async () => {
    const cap = await capAlone({
      ...windowFiles,
      "cap.mjs": windowChild(
        'owned(() => {\nglobalThis.atWindow(null);\nreturn { loader: "js", evaluate: module => () => {\nmodule.exports = { late: true };\n} };\n});',
      ),
    });
    const { request, ...got } = cap.record;
    expect(got).toEqual({ seen: hooked, hookCalls: 1, calls: [] });
    expect(cap.exitCode).toBe(0);
  });
  test("inside the require's own user hook, which then decides the require: the hook's module answers", async () => {
    const cap = await capAlone({
      ...windowFiles,
      "cap.mjs": windowChild(`register();
loader.runText(id, 1);
Bun.plugin({
  name: "acquiring hook",
  setup(build) {
    build.onLoad({ filter: rFilter }, () => {
      asks++;
      if (asks === 1) importKey(null);
      return { loader: "object", exports: { from: "hook" } };
    });
  },
});
require(id);`),
    });
    const { request, ...got } = cap.record;
    expect(got).toEqual({ seen: hooked, hookCalls: 2, calls: [ownLoad("r.cjs", 1, "object")] });
    expect(cap.exitCode).toBe(0);
  });
});

// A module that failed and left Bun's require cache stops being the load's current own module (loader.d.ts
// registerLoad), also where user code kept it and puts it back: a made key's hook-decided import then gets the hook's
// module and the module stays, as in Bun. Bun's own require and import of a CommonJS body that throws, a require of an
// ES module whose body throws, and an owned require whose loadKey throws each remove the module.
const failedFiles = {
  "t.cjs": `globalThis.saved = module;\nif (!globalThis.threw) {\n  globalThis.threw = true;\n  throw new Error("body threw");\n}\nmodule.exports = { from: "file" };\n`,
  "t.mjs": `globalThis.atESBody?.();\nthrow new Error("body threw");\n`,
  "hook.mjs": ownHook,
  "own-table.mjs": ownTable,
};
describe.concurrent("a made key's hook-decided import of a failed module put back in Bun's require cache", () => {
  const cases = [
    { name: "a require whose CommonJS body threw", file: "t.cjs", fail: "require(id);" },
    { name: "an import whose CommonJS body threw while Bun made its record", file: "t.cjs", fail: "await import(id);" },
    { name: "a require of an ES module whose body threw", file: "t.mjs", fail: "require(id);" },
  ];
  const child = (cap: boolean, file: string, fail: string) => `
    import { createRequire } from "node:module";
    import { report } from "./observe.mjs";
    import { decide, hookPaths, outcome, tFilter } from "./hook.mjs";
    ${cap ? 'import { runText } from "bun:loader";\nimport { register } from "./own-table.mjs";' : ""}
    const require = createRequire(import.meta.url);
    const id = import.meta.dir + ${JSON.stringify(`/${file}${cap ? `?${Q}` : ""}`)};
    ${cap ? "register(() => null);\nrunText(id, 1);" : ""}
    globalThis.atESBody = () => {
      globalThis.saved = require.cache[id];
    };
    let failure = null;
    try {
      ${fail}
    } catch (error) {
      failure = error.message;
    }
    const saved = globalThis.saved;
    delete require.cache[id];
    require.cache[id] = saved;
    decide(() => ({ loader: "object", exports: { from: "hook" } }), tFilter);
    const result = await outcome(import(id));
    report({
      failure,
      kept: !!saved,
      names: result.names ?? null,
      from: result.from ?? null,
      error: result.error ?? null,
      savedStays: require.cache[id] === saved,
      hookCalls: hookPaths.length,
    });
  `;
  const expected = {
    failure: "body threw",
    kept: true,
    names: ["from"],
    from: "hook",
    error: null,
    savedStays: true,
    hookCalls: 1,
  };
  for (const c of cases) {
    test(`${c.name}: the hook's module answers and the module stays, as in Bun`, async () => {
      const result = await pair({
        ...failedFiles,
        "twin.mjs": child(false, c.file, c.fail),
        "cap.mjs": child(true, c.file, c.fail),
      });
      const twin = result.twin();
      expect(twin.record).toEqual(expected);
      const cap = result.cap();
      expect(cap.record).toEqual(expected);
      expect({ stderr: twin.stderr, exitCode: twin.exitCode }).toEqual({ stderr: "", exitCode: 0 });
      expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
    });
  }

  test("an owned require whose loadKey threw after a nested owned require of the key placed its module: the hook's module answers and the module stays", async () => {
    const cap = await capAlone({
      ...failedFiles,
      "r.cjs": ownFiles["r.cjs"],
      "owner.cjs": "exports.require = require;\nexports.module = module;\n",
      "cap.mjs": `
        import { createRequire } from "node:module";
        import { requireWithOwner } from "bun:loader";
        import { report } from "./observe.mjs";
        import { decide, hookPaths, outcome } from "./hook.mjs";
        import { register } from "./own-table.mjs";
        const require = createRequire(import.meta.url);
        const id = import.meta.dir + "/r.cjs?${Q}";
        const ownerId = import.meta.dir + "/owner.cjs?${Q}";
        const owner = createRequire(import.meta.dir + "/entry.mjs")("./owner.cjs");
        register(() => null, specifier => (specifier === "./r.cjs" ? { key: id } : null));
        let saved = null;
        let failure = null;
        try {
          requireWithOwner(ownerId, owner.require, "./r.cjs", () => {
            requireWithOwner(ownerId, owner.require, "./r.cjs", () => ({ nested: true }));
            saved = require.cache[id];
            throw new Error("loadKey threw");
          });
        } catch (error) {
          failure = error.message;
        }
        const removed = !(id in require.cache);
        require.cache[id] = saved;
        decide(() => ({ loader: "object", exports: { from: "hook" } }));
        const result = await outcome(import(id));
        report({
          failure,
          nested: saved?.exports?.nested ?? null,
          removed,
          names: result.names ?? null,
          from: result.from ?? null,
          error: result.error ?? null,
          savedStays: require.cache[id] === saved,
          hookCalls: hookPaths.length,
        });
      `,
    });
    expect(cap.record).toEqual({
      failure: "loadKey threw",
      nested: true,
      removed: true,
      names: ["from"],
      from: "hook",
      error: null,
      savedStays: true,
      hookCalls: 1,
    });
    expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
  });
});

// A hook's answer that filled a `require`'s record of a key that a load made filled the load's own record
// (loader.d.ts registerLoad), so an import with no hook gets that one record, where official Bun reads the ES module
// file for itself and gives a module of its own (b1ac578a).
test.concurrent("a made key's import with no hook of an .mjs file whose key holds the CommonJS record that a hook's object answer to a require filled: the load's one record, where Bun's own read gives the file's ES module", async () => {
  const child = (cap: boolean) => `
    import { createRequire } from "node:module";
    import { report } from "./observe.mjs";
    import { decide, hookPaths, outcome, tFilter } from "./hook.mjs";
    ${cap ? 'import { runText } from "bun:loader";\nimport { calls, register } from "./own-table.mjs";' : ""}
    const require = createRequire(import.meta.url);
    const id = import.meta.dir + ${JSON.stringify(`/t.mjs${cap ? `?${Q}` : ""}`)};
    ${cap ? "register(() => null);\nrunText(id, 1);" : ""}
    decide(() => ({ loader: "object", exports: { __esModule: true, default: { decided: true } } }), tFilter);
    const required = require(id);
    const placed = require.cache[id];
    Bun.plugin.clearAll();
    const result = await outcome(import(id));
    report({
      required,
      placedLoaded: placed?.loaded ?? null,
      names: result.names ?? null,
      value: result.value ?? null,
      error: result.error ?? null,
      valueIsRequired: result.value === required,
      placedStays: require.cache[id] === placed,
      hookCalls: hookPaths.length,
      ${cap ? "calls," : ""}
    });
  `;
  const result = await pair({
    "t.mjs": `export default { from: "file" };\n`,
    "hook.mjs": ownHook,
    "own-table.mjs": ownTable,
    "twin.mjs": child(false),
    "cap.mjs": child(true),
  });
  const twinExpected = {
    required: { decided: true },
    placedLoaded: true,
    names: ["default"],
    value: { from: "file" },
    error: null,
    valueIsRequired: false,
    placedStays: true,
    hookCalls: 1,
  };
  const twin = result.twin();
  expect(twin.record).toEqual(twinExpected);
  const cap = result.cap();
  const { calls, ...got } = cap.record;
  expect(got).toEqual({
    ...twinExpected,
    names: ["decided", "default"],
    value: { decided: true },
    valueIsRequired: true,
  });
  expect(calls).toEqual([{ fn: "load", key: `<dir>/t.mjs?${Q}`, text: 1, user: "object" }]);
  expect({ stderr: twin.stderr, exitCode: twin.exitCode }).toEqual({ stderr: "", exitCode: 0 });
  expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
});

require("./hook-answer-matrix").rsMatrixCells();
require("./hook-answer-matrix").rfMatrixCells(["cjs-answer"]);
