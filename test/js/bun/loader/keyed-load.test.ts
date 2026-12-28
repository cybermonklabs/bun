// keyed-load: Bun resolves and loads a module whose key carries a registered query through the
// registered `LoadTable`, and runs its text under the key. Each case runs a native twin (the same files
// loaded by Bun's own `import` or `require`, no table registered) and the capability child, each in
// its own process, and compares what they print.
import { describe, expect, test } from "bun:test";
import { bunEnv, bunExe, tempDir } from "harness";
import { join } from "node:path";
import { officialTwinExe } from "./hook-answer-matrix";

const Q = "omp-context=1";

// Shared by both children: records every call a table receives and prints one JSON line with the
// temporary directory replaced by "<dir>".
const observe = String.raw`
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
const dir = import.meta.dir;
export const log = (globalThis.log ??= []);
export const calls = [];
export const requires = new Map();
export const bound = { bound: true };
export function boundCreateRequire() {
  return () => "bound";
}
export const boundModule = { default: bound, createRequire: boundCreateRequire };
export const plainOf = key => key.split("?")[0];
/**
 * Oh My Pi's loadKey for an owned require of a CommonJS file (legacy-pi-compat.ts): requireUnderKey of the key, whose
 * supplier passes on a typed, decided or handler step and compiles and runs an untyped JavaScript body itself.
 */
export function ownedCommonJS(L) {
  return (key, load) =>
    load.requireUnderKey(key, (type, referrer) => {
      const path = plainOf(key);
      const step = L.requireStep(path, type, referrer);
      if (type !== undefined || "decision" in step || "handler" in step) return step;
      return {
        loader: step.loader,
        evaluate: module => {
          const source = readFileSync(path, "utf8");
          const compiled = L.compileCommonJS({ key, source, loader: step.loader, reach: "require", wrapper: L.moduleWrapper() });
          return compiled.fn.bind(module.exports, module.exports, createRequire(path), module, path, dirname(path));
        },
      };
    });
}
/**
 * A table's require answer built on Bun's own require of the CommonJS body's module, which Bun passes as the second
 * argument (loader.d.ts LoadTable.require), or on createRequire of the key's path where it passes none; with owned, an
 * owned require of the key over it. L is bun:loader, which the twin has not.
 */
export function answerOnModule(L, owned = false) {
  const loadKey = key => {
    throw new Error("loadKey " + key);
  };
  return (key, module) => {
    const base = module ? L.nativeRequireOf(module) : createRequire(plainOf(key));
    return owned ? (id, ...rest) => L.requireWithOwner(key, base, id, loadKey, ...rest) : base;
  };
}
export function rel(value) {
  return JSON.parse(JSON.stringify(value ?? null, (_, v) => (typeof v === "string" ? v.replaceAll(dir, "<dir>") : v)));
}
export function report(record) {
  console.log(JSON.stringify(rel(record)));
}
export function contents(answer) {
  if (answer == null) return null;
  if (answer.loader === "object") return { exports: Object.keys(answer.exports), loader: "object" };
  const text = typeof answer.contents === "string" ? answer.contents : new TextDecoder().decode(answer.contents);
  return { contents: text, loader: answer.loader ?? null };
}
// This file's own frames are the harness's, not the subject's, and a debug build shows one more of them than a
// release build does; every other frame under the directory is kept.
const harness = import.meta.path;
export function frames(error) {
  const out = [];
  for (const line of String(error?.stack ?? "").split("\n")) {
    const match = /^\s*at (?:(.*) \()?(\/.*?):(\d+):(\d+)\)?$/.exec(line);
    if (match && match[2].startsWith(dir) && match[2] !== harness && plainOf(match[2]) !== Bun.main)
      out.push({ fn: match[1] ?? null, file: match[2], line: +match[3], column: +match[4] });
  }
  return out;
}
export function thrown(error) {
  const list = frames(error);
  return {
    name: error?.name ?? null,
    message: error?.message ?? String(error),
    line: error?.line ?? null,
    column: error?.column ?? null,
    sourceURL: error?.sourceURL ?? null,
    at: list[0]?.file ?? null,
    frames: list,
  };
}
export async function capture(fn) {
  try {
    await fn();
    return null;
  } catch (error) {
    return thrown(error);
  }
}
export function callsOf(fn, table) {
  return calls
    .filter(call => call.fn === fn && (table === undefined || call.table === table))
    .map(({ table: _table, fn: _fn, ...rest }) => rest);
}
export function distinct(list) {
  return [...new Set(list.map(item => JSON.stringify(item)))].map(item => JSON.parse(item));
}
export function resolvesBySpecifier() {
  const grouped = {};
  for (const call of callsOf("resolve")) (grouped[call.specifier] ??= []).push(call);
  for (const specifier in grouped) grouped[specifier] = distinct(grouped[specifier]);
  return grouped;
}
export function makeTable(spec = {}) {
  const name = spec.name ?? "table";
  const note = call => calls.push({ table: name, ...call });
  return {
    queries: spec.queries ?? ["omp-context=1"],
    boundModule: spec.boundModule ?? boundModule,
    resolve(specifier, referrer, type, user) {
      note({ fn: "resolve", specifier, referrer, type, user });
      return spec.resolve ? spec.resolve(specifier, referrer, type, user) : null;
    },
    load(key, user, text, record) {
      note({ fn: "load", key, user: contents(user), text });
      return spec.load ? spec.load(key, user, text, record) : null;
    },
    require(key) {
      note({ fn: "require", key });
      log.push("table.require " + key);
      const fn = createRequire(plainOf(key));
      requires.set(key, fn);
      return fn;
    },
    compiled(key, text, source, ...reach) {
      note({ fn: "compiled", key, text, source, reach });
      spec.compiled?.(key, text, source, ...reach);
    },
    builtin(key, text, line, column) {
      note({ fn: "builtin", key, text, line, column });
      return spec.builtin ? spec.builtin(key, text, line, column) : false;
    },
    keyOf(path) {
      note({ fn: "keyOf", path });
      return spec.keyOf ? spec.keyOf(path) : null;
    },
  };
}
`;

/** One JSON line a child printed; each test checks the fields it reads with the assertion that reads them. */
type Rec = { readonly [key: string]: unknown };
type Run = { record: Rec; records: Rec[]; stderr: string; exitCode: number | null };

async function run(cwd: string, args: string[], env: Record<string, string> = {}, exe = bunExe()): Promise<Run> {
  await using proc = Bun.spawn({
    cmd: [exe, ...args],
    cwd,
    env: { ...bunEnv, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  const records = stdout
    .split("\n")
    .filter(line => line.startsWith("{"))
    .map((line): Rec => JSON.parse(line));
  if (records.length === 0) throw new Error(`${args.join(" ")} wrote no record (exit code ${exitCode}):\n${stderr}`);
  return { record: records[records.length - 1], records, stderr, exitCode };
}

/**
 * Runs the twin and the capability child at once, with `env` added to each one's, each in its own copy of the files so
 * that neither reads what the other writes, the cap's copy with `capFiles` over `files`; each getter throws what its
 * child threw. Only a twin on official Bun 1.4.5 shows native parity, since the build under test's own paths share the
 * code that a load changes, so the twin runs on BUN_LOADER_TWIN_EXE, which must be that build (officialTwinExe).
 */
async function pair(
  files: Record<string, string>,
  twin = ["twin.mjs"],
  cap = ["cap.mjs"],
  env: Record<string, string> = {},
  capFiles: Record<string, string> = {},
) {
  using twinDir = tempDir("keyed-load", { "observe.mjs": observe, ...files });
  using capDir = tempDir("keyed-load", { "observe.mjs": observe, ...files, ...capFiles });
  const twinExe = await officialTwinExe();
  const [t, c] = await Promise.allSettled([run(String(twinDir), twin, env, twinExe), run(String(capDir), cap, env)]);
  const settled = (result: PromiseSettledResult<Run>) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  };
  return { twin: () => settled(t), cap: () => settled(c) };
}

/**
 * As `pair`, for hosts that `bun build --compile` makes of twin.mjs and cap.mjs, run as their own executables: the twin
 * built by official Bun 1.4.5, the cap by the build under test.
 */
async function compiledPair(files: Record<string, string>) {
  const host = async (name: string, exe: string): Promise<Run> => {
    using dir = tempDir("keyed-load-compiled", { "observe.mjs": observe, ...files });
    const cwd = String(dir);
    {
      await using build = Bun.spawn({
        cmd: [exe, "build", "--compile", `./${name}.mjs`, "--outfile", `./${name}`],
        cwd,
        env: bunEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stderr, exitCode] = await Promise.all([build.stderr.text(), build.exited]);
      if (exitCode !== 0) throw new Error(`bun build --compile ./${name}.mjs exited with ${exitCode}:\n${stderr}`);
    }
    await using proc = Bun.spawn({ cmd: [join(cwd, name)], cwd, env: bunEnv, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    const records = stdout
      .split("\n")
      .filter(line => line.startsWith("{"))
      .map((line): Rec => JSON.parse(line));
    if (records.length === 0) throw new Error(`${name} wrote no record (exit code ${exitCode}):\n${stderr}`);
    return { record: records[records.length - 1], records, stderr, exitCode };
  };
  const [t, c] = await Promise.allSettled([host("twin", await officialTwinExe()), host("cap", bunExe())]);
  const settled = (result: PromiseSettledResult<Run>) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  };
  return { twin: () => settled(t), cap: () => settled(c) };
}

function once<T>(fn: () => Promise<T>): () => Promise<T> {
  let promise: Promise<T> | undefined;
  return () => (promise ??= fn());
}

/** The capability child's values with the registered query taken off every key, to compare with the twin's plain paths. */
function unkeyed<T>(value: T, query = Q): T {
  return JSON.parse(JSON.stringify(value).replaceAll("?" + query, ""));
}

const capPrelude = `import { registerLoad } from "bun:loader";\n`;

// The control of the stack comparison (observe.mjs frames): only the harness file's own frames are left out, by their
// exact path, so two errors thrown at one place whose callers differ in a module of the test still differ in their
// frames, and the comparison of a twin with the capability child would fail on them.
test.concurrent(
  "the stack comparison leaves out only the harness's frames: a caller frame that differs still differs",
  async () => {
    using dir = tempDir("keyed-load", {
      "observe.mjs": observe,
      "m.mjs": `function boom() {\n  throw new Error("boom");\n}\nexport function first() {\n  boom();\n}\nexport function second() {\n\n  boom();\n}\n`,
      "cap.mjs": `
      import { capture, report } from "./observe.mjs";
      import { first, second } from "./m.mjs";
      report({ first: await capture(() => first()), second: await capture(() => second()) });
    `,
    });
    const { record, exitCode } = await run(String(dir), ["cap.mjs"]);
    const { first, second } = record as { first: Rec; second: Rec };
    expect(first.frames).not.toEqual(second.frames);
    expect({ ...first, frames: null }).toEqual({ ...second, frames: null });
    const files = (error: Rec) => (error.frames as Rec[]).map(frame => frame.file);
    expect([files(first), files(second)]).toEqual([
      ["<dir>/m.mjs", "<dir>/m.mjs"],
      ["<dir>/m.mjs", "<dir>/m.mjs"],
    ]);
    expect(exitCode).toBe(0);
  },
);

test.concurrent("a load registered under two queries and dropped in one call", async () => {
  const keys = `
    const a = import.meta.dir + "/a.mjs", b = import.meta.dir + "/b.mjs";
    const load = async key => (await import(key)).default;
  `;
  const result = await pair({
    "a.mjs": `export default "file a";\n`,
    "b.mjs": `export default "file b";\n`,
    "twin.mjs": `
      import { report } from "./observe.mjs";
      ${keys}
      const before = [await load(a + "?omp-context=1"), await load(a + "?mtime=1")];
      const after = [await load(b + "?omp-context=1"), await load(b + "?mtime=1")];
      report({ before, after });
    `,
    "cap.mjs": `${capPrelude}
      import { callsOf, makeTable, report } from "./observe.mjs";
      ${keys}
      const drop = registerLoad(makeTable({
        queries: ["omp-context=1", "mtime=1"],
        load: key => ({ contents: "export default " + JSON.stringify("table " + key.split("?")[1]) + ";", loader: "js" }),
      }));
      const before = [await load(a + "?omp-context=1"), await load(a + "?mtime=1")];
      drop();
      const after = [await load(b + "?omp-context=1"), await load(b + "?mtime=1")];
      registerLoad(makeTable({ name: "again", queries: ["omp-context=1", "mtime=1"] }))();
      report({ before, after, loads: callsOf("load") });
    `,
  });
  const twin = result.twin();
  expect(twin.record).toEqual({ before: ["file a", "file a"], after: ["file b", "file b"] });
  const cap = result.cap();
  expect(cap.record).toEqual({
    before: ["table omp-context=1", "table mtime=1"],
    after: twin.record.after,
    loads: [
      { key: "<dir>/a.mjs?omp-context=1", user: null, text: 1 },
      { key: "<dir>/a.mjs?mtime=1", user: null, text: 1 },
    ],
  });
  expect(cap.exitCode).toBe(0);
});

describe.concurrent("imports of node:module from a module under the key", () => {
  const files = (module: string) => ({
    "m.mjs": module,
    "twin.mjs": `
      import { report } from "./observe.mjs";
      const bunModule = (await import("node:module")).default;
      const ns = await import(import.meta.dir + "/m.mjs");
      report({ first: ns.first === bunModule, second: ns.second === bunModule, same: ns.first === ns.second });
    `,
    "cap.mjs": `${capPrelude}
      import { bound, callsOf, distinct, makeTable, report } from "./observe.mjs";
      const bunModule = (await import("node:module")).default;
      registerLoad(makeTable({ resolve: specifier => (specifier === "node:module" ? { boundModule: true } : null) }));
      const ns = await import(import.meta.dir + "/m.mjs?omp-context=1");
      report({
        first: ns.first === bound,
        second: ns.second === bound,
        secondIsBun: ns.second === bunModule,
        same: ns.first === ns.second,
        resolves: distinct(callsOf("resolve")),
      });
    `,
  });
  const resolves = [{ specifier: "node:module", referrer: "<dir>/m.mjs", type: null, user: null }];

  test("an import() and a static import of node:module from the module's text get the bound record", async () => {
    const result = await pair(
      files(
        `import first from "node:module";\nconst second = (await import("node:module")).default;\nexport { first, second };\n`,
      ),
    );
    expect(result.twin().record).toEqual({ first: true, second: true, same: true });
    const cap = result.cap();
    expect(cap.record).toEqual({ first: true, second: true, secondIsBun: false, same: true, resolves });
    expect(cap.exitCode).toBe(0);
  });

  test("an import() from a direct eval inside the module gets Bun's own resolution", async () => {
    const result = await pair(
      files(
        `import first from "node:module";\nconst second = (await eval('import("node:module")')).default;\nexport { first, second };\n`,
      ),
    );
    expect(result.twin().record).toEqual({ first: true, second: true, same: true });
    const cap = result.cap();
    expect(cap.record).toEqual({ first: true, second: false, secondIsBun: true, same: false, resolves });
    expect(cap.exitCode).toBe(0);
  });

  test("an import() from new Function code inside the module gets Bun's own resolution", async () => {
    const result = await pair(
      files(
        `import first from "node:module";\nconst second = (await new Function('return import("node:module")')()).default;\nexport { first, second };\n`,
      ),
    );
    expect(result.twin().record).toEqual({ first: true, second: true, same: true });
    const cap = result.cap();
    expect(cap.record).toEqual({ first: true, second: false, secondIsBun: true, same: false, resolves });
    expect(cap.exitCode).toBe(0);
  });
});

test.concurrent(
  "an import() from code that module._compile compiles with a load's key as its filename, on a record that no load made, gets Bun's own resolution from the plain path",
  async () => {
    const compile = `
      import Module from "node:module";
      const key = import.meta.dir + "/m.cjs?${Q}";
      const record = new Module(key);
      record._compile('module.exports = [import("./g.mjs"), import("pkg")];', key);
      const [relative, root] = await Promise.all(record.exports);
      const plain = { relative: relative === (await import("./g.mjs")), root: root === (await import("pkg")) };
    `;
    const result = await pair({
      "g.mjs": `export default import.meta.url;\n`,
      "node_modules/pkg/package.json": JSON.stringify({ name: "pkg", main: "main.js", module: "module.js" }),
      "node_modules/pkg/main.js": `export const target = "main";\n`,
      "node_modules/pkg/module.js": `export const target = "module";\n`,
      "twin.mjs": `
        import { report } from "./observe.mjs";
        ${compile}
        report({ relative: relative.default, root: root.target, plain });
      `,
      "cap.mjs": `${capPrelude}
        import { callsOf, makeTable, report } from "./observe.mjs";
        registerLoad(makeTable());
        ${compile}
        report({ relative: relative.default, root: root.target, plain, resolves: callsOf("resolve") });
      `,
    });
    const twin = result.twin();
    expect(twin.record).toEqual({
      relative: "file://<dir>/g.mjs",
      root: "main",
      plain: { relative: true, root: true },
    });
    const cap = result.cap();
    expect(cap.record).toEqual({ ...twin.record, resolves: [] });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "a { boundModule: true } answer from resolve for module and for node:module gives one record, with a catch-all user file hook that must not run",
  async () => {
    const module = [
      `import a from "module";`,
      `import b from "node:module";`,
      `import * as na from "module";`,
      `import * as nb from "node:module";`,
      `export const same = a === b;`,
      `export const sameNamespace = na === nb;`,
      `export { a, na };`,
      ``,
    ].join("\n");
    const hook = `
      import { readFileSync } from "node:fs";
      const hookPaths = [];
      const hook = () => Bun.plugin({
        name: "catch-all",
        setup(build) {
          build.onLoad({ filter: /.*/ }, args => {
            hookPaths.push(args.path);
            return { contents: readFileSync(args.path, "utf8"), loader: "js" };
          });
        },
      });
    `;
    const result = await pair({
      "m.mjs": module,
      "twin.mjs": `
        import { report } from "./observe.mjs";
        ${hook}
        hook();
        const ns = await import(import.meta.dir + "/m.mjs");
        report({ same: ns.same, sameNamespace: ns.sameNamespace, hookPaths });
      `,
      "cap.mjs": `${capPrelude}
        import { bound, boundCreateRequire, callsOf, makeTable, report } from "./observe.mjs";
        ${hook}
        registerLoad(makeTable({
          resolve: specifier => (specifier === "module" || specifier === "node:module" ? { boundModule: true } : null),
          load: (key, user) => user,
        }));
        hook();
        const ns = await import(import.meta.dir + "/m.mjs?omp-context=1");
        report({
          same: ns.same,
          sameNamespace: ns.sameNamespace,
          hookPaths,
          isBound: ns.a === bound,
          createRequire: ns.na.createRequire === boundCreateRequire,
          resolves: [...new Set(callsOf("resolve").map(call => call.specifier))].sort(),
          loads: callsOf("load"),
        });
      `,
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ same: true, sameNamespace: true, hookPaths: ["<dir>/m.mjs"] });
    const cap = result.cap();
    expect(cap.record).toEqual({
      ...twin.record,
      isBound: true,
      createRequire: true,
      resolves: ["module", "node:module"],
      loads: [{ key: "<dir>/m.mjs?omp-context=1", user: { contents: module, loader: "js" }, text: 1 }],
    });
    expect(cap.exitCode).toBe(0);
  },
);

describe.concurrent("realms", () => {
  const isolatedFile = (name: string, register: boolean) => `
    import { test } from "bun:test";
    ${register ? capPrelude : ""}
    import { callsOf, makeTable, report } from "./observe.mjs";
    test(${JSON.stringify(name)}, async () => {
      ${register ? `registerLoad(makeTable({ load: () => ({ contents: 'export default "${name} table";', loader: "js" }) }));` : ""}
      const { default: value } = await import(import.meta.dir + "/m.mjs?omp-context=1");
      report({ file: ${JSON.stringify(name)}, value, loads: callsOf("load") });
    });
  `;
  const byFile = (run: Run) => run.records.toSorted((a, b) => String(a.file).localeCompare(String(b.file)));
  const key = `<dir>/m.mjs?${Q}`;

  test("the same key under bun test --isolate in two globals gives each its own text", async () => {
    const result = await pair(
      {
        "m.mjs": `export default "file m";\n`,
        "twin-x.test.mjs": isolatedFile("x", false),
        "twin-y.test.mjs": isolatedFile("y", false),
        "cap-x.test.mjs": isolatedFile("x", true),
        "cap-y.test.mjs": isolatedFile("y", true),
      },
      ["test", "--isolate", "./twin-x.test.mjs", "./twin-y.test.mjs"],
      ["test", "--isolate", "./cap-x.test.mjs", "./cap-y.test.mjs"],
    );
    expect(byFile(result.twin())).toEqual([
      { file: "x", value: "file m", loads: [] },
      { file: "y", value: "file m", loads: [] },
    ]);
    const cap = result.cap();
    expect(byFile(cap)).toEqual([
      { file: "x", value: "x table", loads: [{ key, user: null, text: 1 }] },
      { file: "y", value: "y table", loads: [{ key, user: null, text: 1 }] },
    ]);
    expect(cap.exitCode).toBe(0);
  });

  test("a table registered in an --isolate global answers only there", async () => {
    const result = await pair(
      {
        "m.mjs": `export default "file m";\n`,
        "twin-a.test.mjs": isolatedFile("a", false),
        "cap-a.test.mjs": isolatedFile("a", true),
        "plain-b.test.mjs": isolatedFile("b", false),
      },
      ["test", "--isolate", "./twin-a.test.mjs", "./plain-b.test.mjs"],
      ["test", "--isolate", "./cap-a.test.mjs", "./plain-b.test.mjs"],
    );
    expect(byFile(result.twin())).toEqual([
      { file: "a", value: "file m", loads: [] },
      { file: "b", value: "file m", loads: [] },
    ]);
    const cap = result.cap();
    expect(byFile(cap)).toEqual([
      { file: "a", value: "a table", loads: [{ key, user: null, text: 1 }] },
      { file: "b", value: "file m", loads: [] },
    ]);
    expect(cap.exitCode).toBe(0);
  });

  test("a table registered in a Worker's realm answers only there", async () => {
    const worker = (register: boolean) => `
      ${register ? capPrelude : ""}
      import { callsOf, makeTable, rel } from "./observe.mjs";
      ${register ? `registerLoad(makeTable({ queries: ["omp-context=1", "mtime=1"], load: () => ({ contents: 'export default "worker table";', loader: "js" }) }));` : ""}
      const value = (await import(import.meta.dir + "/m.mjs?omp-context=1")).default;
      postMessage(rel({ value, loads: callsOf("load") }));
    `;
    const main = (register: boolean, workerFile: string) => `
      ${register ? capPrelude : ""}
      import { callsOf, makeTable, report } from "./observe.mjs";
      ${register ? `registerLoad(makeTable({ load: () => ({ contents: 'export default "main table";', loader: "js" }) }));` : ""}
      const main = (await import(import.meta.dir + "/m.mjs?omp-context=1")).default;
      const worker = new Worker(import.meta.dir + "/${workerFile}");
      const { promise, resolve, reject } = Promise.withResolvers();
      worker.onmessage = event => resolve(event.data);
      worker.onerror = event => reject(event.error ?? new Error(event.message));
      const fromWorker = await promise;
      worker.terminate();
      const mainOther = (await import(import.meta.dir + "/m.mjs?mtime=1")).default;
      report({ main, worker: fromWorker, mainOther, loads: callsOf("load") });
    `;
    const result = await pair({
      "m.mjs": `export default "file m";\n`,
      "twin-worker.mjs": worker(false),
      "cap-worker.mjs": worker(true),
      "twin.mjs": main(false, "twin-worker.mjs"),
      "cap.mjs": main(true, "cap-worker.mjs"),
    });
    expect(result.twin().record).toEqual({
      main: "file m",
      worker: { value: "file m", loads: [] },
      mainOther: "file m",
      loads: [],
    });
    const cap = result.cap();
    expect(cap.record).toEqual({
      main: "main table",
      worker: { value: "worker table", loads: [{ key, user: null, text: 1 }] },
      mainOther: "file m",
      loads: [{ key, user: null, text: 1 }],
    });
    expect(cap.exitCode).toBe(0);
  });

  test("a Bun.ModuleGraph that user code makes keeps Bun's own behaviour", async () => {
    const graph = `
      const graph = new Bun.ModuleGraph();
      const ns = await graph.import(import.meta.dir + "/m.mjs?omp-context=1");
      const error = await capture(() => ns.boom());
      const value = ns.default, url = ns.url;
      graph.dispose();
      const host = (await import(import.meta.dir + "/n.mjs?omp-context=1")).default;
    `;
    const result = await pair({
      "m.mjs": `export default "file m";\nexport const url = import.meta.url;\nexport function boom() {\n  throw new Error("in the graph");\n}\n`,
      "n.mjs": `export default "file n";\n`,
      "twin.mjs": `
        import { capture, report } from "./observe.mjs";
        ${graph}
        report({ value, url, error, host });
      `,
      "cap.mjs": `${capPrelude}
        import { callsOf, capture, makeTable, report } from "./observe.mjs";
        registerLoad(makeTable({ load: () => ({ contents: 'export default "table";', loader: "js" }) }));
        ${graph}
        report({ value, url, error, host, loads: callsOf("load").map(call => call.key) });
      `,
    });
    const twin = result.twin();
    expect(twin.record).toMatchObject({
      value: "file m",
      url: `file://<dir>/m.mjs?${Q}`,
      error: { at: "<dir>/m.mjs" },
      host: "file n",
    });
    const cap = result.cap();
    expect(cap.record).toEqual({ ...twin.record, host: "table", loads: [`<dir>/n.mjs?${Q}`] });
    expect(cap.exitCode).toBe(0);
  });
});

describe.concurrent("a registered load whose resolve answers each import kind from a module under the key", () => {
  const module = [
    `import relative from "./rel.mjs";`,
    `import bare from "bare-pkg";`,
    `import hash from "#hash";`,
    `import data from "./data.json" with { type: "json" };`,
    `export { default as reexported } from "./reexp.mjs";`,
    `const specifier = ["./comp", "uted.mjs"].join("");`,
    `export const computed = (await import(specifier)).default;`,
    `export { relative, bare, hash, data };`,
    ``,
  ].join("\n");
  const shared = once(() =>
    pair({
      "package.json": JSON.stringify({ name: "keyed", imports: { "#hash": "./hash.mjs" } }),
      "node_modules/bare-pkg/package.json": JSON.stringify({ name: "bare-pkg", type: "module", main: "index.js" }),
      "node_modules/bare-pkg/index.js": `export default import.meta.url;\n`,
      "rel.mjs": `export default import.meta.url;\n`,
      "hash.mjs": `export default import.meta.url;\n`,
      "reexp.mjs": `export default import.meta.url;\n`,
      "computed.mjs": `export default import.meta.url;\n`,
      "data.json": `{ "from": "data.json" }\n`,
      "m.mjs": module,
      "twin.mjs": `
        import { report } from "./observe.mjs";
        report({ ...(await import(import.meta.dir + "/m.mjs")) });
      `,
      "cap.mjs": `${capPrelude}
        import { makeTable, report, resolvesBySpecifier } from "./observe.mjs";
        const dir = import.meta.dir;
        const plain = {
          "./rel.mjs": dir + "/rel.mjs",
          "bare-pkg": dir + "/node_modules/bare-pkg/index.js",
          "#hash": dir + "/hash.mjs",
          "./data.json": dir + "/data.json",
          "./reexp.mjs": dir + "/reexp.mjs",
          "./computed.mjs": dir + "/computed.mjs",
        };
        registerLoad(makeTable({ resolve: specifier => (specifier in plain ? { key: plain[specifier] + "?omp-context=1" } : null) }));
        const ns = await import(dir + "/m.mjs?omp-context=1");
        report({ ...ns, resolves: resolvesBySpecifier() });
      `,
    }),
  );
  const cases = [
    ["a relative import", "relative", "./rel.mjs", null],
    ["a bare import", "bare", "bare-pkg", null],
    ["a # import", "hash", "#hash", null],
    ["an export … from", "reexported", "./reexp.mjs", null],
    ["an import with a type attribute", "data", "./data.json", "json"],
    ["an import() with a computed specifier", "computed", "./computed.mjs", null],
  ] as const;
  for (const [name, exported, specifier, type] of cases) {
    test(name, async () => {
      const result = await shared();
      const twin = result.twin();
      expect(twin.record).toHaveProperty([exported]);
      const cap = result.cap();
      expect(unkeyed(cap.record[exported])).toEqual(twin.record[exported]);
      if (exported !== "data") expect(cap.record[exported]).toBe(`${twin.record[exported]}?${Q}`);
      expect(cap.record.resolves).toHaveProperty(
        [specifier],
        [{ specifier, referrer: "<dir>/m.mjs", type, user: null }],
      );
      expect(cap.exitCode).toBe(0);
    });
  }
});

test.concurrent(
  "two static imports of one specifier with two type attributes, from a module under the key, get what Bun's own import gives each",
  async () => {
    const module = [
      `import a from "./data.json" with { type: "json" };`,
      `import b from "./data.json" with { type: "text" };`,
      `export const out = { aType: typeof a, a, bType: typeof b, b };`,
      ``,
    ].join("\n");
    const result = await pair({
      "data.json": `{ "from": "data.json" }\n`,
      "m.mjs": module,
      "twin.mjs": `
        import { capture, report } from "./observe.mjs";
        let out;
        const error = await capture(async () => (out = (await import(import.meta.dir + "/m.mjs")).out));
        report({ out, error });
      `,
      "cap.mjs": `${capPrelude}
        import { callsOf, capture, makeTable, report } from "./observe.mjs";
        registerLoad(makeTable({ resolve: specifier => (specifier === "./data.json" ? { key: import.meta.dir + "/data.json?omp-context=1" } : null) }));
        let out;
        const error = await capture(async () => (out = (await import(import.meta.dir + "/m.mjs?omp-context=1")).out));
        report({ out, error, resolves: callsOf("resolve"), loads: callsOf("load").map(call => call.key) });
      `,
    });
    const twin = result.twin();
    expect(twin.record).toEqual({
      out: { aType: "object", a: { from: "data.json" }, bType: "string", b: '{ "from": "data.json" }\n' },
      error: null,
    });
    const cap = result.cap();
    // JSC does not say which request it resolves, so resolve is asked once with no type; a typed request is not asked
    // of load.
    expect(cap.record).toEqual({
      ...twin.record,
      resolves: [{ specifier: "./data.json", referrer: "<dir>/m.mjs", type: null, user: null }],
      loads: [`<dir>/m.mjs?${Q}`],
    });
    expect(cap.exitCode).toBe(0);
  },
);

type Site = { line: number; column: number };

/**
 * Removes each ⟦name⟧ marker from `template` and gives the text and each marker's line and column, 1-based and in
 * UTF-16 code units, as a stack trace reports them.
 */
function place(template: string): { text: string; at: Record<string, Site> } {
  const parts = template.split(/⟦([^⟧]*)⟧/);
  const at: Record<string, Site> = {};
  let text = parts[0];
  for (let i = 1; i < parts.length; i += 2) {
    const lines = text.split("\n");
    at[parts[i]] = { line: lines.length, column: lines[lines.length - 1].length + 1 };
    text += parts[i + 1];
  }
  return { text, at };
}

describe.concurrent("the site of each import() in a module under the key, in .mjs and .ts", () => {
  // Each marker sits where a stack trace shows the frame that calls import(): at the `import` keyword. LATER's call
  // runs once the load that numbered the text is dropped and a second load holds its query.
  const modules: Record<string, { text: string; at: Record<string, Site> }> = {
    "sites.mjs": place(
      [
        `import fromStatic from "./x.mjs";`,
        `const one = [⟦L1⟧import("./x.mjs"), ⟦C1⟧import(["./x", ".mjs"].join(""))];`,
        `const two = [`,
        `  ⟦L2⟧import("./x.mjs"),`,
        `  ⟦C2⟧import(["./x", ".mjs"].join("")),`,
        `];`,
        `export const urls = [fromStatic, ...(await Promise.all([...one, ...two])).map(ns => ns.default)];`,
        `export const later = () => ⟦LATER⟧import("./x.mjs");`,
        ``,
      ].join("\n"),
    ),
    "sites.ts": place(
      [
        `type Spec = string;`,
        `interface Loaded {`,
        `  default: Spec;`,
        `}`,
        `import fromStatic from "./x.mjs";`,
        `const one: Promise<Loaded>[] = [⟦L1⟧import("./x.mjs"), ⟦C1⟧import(["./x", ".mjs"].join("") as Spec)];`,
        `const two: Promise<Loaded>[] = [`,
        `  ⟦L2⟧import("./x.mjs" satisfies Spec),`,
        `  ⟦C2⟧import(["./x", ".mjs"].join("") as Spec),`,
        `];`,
        `export const urls: Spec[] = [fromStatic, ...(await Promise.all([...one, ...two])).map(ns => ns.default)];`,
        `export const later = (): Promise<Loaded> => ⟦LATER⟧import("./x.mjs");`,
        ``,
      ].join("\n"),
    ),
  };
  const names = Object.keys(modules);
  // Both children import each module and then call its `later`. The twin prints, for each resolution of ./x.mjs in
  // Bun's own onResolve hook, the frame that a stack trace shows; the capability child prints what each table.resolve
  // call was given, with the frame that a stack trace shows there.
  const shared = once(() =>
    pair({
      "x.mjs": `export default import.meta.url;\n`,
      ...Object.fromEntries(names.map(name => [name, modules[name].text])),
      "twin.mjs": `
        import { frames, report } from "./observe.mjs";
        const asked = [];
        Bun.plugin({
          setup(build) {
            build.onResolve({ filter: /^\\.\\/x\\.mjs$/ }, args => {
              const frame = frames(new Error())[0];
              asked.push({ importer: args.importer, at: frame ? { line: frame.line, column: frame.column } : null });
            });
          },
        });
        const loaded = {}, urls = {}, later = {};
        for (const name of ${JSON.stringify(names)}) {
          loaded[name] = await import(import.meta.dir + "/" + name);
          urls[name] = loaded[name].urls;
        }
        for (const name of ${JSON.stringify(names)}) later[name] = (await loaded[name].later()).default;
        report({ urls, later, asked });
      `,
      "cap.mjs": `${capPrelude}
        import { createRequire } from "node:module";
        import { frames, report } from "./observe.mjs";
        const resolves = [], loads = [];
        const table = name => ({
          queries: [${JSON.stringify(Q)}],
          boundModule: {},
          resolve(specifier, referrer, type, user, mode, ...site) {
            const frame = frames(new Error())[0];
            const at = frame ? { line: frame.line, column: frame.column } : null;
            resolves.push({ table: name, specifier, referrer, type, user, mode, site: site.length ? site[0] : "absent", at });
            return null;
          },
          load(key, user, text) {
            loads.push({ table: name, key, text });
            return null;
          },
          require: key => createRequire(key.split("?")[0]),
          compiled() {},
          keyOf: () => null,
          builtin: () => false,
        });
        const drop = registerLoad(table("first"));
        const loaded = {}, urls = {}, later = {};
        for (const name of ${JSON.stringify(names)}) {
          loaded[name] = await import(import.meta.dir + "/" + name + "?${Q}");
          urls[name] = loaded[name].urls;
        }
        drop();
        registerLoad(table("second"));
        for (const name of ${JSON.stringify(names)}) later[name] = (await loaded[name].later()).default;
        report({ urls, later, resolves, loads });
      `,
    }),
  );
  const at = (name: string, mark: string) => modules[name].at[mark];
  /** The frames Bun's own onResolve hook saw for the imports of `name`, in order: the static import has none. */
  const nativeFrames = (twin: Rec, name: string) =>
    (twin.asked as Rec[]).filter(ask => ask.importer === `<dir>/${name}`).map(ask => ask.at);
  /** The table.resolve calls for the imports of `name`, in order: the static import, L1, C1, L2, C2, then LATER. */
  const resolvesOf = (cap: Rec, name: string) =>
    (cap.resolves as Rec[]).filter(call => call.referrer === `<dir>/${name}`);
  const asked = (table: string, name: string, site: unknown, frame: Site | null) => ({
    table,
    specifier: "./x.mjs",
    referrer: `<dir>/${name}`,
    type: null,
    user: null,
    mode: "import",
    site,
    at: frame,
  });
  const ownSite = (name: string, mark: string) => ({ text: 1, ...at(name, mark) });

  test("an import() written as a literal and one computed to the same specifier, on one line: resolve gets each its own site, the text's number and the position a stack trace shows for that call", async () => {
    const result = await shared();
    const twin = result.twin();
    const cap = result.cap();
    expect(cap.record.urls).toEqual(twin.record.urls);
    expect(cap.record.loads).toEqual(names.map(name => ({ table: "first", key: `<dir>/${name}?${Q}`, text: 1 })));
    for (const name of names) {
      expect(at(name, "L1")).not.toEqual(at(name, "C1"));
      expect(nativeFrames(twin.record, name).slice(1, 3)).toEqual([at(name, "L1"), at(name, "C1")]);
      expect(resolvesOf(cap.record, name).slice(1, 3)).toEqual([
        asked("first", name, ownSite(name, "L1"), at(name, "L1")),
        asked("first", name, ownSite(name, "C1"), at(name, "C1")),
      ]);
    }
    expect(cap.exitCode).toBe(0);
  });

  test("an import() written as a literal and one computed to the same specifier, on two lines: resolve gets each its own site, the text's number and the position a stack trace shows for that call", async () => {
    const result = await shared();
    const twin = result.twin();
    const cap = result.cap();
    for (const name of names) {
      expect(nativeFrames(twin.record, name).slice(3, 5)).toEqual([at(name, "L2"), at(name, "C2")]);
      expect(resolvesOf(cap.record, name).slice(3, 5)).toEqual([
        asked("first", name, ownSite(name, "L2"), at(name, "L2")),
        asked("first", name, ownSite(name, "C2"), at(name, "C2")),
      ]);
    }
    expect(cap.exitCode).toBe(0);
  });

  test("a static import of the same specifier gets mode import and a null site", async () => {
    const result = await shared();
    const twin = result.twin();
    const cap = result.cap();
    for (const name of names) {
      expect(nativeFrames(twin.record, name)[0]).toBeNull();
      expect(resolvesOf(cap.record, name)[0]).toEqual(asked("first", name, null, null));
    }
    expect(cap.exitCode).toBe(0);
  });

  test("an import() in a text that a dropped load numbered, made once a second load holds the query, resolves from the module's plain path as Bun's own import does, and the second load is not asked", async () => {
    const result = await shared();
    const twin = result.twin();
    const cap = result.cap();
    expect(twin.record.later).toEqual(Object.fromEntries(names.map(name => [name, "file://<dir>/x.mjs"])));
    expect(cap.record.later).toEqual(twin.record.later);
    for (const name of names) {
      expect(nativeFrames(twin.record, name).slice(5)).toEqual([at(name, "LATER")]);
      expect(resolvesOf(cap.record, name).slice(5)).toEqual([]);
    }
    expect(cap.exitCode).toBe(0);
  });
});

// Only the text number that compileCommonJS gives a CommonJS body makes its import() the key's own, and each site names
// the text that runs it: text 1 after the key's file is compiled again, then text 2. A plain table whose record names
// another load's record of the target for host imports shows which route the body's imports took. The body's record
// calls are a list of their own, so that a diff names them on the line that changes.
test.concurrent(
  "an import(), literal and computed, in each of two texts that compileCommonJS compiled of one CommonJS body under the key: resolve gets each its own site and the number of the text that runs it, and its null gives Bun's own record of the target, not the record that a plain table's record names for host imports before and after",
  async () => {
    const body = place(
      [
        `const literal = ⟦L⟧import("./t.mjs");`,
        `const computed = ⟦C⟧import(["./t", ".mjs"].join(""));`,
        `module.exports = [literal, computed];`,
        ``,
      ].join("\n"),
    );
    const result = await pair({
      "t.mjs": `(globalThis.runs ??= []).push(import.meta.url);\nexport const url = import.meta.url;\n`,
      "b.cjs": body.text,
      "twin.mjs": `
        import { createRequire } from "node:module";
        import { frames, report } from "./observe.mjs";
        const target = import.meta.dir + "/t.mjs";
        const asked = [];
        Bun.plugin({
          setup(build) {
            build.onResolve({ filter: /^\\.\\/t\\.mjs$/ }, args => {
              const frame = frames(new Error())[0];
              asked.push({ importer: args.importer, at: frame ? { line: frame.line, column: frame.column } : null });
            });
          },
        });
        const require = createRequire(import.meta.url);
        const runBody = () => {
          delete require.cache[require.resolve("./b.cjs")];
          return require("./b.cjs");
        };
        const before = await import(target);
        const imports = await Promise.all([...runBody(), ...runBody()]);
        const after = await import(target);
        report({ urls: imports.map(ns => ns.url), sameAsHost: imports.map(ns => ns === before), hostAgain: after === before, runs: globalThis.runs, asked });
      `,
      "cap.mjs": `${capPrelude}
        import { compileCommonJS, setPlainTable } from "bun:loader";
        import { createRequire } from "node:module";
        import { readFileSync } from "node:fs";
        import { dirname } from "node:path";
        import { makeTable, report } from "./observe.mjs";
        const target = import.meta.dir + "/t.mjs";
        const resolves = [];
        const records = { host: [], body: [] };
        let reaching = "host";
        registerLoad({
          queries: [${JSON.stringify(Q)}],
          boundModule: {},
          resolve(specifier, referrer, type, user, mode, ...site) {
            resolves.push({ specifier, referrer, type, user, mode, site: site.length ? site[0] : "absent" });
            return null;
          },
          load: () => null,
          require: key => createRequire(key.split("?")[0]),
          compiled() {},
          keyOf: () => null,
          builtin: () => false,
        });
        registerLoad(makeTable({ name: "selected", queries: ["omp-context=2"] }));
        const selected = await import(target + "?omp-context=2");
        setPlainTable({
          paths: new Set([target]),
          load: () => null,
          resolve: () => null,
          record(path, mode, type) {
            records[reaching].push({ path, mode, type });
            return { key: target + "?omp-context=2" };
          },
        });
        const before = await import(target);
        const file = import.meta.dir + "/b.cjs";
        const compile = () => compileCommonJS({ key: file + "?${Q}", source: readFileSync(file, "utf8"), loader: "js", reach: "require", wrapper: null });
        const first = compile();
        const second = compile();
        const runBody = compiled => {
          const module = { exports: {} };
          reaching = "body";
          compiled.fn.call(module.exports, module.exports, createRequire(file), module, file, dirname(file));
          reaching = "host";
          return module.exports;
        };
        const imports = await Promise.all([...runBody(first), ...runBody(second)]);
        const after = await import(target);
        report({
          urls: imports.map(ns => ns.url),
          sameAsHost: imports.map(ns => ns === before),
          hostAgain: after === before,
          runs: globalThis.runs,
          texts: [first.text, second.text],
          hostIsSelected: [before === selected, after === selected],
          resolves,
          recordsOfHost: records.host,
          recordsOfBody: records.body,
        });
      `,
    });
    const own = "file://<dir>/t.mjs";
    const twin = result.twin();
    expect(twin.record).toEqual({
      urls: [own, own, own, own],
      sameAsHost: [true, true, true, true],
      hostAgain: true,
      runs: [own],
      asked: [body.at.L, body.at.C, body.at.L, body.at.C].map(at => ({ importer: "<dir>/b.cjs", at })),
    });
    const cap = result.cap();
    const asked = (site: Site, text: number) => ({
      specifier: "./t.mjs",
      referrer: "<dir>/b.cjs",
      type: null,
      user: null,
      mode: "import",
      site: { text, ...site },
    });
    const record = { path: "<dir>/t.mjs", mode: "import", type: null };
    expect(cap.record).toEqual({
      urls: twin.record.urls,
      sameAsHost: [false, false, false, false],
      hostAgain: true,
      runs: [`${own}?omp-context=2`, own],
      texts: [1, 2],
      hostIsSelected: [true, true],
      resolves: [asked(body.at.L, 1), asked(body.at.C, 1), asked(body.at.L, 2), asked(body.at.C, 2)],
      recordsOfHost: [record, record],
      recordsOfBody: [],
    });
    expect(cap.exitCode).toBe(0);
  },
);

// Bun's linker renames the literal "fs" of a static import and of an import() to "node:fs", the specifier that a
// computed import() passes too. Each literal is asked about as written, the computed one about what it passed.
test.concurrent(
  'an import() written with the literal "fs" and one computed to "node:fs", in a module under the key that imports "fs" statically too: resolve gets "fs" for each literal and "node:fs" for the computed one, which gets Bun\'s own node:fs',
  async () => {
    const module = [
      `import * as fromStatic from "fs";`,
      `const literal = await import("fs");`,
      `const computed = await import(["node:", "fs"].join(""));`,
      `const kind = ns => (ns.shim === true ? "shim" : typeof ns.readFileSync);`,
      `export const out = { static: kind(fromStatic), literal: kind(literal), computed: kind(computed) };`,
      ``,
    ].join("\n");
    const result = await pair({
      "shim.mjs": `export const shim = true;\n`,
      "m.mjs": module,
      "twin.mjs": `
        import { report } from "./observe.mjs";
        report({ out: (await import(import.meta.dir + "/m.mjs")).out });
      `,
      "cap.mjs": `${capPrelude}
        import { callsOf, makeTable, report } from "./observe.mjs";
        registerLoad(makeTable({ resolve: specifier => (specifier === "fs" ? { key: import.meta.dir + "/shim.mjs?${Q}" } : null) }));
        const { out } = await import(import.meta.dir + "/m.mjs?${Q}");
        report({ out, resolves: callsOf("resolve") });
      `,
    });
    expect(result.twin().record).toEqual({ out: { static: "function", literal: "function", computed: "function" } });
    const cap = result.cap();
    const asked = (specifier: string) => ({ specifier, referrer: "<dir>/m.mjs", type: null, user: null });
    expect(cap.record).toEqual({
      out: { static: "shim", literal: "shim", computed: "function" },
      resolves: [asked("fs"), asked("fs"), asked("node:fs")],
    });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  'an import() written with the literal "fs" after a line comment, after a no-break space, and after a carriage return alone, in a module under the key: resolve gets "fs" for each, and "node:fs" for a computed one',
  async () => {
    const module = [
      `const commented = await import( // the builtin\n  "fs");`,
      `const spaced = await import(\u00A0"fs");`,
      `const broken = await import(\r"fs");\rconst after = await import("fs");`,
      `const computed = await import(["node:", "fs"].join(""));`,
      `const kind = ns => (ns.shim === true ? "shim" : typeof ns.readFileSync);`,
      `export const out = { commented: kind(commented), spaced: kind(spaced), broken: kind(broken), after: kind(after), computed: kind(computed) };`,
      ``,
    ].join("\n");
    const result = await pair({
      "shim.mjs": `export const shim = true;\n`,
      "m.mjs": module,
      "twin.mjs": `
        import { report } from "./observe.mjs";
        report({ out: (await import(import.meta.dir + "/m.mjs")).out });
      `,
      "cap.mjs": `${capPrelude}
        import { callsOf, makeTable, report } from "./observe.mjs";
        registerLoad(makeTable({ resolve: specifier => (specifier === "fs" ? { key: import.meta.dir + "/shim.mjs?${Q}" } : null) }));
        const { out } = await import(import.meta.dir + "/m.mjs?${Q}");
        report({ out, resolves: callsOf("resolve").map(call => call.specifier) });
      `,
    });
    const builtin = "function";
    expect(result.twin().record).toEqual({
      out: { commented: builtin, spaced: builtin, broken: builtin, after: builtin, computed: builtin },
    });
    const cap = result.cap();
    expect(cap.record).toEqual({
      out: { commented: "shim", spaced: "shim", broken: "shim", after: "shim", computed: builtin },
      resolves: ["fs", "fs", "fs", "fs", "node:fs"],
    });
    expect(cap.exitCode).toBe(0);
  },
);

// A JSX runtime package whose runtimes name themselves in what they return, and a module whose pragma names it.
const jsxFiles: Record<string, string> = {
  "node_modules/my-jsx/package.json": JSON.stringify({
    name: "my-jsx",
    type: "module",
    exports: { "./jsx-runtime": "./jsx-runtime.mjs", "./jsx-dev-runtime": "./jsx-dev-runtime.mjs" },
  }),
  "node_modules/my-jsx/jsx-runtime.mjs": [
    `export const jsx = (type, props) => ({ runtime: "jsx-runtime", type, props });`,
    `export const jsxs = jsx;`,
    ``,
  ].join("\n"),
  "node_modules/my-jsx/jsx-dev-runtime.mjs": `export const jsxDEV = (type, props) => ({ runtime: "jsx-dev-runtime", type, props });\n`,
  "m.jsx": `/** @jsxImportSource my-jsx */\nexport default <div a="1">x</div>;\n`,
};
// The capability child's answer for the import Bun's transpiler adds: the runtime's own file, under the key.
const jsxResolve = `(specifier, referrer) =>
  specifier.startsWith("my-jsx/") ? { key: Bun.resolveSync(specifier, dirname(referrer)) + "?omp-context=1" } : null`;
const jsxCalls = `{
  resolves: callsOf("resolve"),
  compiled: callsOf("compiled").map(({ key, source, reach }) => ({ key, source, reach })),
}`;

/** The table calls that the twin's JSX value implies: the runtime it ran is the module Bun's transpiler imported. */
function jsxCallsOf(twin: Rec) {
  const value = twin.value;
  const runtime = value && typeof value === "object" && "runtime" in value ? String(value.runtime) : "";
  return {
    resolves: [{ specifier: `my-jsx/${runtime}`, referrer: "<dir>/m.jsx", type: null, user: null }],
    compiled: [
      { key: `<dir>/m.jsx?${Q}`, source: jsxFiles["m.jsx"], reach: ["import", "jsx"] },
      {
        key: `<dir>/node_modules/my-jsx/${runtime}.mjs?${Q}`,
        source: jsxFiles[`node_modules/my-jsx/${runtime}.mjs`],
        reach: ["import", "js"],
      },
    ],
  };
}

test.concurrent(
  "the JSX runtime import that Bun's transpiler adds for @jsxImportSource is asked of resolve, with the pragma unchanged",
  async () => {
    const result = await pair({
      ...jsxFiles,
      "twin.mjs": `
        import { report } from "./observe.mjs";
        const { default: value } = await import(import.meta.dir + "/m.jsx");
        report({ value });
      `,
      "cap.mjs": `${capPrelude}
        import { dirname } from "node:path";
        import { callsOf, makeTable, report } from "./observe.mjs";
        registerLoad(makeTable({ resolve: ${jsxResolve} }));
        const { default: value } = await import(import.meta.dir + "/m.jsx?omp-context=1");
        report({ value, ...${jsxCalls} });
      `,
    });
    const twin = result.twin();
    expect(twin.record).toMatchObject({ value: { type: "div", props: { a: "1", children: "x" } } });
    const cap = result.cap();
    expect(cap.record).toEqual({ value: twin.record.value, ...jsxCallsOf(twin.record) });
    expect(cap.exitCode).toBe(0);
  },
);

describe.concurrent("a compiled host", () => {
  // A package the host bundles and serves to every importer as one record, through a plugin namespace: c.mjs imports
  // the namespace's key itself, as a text rewritten for the host does, since Bun runs no `onResolve` hook for a bare
  // name with no dot. a.mjs and b.mjs import the package by name, which Bun's own import loads from disk.
  const hostFiles = {
    "node_modules/host-pkg/package.json": JSON.stringify({ name: "host-pkg", type: "module", exports: "./index.js" }),
    "node_modules/host-pkg/index.js": [
      `globalThis.hostPkgEvaluations = (globalThis.hostPkgEvaluations ?? 0) + 1;`,
      `export const marker = { host: true };`,
      ``,
    ].join("\n"),
    "a.mjs": `import * as ns from "host-pkg";\nexport { ns };\n`,
    "b.mjs": `import * as ns from "host-pkg";\nexport { ns };\n`,
    "c.mjs": `import * as ns from "host-served:host-pkg";\nexport { ns };\n`,
  };
  const host = `
    import * as hostPkg from "host-pkg";
    const dir = process.cwd();
    const out = record => console.log(JSON.stringify(record).replaceAll(dir, "<dir>"));
    Bun.plugin({
      name: "host-served",
      setup(build) {
        build.onResolve({ filter: /.*/, namespace: "host-served" }, args => ({ path: args.path, namespace: "host-served" }));
        build.onLoad({ filter: /.*/, namespace: "host-served" }, () => ({ exports: hostPkg, loader: "object" }));
      },
    });
    const hostRecord = (a, b, c) => ({
      part: "host",
      sameAB: a.ns === b.ns,
      aIsC: a.ns === c.ns,
      cIsHost: c.ns.marker === hostPkg.marker,
      evaluations: globalThis.hostPkgEvaluations,
    });
  `;
  const shared = once(() =>
    compiledPair({
      ...jsxFiles,
      ...hostFiles,
      "twin.mjs": `${host}
        const { default: value } = await import(dir + "/m.jsx");
        out({ part: "jsx", value });
        const a = await import(dir + "/a.mjs"), b = await import(dir + "/b.mjs"), c = await import(dir + "/c.mjs");
        out(hostRecord(a, b, c));
      `,
      "cap.mjs": `${capPrelude}
        import { dirname } from "node:path";
        import { calls, callsOf, makeTable } from "./observe.mjs";
        ${host}
        registerLoad(makeTable({
          resolve: (specifier, referrer) =>
            specifier === "host-pkg" ? { key: "host-served:host-pkg" } : (${jsxResolve})(specifier, referrer),
        }));
        const { default: value } = await import(dir + "/m.jsx?omp-context=1");
        out({ part: "jsx", value, ...${jsxCalls} });
        calls.length = 0;
        const a = await import(dir + "/a.mjs?omp-context=1"), b = await import(dir + "/b.mjs?omp-context=1");
        const c = await import(dir + "/c.mjs");
        out({ ...hostRecord(a, b, c), resolves: callsOf("resolve") });
      `,
    }),
  );
  const part = (run: Run, name: string): Rec => run.records.find(record => record.part === name) ?? {};

  test("the JSX runtime import that Bun's transpiler adds for @jsxImportSource is asked of resolve", async () => {
    const result = await shared();
    const twin = part(result.twin(), "jsx");
    expect(twin).toMatchObject({ value: { type: "div", props: { a: "1", children: "x" } } });
    const cap = result.cap();
    expect(part(cap, "jsx")).toEqual({ ...twin, ...jsxCallsOf(twin) });
    expect(cap.exitCode).toBe(0);
  }, 120_000);

  test("a host-served package that resolve answers with the key of the host's plugin namespace gets the host's own record, not a copy per load", async () => {
    const result = await shared();
    const twin = part(result.twin(), "host");
    expect(twin).toEqual({ part: "host", sameAB: true, aIsC: false, cIsHost: true, evaluations: 2 });
    const cap = result.cap();
    expect(part(cap, "host")).toEqual({
      ...twin,
      aIsC: true,
      evaluations: 1,
      resolves: [
        { specifier: "host-pkg", referrer: "<dir>/a.mjs", type: null, user: null },
        { specifier: "host-pkg", referrer: "<dir>/b.mjs", type: null, user: null },
      ],
    });
    expect(cap.exitCode).toBe(0);
  }, 120_000);
});

test.concurrent("resolve returning null leaves Bun's own resolution, which reaches the user's hook", async () => {
  const hook = `
    import { readFileSync } from "node:fs";
    const hookPaths = [];
    Bun.plugin({
      name: "dep hook",
      setup(build) {
        build.onLoad({ filter: /dep\\.mjs$/ }, args => {
          hookPaths.push(args.path);
          return { contents: readFileSync(args.path, "utf8"), loader: "js" };
        });
      },
    });
  `;
  const result = await pair({
    "m.mjs": `import dep from "./dep.mjs";\nexport { dep };\n`,
    "dep.mjs": `export default import.meta.url;\n`,
    "twin.mjs": `
      import { report } from "./observe.mjs";
      ${hook}
      report({ dep: (await import(import.meta.dir + "/m.mjs")).dep, hookPaths });
    `,
    "cap.mjs": `${capPrelude}
      import { callsOf, distinct, makeTable, report } from "./observe.mjs";
      ${hook}
      registerLoad(makeTable());
      const { dep } = await import(import.meta.dir + "/m.mjs?omp-context=1");
      report({ dep, hookPaths, resolves: distinct(callsOf("resolve")), loads: callsOf("load").map(call => call.key) });
    `,
  });
  const twin = result.twin();
  expect(twin.record).toEqual({ dep: "file://<dir>/dep.mjs", hookPaths: ["<dir>/dep.mjs"] });
  const cap = result.cap();
  expect(cap.record).toEqual({
    ...twin.record,
    resolves: [{ specifier: "./dep.mjs", referrer: "<dir>/m.mjs", type: null, user: null }],
    loads: [`<dir>/m.mjs?${Q}`],
  });
  expect(cap.exitCode).toBe(0);
});

describe.concurrent("a user onResolve hook of namespace file whose filter matches the import", () => {
  const answers = [
    // [case, what the hook returns, what the import gives natively, the path `table.resolve` gets (undefined: not asked)]
    ["returning a path", `({ path: import.meta.dir + "/y.mjs" })`, "y file://<dir>/y.mjs", "<dir>/y.mjs"],
    ["returning nothing", `undefined`, "x file://<dir>/x.mjs", null],
    ["returning another namespace", `({ path: "x-virtual", namespace: "virt" })`, "virtual", undefined],
  ] as const;
  const hook = (answer: string) => `
    const hookCalls = [];
    const hook = () => Bun.plugin({
      name: "x resolver",
      setup(build) {
        build.onResolve({ filter: /x\\.mjs$/ }, args => {
          hookCalls.push({ path: args.path, importer: args.importer });
          return ${answer};
        });
        build.onLoad({ filter: /.*/, namespace: "virt" }, () => ({ contents: 'export default "virtual";', loader: "js" }));
      },
    });
  `;
  const files = (answer: string, order: "before" | "after") => ({
    "m.mjs": `import x from "./x.mjs";\nexport { x };\n`,
    "x.mjs": `export default "x " + import.meta.url;\n`,
    "y.mjs": `export default "y " + import.meta.url;\n`,
    "twin.mjs": `
      import { report } from "./observe.mjs";
      ${hook(answer)}
      hook();
      report({ x: (await import(import.meta.dir + "/m.mjs")).x, hookCalls });
    `,
    "cap.mjs": `${capPrelude}
      import { dirname, join } from "node:path";
      import { callsOf, distinct, makeTable, report } from "./observe.mjs";
      ${hook(answer)}
      const table = makeTable({
        resolve: (specifier, referrer, type, user) => ({ key: (user ?? join(dirname(referrer), specifier)) + "?omp-context=1" }),
      });
      ${order === "before" ? "hook();\nregisterLoad(table);" : "registerLoad(table);\nhook();"}
      const { x } = await import(import.meta.dir + "/m.mjs?omp-context=1");
      report({ x, hookCalls, resolves: distinct(callsOf("resolve")) });
    `,
  });
  for (const [name, answer, native, user] of answers) {
    for (const order of ["before", "after"] as const) {
      test(`${name}, installed ${order} registerLoad`, async () => {
        const result = await pair(files(answer, order));
        const twin = result.twin();
        expect(twin.record).toEqual({ x: native, hookCalls: [{ path: "./x.mjs", importer: "<dir>/m.mjs" }] });
        const cap = result.cap();
        expect(cap.record).toEqual({
          x: user === undefined ? native : native.replace(".mjs", `.mjs?${Q}`),
          hookCalls: twin.record.hookCalls,
          resolves: user === undefined ? [] : [{ specifier: "./x.mjs", referrer: "<dir>/m.mjs", type: null, user }],
        });
        expect(cap.exitCode).toBe(0);
      });
    }
  }

  // resolve answers the key of the file at the hook's answer, whose default names the file and its key. A name that ends
  // in the load's query is that key itself.
  for (const [answer, name] of [
    ["the absolute path of a build.module() module, beside a file at that path", `import.meta.dir + "/v.mjs"`],
    [
      "the absolute path of a build.module() module whose name ends in the load's query, beside a file at its plain path",
      `import.meta.dir + "/v.mjs?omp-context=1"`,
    ],
  ] as const) {
    test(`returning ${answer}: the import gets the module, and resolve is not asked`, async () => {
      const virtualHook = `
        const hookCalls = [];
        Bun.plugin({
          name: "x resolver",
          setup(build) {
            build.module(${name}, () => ({ exports: { default: "virtual module" }, loader: "object" }));
            build.onResolve({ filter: /x\\.mjs$/ }, args => {
              hookCalls.push({ path: args.path, importer: args.importer });
              return { path: ${name} };
            });
          },
        });
      `;
      const result = await pair({
        "m.mjs": `import x from "./x.mjs";\nexport { x };\n`,
        "x.mjs": `export default "x " + import.meta.url;\n`,
        "v.mjs": `export default "v " + import.meta.url;\n`,
        "twin.mjs": `
          import { report } from "./observe.mjs";
          ${virtualHook}
          report({ x: (await import(import.meta.dir + "/m.mjs")).x, hookCalls });
        `,
        "cap.mjs": `${capPrelude}
          import { dirname, join } from "node:path";
          import { callsOf, distinct, makeTable, report } from "./observe.mjs";
          ${virtualHook}
          registerLoad(makeTable({
            resolve: (specifier, referrer, type, user) => ({ key: (user ?? join(dirname(referrer), specifier)) + "?omp-context=1" }),
          }));
          const { x } = await import(import.meta.dir + "/m.mjs?omp-context=1");
          report({ x, hookCalls, resolves: distinct(callsOf("resolve")), loads: callsOf("load").map(call => call.key) });
        `,
      });
      const twin = result.twin();
      expect(twin.record).toEqual({ x: "virtual module", hookCalls: [{ path: "./x.mjs", importer: "<dir>/m.mjs" }] });
      const cap = result.cap();
      expect(cap.record).toEqual({ ...twin.record, resolves: [], loads: [`<dir>/m.mjs?${Q}`] });
      expect(cap.exitCode).toBe(0);
    });
  }
});

test.concurrent(
  "a pre-registered build.module() provider serves both a resolve answer and a direct key without a keyOf claim",
  async () => {
    const virtual = `
      Bun.plugin({
        name: "virtual keys",
        setup(build) {
          for (const name of ["v.mjs", "w.mjs"])
            build.module(import.meta.dir + "/" + name + "?omp-context=1", () => ({ exports: { default: "virtual module" }, loader: "object" }));
        },
      });
    `;
    const result = await pair({
      "m.mjs": `import v from "./v.mjs";\nexport { v };\n`,
      "v.mjs": `export default "v " + import.meta.url;\n`,
      "w.mjs": `export default "w " + import.meta.url;\n`,
      "twin.mjs": `
        import { report } from "./observe.mjs";
        ${virtual}
        const { default: v } = await import(import.meta.dir + "/v.mjs?omp-context=1");
        const { default: w } = await import(import.meta.dir + "/w.mjs?omp-context=1");
        report({ v, w });
      `,
      "cap.mjs": `${capPrelude}
        import { callsOf, makeTable, report } from "./observe.mjs";
        ${virtual}
        registerLoad(makeTable({
          resolve: specifier => (specifier === "./v.mjs" ? { key: import.meta.dir + "/v.mjs?omp-context=1" } : null),
          keyOf: path => path + "?omp-context=1",
        }));
        const { v } = await import(import.meta.dir + "/m.mjs?omp-context=1");
        const { default: w } = await import(import.meta.dir + "/w.mjs?omp-context=1");
        report({ v, w, loads: callsOf("load").map(call => call.key), keyOf: callsOf("keyOf").map(call => call.path) });
      `,
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ v: "virtual module", w: "virtual module" });
    const cap = result.cap();
    expect(cap.record).toEqual({
      v: "virtual module",
      w: "virtual module",
      loads: [`<dir>/m.mjs?${Q}`],
      keyOf: [],
    });
    expect(cap.exitCode).toBe(0);
  },
);

// A build.module() name registered before the load's resolve answers it, as the answer's key K itself or as K's plain
// path, is Bun's own name: the request resolves to it, as Bun's own import of the name does, and gets its module, though
// keyOf would claim every file as the load's. The twin imports that name. No file sub/m.mjs exists, so only the module
// can serve the import.
for (const [form, name] of [
  ["the answer's key itself", `import.meta.dir + "/sub/m.mjs?omp-context=1"`],
  ["the answer's plain path", `import.meta.dir + "/sub/m.mjs"`],
] as const) {
  test.concurrent(
    `a resolve answer whose name, as ${form}, a build.module() module held before the answer: the import gets the module, as Bun's own import of the name does, and neither load nor keyOf is asked about the key`,
    async () => {
      const registered = `
        const name = ${name};
        Bun.plugin({ name: "registered", setup(build) { build.module(name, () => ({ exports: { from: "virtual" }, loader: "object" })); } });
      `;
      const result = await pair({
        "e.mjs": `import { from } from "./sub/m.mjs";\nexport { from };\n`,
        "twin.mjs": `
          import { report } from "./observe.mjs";
          ${registered}
          report({ from: (await import(name)).from });
        `,
        "cap.mjs": `${capPrelude}
          import { callsOf, makeTable, report } from "./observe.mjs";
          ${registered}
          registerLoad(makeTable({
            resolve: specifier => (specifier === "./sub/m.mjs" ? { key: import.meta.dir + "/sub/m.mjs?omp-context=1" } : null),
            keyOf: path => path + "?omp-context=1",
          }));
          const { from } = await import(import.meta.dir + "/e.mjs?omp-context=1");
          report({ from, loads: callsOf("load").map(call => call.key), keyOf: callsOf("keyOf").map(call => call.path) });
        `,
      });
      expect(result.twin().record).toEqual({ from: "virtual" });
      const cap = result.cap();
      expect(cap.record).toEqual({ from: "virtual", loads: [`<dir>/e.mjs?${Q}`], keyOf: [] });
      expect(cap.exitCode).toBe(0);
    },
  );
}

// A build.module() name registered after the load made the key K, as K itself or as K's plain path, then a later import
// that the table answers with K. Bun's own import of K gets the module only where K itself is the name: build.module()
// takes the module loader's record of its own name away, and a name that is K's plain path leaves K's record standing.
// The twin imports K itself at both reaches.
for (const [form, name] of [
  ["the key itself", "key"],
  ["the key's plain path", `import.meta.dir + "/sub/m.mjs"`],
] as const) {
  test.concurrent(
    `a build.module() name registered as ${form} after the load made the key: a later import that the table answers with the key gets what Bun's own import of the key gets`,
    async () => {
      const importer = `import { from } from "./sub/m.mjs";\nexport { from };\n`;
      const late = `const name = ${name};\nBun.plugin({ name: "late", setup(build) { build.module(name, () => ({ exports: { from: "virtual" }, loader: "object" })); } });`;
      const result = await pair({
        "sub/m.mjs": `export const from = "file";\n`,
        "e1.mjs": importer,
        "e2.mjs": importer,
        "twin.mjs": `
          import { report } from "./observe.mjs";
          const key = import.meta.dir + "/sub/m.mjs?omp-context=1";
          const first = (await import(key)).from;
          ${late}
          const second = (await import(key)).from;
          report({ first, second });
        `,
        "cap.mjs": `${capPrelude}
          import { makeTable, report } from "./observe.mjs";
          const key = import.meta.dir + "/sub/m.mjs?omp-context=1";
          registerLoad(makeTable({ resolve: specifier => (specifier === "./sub/m.mjs" ? { key } : null) }));
          const first = (await import(import.meta.dir + "/e1.mjs?omp-context=1")).from;
          ${late}
          const second = (await import(import.meta.dir + "/e2.mjs?omp-context=1")).from;
          report({ first, second });
        `,
      });
      const cap = result.cap();
      expect(cap.record).toEqual(result.twin().record);
      expect(cap.exitCode).toBe(0);
    },
  );
}

// Requests of the host, which Bun resolves with no table: the hook answers a build.module() name that ends in the
// load's query, at whose plain path the file v.mjs has the marker "disk".
test.concurrent(
  "the host's import and require whose user hook answers a build.module() name that ends in the load's query, beside a file at its plain path, get the module, and load is not asked",
  async () => {
    const hook = `
      const hookCalls = [];
      Bun.plugin({
        name: "virtual",
        setup(build) {
          build.module(import.meta.dir + "/v.mjs?omp-context=1", () => ({ exports: { marker: "virtual" }, loader: "object" }));
          build.onResolve({ filter: /^\\.\\/x\\.(?:mjs|cjs)$/ }, args => {
            hookCalls.push(args.path);
            return { path: import.meta.dir + "/v.mjs?omp-context=1" };
          });
        },
      });
    `;
    const reach = `const imported = (await import("./x.mjs")).marker;\nconst required = require("./x.cjs").marker;`;
    const result = await pair({
      "v.mjs": `export const marker = "disk";\n`,
      "twin.mjs": `
        import { report } from "./observe.mjs";
        ${hook}
        ${reach}
        report({ imported, required, hookCalls });
      `,
      "cap.mjs": `${capPrelude}
        import { callsOf, makeTable, report } from "./observe.mjs";
        ${hook}
        registerLoad(makeTable());
        ${reach}
        report({ imported, required, hookCalls, loads: callsOf("load").map(call => call.key) });
      `,
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ imported: "virtual", required: "virtual", hookCalls: ["./x.mjs", "./x.cjs"] });
    const cap = result.cap();
    expect(cap.record).toEqual({ ...twin.record, loads: [] });
    expect(cap.exitCode).toBe(0);
  },
);

// The host's hook answers ./x.mjs with a build.module() name that ends in the load's query, whose module has
// JavaScript source. A second hook notes each request of ./dep.mjs and ./dep.cjs with its importer.
test.concurrent(
  "a build.module() module with JavaScript source that a user hook answers under a key of the load: its own import, import() and import.meta.require resolve as Bun's own do, and neither resolve nor require of the table is asked",
  async () => {
    const source = [
      `import dep from "./dep.mjs";`,
      `export const marker = "virtual";`,
      `export const imported = dep;`,
      `export const later = () => import("./dep.mjs").then(ns => ns.default);`,
      `export const required = import.meta.require("./dep.cjs");`,
      `export const meta = import.meta.url;`,
    ].join("\n");
    const hook = `
      const depCalls = [];
      Bun.plugin({
        name: "virtual source",
        setup(build) {
          build.module(import.meta.dir + "/v.mjs?omp-context=1", () => ({ contents: ${JSON.stringify(source)}, loader: "js" }));
          build.onResolve({ filter: /^\\.\\/x\\.mjs$/ }, () => ({ path: import.meta.dir + "/v.mjs?omp-context=1" }));
          build.onResolve({ filter: /^\\.\\/dep\\.(?:mjs|cjs)$/ }, args => {
            depCalls.push({ path: args.path, importer: args.importer });
          });
        },
      });
    `;
    const reach = `const ns = await import("./x.mjs");
      const got = { marker: ns.marker, imported: ns.imported, later: await ns.later(), required: ns.required, meta: ns.meta };`;
    const result = await pair({
      "v.mjs": `export const marker = "disk";\n`,
      "dep.mjs": `export default "dep";\n`,
      "dep.cjs": `module.exports = "dep cjs";\n`,
      "twin.mjs": `
        import { report } from "./observe.mjs";
        ${hook}
        ${reach}
        report({ ...got, depCalls });
      `,
      "cap.mjs": `${capPrelude}
        import { callsOf, makeTable, report } from "./observe.mjs";
        ${hook}
        registerLoad(makeTable());
        ${reach}
        report({ ...got, depCalls, resolves: callsOf("resolve"), requires: callsOf("require"), loads: callsOf("load").map(call => call.key) });
      `,
    });
    const twin = result.twin();
    const dep = (path: string) => ({ path, importer: "<dir>/v.mjs" });
    expect(twin.record).toEqual({
      marker: "virtual",
      imported: "dep",
      later: "dep",
      required: "dep cjs",
      meta: `file://<dir>/v.mjs?${Q}`,
      depCalls: [dep("./dep.mjs"), dep("./dep.cjs"), dep("./dep.mjs")],
    });
    const cap = result.cap();
    expect(cap.record).toEqual({ ...twin.record, resolves: [], requires: [], loads: [] });
    expect(cap.exitCode).toBe(0);
  },
);

// JSC keeps one module record per key, so where a build.module() name ends in a live load's query, each request of it
// must get the same module, whichever comes first. Each child runs, in the case's order, an import of the key itself
// ("load"), a host require and a host import whose user hook answers the key, and notes for each where its default
// export came from ("load" for the load's record, "virtual" for the module, "disk" for the file) and whether it is the
// first request's object.
const orderSetup = `
  const key = import.meta.dir + "/v.mjs?omp-context=1";
  Bun.plugin({
    name: "virtual key",
    setup(build) {
      build.module(key, () => ({ exports: { default: { from: "virtual" } }, loader: "object" }));
      build.onResolve({ filter: /^\\.\\/x\\.(?:mjs|cjs)$/ }, () => ({ path: key }));
    },
  });
  const steps = {
    load: async () => (await import(key)).default,
    "hook require": async () => require("./x.cjs").default,
    "hook import": async () => (await import("./x.mjs")).default,
  };
  async function run(order) {
    const got = [];
    let first;
    for (const step of order) {
      try {
        const value = await steps[step]();
        first ??= value;
        got.push({ step, from: value?.from ?? null, same: value === first });
      } catch (error) {
        got.push({ step, error: String(error?.message ?? error) });
      }
    }
    return got;
  }
`;
for (const [name, keyOf] of [
  ["keyOf would claim the file", `path => path + "?omp-context=1"`],
  ["keyOf would return null", `() => null`],
] as const) {
  for (const [when, order] of [
    ["the load reaches it first", ["load", "hook require", "hook import"]],
    ["a user hook answers it first", ["hook require", "hook import", "load"]],
  ] as const) {
    test.concurrent(
      `a pre-registered build.module() provider where ${name} and ${when}: every request gets the provider without a table claim`,
      async () => {
        const result = await pair({
          "v.mjs": `export default { from: "disk" };\n`,
          "twin.mjs": `
          import { report } from "./observe.mjs";
          ${orderSetup}
          report({ got: await run(${JSON.stringify(order)}) });
        `,
          "cap.mjs": `${capPrelude}
          import { callsOf, makeTable, report } from "./observe.mjs";
          ${orderSetup}
          registerLoad(makeTable({
            load: loaded => (loaded === key ? { contents: 'export default { from: "load" };', loader: "js" } : null),
            keyOf: ${keyOf},
          }));
          report({ got: await run(${JSON.stringify(order)}), loads: callsOf("load").map(call => call.key) });
        `,
        });
        const twin = result.twin();
        expect(twin.record).toEqual({ got: order.map(step => ({ step, from: "virtual", same: true })) });
        const cap = result.cap();
        expect(cap.record).toEqual({
          got: order.map(step => ({ step, from: "virtual", same: true })),
          loads: [],
        });
        expect(cap.exitCode).toBe(0);
      },
    );
  }
}

const V_CJS = `globalThis.evaluations = (globalThis.evaluations ?? 0) + 1;\nmodule.exports = { from: "disk" };\n`;
const V_MJS = `globalThis.evaluations = (globalThis.evaluations ?? 0) + 1;\nexport default { from: "disk" };\n`;
const keyOfNullTable = `registerLoad(makeTable({ name: "second", keyOf: () => null }));`;
const objectTable = `registerLoad(makeTable({ name: "second", load: () => ({ exports: { __esModule: true, default: { from: "second" } }, loader: "object" }) }));`;
/**
 * A user onLoad hook, installed late, of the files that the regular expression `filter` matches (v.cjs and v.mjs unless
 * given), that notes each path it gets and returns `answer`, which it keeps in `globalThis.answers`.
 */
const hookAnswering = (answer: string, filter = String.raw`/\/v\.[cm]js/`) => `
          Bun.plugin({
            name: "late hook",
            setup(build) {
              build.onLoad({ filter: ${filter} }, args => {
                hooked.push(args.path);
                const answer = ${answer};
                (globalThis.answers ??= []).push(answer);
                return answer;
              });
            },
          });`;
const lateHook = hookAnswering(`{ exports: { __esModule: true, default: { from: "hook" } }, loader: "object" }`);
const keyKinds = {
  numbered: {
    name: "a key made by runText before its first fetch",
    table: `keyOf: () => null`,
    requireFirst: "const required = require(key);",
    importFirst: "const imported = await import(key);",
  },
  resolved: {
    name: "a key that the load's resolve answers",
    table: `resolve: specifier => (specifier === "./v.cjs" || specifier === "./v.mjs" ? { key: import.meta.dir + specifier.slice(1) + "?omp-context=1" } : null)`,
    requireFirst: `const required = requireWithOwner(import.meta.dir + "/cap.mjs?omp-context=1", createRequire(import.meta.dir + "/cap.mjs"), "./v.cjs", ownedCommonJS(loader));`,
    importFirst: `const imported = (await import(import.meta.dir + "/m.mjs?omp-context=1")).v;`,
  },
} as const;
/** What the tables are asked when each kind's key is first reached. */
const firstAsks = {
  "numbered v.cjs": [`first load <dir>/v.cjs?${Q}`],
  "resolved v.cjs": ["first resolve ./v.cjs"],
  "numbered v.mjs": [`first load <dir>/v.mjs?${Q}`],
  "resolved v.mjs": [`first load <dir>/m.mjs?${Q}`, "first resolve ./v.mjs", `first load <dir>/v.mjs?${Q}`],
} as const;
/**
 * The capability child: `first` reaches the key of `file` of `kind` under the load "first", whose table is dropped;
 * `setup` runs and `next` reaches the key again. It reports `fields`, the evaluations of the file's body, each path
 * that the hook got, and what the tables were asked: each keyOf, resolve and load call and each call of the table
 * "second".
 */
function droppedCap(
  file: string,
  kind: keyof typeof keyKinds,
  first: string,
  setup: string,
  next: string,
  fields: string,
) {
  return `
          import * as loader from "bun:loader";
          import { registerLoad, requireWithOwner, runText } from "bun:loader";
          import { createRequire } from "node:module";
          import { calls, makeTable, ownedCommonJS, report } from "./observe.mjs";
          const key = import.meta.dir + "/${file}?omp-context=1";
          const hooked = [];
          const drop = registerLoad(makeTable({ name: "first", ${keyKinds[kind].table} }));
          ${kind === "numbered" ? `if (runText(key, 1) !== null) throw new Error("text existed before the first fetch");` : ""}
          ${first}
          drop();
          ${setup}
          ${next}
          report({ ${fields}, evaluations: globalThis.evaluations, hooked, asked: calls
            .filter(call => call.table === "second" || ["keyOf", "resolve", "load"].includes(call.fn))
            .map(call => [call.table, call.fn, call.key ?? call.path ?? call.specifier].join(" ")) });
        `;
}
/** The twin: `first` and `next` reach `file` by its plain path, with the user hook `hook` installed between them. */
function droppedTwin(file: string, first: string, hook: string, next: string, fields: string) {
  const reach = (text: string) => text.replaceAll("KEY", `import.meta.dir + "/${file}"`);
  return `
          import { report } from "./observe.mjs";
          const hooked = [];
          ${reach(first)}
          ${hook}
          ${reach(next)}
          report({ ${fields}, evaluations: globalThis.evaluations ?? 0, hooked });
        `;
}

// The first request is a require of the CommonJS file v.cjs under the key, and an import of the key follows. The twin
// requires and then imports v.cjs, which Bun's require map keeps as one record unless the hook answers the import.
for (const [kind, after, setup, table, hook] of [
  ["numbered", "a new table under the same query whose keyOf gives null", keyOfNullTable, true, false],
  ["numbered", "a new table under the same query whose load answers an object module", objectTable, true, false],
  ["numbered", "no table", "", false, false],
  ["numbered", "no table and a user onLoad hook of its file that answers an object module", lateHook, false, true],
  ["resolved", "a new table under the same query whose load answers an object module", objectTable, true, false],
  ["resolved", "no table and a user onLoad hook of its file that answers an object module", lateHook, false, true],
] as const) {
  const reached = kind === "numbered" ? "a require" : "an owned require";
  test.concurrent(
    `${keyKinds[kind].name}, reached first by ${reached} of its CommonJS file: once the table is dropped, with ${after}, an import of the key gets the require's one record`,
    async () => {
      const fields = `exports: required, requiredIsDefault: required === imported.default, from: imported.default?.from ?? null`;
      const result = await pair({
        "v.cjs": V_CJS,
        "twin.mjs": droppedTwin(
          "v.cjs",
          "const required = require(KEY);",
          hook ? lateHook : "",
          "const imported = await import(KEY);",
          fields,
        ),
        "cap.mjs": droppedCap(
          "v.cjs",
          kind,
          keyKinds[kind].requireFirst,
          setup,
          "const imported = await import(key);",
          fields,
        ),
      });
      const twin = result.twin();
      expect(twin.record).toEqual({
        exports: { from: "disk" },
        requiredIsDefault: !hook,
        from: hook ? "hook" : "disk",
        evaluations: 1,
        hooked: hook ? ["<dir>/v.cjs"] : [],
      });
      const cap = result.cap();
      const { evaluations, asked, hooked, ...got } = cap.record;
      expect(got).toEqual({ exports: { from: "disk" }, requiredIsDefault: true, from: "disk" });
      expect(evaluations).toBe(1);
      expect(asked).toEqual(firstAsks[`${kind} v.cjs`]);
      expect(hooked).toEqual((twin.record.hooked as string[]).map(path => (table ? path : `${path}?${Q}`)));
      expect(cap.exitCode).toBe(0);
    },
  );
}

// The first request is an import of the ES file v.mjs under the key, whose record the module loader keeps, and a
// require of the key follows. The twin imports and then requires v.mjs, whose require gets the import's namespace
// unless the hook answers the require.
for (const [kind, after, setup, table] of [
  [
    "numbered",
    "a new table under the same query whose load answers an object module, and a user onLoad hook of its file that answers one",
    objectTable + lateHook,
    true,
  ],
  ["numbered", "no table and a user onLoad hook of its file that answers an object module", lateHook, false],
  [
    "resolved",
    "a new table under the same query whose load answers an object module, and a user onLoad hook of its file that answers one",
    objectTable + lateHook,
    true,
  ],
  ["resolved", "no table and a user onLoad hook of its file that answers an object module", lateHook, false],
] as const) {
  test.concurrent(
    `${keyKinds[kind].name}, reached first by an import of its ES file: once the table is dropped, with ${after}, a require of the key gets the import's one record`,
    async () => {
      const fields = `requiredIsImported: required === imported, from: (required.default ?? required).from ?? null`;
      const result = await pair({
        "v.mjs": V_MJS,
        "m.mjs": `import * as v from "./v.mjs";\nexport { v };\n`,
        "twin.mjs": droppedTwin(
          "v.mjs",
          "const imported = await import(KEY);",
          lateHook,
          "const required = require(KEY);",
          fields,
        ),
        "cap.mjs": droppedCap(
          "v.mjs",
          kind,
          keyKinds[kind].importFirst,
          setup,
          "const required = require(key);",
          fields,
        ),
      });
      const twin = result.twin();
      expect(twin.record).toEqual({ requiredIsImported: false, from: "hook", evaluations: 1, hooked: ["<dir>/v.mjs"] });
      const cap = result.cap();
      const { evaluations, asked, hooked, ...got } = cap.record;
      expect(got).toEqual({ requiredIsImported: true, from: "disk" });
      expect(evaluations).toBe(1);
      expect(asked).toEqual(firstAsks[`${kind} v.mjs`]);
      expect(hooked).toEqual((twin.record.hooked as string[]).map(path => (table ? path : `${path}?${Q}`)));
      expect(cap.exitCode).toBe(0);
    },
  );
}

// A request of the key with a type attribute is no untyped request: it gets the file's own asset, as Bun's own import
// of the plain path with that type gives it, and load is not asked about it.
test.concurrent(
  "a key made by runText, reached first by require: after its table is dropped, a typed import gets the file's text without asking the replacement table",
  async () => {
    const fields = `exports: required, text`;
    const typed = `const { default: text } = await import(KEY, { with: { type: "text" } });`;
    const result = await pair({
      "v.cjs": V_CJS,
      "twin.mjs": `
        import { report } from "./observe.mjs";
        const required = require(import.meta.dir + "/v.cjs");
        ${typed.replace("KEY", `import.meta.dir + "/v.cjs"`)}
        report({ ${fields}, evaluations: globalThis.evaluations });
      `,
      "cap.mjs": droppedCap(
        "v.cjs",
        "numbered",
        keyKinds.numbered.requireFirst,
        objectTable,
        typed.replace("KEY", "key"),
        fields,
      ),
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ exports: { from: "disk" }, text: V_CJS, evaluations: 1 });
    const cap = result.cap();
    const { evaluations, asked, hooked, ...got } = cap.record;
    expect(got).toEqual({ exports: { from: "disk" }, text: V_CJS });
    expect(evaluations).toBe(1);
    expect(asked).toEqual(firstAsks["numbered v.cjs"]);
    expect(hooked).toEqual([]);
    expect(cap.exitCode).toBe(0);
  },
);

// A key that a load made keeps its first record only while that record lives. A CommonJS record whose body threw does
// not live: Bun's own require drops it, so a later require or import of the key runs the body again and throws a new
// error. An ES record whose evaluation threw lives, also the one that an import of a CommonJS file makes, and a later
// require of the key gets its error again. The twin makes the same requests of the file's plain path.
const THROWING_BODY = `globalThis.evaluations = (globalThis.evaluations ?? 0) + 1;\nclass BodyError extends Error {}\nthrow new BodyError("body run " + globalThis.evaluations);\n`;
/**
 * Code that defines `attempt(request)`, which makes the request and notes in `outcomes` that it returned, or the class
 * name and message of what it threw, and whether that error and its class are the first error's.
 */
const attempts = `
          const errors = [];
          const outcomes = [];
          async function attempt(request) {
            try {
              await request();
              outcomes.push({ returned: true });
            } catch (error) {
              errors.push(error);
              outcomes.push({
                threw: error.constructor.name,
                message: error.message,
                sameError: error === errors[0],
                sameClass: error.constructor === errors[0].constructor,
              });
            }
          }`;
/** `attempt` of a require or an import of `target`. */
const attempted = (request: "require" | "import", target: string) =>
  request === "require" ? `await attempt(async () => require(${target}));` : `await attempt(() => import(${target}));`;
const firstError = { threw: "BodyError", message: "body run 1", sameError: true, sameClass: true };
const secondError = { threw: "BodyError", message: "body run 2", sameError: false, sameClass: false };
const requestNames = { require: "a require", import: "an import" } as const;
for (const kind of ["numbered", "resolved"] as const) {
  for (const [file, first, next, again] of [
    ["v.cjs", "require", "require", true],
    ["v.cjs", "import", "require", false],
    ["v.cjs", "require", "import", true],
    ["v.mjs", "import", "require", false],
  ] as const) {
    const body = THROWING_BODY + (file === "v.cjs" ? `module.exports = { from: "disk" };\n` : `export default {};\n`);
    // The first request of a key that the load's resolve answers comes from a module under the key: an owned require of
    // the file, or an import of m.mjs, which imports it.
    const capFirst =
      kind === "numbered"
        ? attempted(first, "key")
        : first === "require"
          ? `await attempt(async () => requireWithOwner(import.meta.dir + "/cap.mjs?omp-context=1", createRequire(import.meta.dir + "/cap.mjs"), "./${file}", ownedCommonJS(loader)));`
          : attempted("import", `import.meta.dir + "/m.mjs?omp-context=1"`);
    const twinFirst =
      kind === "resolved" && first === "import"
        ? attempted("import", `import.meta.dir + "/m.mjs"`)
        : attempted(first, "KEY");
    const asked =
      kind === "resolved" && first === "import" && file === "v.cjs"
        ? [`first load <dir>/m.mjs?${Q}`, "first resolve ./v.cjs", `first load <dir>/v.cjs?${Q}`]
        : firstAsks[`${kind} ${file}`];
    const fileKind = file === "v.cjs" ? "CommonJS" : "ES";
    const outcome = again ? "runs the body again and throws a new error" : "throws the first error again";
    test.concurrent(
      `${keyKinds[kind].name}, whose ${fileKind} file's body throws, reached first by ${requestNames[first]}: once the table is dropped, ${requestNames[next]} of the key ${outcome}, as Bun's own requests of the file do`,
      async () => {
        const result = await pair({
          [file]: body,
          "m.mjs": `import * as v from "./${file}";\nexport { v };\n`,
          "twin.mjs": droppedTwin(file, attempts + twinFirst, "", attempted(next, "KEY"), "outcomes"),
          "cap.mjs": droppedCap(file, kind, attempts + capFirst, "", attempted(next, "key"), "outcomes"),
        });
        const twin = result.twin();
        expect(twin.record).toEqual({
          outcomes: [firstError, again ? secondError : firstError],
          evaluations: again ? 2 : 1,
          hooked: [],
        });
        const cap = result.cap();
        const { asked: capAsked, ...got } = cap.record;
        expect(got).toEqual(twin.record);
        expect(capAsked).toEqual(asked);
        expect(cap.exitCode).toBe(0);
      },
    );
  }
}

// A user onLoad hook whose answer Bun refuses fails a request of the key as it fails Bun's own load of the file,
// whether or not the key's record lives. Bun's hook runner refuses a null or undefined that the hook returns. An answer
// still pending when the runner gets it is awaited by an import, and Bun's own load gives its value to Bun's
// validator, which refuses null and undefined, or fails with its rejection. A require refuses a pending answer as an
// async module, and Bun's own require still gives its value to that validator, whose refusal, or the answer's
// rejection, rejects a promise that nothing handles.
const hookRefused = { name: "TypeError", message: "onLoad() expects an object returned" };
const validatorRefused = { name: "Error", message: "Expected module mock to return an object" };
const refusedAnswers = [
  { answered: "null", answer: "null", pending: false, refusal: hookRefused },
  { answered: "undefined", answer: "undefined", pending: false, refusal: hookRefused },
  {
    answered: "a pending null",
    answer: "(async () => { await null; return null; })()",
    pending: true,
    refusal: validatorRefused,
  },
  {
    answered: "a pending undefined",
    answer: "(async () => { await null; return undefined; })()",
    pending: true,
    refusal: validatorRefused,
  },
  {
    answered: "a pending rejection",
    answer: `(async () => { await null; throw new Error("hook rejected later"); })()`,
    pending: true,
    refusal: { name: "Error", message: "hook rejected later" },
  },
] as const;
type Refused = (typeof refusedAnswers)[number];
/**
 * Code that makes `request` and sets `failed` to the name and message of what it threw, or to null, and then waits for
 * the hook's answers to settle, after Bun's own reactions to them.
 */
const failing = (request: string) => `
          let failed = null;
          try {
            ${request};
          } catch (error) {
            failed = { name: error.name, message: error.message };
          }
          await Promise.allSettled(globalThis.answers ?? []);`;
/** How a child exited, and the message of each rejection that nothing handled, as Bun printed it. */
function unhandled(run: Run) {
  return { exitCode: run.exitCode, rejections: Array.from(run.stderr.matchAll(/^error: (.*)$/gm), match => match[1]) };
}
/** What Bun's own require of `path` throws for any pending answer of the hook: it is an async module. */
function asyncModule(path: string) {
  return {
    name: "TypeError",
    message: `require() async module "${path}" is unsupported. use "await import()" instead.`,
  };
}
/** What Bun's own require of `path` throws for the hook's answer. */
function requireRefusal(path: string, { pending, refusal }: Refused) {
  return pending ? asyncModule(path) : refusal;
}
/** How Bun's own require leaves the process for the hook's answer: a pending one's refusal is a rejection. */
function requireUnhandled({ pending, refusal }: Refused) {
  return pending ? { exitCode: 1, rejections: [refusal.message] } : { exitCode: 0, rejections: [] };
}
for (const kind of ["numbered", "resolved"] as const) {
  for (const refused of refusedAnswers) {
    const hook = hookAnswering(refused.answer);
    const reached = kind === "numbered" ? "a require" : "an owned require";
    test.concurrent(
      `${keyKinds[kind].name}, reached first by ${reached} of its CommonJS file: once the table is dropped, with no table and a user onLoad hook of its file that answers ${refused.answered}, an import of the key fails as Bun's own import of the file fails`,
      async () => {
        const result = await pair({
          "v.cjs": V_CJS,
          "twin.mjs": droppedTwin(
            "v.cjs",
            "const required = require(KEY);",
            hook,
            failing("await import(KEY)"),
            "failed",
          ),
          "cap.mjs": droppedCap(
            "v.cjs",
            kind,
            keyKinds[kind].requireFirst,
            hook,
            failing("await import(key)"),
            "failed",
          ),
        });
        const twin = result.twin();
        expect(twin.record).toEqual({ failed: refused.refusal, evaluations: 1, hooked: ["<dir>/v.cjs"] });
        expect(unhandled(twin)).toEqual({ exitCode: 0, rejections: [] });
        const cap = result.cap();
        const { evaluations, asked, hooked, ...got } = cap.record;
        expect(got).toEqual({ failed: refused.refusal });
        expect(unhandled(cap)).toEqual(unhandled(twin));
        expect(evaluations).toBe(1);
        expect(asked).toEqual(firstAsks[`${kind} v.cjs`]);
        expect(hooked).toEqual((twin.record.hooked as string[]).map(path => `${path}?${Q}`));
      },
    );
    test.concurrent(
      `${keyKinds[kind].name}, reached first by an import of its ES file: once the table is dropped, with no table and a user onLoad hook of its file that answers ${refused.answered}, a require of the key fails as Bun's own require of the file fails`,
      async () => {
        const result = await pair({
          "v.mjs": V_MJS,
          "m.mjs": `import * as v from "./v.mjs";\nexport { v };\n`,
          "twin.mjs": droppedTwin(
            "v.mjs",
            "const imported = await import(KEY);",
            hook,
            failing("require(KEY)"),
            "failed",
          ),
          "cap.mjs": droppedCap("v.mjs", kind, keyKinds[kind].importFirst, hook, failing("require(key)"), "failed"),
        });
        const twin = result.twin();
        expect(twin.record).toEqual({
          failed: requireRefusal("<dir>/v.mjs", refused),
          evaluations: 1,
          hooked: ["<dir>/v.mjs"],
        });
        expect(unhandled(twin)).toEqual(requireUnhandled(refused));
        const cap = result.cap();
        const { evaluations, asked, hooked, ...got } = cap.record;
        expect(got).toEqual({ failed: requireRefusal(`<dir>/v.mjs?${Q}`, refused) });
        expect(unhandled(cap)).toEqual(unhandled(twin));
        expect(evaluations).toBe(1);
        expect(asked).toEqual(firstAsks[`${kind} v.mjs`]);
        expect(hooked).toEqual((twin.record.hooked as string[]).map(path => `${path}?${Q}`));
      },
    );
  }
}

// A hook's answer for a key whose record lives goes through Bun's own handling, as any answer does; only its value is
// set aside.
test.concurrent(
  "a key that the load's resolve answers, reached first by an owned require of its CommonJS file: once the table is dropped, with no table and a user onLoad hook of its file whose contents do not parse, an import of the key fails as Bun's own import of the file fails to parse them",
  async () => {
    const hook = hookAnswering(`{ contents: "module.exports = (;", loader: "js" }`);
    const importing = `let imported = null;${failing("imported = await import(KEY)")}`;
    const fields = "failed, gotRecord: imported?.default === required";
    const result = await pair({
      "v.cjs": V_CJS,
      "twin.mjs": droppedTwin("v.cjs", "const required = require(KEY);", hook, importing, fields),
      "cap.mjs": droppedCap(
        "v.cjs",
        "resolved",
        keyKinds.resolved.requireFirst,
        hook,
        importing.replaceAll("KEY", "key"),
        fields,
      ),
    });
    const twin = result.twin();
    expect(twin.record).toEqual({
      failed: { name: "BuildMessage", message: "Unexpected ;" },
      gotRecord: false,
      evaluations: 1,
      hooked: ["<dir>/v.cjs"],
    });
    expect(unhandled(twin)).toEqual({ exitCode: 0, rejections: [] });
    const cap = result.cap();
    const { evaluations, asked, hooked, ...got } = cap.record;
    expect(got).toEqual({ failed: { name: "BuildMessage", message: "Unexpected ;" }, gotRecord: false });
    expect(unhandled(cap)).toEqual(unhandled(twin));
    expect(evaluations).toBe(1);
    expect(asked).toEqual(firstAsks["resolved v.cjs"]);
    expect(hooked).toEqual([`<dir>/v.cjs?${Q}`]);
  },
);

/**
 * The capability child for `key`, the key of `file` under the load "first", which no load made: host code reaches it
 * by its own string, and the table answers nothing, so Bun reads the file. `first` runs, the user hook `hook` is
 * installed and `next` runs. It reports `fields` (`failed` unless given), the evaluations of the file's body, each path
 * that the hook got, and each keyOf, resolve and load call of the table.
 */
function unmadeCap(file: string, first: string, hook: string, next: string, fields = "failed") {
  return `
          import { registerLoad } from "bun:loader";
          import { calls, makeTable, report } from "./observe.mjs";
          const key = import.meta.dir + "/${file}?omp-context=1";
          const hooked = [];
          registerLoad(makeTable({ name: "first" }));
          ${first}
          ${hook}
          ${next}
          report({ ${fields}, evaluations: globalThis.evaluations ?? 0, hooked, asked: calls
            .filter(call => ["keyOf", "resolve", "load"].includes(call.fn))
            .map(call => [call.table, call.fn, call.key ?? call.path ?? call.specifier].join(" ")) });
        `;
}

// A key that no load made, under its live load, reached by its own string: the hook runs about the key's plain path
// before the table is asked (fetchKeyedSource), or, for a require of a key whose ES record the module loader holds,
// before that record is bound (requireLoadRecord). An answer that Bun refuses fails the request as it fails Bun's own
// request of the file, and the table is not asked about the key once a request is refused. A require's refusal of a
// pending answer names the key that it requested, as Bun's own require of an id names that id, while the hook still
// gets the plain path.
for (const refused of refusedAnswers) {
  const hook = hookAnswering(refused.answer);
  const unmade = `a key that no load made, under a live load whose table answers nothing`;
  test.concurrent(
    `${unmade}, with a user onLoad hook of its file that answers ${refused.answered}: an import of the key fails as Bun's own import of the file fails`,
    async () => {
      const result = await pair({
        "v.mjs": V_MJS,
        "twin.mjs": droppedTwin("v.mjs", "", hook, failing("await import(KEY)"), "failed"),
        "cap.mjs": unmadeCap("v.mjs", "", hook, failing("await import(key)")),
      });
      const twin = result.twin();
      expect(twin.record).toEqual({ failed: refused.refusal, evaluations: 0, hooked: ["<dir>/v.mjs"] });
      expect(unhandled(twin)).toEqual({ exitCode: 0, rejections: [] });
      const cap = result.cap();
      const { evaluations, asked, hooked, ...got } = cap.record;
      expect(got).toEqual({ failed: refused.refusal });
      expect(unhandled(cap)).toEqual(unhandled(twin));
      expect(evaluations).toBe(0);
      expect(asked).toEqual([]);
      expect(hooked).toEqual(twin.record.hooked);
    },
  );
  test.concurrent(
    `${unmade}, imported first, with a user onLoad hook of its file that answers ${refused.answered}: a require of the key fails as Bun's own require of the file fails`,
    async () => {
      const result = await pair({
        "v.mjs": V_MJS,
        "twin.mjs": droppedTwin("v.mjs", "await import(KEY);", hook, failing("require(KEY)"), "failed"),
        "cap.mjs": unmadeCap("v.mjs", "await import(key);", hook, failing("require(key)")),
      });
      const twin = result.twin();
      expect(twin.record).toEqual({
        failed: requireRefusal("<dir>/v.mjs", refused),
        evaluations: 1,
        hooked: ["<dir>/v.mjs"],
      });
      expect(unhandled(twin)).toEqual(requireUnhandled(refused));
      const cap = result.cap();
      const { evaluations, asked, hooked, ...got } = cap.record;
      expect(got).toEqual({ failed: requireRefusal(`<dir>/v.mjs?${Q}`, refused) });
      expect(unhandled(cap)).toEqual(unhandled(twin));
      expect(evaluations).toBe(1);
      expect(asked).toEqual([`first load <dir>/v.mjs?${Q}`]);
      expect(hooked).toEqual(twin.record.hooked);
    },
  );
  test.concurrent(
    `${unmade}, with no record, with a user onLoad hook of its file that answers ${refused.answered}: a require of the key fails as Bun's own require of the file fails`,
    async () => {
      const result = await pair({
        "v.cjs": V_CJS,
        "twin.mjs": droppedTwin("v.cjs", "", hook, failing("require(KEY)"), "failed"),
        "cap.mjs": unmadeCap("v.cjs", "", hook, failing("require(key)")),
      });
      const twin = result.twin();
      expect(twin.record).toEqual({
        failed: requireRefusal("<dir>/v.cjs", refused),
        evaluations: 0,
        hooked: ["<dir>/v.cjs"],
      });
      expect(unhandled(twin)).toEqual(requireUnhandled(refused));
      const cap = result.cap();
      const { evaluations, asked, hooked, ...got } = cap.record;
      expect(got).toEqual({ failed: requireRefusal(`<dir>/v.cjs?${Q}`, refused) });
      expect(unhandled(cap)).toEqual(unhandled(twin));
      expect(evaluations).toBe(0);
      expect(asked).toEqual([]);
      expect(hooked).toEqual(twin.record.hooked);
    },
  );
}

// Bun's own require refuses a pending answer as an async module whatever its value, and once the answer settles gives
// its value to Bun's own handling of a hook's answer (handleVirtualModuleResult), which compiles its contents and runs
// nothing: contents that do not parse reject a promise that nothing handles. A require of a key that no load made does
// the same, naming the key that it requested, and the table is not asked about the key.
const pendingContents = [
  {
    answered: "contents that do not parse",
    contents: "module.exports = (;",
    exits: { exitCode: 1, rejections: ["Unexpected ;"] },
  },
  {
    answered: "contents that parse",
    contents: "globalThis.evaluations = (globalThis.evaluations ?? 0) + 1;\nmodule.exports = 1;\n",
    exits: { exitCode: 0, rejections: [] },
  },
] as const;
for (const { answered, contents, exits } of pendingContents) {
  const hook = hookAnswering(
    `(async () => { await null; return { contents: ${JSON.stringify(contents)}, loader: "js" }; })()`,
  );
  const unmade = `a key that no load made, under a live load whose table answers nothing`;
  test.concurrent(
    `${unmade}, imported first, with a user onLoad hook of its file whose pending answer has ${answered}: a require of the key fails as Bun's own require of the file fails, and the process reports what Bun's own require leaves`,
    async () => {
      const result = await pair({
        "v.mjs": V_MJS,
        "twin.mjs": droppedTwin("v.mjs", "await import(KEY);", hook, failing("require(KEY)"), "failed"),
        "cap.mjs": unmadeCap("v.mjs", "await import(key);", hook, failing("require(key)")),
      });
      const twin = result.twin();
      expect(twin.record).toEqual({ failed: asyncModule("<dir>/v.mjs"), evaluations: 1, hooked: ["<dir>/v.mjs"] });
      expect(unhandled(twin)).toEqual(exits);
      const cap = result.cap();
      const { evaluations, asked, hooked, ...got } = cap.record;
      expect(got).toEqual({ failed: asyncModule(`<dir>/v.mjs?${Q}`) });
      expect(unhandled(cap)).toEqual(unhandled(twin));
      expect(evaluations).toBe(1);
      expect(asked).toEqual([`first load <dir>/v.mjs?${Q}`]);
      expect(hooked).toEqual(twin.record.hooked);
    },
  );
  test.concurrent(
    `${unmade}, with no record, with a user onLoad hook of its file whose pending answer has ${answered}: a require of the key fails as Bun's own require of the file fails, and the process reports what Bun's own require leaves`,
    async () => {
      const result = await pair({
        "v.cjs": V_CJS,
        "twin.mjs": droppedTwin("v.cjs", "", hook, failing("require(KEY)"), "failed"),
        "cap.mjs": unmadeCap("v.cjs", "", hook, failing("require(key)")),
      });
      const twin = result.twin();
      expect(twin.record).toEqual({ failed: asyncModule("<dir>/v.cjs"), evaluations: 0, hooked: ["<dir>/v.cjs"] });
      expect(unhandled(twin)).toEqual(exits);
      const cap = result.cap();
      const { evaluations, asked, hooked, ...got } = cap.record;
      expect(got).toEqual({ failed: asyncModule(`<dir>/v.cjs?${Q}`) });
      expect(unhandled(cap)).toEqual(unhandled(twin));
      expect(evaluations).toBe(0);
      expect(asked).toEqual([]);
      expect(hooked).toEqual(twin.record.hooked);
    },
  );
}

// A refused pending answer that names no loader is compiled, once it settles, with the default loader of the file that
// the user's hooks were asked about, as their settled answer is and as Bun's own require compiles it, never with one
// that the key's text after the file name, a load's query, gives.
const V_TS = `globalThis.evaluations = (globalThis.evaluations ?? 0) + 1;\nconst from: string = "disk";\nexport default { from };\n`;
const pendingTypeScript = hookAnswering(
  `(async () => { await null; return { contents: ${JSON.stringify(`const from: string = "hook";\nmodule.exports = { from };\n`)} }; })()`,
  String.raw`/\/v\.ts$/`,
);
for (const [reached, twinFirst, capFirst, evaluations, asked] of [
  ["imported first", "await import(KEY);", "await import(key);", 1, [`first load <dir>/v.ts?${Q}`]],
  ["with no record", "", "", 0, []],
] as const) {
  test.concurrent(
    `a key that no load made, under a live load whose table answers nothing, ${reached}, with a user onLoad hook of its .ts file whose pending answer has TypeScript contents and no loader: the process reports what Bun's own require of the file leaves`,
    async () => {
      const result = await pair({
        "v.ts": V_TS,
        "twin.mjs": droppedTwin("v.ts", twinFirst, pendingTypeScript, failing("require(KEY)"), "failed"),
        "cap.mjs": unmadeCap("v.ts", capFirst, pendingTypeScript, failing("require(key)")),
      });
      const twin = result.twin();
      expect(twin.record).toEqual({ failed: asyncModule("<dir>/v.ts"), evaluations, hooked: ["<dir>/v.ts"] });
      expect(unhandled(twin)).toEqual({ exitCode: 0, rejections: [] });
      const cap = result.cap();
      const { evaluations: capEvaluations, asked: capAsked, hooked, ...got } = cap.record;
      expect(got).toEqual({ failed: asyncModule(`<dir>/v.ts?${Q}`) });
      expect(unhandled(cap)).toEqual(unhandled(twin));
      expect(capEvaluations).toBe(evaluations);
      expect(capAsked).toEqual(asked);
      expect(hooked).toEqual(twin.record.hooked);
    },
  );
}

// A made key's existing import record takes the requireImportedRecord route, separate from an unmade key's
// requireLoadRecord and a new fetch. Its hooks still receive the file path, but a pending refusal names the id that
// the require requested.
test.concurrent("a made key with an imported record: a pending hook refusal names the requested key and keeps the plain hook path", async () => {
  const result = await pair({
    "v.mjs": V_MJS,
    "twin.mjs": droppedTwin(
      "v.mjs",
      "await import(KEY);",
      hookAnswering(`(async () => { await null; return { contents: 'export default "hook";', loader: "js" }; })()`),
      failing("require(KEY)"),
      "failed",
    ),
    "cap.mjs": `${capPrelude}
      import { runText } from "bun:loader";
      import { callsOf, makeTable, report } from "./observe.mjs";
      const key = import.meta.dir + "/v.mjs?omp-context=1";
      const hooked = [];
      registerLoad(makeTable());
      runText(key, 1);
      await import(key);
      ${hookAnswering(`(async () => { await null; return { contents: 'export default "hook";', loader: "js" }; })()`)}
      ${failing("require(key)")}
      report({ failed, evaluations: globalThis.evaluations, hooked, loads: callsOf("load").map(call => call.key) });
    `,
  });
  const twin = result.twin();
  expect(twin.record).toEqual({ failed: asyncModule("<dir>/v.mjs"), evaluations: 1, hooked: ["<dir>/v.mjs"] });
  expect(unhandled(twin)).toEqual({ exitCode: 0, rejections: [] });
  const cap = result.cap();
  expect(cap.record).toEqual({
    failed: asyncModule(`<dir>/v.mjs?${Q}`),
    evaluations: 1,
    hooked: ["<dir>/v.mjs"],
    loads: [`<dir>/v.mjs?${Q}`],
  });
  expect(unhandled(cap)).toEqual({ exitCode: 0, rejections: [] });
});

// The same for a made key's imported record, whose hooks get the key's resolved file.
test.concurrent(
  "a made key of a .ts file with an imported record: a pending hook answer with TypeScript contents and no loader leaves what Bun's own require of the file leaves",
  async () => {
    const result = await pair({
      "v.ts": V_TS,
      "twin.mjs": droppedTwin("v.ts", "await import(KEY);", pendingTypeScript, failing("require(KEY)"), "failed"),
      "cap.mjs": `${capPrelude}
        import { runText } from "bun:loader";
        import { callsOf, makeTable, report } from "./observe.mjs";
        const key = import.meta.dir + "/v.ts?omp-context=1";
        const hooked = [];
        registerLoad(makeTable());
        runText(key, 1);
        await import(key);
        ${pendingTypeScript}
        ${failing("require(key)")}
        report({ failed, evaluations: globalThis.evaluations, hooked, loads: callsOf("load").map(call => call.key) });
      `,
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ failed: asyncModule("<dir>/v.ts"), evaluations: 1, hooked: ["<dir>/v.ts"] });
    expect(unhandled(twin)).toEqual({ exitCode: 0, rejections: [] });
    const cap = result.cap();
    expect(cap.record).toEqual({
      failed: asyncModule(`<dir>/v.ts?${Q}`),
      evaluations: 1,
      hooked: ["<dir>/v.ts"],
      loads: [`<dir>/v.ts?${Q}`],
    });
    expect(unhandled(cap)).toEqual(unhandled(twin));
  },
);

// Bun's own resolution of a host's import or require of an extensionless key gives the file's own key, so the key
// that reaches the refusal keeps its form only where a table names it as given: here a plain table's `record` names
// <dir>/v?omp-context=1 for the require of v.ts, whose hooks get v.ts. The refusal's message names that key's plain
// path, <dir>/v, which shows that the refused id is the extensionless key.
test.concurrent(
  "an extensionless key that a plain table's record names for a .ts file: a pending hook answer with TypeScript contents and no loader leaves what Bun's own require of the file leaves",
  async () => {
    const result = await pair({
      "v.ts": V_TS,
      "twin.mjs": droppedTwin("v.ts", "", pendingTypeScript, failing("require(KEY)"), "failed"),
      "cap.mjs": `${capPrelude}
        import { setPlainTable } from "bun:loader";
        import { callsOf, makeTable, report } from "./observe.mjs";
        const key = import.meta.dir + "/v?omp-context=1";
        const hooked = [];
        const records = [];
        registerLoad(makeTable());
        setPlainTable({
          paths: new Set([import.meta.dir + "/v.ts"]),
          load: () => null,
          resolve: () => null,
          record(path, mode) {
            records.push({ path, mode });
            return { key };
          },
        });
        ${pendingTypeScript}
        ${failing(`require(import.meta.dir + "/v.ts")`)}
        report({ failed, evaluations: globalThis.evaluations ?? 0, hooked, records, loads: callsOf("load").map(call => call.key) });
      `,
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ failed: asyncModule("<dir>/v.ts"), evaluations: 0, hooked: ["<dir>/v.ts"] });
    expect(unhandled(twin)).toEqual({ exitCode: 0, rejections: [] });
    const cap = result.cap();
    expect(cap.record).toEqual({
      failed: asyncModule("<dir>/v"),
      evaluations: 0,
      hooked: ["<dir>/v.ts"],
      records: [{ path: "<dir>/v.ts", mode: "require" }],
      loads: [],
    });
    expect(unhandled(cap)).toEqual(unhandled(twin));
  },
);

// A require of a key that no load made, whose ES record an import made, gives the hooks' answer to Bun's own handling
// of a hook's answer before it binds that record, as Bun's own require does: contents that do not parse throw Bun's
// error, an object answer with an __esModule default is the require's exports, and contents that compile leave the
// import's record and do not run.
const settledAnswers = [
  {
    answered: "contents that do not parse",
    answer: `{ contents: "module.exports = (;", loader: "js" }`,
    outcome: { failed: { name: "BuildMessage", message: "Unexpected ;" }, got: null },
  },
  {
    answered: "contents that compile",
    answer: `{ contents: "globalThis.evaluations = (globalThis.evaluations ?? 0) + 1; module.exports = 1;", loader: "js" }`,
    outcome: { failed: null, got: { isImport: true, from: "disk" } },
  },
  {
    answered: "an object module with an __esModule default",
    answer: `{ exports: { __esModule: true, default: { from: "hook" } }, loader: "object" }`,
    outcome: { failed: null, got: { isImport: false, from: "hook" } },
  },
] as const;
for (const { answered, answer, outcome } of settledAnswers) {
  const hook = hookAnswering(answer);
  const requiring = (target: string) =>
    `let got = null;${failing(`const required = require(${target}); got = { isImport: required === imported, from: required.default?.from ?? required.from ?? null }`)}`;
  test.concurrent(
    `a key that no load made, under a live load whose table answers nothing, imported first, with a user onLoad hook of its file that answers ${answered}: a require of the key gets what Bun's own require of the file gets`,
    async () => {
      const result = await pair({
        "v.mjs": V_MJS,
        "twin.mjs": droppedTwin("v.mjs", "const imported = await import(KEY);", hook, requiring("KEY"), "failed, got"),
        "cap.mjs": unmadeCap("v.mjs", "const imported = await import(key);", hook, requiring("key"), "failed, got"),
      });
      const twin = result.twin();
      expect(twin.record).toEqual({ ...outcome, evaluations: 1, hooked: ["<dir>/v.mjs"] });
      expect(unhandled(twin)).toEqual({ exitCode: 0, rejections: [] });
      const cap = result.cap();
      const { evaluations, asked, hooked, ...got } = cap.record;
      expect(got).toEqual(outcome);
      expect(unhandled(cap)).toEqual(unhandled(twin));
      expect(evaluations).toBe(1);
      expect(asked).toEqual([`first load <dir>/v.mjs?${Q}`]);
      expect(hooked).toEqual(twin.record.hooked);
    },
  );
}

test.concurrent(
  "a user onResolve hook of namespace node sees, from a module under the key, what it sees on Bun's own import",
  async () => {
    const hook = `
      const hookCalls = [];
      Bun.plugin({
        name: "node namespace",
        setup(build) {
          build.onResolve({ filter: /.*/, namespace: "node" }, args => {
            hookCalls.push({ path: args.path, importer: args.importer });
          });
        },
      });
    `;
    const result = await pair({
      "m.mjs": `import a from "module";\nimport b from "node:module";\nexport const same = a === b;\n`,
      "twin.mjs": `
        import { report } from "./observe.mjs";
        ${hook}
        const { same } = await import(import.meta.dir + "/m.mjs");
        report({ same, hookCalls });
      `,
      "cap.mjs": `${capPrelude}
        import { callsOf, makeTable, report } from "./observe.mjs";
        ${hook}
        registerLoad(makeTable());
        const { same } = await import(import.meta.dir + "/m.mjs?omp-context=1");
        report({ same, hookCalls, resolves: [...new Set(callsOf("resolve").map(call => call.specifier))].sort() });
      `,
    });
    const twin = result.twin();
    expect(twin.record.same).toBe(true);
    expect(twin.record.hookCalls).not.toEqual([]);
    const cap = result.cap();
    expect(cap.record).toEqual({ ...twin.record, resolves: ["module", "node:module"] });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "a plugin namespace's key whose path carries a live table's query is Bun's own record: no table is asked about it",
  async () => {
    // m.mjs has no query of its own; the namespace's key `plain-other:shared?omp-context=1` ends in the live query.
    const plugin = `
      Bun.plugin({
        name: "other namespace",
        setup(build) {
          build.onResolve({ filter: /.*/, namespace: "plain-other" }, args => ({ path: args.path, namespace: "plain-other" }));
          build.onLoad({ filter: /.*/, namespace: "plain-other" }, () => ({
            contents: 'globalThis.otherEvaluations = (globalThis.otherEvaluations ?? 0) + 1;\\nexport const value = "other namespace";\\n',
            loader: "js",
          }));
        },
      });
    `;
    const load = `
      const { ns } = await import(import.meta.dir + "/m.mjs");
      const direct = await import("plain-other:shared?${Q}");
      const record = { value: ns.value, same: ns === direct, evaluations: globalThis.otherEvaluations };
    `;
    const result = await pair({
      "m.mjs": `import * as ns from "plain-other:shared?${Q}";\nexport { ns };\n`,
      "twin.mjs": `
        import { report } from "./observe.mjs";
        ${plugin}
        ${load}
        report(record);
      `,
      "cap.mjs": `${capPrelude}
        import { calls, makeTable, report } from "./observe.mjs";
        ${plugin}
        registerLoad(makeTable());
        ${load}
        report({ ...record, calls });
      `,
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ value: "other namespace", same: true, evaluations: 1 });
    const cap = result.cap();
    expect(cap.record).toEqual({ ...twin.record, calls: [] });
    expect(cap.exitCode).toBe(0);
  },
);

describe.concurrent("what load answers", () => {
  const thrower = (what: string) =>
    `export const v = "${what}";\nexport function boom() {\n  throw new Error("from the ${what} text");\n}\n`;
  const key = `<dir>/a.mjs?${Q}`;
  const capImport = `
    const ns = await import(import.meta.dir + "/a.mjs?omp-context=1");
    report({ v: ns.v, error: await capture(() => ns.boom()), loads: callsOf("load"), compiled: callsOf("compiled") });
  `;
  const twinImport = `
    const ns = await import(import.meta.dir + "/a.mjs");
    report({ v: ns.v, error: await capture(() => ns.boom()) });
  `;

  test("load returning contents runs them under the key", async () => {
    const text = thrower("table");
    const result = await pair({
      "a.mjs": thrower("file"),
      "twin.mjs": `
        import { capture, report } from "./observe.mjs";
        Bun.plugin({ name: "same text", setup(build) { build.onLoad({ filter: /a\\.mjs$/ }, () => ({ contents: ${JSON.stringify(text)}, loader: "js" })); } });
        ${twinImport}
      `,
      "cap.mjs": `${capPrelude}
        import { callsOf, capture, makeTable, report } from "./observe.mjs";
        registerLoad(makeTable({ load: () => ({ contents: ${JSON.stringify(text)}, loader: "js" }) }));
        ${capImport}
      `,
    });
    const twin = result.twin();
    expect(twin.record).toMatchObject({ v: "table", error: { at: "<dir>/a.mjs" } });
    const cap = result.cap();
    const { loads, compiled, ...outcome } = cap.record;
    expect(unkeyed(outcome)).toEqual(twin.record);
    expect(outcome).toMatchObject({ error: { sourceURL: key, at: key } });
    expect({ loads, compiled }).toEqual({ loads: [{ key, user: null, text: 1 }], compiled: [] });
    expect(cap.exitCode).toBe(0);
  });

  test("load returning null reads the plain path and gives its bytes to compiled", async () => {
    const text = thrower("file");
    const result = await pair({
      "a.mjs": text,
      "twin.mjs": `
        import { capture, report } from "./observe.mjs";
        ${twinImport}
      `,
      "cap.mjs": `${capPrelude}
        import { callsOf, capture, makeTable, report } from "./observe.mjs";
        registerLoad(makeTable());
        ${capImport}
      `,
    });
    const twin = result.twin();
    expect(twin.record).toMatchObject({ v: "file", error: { at: "<dir>/a.mjs" } });
    const cap = result.cap();
    const { loads, compiled, ...outcome } = cap.record;
    expect(unkeyed(outcome)).toEqual(twin.record);
    expect(outcome).toMatchObject({ error: { sourceURL: key, at: key } });
    expect({ loads, compiled }).toEqual({
      loads: [{ key, user: null, text: 1 }],
      compiled: [{ key, text: 1, source: text, reach: ["import", "js"] }],
    });
    expect(cap.exitCode).toBe(0);
  });
});

// No import, export, module, exports or require: the module type alone decides whether the text runs as CommonJS,
// where `arguments` is the wrapper's, or as an ES module.
const neutral = "globalThis.ran.push(typeof arguments);\n";

/** A child's code that imports each file in turn: what its text pushed and its namespace's names, or what it threw. */
const importEach = (names: string[], suffix: string) => `
  const out = {};
  for (const name of ${JSON.stringify(names)}) {
    globalThis.ran = [];
    try {
      const ns = await import(import.meta.dir + "/" + name + ${JSON.stringify(suffix)});
      out[name] = { ran: globalThis.ran, names: Object.keys(ns) };
    } catch (error) {
      out[name] = { error: thrown(error) };
    }
  }
  report(out);
`;

describe.concurrent("a key whose load returns null runs its file as Bun's own import does", () => {
  const packages: [string, string, Record<string, string>][] = [
    ["untyped", "with no type", {}],
    ["module", "of type module", { type: "module" }],
    ["commonjs", "of type commonjs", { type: "commonjs" }],
  ];
  const extensions = [".cjs", ".cts", ".js", ".ts"];
  const typed: Record<string, string> = {};
  for (const [dir, , type] of packages) {
    typed[`${dir}/package.json`] = JSON.stringify({ name: dir, ...type });
    for (const ext of extensions) typed[`${dir}/subject${ext}`] = neutral;
  }
  const subjects = Object.keys(typed).filter(name => !name.endsWith("/package.json"));
  const children = (files: Record<string, string>, names: string[], setup = "", capSetup = setup) => ({
    ...files,
    "twin.mjs": `
      import { report, thrown } from "./observe.mjs";
      ${setup}
      ${importEach(names, "")}
    `,
    "cap.mjs": `${capPrelude}
      import { makeTable, report, thrown } from "./observe.mjs";
      ${capSetup}
      registerLoad(makeTable());
      ${importEach(names, "?" + Q)}
    `,
  });

  const types = once(() => pair(children(typed, subjects)));
  for (const [dir, label] of packages) {
    for (const ext of extensions) {
      test(`null load: a neutral ${ext} in a package ${label} gets the module type of Bun's own import`, async () => {
        const name = `${dir}/subject${ext}`;
        const result = await types();
        const twin = result.twin();
        expect(twin.record[name]).toMatchObject({ ran: [expect.any(String)] });
        const cap = result.cap();
        expect(unkeyed(cap.record[name])).toEqual(twin.record[name]);
        expect(cap.exitCode).toBe(0);
      });
    }
  }

  // With a plugin registered, Bun's own import gives a .cjs or .cts the type of its extension, and a key gets it too. A
  // load's own nativeOnlyResolveHook registrations do not count, since Bun without the load holds none.
  test("null load: with a user Bun.plugin registered, each neutral file gets the module type of Bun's own import, which runs a .cjs and .cts with no package type as CommonJS", async () => {
    const plugin = `Bun.plugin({ name: "unrelated", setup: build => build.onLoad({ filter: /\\.never$/ }, () => ({ contents: "" })) });`;
    const result = await pair(children(typed, subjects, plugin));
    const twin = result.twin();
    const commonJS = { ran: ["object"], names: ["default"] };
    expect(twin.record).toMatchObject({ "untyped/subject.cjs": commonJS, "untyped/subject.cts": commonJS });
    const cap = result.cap();
    expect(unkeyed(cap.record)).toEqual(twin.record);
    expect(cap.exitCode).toBe(0);
  });

  test("null load: with only a load's own nativeOnlyResolveHook registered, each neutral file gets the module type of Bun's own import with no plugin, which runs a .cjs and .cts with no package type as ES modules", async () => {
    const own = `import { nativeOnlyResolveHook } from "bun:loader";
      Bun.plugin({ name: "the load's own", setup: build => build.onResolve({ filter: /\\.never$/ }, nativeOnlyResolveHook(() => undefined)) });`;
    const result = await pair(children(typed, subjects, "", own));
    const twin = result.twin();
    const esModule = { ran: ["undefined"], names: [] };
    expect(twin.record).toMatchObject({ "untyped/subject.cjs": esModule, "untyped/subject.cts": esModule });
    const cap = result.cap();
    expect(unkeyed(cap.record)).toEqual(twin.record);
    expect(cap.exitCode).toBe(0);
  });

  // Bun's own import compiles a file on the JS thread, with the module type of its extension, under each condition of
  // Bun__transpileFile (transpiles_concurrently in src/runtime/jsc_hooks.rs), and Bun's own require always does.
  const onThreadSubjects = ["module/subject.cjs", "module/subject.cts", "untyped/subject.cjs", "untyped/subject.cts"];
  const commonJS = { ran: ["object"], names: ["default"] };
  const allCommonJS = Object.fromEntries(onThreadSubjects.map(name => [name, commonJS]));

  test("null load: by Bun's own require, each neutral file gets the module type of Bun's own require of it", async () => {
    const requireEach = (suffix: string) => `
      const out = {};
      for (const name of ${JSON.stringify(subjects)}) {
        globalThis.ran = [];
        try {
          require(import.meta.dir + "/" + name + ${JSON.stringify(suffix)});
          out[name] = { ran: globalThis.ran };
        } catch (error) {
          out[name] = { error: thrown(error) };
        }
      }
      report(out);
    `;
    const result = await pair({
      ...typed,
      "twin.mjs": `import { report, thrown } from "./observe.mjs";\n${requireEach("")}`,
      "cap.mjs": `${capPrelude}import { makeTable, report, thrown } from "./observe.mjs";\nregisterLoad(makeTable());\n${requireEach("?" + Q)}`,
    });
    const twin = result.twin();
    expect(twin.record).toMatchObject({
      "module/subject.cjs": { ran: ["object"] },
      "untyped/subject.cjs": { ran: ["object"] },
    });
    const cap = result.cap();
    expect(unkeyed(cap.record)).toEqual(twin.record);
    expect(cap.exitCode).toBe(0);
  });

  // Bun's own require of an empty .cjs or .cts gives the synthetic CommonJS module (function(){}): an empty
  // module.exports, whose CommonJS namespace a later import gets. An import that comes first makes an ES module with no
  // exports, whose namespace a later require gets.
  const empties: Record<string, string> = {};
  for (const [dir, , type] of packages.slice(0, 2)) {
    empties[`${dir}/package.json`] = JSON.stringify({ name: dir, ...type });
    for (const ext of [".cjs", ".cts"]) empties[`${dir}/empty${ext}`] = "";
  }
  const emptyNames = Object.keys(empties).filter(name => !name.endsWith("/package.json"));
  const reachEmpties = (suffix: string, requireFirst: boolean) => `
    const shape = value => ({
      type: typeof value,
      tag: Object.prototype.toString.call(value),
      names: value && typeof value === "object" ? Object.keys(value) : null,
    });
    const out = {};
    for (const name of ${JSON.stringify(emptyNames)}) {
      const path = import.meta.dir + "/" + name + ${JSON.stringify(suffix)};
      try {
        ${requireFirst ? "const required = require(path);\nconst ns = await import(path);" : "const ns = await import(path);\nconst required = require(path);"}
        const entry = require.cache[path];
        out[name] = {
          required: shape(required),
          names: Object.keys(ns),
          defaultIsRequired: ns.default === required,
          cached: entry ? { loaded: entry.loaded, exportsIsRequired: entry.exports === required } : null,
        };
      } catch (error) {
        out[name] = { error: thrown(error) };
      }
    }
    report(out);
  `;
  for (const [order, requireFirst, kind, tag] of [
    ["a require", true, "Bun's synthetic CommonJS module", "[object Object]"],
    ["an import", false, "an ES module with no exports", "[object Module]"],
  ] as const) {
    test(`null load: an empty .cjs or .cts reached first by ${order} is ${kind}, as Bun's own require and import of it give`, async () => {
      const result = await pair({
        ...empties,
        "twin.mjs": `import { report, thrown } from "./observe.mjs";\n${reachEmpties("", requireFirst)}`,
        "cap.mjs": `${capPrelude}import { makeTable, report, thrown } from "./observe.mjs";\nregisterLoad(makeTable());\n${reachEmpties("?" + Q, requireFirst)}`,
      });
      const twin = result.twin();
      expect(twin.record["untyped/empty.cjs"]).toMatchObject({ required: { tag, names: [] } });
      const cap = result.cap();
      expect(unkeyed(cap.record)).toEqual(twin.record);
      expect(cap.exitCode).toBe(0);
    });
  }

  test("null load: imported by an ES module that a require loads, a synchronous load, each neutral file gets the module type of Bun's own import there", async () => {
    const host = (suffix: string) =>
      Object.fromEntries(
        onThreadSubjects.map((name, i) => [
          `host${suffix ? "-cap" : ""}-${i}.mjs`,
          `import * as ns from "./${name}${suffix}";\nexport const names = Object.keys(ns);\n`,
        ]),
      );
    const requireHosts = (prefix: string) => `
      const out = {};
      for (const [i, name] of ${JSON.stringify(onThreadSubjects)}.entries()) {
        globalThis.ran = [];
        try {
          out[name] = { ran: globalThis.ran, names: require("./${prefix}-" + i + ".mjs").names };
        } catch (error) {
          out[name] = { error: thrown(error) };
        }
      }
      report(out);
    `;
    const result = await pair({
      ...typed,
      ...host(""),
      ...host("?" + Q),
      "twin.mjs": `import { report, thrown } from "./observe.mjs";\n${requireHosts("host")}`,
      "cap.mjs": `${capPrelude}import { makeTable, report, thrown } from "./observe.mjs";\nregisterLoad(makeTable());\n${requireHosts("host-cap")}`,
    });
    expect(result.twin().record).toEqual(allCommonJS);
    const cap = result.cap();
    expect(unkeyed(cap.record)).toEqual(allCommonJS);
    expect(cap.exitCode).toBe(0);
  });

  test("null load: a neutral file of the package reflect-metadata, which Bun's own import compiles on the JS thread, gets the module type of Bun's own import", async () => {
    const files = {
      "node_modules/reflect-metadata/package.json": JSON.stringify({ name: "reflect-metadata", type: "module" }),
      "node_modules/reflect-metadata/subject.cjs": neutral,
      "node_modules/reflect-metadata/subject.cts": neutral,
    };
    const names = ["node_modules/reflect-metadata/subject.cjs", "node_modules/reflect-metadata/subject.cts"];
    const result = await pair(children(files, names));
    expect(result.twin().record).toEqual({ [names[0]]: commonJS, [names[1]]: commonJS });
    const cap = result.cap();
    expect(unkeyed(cap.record)).toEqual(result.twin().record);
    expect(cap.exitCode).toBe(0);
  });

  test("null load: with Node's compile cache enabled, each neutral file gets the module type of Bun's own import, which compiles it on the JS thread", async () => {
    // The two children run at once, so each gets its own cache.
    const enable = (child: string) =>
      `require("node:module").enableCompileCache(import.meta.dir + "/compile-cache-${child}");`;
    const result = await pair(children(typed, onThreadSubjects, enable("twin"), enable("cap")));
    expect(result.twin().record).toEqual(allCommonJS);
    const cap = result.cap();
    expect(unkeyed(cap.record)).toEqual(allCommonJS);
    expect(cap.exitCode).toBe(0);
  });

  test("null load: with Bun's async transpiler turned off, each neutral file gets the module type of Bun's own import, which compiles it on the JS thread", async () => {
    const env = { BUN_FEATURE_FLAG_DISABLE_ASYNC_TRANSPILER: "1" };
    const result = await pair(children(typed, onThreadSubjects), undefined, undefined, env);
    expect(result.twin().record).toEqual(allCommonJS);
    const cap = result.cap();
    expect(unkeyed(cap.record)).toEqual(allCommonJS);
    expect(cap.exitCode).toBe(0);
  });

  const marked: Record<string, string> = {};
  for (const ext of [".js", ".ts"]) {
    marked[`bom/shebang${ext}`] = `\uFEFF#!/usr/bin/env node\n${neutral}`;
    marked[`bom/throw${ext}`] = `\uFEFFglobalThis.ran.push(typeof arguments); throw new Error("on line one");\n`;
  }
  const marks = once(() => pair(children(marked, Object.keys(marked))));
  for (const ext of [".js", ".ts"]) {
    test(`null load: a ${ext} that starts with a byte-order mark and a shebang runs as Bun's own import runs it`, async () => {
      const name = `bom/shebang${ext}`;
      const result = await marks();
      const twin = result.twin();
      expect(twin.record[name]).toMatchObject({ ran: [expect.any(String)] });
      const cap = result.cap();
      expect(unkeyed(cap.record[name])).toEqual(twin.record[name]);
      expect(cap.exitCode).toBe(0);
    });

    test(`null load: a ${ext} that starts with a byte-order mark throws at the position of Bun's own import`, async () => {
      const name = `bom/throw${ext}`;
      const result = await marks();
      const twin = result.twin();
      expect(twin.record[name]).toMatchObject({ error: { name: "Error", line: 1, at: `<dir>/${name}` } });
      const cap = result.cap();
      expect(unkeyed(cap.record[name])).toEqual(twin.record[name]);
      expect(cap.exitCode).toBe(0);
    });
  }

  test("null load: a file whose read fails throws the error of Bun's own import", async () => {
    // Bun resolves the file and it is then removed: the read fails for every user, where a file without read
    // permission is still read by root.
    const load = (suffix: string) => `
      const file = import.meta.dir + "/gone.js";
      Bun.resolveSync(file, import.meta.dir);
      rmSync(file);
      let error = null;
      try {
        await import(file + ${JSON.stringify(suffix)});
      } catch (caught) {
        error = { ...thrown(caught), code: caught?.code ?? null };
      }
      report({ error });
    `;
    const files = { "observe.mjs": observe, "gone.js": `export const value = "file";\n` };
    // Each child removes its own copy of the file.
    using twinDir = tempDir("keyed-load", {
      ...files,
      "twin.mjs": `
        import { rmSync } from "node:fs";
        import { report, thrown } from "./observe.mjs";
        ${load("")}
      `,
    });
    using capDir = tempDir("keyed-load", {
      ...files,
      "cap.mjs": `${capPrelude}
        import { rmSync } from "node:fs";
        import { makeTable, report, thrown } from "./observe.mjs";
        registerLoad(makeTable());
        ${load("?" + Q)}
      `,
    });
    const [twin, cap] = await Promise.all([
      run(String(twinDir), ["twin.mjs"], {}, await officialTwinExe()),
      run(String(capDir), ["cap.mjs"]),
    ]);
    expect(twin.record).toMatchObject({ error: { name: "BuildMessage" } });
    expect(unkeyed(cap.record)).toEqual(twin.record);
    expect(cap.exitCode).toBe(0);
  });
});

describe.concurrent(
  "a text that load answers for a key with no hook decision runs as Bun's own load of the key runs it",
  () => {
    // The cap registers no user plugin, so Bun's own import of a key's plain path takes its package's module type
    // whatever the extension, and a package with no type leaves it to the contents. The twin imports a file holding the
    // same text in the same package; the cap's copy of each file throws if Bun reads it.
    const texts: Record<string, string> = {
      "untyped/neutral.cjs": neutral,
      "untyped/neutral.cts": neutral,
      "commonjs/neutral.js": neutral,
      "untyped/commonjs.cjs": `${neutral}module.exports = { value: "commonjs" };\n`,
    };
    const packages: Record<string, string> = {
      "untyped/package.json": JSON.stringify({ name: "untyped" }),
      "commonjs/package.json": JSON.stringify({ name: "commonjs", type: "commonjs" }),
    };
    const disk = Object.fromEntries(
      Object.keys(texts).map(name => [name, `throw new Error("the file on disk ran");\n`]),
    );
    const answered = once(() =>
      pair(
        {
          ...packages,
          ...texts,
          "twin.mjs": `
        import { report, thrown } from "./observe.mjs";
        ${importEach(Object.keys(texts), "")}
      `,
          "cap.mjs": `${capPrelude}
        import { makeTable, plainOf, report, thrown } from "./observe.mjs";
        const texts = ${JSON.stringify(texts)};
        registerLoad(makeTable({ load: key => ({ contents: texts[plainOf(key).slice(import.meta.dir.length + 1)], loader: "js" }) }));
        ${importEach(Object.keys(texts), "?" + Q)}
      `,
        },
        undefined,
        undefined,
        undefined,
        disk,
      ),
    );
    for (const [name, label] of [
      ["untyped/neutral.cjs", "a neutral text for a .cjs key runs"],
      ["untyped/neutral.cts", "a neutral text for a .cts key runs"],
      ["commonjs/neutral.js", "a neutral text for a .js key in a package of type commonjs runs"],
    ]) {
      test(`load contents: ${label} as Bun's own import of the key runs it`, async () => {
        const result = await answered();
        const twin = result.twin();
        expect(twin.record[name]).toMatchObject({ ran: [expect.any(String)] });
        const cap = result.cap();
        expect(unkeyed(cap.record[name])).toEqual(twin.record[name]);
        expect(cap.exitCode).toBe(0);
      });
    }

    test("load contents: a CommonJS text for a .cjs key does as Bun's own import of the key does", async () => {
      const name = "untyped/commonjs.cjs";
      const result = await answered();
      const twin = result.twin();
      expect(twin.record[name]).toHaveProperty("names");
      const cap = result.cap();
      expect(unkeyed(cap.record[name])).toEqual(twin.record[name]);
      expect(cap.exitCode).toBe(0);
    });
  },
);

// A made key whose plain path reaches its file through a symlink reads and types the file that Bun's own load of the
// path reads: the one that Bun's own resolution of the path gives, whose extension gives the loader, and whose extension
// and package give the module type. Bun follows a symlinked file always, and a symlinked directory unless
// --preserve-symlinks keeps the link's path. Each child makes the links before its first request of them. The cap's
// table resolve answers the key of `./<path>` in e.mjs, which the cap requests under the key; the twin requests e.mjs,
// which imports the path itself, or requires the path. requireUnderKey with requireStep's step stands for the twin's
// require; it refuses a file's own CommonJS body, so the two compare by the kind of module that each gives. That
// answered key, a static import of the key itself and a require of the key load under the key of the path that Bun's
// own resolution gives, which `load` is asked about. A path whose directory holds `?` compares with Bun's own load of
// the same file under a directory without it, since Bun's own load cuts a path at its first `?`. A key whose plain
// path names no file,
// through a link whose target is missing or with no link, fails as Bun's own request of what the request wrote fails
// where the table's resolve answered the key, typed, untyped or both: natively, for requireWithOwner, a require of that
// specifier from o.cjs, whatever its loadKey runs. A throw of loadKey other than Bun's own resolution failure of the
// key passes through unchanged, as does that failure once Bun's own resolution of what the request wrote finds a file.
// requireUnderKey with requireStep's step, whose key no resolve answered, fails as the read of a made key's missing file
// fails, which its cells pin without a twin. Each failure compares its code and require stack too.
describe.concurrent("a made key whose plain path is a symlink", () => {
  const esModule = { ran: ["undefined"], names: [] };
  const commonJS = { ran: ["object"], names: ["default"] };
  const unparsed = { error: { name: "BuildMessage", code: null, message: "Unexpected <", requireStack: null } };
  const jsx = "globalThis.ran.push(typeof <b />);\n";
  const pkg = (name: string, type: string | null) => JSON.stringify(type ? { name, type } : { name });
  type Outcome = Record<string, unknown>;
  type Layout = {
    files: Record<string, string>;
    links: Record<string, string>;
    at: string;
    capAt?: string;
    capFiles?: Record<string, string>;
    capLinks?: Record<string, string>;
    flags?: string[];
  };
  type LinkCase = Layout & { answers: readonly string[]; import: Outcome; esmRequire: Outcome; require: Outcome };
  const packages = (from: string | null, to: string | null, target: string, body = neutral) => ({
    "link/package.json": pkg("link", from),
    "real/package.json": pkg("real", to),
    [`real/${target}`]: body,
  });
  const kinds = { es: { kind: "ES module" }, commonJS: { kind: "CommonJS module" } };
  const cases: Record<string, LinkCase> = {
    "a symlink in a type: commonjs package to m.js in a type: module package": {
      files: packages("commonjs", "module", "m.js"),
      links: { "link/m.js": "real/m.js" },
      at: "link/m.js",
      answers: ["null", "its file's text"],
      import: esModule,
      esmRequire: esModule,
      require: kinds.es,
    },
    "a symlink in a type: module package to m.js in a type: commonjs package": {
      files: packages("module", "commonjs", "m.js"),
      links: { "link/m.js": "real/m.js" },
      at: "link/m.js",
      answers: ["null", "its file's text"],
      import: commonJS,
      esmRequire: commonJS,
      require: kinds.commonJS,
    },
    "a symlink m.js to m.cjs, both in type: module packages": {
      files: packages("module", "module", "m.cjs"),
      links: { "link/m.js": "real/m.cjs" },
      at: "link/m.js",
      answers: ["null"],
      import: esModule,
      esmRequire: commonJS,
      require: kinds.commonJS,
    },
    "a symlink m.cjs to m.js, both in type: module packages": {
      files: packages("module", "module", "m.js"),
      links: { "link/m.cjs": "real/m.js" },
      at: "link/m.cjs",
      answers: ["null"],
      import: esModule,
      esmRequire: esModule,
      require: kinds.es,
    },
    "a symlink j.js to j.cjs that holds JSX": {
      files: packages("module", "module", "j.cjs", jsx),
      links: { "link/j.js": "real/j.cjs" },
      at: "link/j.js",
      answers: ["null"],
      import: unparsed,
      esmRequire: unparsed,
      require: unparsed,
    },
    "a symlink j.cjs to j.js that holds JSX": {
      files: packages("module", "module", "j.js", jsx),
      links: { "link/j.cjs": "real/j.js" },
      at: "link/j.cjs",
      answers: ["null"],
      import: { ran: ["object"], names: [] },
      esmRequire: { ran: ["object"], names: [] },
      require: kinds.es,
    },
    "a symlink in a package with no type to m.js in a type: module package": {
      files: packages(null, "module", "m.js"),
      links: { "link/m.js": "real/m.js" },
      at: "link/m.js",
      answers: ["null"],
      import: esModule,
      esmRequire: esModule,
      require: kinds.es,
    },
    "a symlink in a type: module package to m.js in a package with no type": {
      files: packages("module", null, "m.js"),
      links: { "link/m.js": "real/m.js" },
      at: "link/m.js",
      answers: ["null"],
      import: esModule,
      esmRequire: esModule,
      require: kinds.es,
    },
    "a symlinked directory in a type: commonjs package to m.js in a type: module package": {
      files: packages("commonjs", "module", "lib/m.js"),
      links: { "link/lib": "real/lib" },
      at: "link/lib/m.js",
      answers: ["null"],
      import: esModule,
      esmRequire: esModule,
      require: kinds.es,
    },
    "a symlinked directory in a type: commonjs package to m.js in a type: module package, under --preserve-symlinks": {
      files: packages("commonjs", "module", "lib/m.js"),
      links: { "link/lib": "real/lib" },
      at: "link/lib/m.js",
      flags: ["--preserve-symlinks"],
      answers: ["null"],
      import: commonJS,
      esmRequire: commonJS,
      require: kinds.commonJS,
    },
    "a path whose directory q?x holds ?, in a type: commonjs package, with no link": {
      files: { "qx/package.json": pkg("q", "commonjs"), "qx/m.js": neutral },
      links: {},
      at: "qx/m.js",
      capAt: "q?x/m.js",
      capFiles: { "q?x/package.json": pkg("q", "commonjs"), "q?x/m.js": neutral },
      answers: ["null"],
      import: commonJS,
      esmRequire: commonJS,
      require: kinds.commonJS,
    },
  };
  const missing: Record<string, Layout> = {
    "a symlink m.js whose target is missing": {
      files: { "link/package.json": pkg("link", "module"), "real/package.json": pkg("real", "module") },
      links: { "link/m.js": "real/m.js" },
      at: "link/m.js",
    },
    "a symlink d.json whose target is missing": {
      files: { "link/package.json": pkg("link", "module"), "real/package.json": pkg("real", "module") },
      links: { "link/d.json": "real/d.json" },
      at: "link/d.json",
    },
    "a path m.js with no file, with no link": {
      files: { "link/package.json": pkg("link", "module") },
      links: {},
      at: "link/m.js",
    },
    "a path d.json with no file, with no link": {
      files: { "link/package.json": pkg("link", "module") },
      links: {},
      at: "link/d.json",
    },
  };
  type Route = {
    twin: string;
    cap: string;
    expected: "import" | "esmRequire" | "require";
    asked: boolean;
    request: string;
  };
  const viaEntry = (load: string) =>
    `const { ns } = ${load};\n      return { ran: globalThis.ran, names: Object.keys(ns) };`;
  const routes: Record<string, Route> = {
    "an import of an ES module that imports it": {
      twin: viaEntry(`await import(dir + "/e.mjs")`),
      cap: viaEntry(`await import(dir + "/e.mjs?${Q}")`),
      expected: "import",
      asked: true,
      request: "import of that ES module",
    },
    "a require of an ES module that imports it": {
      twin: viaEntry(`require(dir + "/e.mjs")`),
      cap: viaEntry(`require(dir + "/e.mjs?${Q}")`),
      expected: "esmRequire",
      asked: true,
      request: "require of that ES module",
    },
    "requireUnderKey with requireStep's step": {
      twin: "return { kind: kindOf(require(path)) };",
      cap: `try {
        return { kind: kindOf(requireUnderKey(key, requireStep(path))) };
      } catch (error) {
        if (!/: Bun compiles it as a CommonJS module$/.test(error?.message)) throw error;
        return { kind: "CommonJS module" };
      }`,
      expected: "require",
      asked: false,
      request: "require of the path",
    },
  };
  const entryOf = (at: string) => `import * as ns from "./${at}";\nexport { ns };\n`;
  const child = (c: Layout, request: string, cap: boolean, answer: string, written = `./${c.capAt ?? c.at}`) => `
    ${cap ? `import { registerLoad, requireStep, requireUnderKey, requireWithOwner } from "bun:loader";` : ""}
    import { readFileSync, symlinkSync } from "node:fs";
    import { ${cap ? "makeTable, " : ""}report } from "./observe.mjs";
    const dir = import.meta.dir;
    for (const [link, target] of Object.entries(${JSON.stringify(cap ? (c.capLinks ?? c.links) : c.links)})) symlinkSync(dir + "/" + target, dir + "/" + link);
    const path = dir + "/${cap ? (c.capAt ?? c.at) : c.at}";
    const key = path + "?${Q}";
    const kindOf = value => (Object.prototype.toString.call(value) === "[object Module]" ? "ES module" : "CommonJS module");
    ${
      cap
        ? `registerLoad(makeTable({
      resolve: specifier => (specifier === ${JSON.stringify(written)} ? { key } : null),
      load: answered => (${answer === "its file's text"} && answered === dir + "/${c.links[c.at] ?? c.at}?${Q}" ? { contents: readFileSync(path, "utf8"), loader: "js" } : null),
    }));`
        : ""
    }
    globalThis.ran = [];
    let out;
    try {
      out = await (async () => {
        ${request}
      })();
    } catch (error) {
      out = {
        error: {
          name: error?.name ?? null,
          code: error?.code ?? null,
          message: error?.message ?? String(error),
          requireStack: error?.requireStack ?? null,
        },
      };
    }
    report(out);
  `;
  const filesOf = (c: Layout, twin: string, cap: string, answer: string, written?: string) => ({
    ...c.files,
    "e.mjs": entryOf(c.at),
    "twin.mjs": child(c, twin, false, answer),
    "cap.mjs": child(c, cap, true, answer, written),
  });
  const capFilesOf = (c: Layout) => ({
    ...c.capFiles,
    "e.mjs": entryOf(c.capAt ?? c.at),
    "s.mjs": entryOf(`${c.capAt ?? c.at}?${Q}`),
  });

  for (const [label, c] of Object.entries(cases)) {
    for (const [routeLabel, route] of Object.entries(routes)) {
      for (const answer of route.asked ? c.answers : ["null"]) {
        const asked = route.asked ? `, load answering ${answer}` : "";
        test(`${label}; ${routeLabel}${asked}: the key's file gets the loader and module type that Bun's own ${route.request} gives it`, async () => {
          const result = await pair(
            filesOf(c, route.twin, route.cap, answer),
            [...(c.flags ?? []), "twin.mjs"],
            [...(c.flags ?? []), "cap.mjs"],
            {},
            capFilesOf(c),
          );
          const twin = result.twin();
          expect(twin.record).toEqual(c[route.expected]);
          const cap = result.cap();
          expect(unkeyed(cap.record)).toEqual(twin.record);
          expect(cap.exitCode).toBe(0);
        });
      }
    }
  }

  const targetKeyRoutes = {
    "a static import of the key itself": {
      twin: viaEntry(`await import(dir + "/e.mjs")`),
      cap: viaEntry(`await import(dir + "/s.mjs")`),
      request: "import of the path",
    },
    "a require of the key": {
      twin: "return { ran: globalThis.ran, kind: kindOf(require(path)) };",
      cap: "return { ran: globalThis.ran, kind: kindOf(require(key)) };",
      request: "require of the path",
    },
  };
  const targetKeys: [string, Outcome, Outcome][] = [
    [
      "a symlink in a type: commonjs package to m.js in a type: module package",
      esModule,
      { ran: ["undefined"], kind: "ES module" },
    ],
    [
      "a symlink in a type: module package to m.js in a type: commonjs package",
      commonJS,
      { ran: ["object"], kind: "CommonJS module" },
    ],
  ];
  for (const [label, imported, required] of targetKeys) {
    for (const [routeLabel, route] of Object.entries(targetKeyRoutes)) {
      test(`${label}; ${routeLabel}, which Bun's own resolution gives the target's key: the file gets the module type that Bun's own ${route.request} gives it`, async () => {
        const c = cases[label];
        const result = await pair(filesOf(c, route.twin, route.cap, "null"), undefined, undefined, {}, capFilesOf(c));
        const twin = result.twin();
        expect(twin.record).toEqual(routeLabel === "a require of the key" ? required : imported);
        const cap = result.cap();
        expect(unkeyed(cap.record)).toEqual(twin.record);
        expect(cap.exitCode).toBe(0);
      });
    }
  }

  const owned = (
    at: string,
    loadKey: string,
  ) => `const owner = (await import("node:module")).createRequire(dir + "/o.cjs");
      return requireWithOwner(dir + "/o.cjs?${Q}", owner, "./${at}", ${loadKey});`;
  const fromOwner = (at: string) => `return (await import("node:module")).createRequire(dir + "/o.cjs")("./${at}");`;
  type MissingRoute = { twin: string; cap: string; failure: Outcome; request: string };
  const missingRoutes = (at: string): Record<string, MissingRoute> => {
    const importFailure = {
      error: {
        name: "ResolveMessage",
        code: "ERR_MODULE_NOT_FOUND",
        message: `Cannot find module './${at}' imported from <dir>/e.mjs`,
        requireStack: null,
      },
    };
    const requireFailure = {
      error: {
        name: "ResolveMessage",
        code: "MODULE_NOT_FOUND",
        message: `Cannot find module './${at}'\nRequire stack:\n- <dir>/o.cjs`,
        requireStack: ["<dir>/o.cjs"],
      },
    };
    const request = `require of ./${at} from o.cjs`;
    return {
      "an import of an ES module that imports it": {
        ...routes["an import of an ES module that imports it"],
        failure: importFailure,
      },
      "a require of an ES module that imports it": {
        ...routes["a require of an ES module that imports it"],
        failure: importFailure,
      },
      "requireWithOwner, whose loadKey runs requireUnderKey with requireStep's step": {
        twin: fromOwner(at),
        cap: owned(at, "(k, load) => load.requireUnderKey(k, (type, referrer) => requireStep(path, type, referrer))"),
        failure: requireFailure,
        request,
      },
    };
  };
  const unanswered = routes["requireUnderKey with requireStep's step"];
  for (const [layoutLabel, layout] of Object.entries(missing)) {
    for (const [routeLabel, route] of Object.entries(missingRoutes(layout.at))) {
      test(`${layoutLabel}; ${routeLabel}, whose key the table's resolve answered: the request fails as Bun's own ${route.request} fails`, async () => {
        const result = await pair(
          filesOf(layout, route.twin, route.cap, "null"),
          undefined,
          undefined,
          {},
          capFilesOf(layout),
        );
        const twin = result.twin();
        expect(twin.record).toEqual(route.failure);
        const cap = result.cap();
        expect(unkeyed(cap.record)).toEqual(twin.record);
        expect(cap.exitCode).toBe(0);
      });
    }
    test(`${layoutLabel}; requireUnderKey with requireStep's step, whose key no resolve answered: the request fails with the BuildMessage of the read of the key's path, as the read of a made key's missing file fails`, async () => {
      using dir = tempDir("keyed-load", {
        "observe.mjs": observe,
        ...filesOf(layout, unanswered.twin, unanswered.cap, "null"),
        ...capFilesOf(layout),
      });
      const cap = await run(String(dir), ["cap.mjs"]);
      expect(cap.record).toEqual({
        error: { name: "BuildMessage", code: null, message: `ENOENT reading "<dir>/${layout.at}"`, requireStack: null },
      });
      expect(cap.exitCode).toBe(0);
    });
  }

  const linked = missing["a symlink m.js whose target is missing"];
  // A request's outcome beside loadKey's calls and whether real/m.js exists after it. The pass-through controls'
  // owned resolve meets the three conditions for rejecting it at resolution (K is the dangling link's key, and Bun's own require of
  // ./link/m.js from o.cjs fails), so each fails as that require fails and loadKey is never called. Each control keeps
  // an admitted twin, on which loadKey's own throw passes through unchanged: for its own error, a link whose target
  // exists; for Bun's resolution failure and the one-time target, which need K's file missing, a written specifier
  // (./o2.cjs) that Bun's own require resolves to another file while the table maps it to the missing key.
  const tracked = (request: string) => `const owner = (await import("node:module")).createRequire(dir + "/o.cjs");
      const failureOf = error => ({ name: error?.name ?? null, code: error?.code ?? null, message: error?.message ?? String(error), requireStack: error?.requireStack ?? null });
      let outcome;
      try {
        outcome = { value: ${request} };
      } catch (error) {
        outcome = { error: failureOf(error) };
      }
      return { ...outcome, loadKeyCalls: globalThis.loadKeyCalls ?? 0, target: (await import("node:fs")).existsSync(dir + "/real/m.js") };`;
  const ownedBy = (written: string, loadKey: string) =>
    tracked(`requireWithOwner(dir + "/o.cjs?${Q}", owner, ${JSON.stringify(written)}, (k, load) => {
          globalThis.loadKeyCalls = (globalThis.loadKeyCalls ?? 0) + 1;
          return (${loadKey})(k, load);
        })`);
  const controls: Record<string, [string, Outcome]> = {
    "loadKey throws its own error": [
      `k => { throw new Error("loadKey's own"); }`,
      {
        error: { name: "Error", code: null, message: "loadKey's own", requireStack: null },
        loadKeyCalls: 1,
        target: true,
      },
    ],
    "loadKey throws Bun's own resolution failure of the key's plain path": [
      "k => require(path)",
      {
        error: {
          name: "ResolveMessage",
          code: "MODULE_NOT_FOUND",
          message: "Cannot find module '<dir>/link/m.js'\nRequire stack:\n- <dir>/cap.mjs",
          requireStack: ["<dir>/cap.mjs"],
        },
        loadKeyCalls: 1,
        target: false,
      },
    ],
    "loadKey makes the target once Bun's own resolution of the key failed": [
      `k => {
        try {
          return require(k);
        } finally {
          require("node:fs").writeFileSync(dir + "/real/m.js", "");
        }
      }`,
      {
        error: {
          name: "ResolveMessage",
          code: "MODULE_NOT_FOUND",
          message: `Cannot find module '<dir>/link/m.js?${Q}'\nRequire stack:\n- <dir>/cap.mjs`,
          requireStack: ["<dir>/cap.mjs"],
        },
        loadKeyCalls: 1,
        target: true,
      },
    ],
  };
  for (const [control, [loadKey]] of Object.entries(controls)) {
    test(`a symlink m.js whose target is missing; requireWithOwner, whose ${control}, whose key the table's resolve answered: the request fails as Bun's own require of ./link/m.js from o.cjs fails, and loadKey is not called`, async () => {
      const result = await pair(
        filesOf(linked, tracked(`owner("./${linked.at}")`), ownedBy(`./${linked.at}`, loadKey), "null"),
        undefined,
        undefined,
        {},
        capFilesOf(linked),
      );
      const twin = result.twin();
      expect(twin.record).toEqual({
        error: {
          name: "ResolveMessage",
          code: "MODULE_NOT_FOUND",
          message: `Cannot find module './${linked.at}'\nRequire stack:\n- <dir>/o.cjs`,
          requireStack: ["<dir>/o.cjs"],
        },
        loadKeyCalls: 0,
        target: false,
      });
      const cap = result.cap();
      expect(unkeyed(cap.record)).toEqual(twin.record);
      expect(cap.exitCode).toBe(0);
    });
  }
  const present: Layout = {
    files: {
      "link/package.json": pkg("link", "module"),
      "real/package.json": pkg("real", "module"),
      "real/m.js": "export default 1;\n",
    },
    links: { "link/m.js": "real/m.js" },
    at: "link/m.js",
  };
  const admitted: [string, Layout, string][] = [
    ["a symlink m.js whose target exists; requireWithOwner", present, `./${present.at}`],
    [
      "a symlink m.js whose target is missing; requireWithOwner of ./o2.cjs, which Bun's own require resolves to another file",
      linked,
      "./o2.cjs",
    ],
  ];
  for (const [control, [loadKey, outcome]] of Object.entries(controls)) {
    const [label, layout, written] = admitted[control === "loadKey throws its own error" ? 0 : 1];
    test(`${label}, whose ${control}, whose key the table's resolve answered: B admits the request, and the throw passes through unchanged`, async () => {
      const files = {
        ...filesOf(layout, tracked(`owner(${JSON.stringify(written)})`), ownedBy(written, loadKey), "null", written),
        "o2.cjs": 'module.exports = { from: "o2" };\n',
      };
      const result = await pair(files, undefined, undefined, {}, capFilesOf(layout));
      // Bun's own require of the written specifier finds a file, so the request is admitted at resolution.
      expect(result.twin().record).toMatchObject({ value: expect.anything(), loadKeyCalls: 0 });
      const cap = result.cap();
      expect(cap.record).toEqual(outcome);
      expect(cap.exitCode).toBe(0);
    });
  }

  test("control: an expected import failure whose code is MODULE_NOT_FOUND differs from Bun's own in the code field alone", async () => {
    const layout = missing["a path m.js with no file, with no link"];
    const route = routes["an import of an ES module that imports it"];
    using dir = tempDir("keyed-load", { "observe.mjs": observe, ...filesOf(layout, route.twin, route.cap, "null") });
    const twin = await run(String(dir), ["twin.mjs"], {}, await officialTwinExe());
    const failure = {
      name: "ResolveMessage",
      code: "ERR_MODULE_NOT_FOUND",
      message: "Cannot find module './link/m.js' imported from <dir>/e.mjs",
      requireStack: null,
    };
    expect(twin.record).toEqual({ error: failure });
    expect(twin.record).not.toEqual({ error: { ...failure, code: "MODULE_NOT_FOUND" } });
  });

  // Typed and mixed requests of a missing file whose made key the table's resolve answered: each fails as Bun's own
  // import of what it wrote fails, as an untyped one does. `with { type: "js" }` reads the file as JavaScript, the others
  // transpile it as data; one record that imports the path untyped and typed asks the table once, with no type.
  const typedFailure = {
    error: {
      name: "ResolveMessage",
      code: "ERR_MODULE_NOT_FOUND",
      message: "Cannot find module './link/d.json' imported from <dir>/e.mjs",
      requireStack: null,
    },
  };
  const typedEntries: Record<string, string> = {
    "a static import with type json":
      'import data from "./link/d.json" with { type: "json" };\nexport const ns = { data };\n',
    "an import() with type json": 'export const ns = await import("./link/d.json", { with: { type: "json" } });\n',
    "a static import with type js":
      'import data from "./link/d.json" with { type: "js" };\nexport const ns = { data };\n',
    "a static untyped import and a static import with type json of the path":
      'import a from "./link/d.json";\nimport b from "./link/d.json" with { type: "json" };\nexport const ns = { a, b };\n',
  };
  const bothForms = [
    'const settled = await Promise.allSettled([import("./link/d.json"), import("./link/d.json", { with: { type: "json" } })]);',
    "export const failures = settled.map(s =>",
    '  s.status === "rejected" ? { name: s.reason?.name ?? null, code: s.reason?.code ?? null, message: s.reason?.message ?? null } : "loaded",',
    ");",
    "",
  ].join("\n");
  const dataLayouts = ["a path d.json with no file, with no link", "a symlink d.json whose target is missing"];
  for (const layoutLabel of dataLayouts) {
    const layout = missing[layoutLabel];
    const route = routes["an import of an ES module that imports it"];
    for (const [request, entry] of Object.entries(typedEntries)) {
      test(`${layoutLabel}; ${request}, whose key the table's resolve answered: the import fails as Bun's own import of that ES module fails`, async () => {
        const result = await pair(
          { ...filesOf(layout, route.twin, route.cap, "null"), "e.mjs": entry },
          undefined,
          undefined,
          {},
          { ...capFilesOf(layout), "e.mjs": entry },
        );
        const twin = result.twin();
        expect(twin.record).toEqual(typedFailure);
        const cap = result.cap();
        expect(unkeyed(cap.record)).toEqual(twin.record);
        expect(cap.exitCode).toBe(0);
      });
    }
    test(`${layoutLabel}; an untyped import() and an import() with type json of the path, whose key the table's resolve answered for each: each fails as Bun's own import() of the path fails`, async () => {
      const result = await pair(
        {
          ...filesOf(
            layout,
            'const { failures } = await import(dir + "/e.mjs");\n      return { failures };',
            `const { failures } = await import(dir + "/e.mjs?${Q}");\n      return { failures };`,
            "null",
          ),
          "e.mjs": bothForms,
        },
        undefined,
        undefined,
        {},
        { ...capFilesOf(layout), "e.mjs": bothForms },
      );
      const twin = result.twin();
      const failure = {
        name: "ResolveMessage",
        code: "ERR_MODULE_NOT_FOUND",
        message: "Cannot find module './link/d.json' imported from <dir>/e.mjs",
      };
      expect(twin.record).toEqual({ failures: [failure, failure] });
      const cap = result.cap();
      expect(unkeyed(cap.record)).toEqual(twin.record);
      expect(cap.exitCode).toBe(0);
    });
  }
});

describe.concurrent("thrown positions", () => {
  const importAll = `
    const errors = {};
    for (const name of ["t1", "t2", "t3"]) errors[name] = await capture(() => import(import.meta.dir + "/" + name + ".mjs" + suffix));
    report(errors);
  `;
  const shared = once(() =>
    pair({
      "dep.mjs": `export default "dep";\n`,
      "t1.mjs": `import dep from "./dep.mjs";\nconst d = await import("./dep.mjs"); throw new Error("on a line holding a keyed import " + d.default + dep);\n`,
      "t2.mjs": `import dep from "./dep.mjs";\nexport const d = dep;\nthrow new Error("on a line holding none");\n`,
      "t3.mjs": `import dep from "./dep.mjs"; throw new Error("in a one-line file " + dep);`,
      "twin.mjs": `
        import { capture, report } from "./observe.mjs";
        const suffix = "";
        ${importAll}
      `,
      "cap.mjs": `${capPrelude}
        import { capture, makeTable, report } from "./observe.mjs";
        registerLoad(makeTable({ resolve: specifier => (specifier === "./dep.mjs" ? { key: import.meta.dir + "/dep.mjs?omp-context=1" } : null) }));
        const suffix = "?omp-context=1";
        ${importAll}
      `,
    }),
  );
  for (const [file, name] of [
    ["t1", "a throw on a line holding a keyed import"],
    ["t2", "a throw on a line holding none"],
    ["t3", "a throw in a one-line file"],
  ]) {
    test(name, async () => {
      const result = await shared();
      const twin = result.twin();
      expect(twin.record[file]).toMatchObject({ name: "Error", at: `<dir>/${file}.mjs` });
      const cap = result.cap();
      expect(unkeyed(cap.record[file])).toEqual(twin.record[file]);
      expect(cap.record[file]).toMatchObject({ sourceURL: `<dir>/${file}.mjs?${Q}`, at: `<dir>/${file}.mjs?${Q}` });
      expect(cap.exitCode).toBe(0);
    });
  }
});

describe.concurrent("under the key", () => {
  const shared = once(() =>
    pair({
      "b.mjs": `export default 1;\n`,
      "m.mjs": `export const url = import.meta.url;\nexport const resolved = import.meta.resolve("./b.mjs");\nexport const required = require.resolve("./b.mjs");\n`,
      "twin.mjs": `
        import { report } from "./observe.mjs";
        report({ ...(await import(import.meta.dir + "/m.mjs")) });
      `,
      "cap.mjs": `${capPrelude}
        import { callsOf, makeTable, report } from "./observe.mjs";
        registerLoad(makeTable({ resolve: () => ({ key: import.meta.dir + "/b.mjs?omp-context=1" }) }));
        report({ ...(await import(import.meta.dir + "/m.mjs?omp-context=1")), resolves: callsOf("resolve") });
      `,
    }),
  );

  test("import.meta.url under the key", async () => {
    const result = await shared();
    expect(result.twin().record.url).toBe("file://<dir>/m.mjs");
    const cap = result.cap();
    expect(cap.record.url).toBe(`file://<dir>/m.mjs?${Q}`);
    expect(cap.exitCode).toBe(0);
  });

  test("import.meta.resolve under the key gives the plain-path result", async () => {
    const result = await shared();
    const twin = result.twin();
    expect(twin.record.resolved).toBe("file://<dir>/b.mjs");
    const cap = result.cap();
    expect({ resolved: cap.record.resolved, resolves: cap.record.resolves }).toEqual({
      resolved: twin.record.resolved,
      resolves: [],
    });
    expect(cap.exitCode).toBe(0);
  });

  test("require.resolve under the key gives the plain-path result", async () => {
    const result = await shared();
    const twin = result.twin();
    expect(twin.record.required).toBe("<dir>/b.mjs");
    const cap = result.cap();
    expect({ required: cap.record.required, resolves: cap.record.resolves }).toEqual({
      required: twin.record.required,
      resolves: [],
    });
    expect(cap.exitCode).toBe(0);
  });
});

describe.concurrent("registration", () => {
  const files = {
    "a.mjs": `export default "file a";\n`,
    "b.mjs": `export default "file b";\n`,
  };
  const twinSource = `
    import { report } from "./observe.mjs";
    const load = async key => (await import(import.meta.dir + key)).default;
  `;
  const capSource = `${capPrelude}
    import { calls, callsOf, makeTable, report } from "./observe.mjs";
    const load = async key => (await import(import.meta.dir + key)).default;
    const answering = (name, queries = ["omp-context=1"]) =>
      makeTable({ name, queries, load: () => ({ contents: "export default " + JSON.stringify(name) + ";", loader: "js" }) });
    const threw = fn => {
      try {
        fn();
        return null;
      } catch (error) {
        return { isError: error instanceof Error, name: error.name };
      }
    };
  `;

  test("the load dropped by the function registerLoad returned", async () => {
    const result = await pair({
      ...files,
      "twin.mjs": `${twinSource}\nreport({ a: await load("/a.mjs?omp-context=1"), b: await load("/b.mjs?omp-context=1") });`,
      "cap.mjs": `${capSource}
        const drop = registerLoad(answering("table"));
        const a = await load("/a.mjs?omp-context=1");
        drop();
        report({ a, b: await load("/b.mjs?omp-context=1"), loads: callsOf("load").map(call => call.key) });
      `,
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ a: "file a", b: "file b" });
    const cap = result.cap();
    expect(cap.record).toEqual({ a: "table", b: twin.record.b, loads: [`<dir>/a.mjs?${Q}`] });
    expect(cap.exitCode).toBe(0);
  });

  test("the drop function registerLoad returned, called again, does nothing", async () => {
    const result = await pair({
      ...files,
      "twin.mjs": `${twinSource}\nreport({ a: await load("/a.mjs?omp-context=1") });`,
      "cap.mjs": `${capSource}
        const dropOne = registerLoad(answering("one"));
        dropOne();
        registerLoad(answering("two"));
        const again = dropOne();
        report({ again: again === undefined, a: await load("/a.mjs?omp-context=1"), loads: calls.filter(call => call.fn === "load").map(call => call.table) });
      `,
    });
    expect(result.twin().record).toEqual({ a: "file a" });
    const cap = result.cap();
    expect(cap.record).toEqual({ again: true, a: "two", loads: ["two"] });
    expect(cap.exitCode).toBe(0);
  });

  test("registerLoad with empty queries throws and registers nothing", async () => {
    const result = await pair({
      ...files,
      "twin.mjs": `${twinSource}\nreport({ a: await load("/a.mjs?omp-context=1") });`,
      "cap.mjs": `${capSource}
        const error = threw(() => registerLoad(answering("empty", [])));
        report({ error, a: await load("/a.mjs?omp-context=1"), loads: callsOf("load") });
      `,
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ a: "file a" });
    const cap = result.cap();
    expect(cap.record).toEqual({ error: { isError: true, name: expect.any(String) }, a: twin.record.a, loads: [] });
    expect(cap.exitCode).toBe(0);
  });

  test("registerLoad with a query a live table holds throws and registers none of its queries", async () => {
    const result = await pair({
      ...files,
      "twin.mjs": `${twinSource}\nreport({ a: await load("/a.mjs?omp-context=1"), b: await load("/b.mjs?mtime=1") });`,
      "cap.mjs": `${capSource}
        registerLoad(answering("live"));
        const error = threw(() => registerLoad(answering("second", ["mtime=1", "omp-context=1"])));
        report({
          error,
          a: await load("/a.mjs?omp-context=1"),
          b: await load("/b.mjs?mtime=1"),
          loads: calls.filter(call => call.fn === "load").map(call => call.table),
        });
      `,
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ a: "file a", b: "file b" });
    const cap = result.cap();
    expect(cap.record).toEqual({
      error: { isError: true, name: expect.any(String) },
      a: "live",
      b: twin.record.b,
      loads: ["live"],
    });
    expect(cap.exitCode).toBe(0);
  });

  test("an old setPlainTable drop function called after a replacement does nothing", async () => {
    const result = await pair({
      ...files,
      "twin.mjs": `${twinSource}\nreport({ a: await load("/a.mjs") });`,
      "cap.mjs": `
        import { setPlainTable } from "bun:loader";
        import { report } from "./observe.mjs";
        const a = import.meta.dir + "/a.mjs";
        const asked = [];
        const plainTable = name => ({
          paths: new Set([a]),
          load(path) {
            asked.push(name);
            return { contents: "export default " + JSON.stringify(name) + ";", loader: "js" };
          },
        });
        const dropOne = setPlainTable(plainTable("one"));
        setPlainTable(plainTable("two"));
        const again = dropOne();
        report({ again: again === undefined, a: (await import(a)).default, asked });
      `,
    });
    expect(result.twin().record).toEqual({ a: "file a" });
    const cap = result.cap();
    expect(cap.record).toEqual({ again: true, a: "two", asked: ["two"] });
    expect(cap.exitCode).toBe(0);
  });
});

test.concurrent("a key with an unregistered query loads as BUN-REL loads it", async () => {
  const load = `
    const ns = await import(import.meta.dir + "/m.mjs?omp-context=2");
    const record = { v: ns.v, url: ns.url, error: await capture(() => ns.boom()) };
  `;
  const result = await pair({
    "m.mjs": `export const v = "file m";\nexport const url = import.meta.url;\nexport function boom() {\n  throw new Error("unregistered");\n}\n`,
    "twin.mjs": `
      import { capture, report } from "./observe.mjs";
      ${load}
      report(record);
    `,
    "cap.mjs": `${capPrelude}
      import { calls, capture, makeTable, report } from "./observe.mjs";
      registerLoad(makeTable());
      ${load}
      report({ ...record, calls });
    `,
  });
  const twin = result.twin();
  expect(twin.record).toMatchObject({ v: "file m", url: "file://<dir>/m.mjs?omp-context=2" });
  const cap = result.cap();
  expect(cap.record).toEqual({ ...twin.record, calls: [] });
  expect(cap.exitCode).toBe(0);
});

test.concurrent(
  "a null load answer for a key whose file is edited after the table's own read and before Bun's",
  async () => {
    // An argument is never a tail call, whatever Bun's transpile folds; a const that is then returned can become one.
    const owned = `const seen = []; seen.push(process.getBuiltinModule("module")); export const M = seen[0];\n`;
    const original = `export const version = 1;\n${owned}`;
    const edited = `export const version = 2;\n// edited after the table read the file\n${owned}`;
    const result = await pair({
      "edited.mjs": original,
      "edited-twin.mjs": original,
      "twin.mjs": `
        import { writeFileSync } from "node:fs";
        import { frames, report } from "./observe.mjs";
        const file = import.meta.dir + "/edited-twin.mjs";
        writeFileSync(file, ${JSON.stringify(edited)});
        const getBuiltinModule = process.getBuiltinModule;
        const sites = [];
        process.getBuiltinModule = function (id) {
          for (const frame of frames(new Error())) if (frame.file === file) sites.push({ line: frame.line, column: frame.column });
          return getBuiltinModule.call(process, id);
        };
        const ns = await import(file);
        process.getBuiltinModule = getBuiltinModule;
        report({ version: ns.version, bun: ns.M === getBuiltinModule.call(process, "module"), sites });
      `,
      "cap.mjs": `${capPrelude}
        import { readFileSync, writeFileSync } from "node:fs";
        import { bound, callsOf, makeTable, report } from "./observe.mjs";
        const file = import.meta.dir + "/edited.mjs";
        const sites = new Map();
        let tableRead;
        registerLoad(makeTable({
          load() {
            tableRead = readFileSync(file, "utf8");
            writeFileSync(file, ${JSON.stringify(edited)});
            return null;
          },
          compiled(key, text, source) {
            sites.set(text, source.split("\\n").flatMap((line, i) => (line.includes("process.getBuiltinModule(") ? [i + 1] : [])));
          },
          builtin: (key, text, line) => sites.get(text)?.includes(line) ?? false,
        }));
        const ns = await import(file + "?omp-context=1");
        const builtins = callsOf("builtin");
        report({
          version: ns.version,
          owned: ns.M === bound,
          tableRead,
          loads: callsOf("load"),
          compiled: callsOf("compiled"),
          builtins: builtins.map(({ key, text }) => ({ key, text })),
          sites: builtins.map(({ line, column }) => ({ line, column })),
        });
      `,
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ version: 2, bun: true, sites: [{ line: 3, column: expect.any(Number) }] });
    const cap = result.cap();
    const key = `<dir>/edited.mjs?${Q}`;
    expect(cap.record).toEqual({
      version: 2,
      owned: true,
      tableRead: original,
      loads: [{ key, user: null, text: 1 }],
      compiled: [{ key, text: 1, source: edited, reach: ["import", "js"] }],
      builtins: [{ key, text: 1 }],
      sites: twin.record.sites,
    });
    expect(cap.exitCode).toBe(0);
  },
);

describe.concurrent("compileCommonJS called from inside the table's callbacks", () => {
  const tsx = (from: string) =>
    [
      `/** @jsxRuntime classic */`,
      `/** @jsx h */`,
      `const h = (type, props, ...children) => ({ type, props, children });`,
      `export const element = <span id="${from}">hi</span>;`,
      `export function boom() {`,
      `  throw new Error("from the ${from} text");`,
      `}`,
      ``,
    ].join("\n");
  // Compiles the text's @jsx comments with one fixed element under a key that no table holds, as the
  // loader's JSX probe does, and keeps what the compile returned.
  const probe = String.raw`
    import { compileCommonJS } from "bun:loader";
    const probes = [];
    function probe(source) {
      const comments = (source.match(/\/\*[^]*?\*\//g) ?? []).filter(comment => comment.includes("@jsx"));
      const result = compileCommonJS({
        key: import.meta.dir + "/probe.tsx?omp-probe=1",
        source: comments.join("\n") + "\nmodule.exports = <div />;\n",
        loader: "tsx",
        reach: "import",
        wrapper: null,
      });
      probes.push({
        type: typeof result.fn,
        fiveOrSixArguments: result.argumentCount === 5 || result.argumentCount === 6,
        text: result.text,
        classic: /\bh\(\s*"div"/.test(String(result.fn)),
      });
    }
  `;
  const outcome = `const ns = await import(file);\nconst record = { element: ns.element, error: await capture(() => ns.boom()) };`;
  const expectedProbe = { type: "function", fiveOrSixArguments: true, text: null, classic: true };

  test("a load callback that calls compileCommonJS on a key no table holds for a user hook's tsx text", async () => {
    const hookText = tsx("hook");
    const key = `<dir>/c.tsx?${Q}`;
    const hook = `Bun.plugin({ name: "tsx hook", setup(build) { build.onLoad({ filter: /c\\.tsx$/ }, () => ({ contents: ${JSON.stringify(hookText)}, loader: "tsx" })); } });`;
    const result = await pair({
      "c.tsx": tsx("file"),
      "twin.mjs": `
        import { capture, report } from "./observe.mjs";
        ${hook}
        const file = import.meta.dir + "/c.tsx";
        ${outcome}
        report(record);
      `,
      "cap.mjs": `${capPrelude}
        ${probe}
        import { callsOf, capture, contents, makeTable, report } from "./observe.mjs";
        ${hook}
        registerLoad(makeTable({
          load(key, user) {
            probe(contents(user).contents);
            return user;
          },
        }));
        const file = import.meta.dir + "/c.tsx?omp-context=1";
        ${outcome}
        report({ ...record, probes, loads: callsOf("load") });
      `,
    });
    const twin = result.twin();
    expect(twin.record).toMatchObject({
      element: { type: "span", props: { id: "hook" }, children: ["hi"] },
      error: { at: "<dir>/c.tsx" },
    });
    const cap = result.cap();
    const { probes, loads, ...observed } = cap.record;
    expect(unkeyed(observed)).toEqual(twin.record);
    expect(observed).toMatchObject({ error: { at: key } });
    expect({ probes, loads }).toEqual({
      probes: [expectedProbe],
      loads: [{ key, user: { contents: hookText, loader: "tsx" }, text: 1 }],
    });
    expect(cap.exitCode).toBe(0);
  });

  test("a compiled callback from the null-load reach that calls compileCommonJS on a key no table holds", async () => {
    const fileText = tsx("file");
    const key = `<dir>/d.tsx?${Q}`;
    const result = await pair({
      "d.tsx": fileText,
      "twin.mjs": `
        import { capture, report } from "./observe.mjs";
        const file = import.meta.dir + "/d.tsx";
        ${outcome}
        report(record);
      `,
      "cap.mjs": `${capPrelude}
        ${probe}
        import { callsOf, capture, makeTable, report } from "./observe.mjs";
        registerLoad(makeTable({ compiled: (key, text, source) => probe(source) }));
        const file = import.meta.dir + "/d.tsx?omp-context=1";
        ${outcome}
        report({ ...record, probes, compiled: callsOf("compiled") });
      `,
    });
    const twin = result.twin();
    expect(twin.record).toMatchObject({
      element: { type: "span", props: { id: "file" }, children: ["hi"] },
      error: { at: "<dir>/d.tsx" },
    });
    const cap = result.cap();
    const { probes, compiled, ...observed } = cap.record;
    expect(unkeyed(observed)).toEqual(twin.record);
    expect(observed).toMatchObject({ error: { at: key } });
    expect({ probes, compiled }).toEqual({
      probes: [expectedProbe],
      compiled: [{ key, text: 1, source: fileText, reach: ["import", "tsx"] }],
    });
    expect(cap.exitCode).toBe(0);
  });
});

describe.concurrent("table.keyOf, asked by the keyed builtinLoader for another file name", () => {
  const other = `let error;\ntry {\n  throw new Error("other body");\n} catch (e) {\n  error = e;\n}\nmodule.exports = { filename: __filename, error };\n`;
  const files = (inGraph: boolean) => ({
    "main.js": `module.exports = "main";\n`,
    "other.js": other,
    "twin.mjs": `
      import Module, { createRequire } from "node:module";
      import { report, thrown } from "./observe.mjs";
      const require = createRequire(import.meta.url);
      const main = import.meta.dir + "/main.js", other = import.meta.dir + "/other.js";
      const original = Module._extensions[".js"];
      Module._extensions[".js"] = function (module, filename) {
        return original(module, other);
      };
      const exports = require(main);
      Module._extensions[".js"] = original;
      report({ id: require.cache[main].id, filename: exports.filename, error: thrown(exports.error) });
    `,
    "cap.mjs": `
      import { makeModuleRecord, registerLoad } from "bun:loader";
      import Module from "node:module";
      import { callsOf, makeTable, report, thrown } from "./observe.mjs";
      const main = import.meta.dir + "/main.js", other = import.meta.dir + "/other.js";
      registerLoad(makeTable({ keyOf: path => (${inGraph} && path === other ? other + "?omp-context=1" : null) }));
      const original = Module._extensions[".js"];
      function handler(module, filename) {
        return original(module, other);
      }
      const record = makeModuleRecord(main + "?omp-context=1", null);
      handler.call(record, record, record.filename);
      report({
        id: record.id,
        filename: record.exports.filename,
        error: thrown(record.exports.error),
        keyOf: callsOf("keyOf"),
        compiled: callsOf("compiled"),
        requiresOfOther: callsOf("require").filter(call => call.key.startsWith(other)),
        loads: callsOf("load"),
      });
    `,
  });
  const twinRecord = { id: "<dir>/main.js", filename: "<dir>/main.js", error: { at: "<dir>/other.js" } };

  test("gives that graph path's key, and the handler runs the file under it", async () => {
    const result = await pair(files(true));
    const twin = result.twin();
    expect(twin.record).toMatchObject(twinRecord);
    const cap = result.cap();
    const key = `<dir>/other.js?${Q}`;
    const { keyOf, compiled, requiresOfOther, loads, ...outcome } = cap.record;
    expect(unkeyed(outcome)).toEqual(twin.record);
    expect(outcome).toMatchObject({ error: { at: key } });
    expect({ keyOf, compiled, requiresOfOther, loads }).toEqual({
      keyOf: [{ path: "<dir>/other.js" }],
      compiled: [{ key, text: 1, source: other, reach: ["require", "js"] }],
      requiresOfOther: [{ key }],
      loads: [],
    });
    expect(cap.exitCode).toBe(0);
  });

  test("gives null for a path outside the graph, and the handler runs the file under its plain path", async () => {
    const result = await pair(files(false));
    const twin = result.twin();
    expect(twin.record).toMatchObject(twinRecord);
    const cap = result.cap();
    const { keyOf, compiled, requiresOfOther, loads, ...outcome } = cap.record;
    expect(outcome).toEqual(twin.record);
    expect({ keyOf, compiled, requiresOfOther, loads }).toEqual({
      keyOf: [{ path: "<dir>/other.js" }],
      compiled: [],
      requiresOfOther: [],
      loads: [],
    });
    expect(cap.exitCode).toBe(0);
  });
});

describe("require-route native continuation", () => {
  for (const route of ["null", "table text"] as const) {
    for (const reach of ["require", "import"] as const) {
      for (const wrapper of [false, true]) {
        for (const extension of [false, true]) {
          for (const [suffix, loader] of [
            ["js", "js"],
            ["jsx", "jsx"],
            ["ts", "ts"],
            ["tsx", "tsx"],
            ["unknown", "ts"],
          ] as const) {
            test(`${route}, ${reach}, ${suffix}, ${wrapper ? "custom" : "default"} Module.wrapper, ${extension ? "replaced" : "native"} Module._extensions: body, identity, compiled by and invalid text match Bun`, async () => {
              const body =
                suffix === "unknown"
                  ? `globalThis.__routeBodies++;\nconst value: { nested: { x: number } } = globalThis.__routeValue;\nmodule.exports = value;\n`
                  : `globalThis.__routeBodies++;\nmodule.exports = globalThis.__routeValue;\n`;
              const broken = `module.exports = (;\n`;
              const setup = `
                import Module, { createRequire } from "node:module";
                import { readFileSync } from "node:fs";
                import { callsOf, makeTable, plainOf, report } from "./observe.mjs";
                const require = createRequire(import.meta.url);
                const file = import.meta.dir + "/subject.${suffix}";
                const bad = import.meta.dir + "/broken.${suffix}";
                const own = Module._extensions[${JSON.stringify("." + suffix)}] ?? Module._extensions[${JSON.stringify(suffix === "unknown" ? ".ts" : ".js")}];
                globalThis.__routeBodies = 0;
                globalThis.__routeWrappers = 0;
                globalThis.__routeValue = { nested: { x: 1 } };
                const handled = [];
                ${wrapper ? `Module.wrapper = ["(function(exports,require,module,__filename,__dirname){globalThis.__routeWrappers++;\\n", "\\n})"];` : ""}
                ${extension ? `Module._extensions[${JSON.stringify("." + suffix)}] = function(module, filename) { handled.push(filename); module.exports = globalThis.__routeValue; };` : ""}
              `;
              const use = (cap: boolean) => `
                const id = file + ${JSON.stringify(cap ? "?" + Q : "")};
                const badId = bad + ${JSON.stringify(cap ? "?" + Q : "")};
                const load = async path => ${
                  reach === "import"
                    ? `(await import(path)).default`
                    : cap || route === "null"
                      ? "require(path)"
                      : `(function() { if (require.cache[path]) return require.cache[path].exports; const module = new Module(path); module.filename = path; require.cache[path] = module; own(module, path); return module.exports; })()`
                };
                const first = await load(id);
                const second = await load(id);
                let wrong;
                try { const value = await load(badId); wrong = { accepted: value === globalThis.__routeValue }; }
                catch (error) { wrong = { name: error.name }; }
                const outcome = {
                  first,
                  token: first === globalThis.__routeValue,
                  nested: first?.nested === globalThis.__routeValue.nested,
                  same: first === second,
                  cache: ${reach === "require" ? "require.cache[id]?.exports === first" : "null"},
                  bodies: globalThis.__routeBodies,
                  wrappers: globalThis.__routeWrappers,
                  handled,
                  wrong,
                };
                report({ outcome${cap ? `, compiled: callsOf("compiled").map(({ source, reach }) => ({ source, reach }))` : ""} });
              `;
              const result = await pair({
                "package.json": `{"type":"commonjs"}`,
                [`subject.${suffix}`]: body,
                [`broken.${suffix}`]: broken,
                "subject.ts": body,
                "broken.ts": broken,
                "twin.mjs":
                  route === "table text" && reach === "import" && suffix === "unknown"
                    ? setup.replaceAll("subject.unknown", "subject.ts").replaceAll("broken.unknown", "broken.ts") +
                      use(false)
                    : setup + use(false),
                "cap.mjs":
                  capPrelude +
                  setup +
                  `
                    registerLoad(makeTable({
                      load: ${route === "null" ? "() => null" : `key => ({ contents: readFileSync(plainOf(key), "utf8"), loader: ${JSON.stringify(loader)} })`},
                    }));
                  ` +
                  use(true),
              });
              const twin = result.twin();
              expect(twin.exitCode).toBe(0);
              const cap = result.cap();
              expect(unkeyed(cap.record.outcome)).toEqual(twin.record.outcome);
              expect((cap.record.outcome as Rec).handled).toEqual((twin.record.outcome as Rec).handled);
              const reports =
                route === "null" && suffix !== "unknown" && !(reach === "require" && extension)
                  ? [{ source: body, reach: [reach, suffix === "js" ? "jsx" : loader] }]
                  : route === "null" && suffix === "unknown" && reach === "require" && !extension
                    ? [{ source: body, reach: ["require", "ts"] }]
                    : [];
              expect(cap.record.compiled).toEqual(reports);
              expect(cap.exitCode).toBe(0);
            });
          }
        }
      }
    }
  }
});

describe("require-route data values", () => {
  const fixtures = [
    ["json", "object", `{"x":1}`, { x: 1 }],
    ["json", "array", `[1,{"x":2}]`, [1, { x: 2 }]],
    ["json", "null", `null`, null],
    ["json", "number", `42`, 42],
    ["json", "boolean", `false`, false],
    ["json", "string", `"value"`, "value"],
    ["jsonc", "object", `{/*comment*/"x":1,}`, { x: 1 }],
    ["jsonc", "array", `[1,{"x":2},]`, [1, { x: 2 }]],
    ["json5", "object", `{x:1,}`, { x: 1 }],
    ["json5", "array", `[1,{x:2},]`, [1, { x: 2 }]],
    ["toml", "object", `x = 1\n`, { x: 1 }],
    ["toml", "nested array", `x = [1, 2]\n`, { x: [1, 2] }],
    ["yaml", "object", `x: 1\n`, { x: 1 }],
    ["yaml", "array", `- 1\n- x: 2\n`, [1, { x: 2 }]],
    ["yaml", "null", `null\n`, null],
    ["xml", "object", `<root><x>1</x></root>`, undefined],
  ] as const;
  for (const [suffix, shape, source, value] of fixtures) {
    for (const reach of ["require", "import"] as const) {
      for (const wrapper of [false, true]) {
        for (const extension of [false, true]) {
          test(`null ${reach}, ${suffix} ${shape}, ${wrapper ? "custom" : "default"} Module.wrapper, ${extension ? "replaced" : "native"} Module._extensions: native value, shape and repeated object identity`, async () => {
            const use = (cap: boolean) => `
          import Module, { createRequire } from "node:module";
          import { callsOf, makeTable, report } from "./observe.mjs";
          const require = createRequire(import.meta.url);
          const handled = [];
          globalThis.__dataWrappers = 0;
          ${wrapper ? `Module.wrapper = ["(function(exports,require,module,__filename,__dirname){globalThis.__dataWrappers++;\\n", "\\n})"];` : ""}
          ${extension ? `Module._extensions[".${suffix}"] = function(module, filename) { handled.push(filename); module.exports = { fromHandler: true }; };` : ""}
          ${cap ? "registerLoad(makeTable());" : ""}
          const id = import.meta.dir + "/data.${suffix}" + ${JSON.stringify(cap ? "?" + Q : "")};
          const first = ${reach === "require" ? "require(id)" : "(await import(id)).default"};
          const second = ${reach === "require" ? "require(id)" : "(await import(id)).default"};
          const object = first !== null && typeof first === "object";
          const mutable = !object || Reflect.set(first, "__identity", { marker: true });
          const record = {
            value: object ? JSON.parse(JSON.stringify(first, (key, value) => key === "__identity" ? undefined : value)) : first,
            array: Array.isArray(first),
            same: first === second,
            mutation: mutable && (!object || second.__identity === first.__identity),
            cache: ${reach === "require" ? "require.cache[id].exports === first" : "null"},
            handled,
            wrappers: globalThis.__dataWrappers,
          };
          report({ record${cap ? ', compiled: callsOf("compiled")' : ""} });
        `;
            const result = await pair({
              [`data.${suffix}`]: source,
              "twin.mjs": use(false),
              "cap.mjs": capPrelude + use(true),
            });
            const twin = result.twin();
            if (value !== undefined && !(extension && reach === "require"))
              expect((twin.record.record as Rec).value).toEqual(value);
            expect(twin.record.record).toMatchObject({ same: true, mutation: true });
            const cap = result.cap();
            expect(cap.record).toEqual({ ...twin.record, compiled: [] });
            expect(cap.exitCode).toBe(0);
          });
        }
      }
    }
  }
});

describe("require-route nonparsed file value", () => {
  for (const reach of ["require", "import"] as const) {
    test(`null ${reach} of a CSS asset returns the native ExportDefaultObject value and identity`, async () => {
      const script = (cap: boolean) => `
        import { createRequire } from "node:module";
        import { callsOf, makeTable, report } from "./observe.mjs";
        const require = createRequire(import.meta.url);
        ${cap ? "registerLoad(makeTable());" : ""}
        const id = import.meta.dir + "/style.css" + ${JSON.stringify(cap ? "?" + Q : "")};
        const first = ${reach === "require" ? "require(id)" : "(await import(id)).default"};
        const second = ${reach === "require" ? "require(id)" : "(await import(id)).default"};
        const mutable = Reflect.set(first, "marker", { value: true });
        report({
          keys: Object.keys(first).filter(key => key !== "marker"),
          same: first === second,
          mutable,
          marker: first.marker === second.marker,
          cache: ${reach === "require" ? "require.cache[id].exports === first" : "null"},
          ${cap ? 'compiled: callsOf("compiled"),' : ""}
        });
      `;
      const result = await pair({
        "style.css": "body { color: red; }\n",
        "twin.mjs": script(false),
        "cap.mjs": capPrelude + script(true),
      });
      const twin = result.twin();
      expect(twin.record).toMatchObject({ keys: [], same: true, mutable: true, marker: true });
      const cap = result.cap();
      expect(cap.record).toEqual({ ...twin.record, compiled: [] });
      expect(cap.exitCode).toBe(0);
    });
  }
});

// A key that a load made, whose load answers null and which no user hook answers, keeps the record that a require of
// it made, and an import of the key then reads the file for itself, as Bun's own import of a file that a require
// loaded does: a CommonJS result gets that record, and any other result is the import's own module (loader.d.ts,
// registerLoad). Each case requires the key, writes new bytes to its file and imports the key; the twin does the same
// with the plain path. A null answer makes no key, so the key is given to runText, a bun:loader function, first.
describe("require then import of a made key whose load answers null", () => {
  const ownImport = { required: { x: 1 }, imported: { x: 2 }, same: false, namespace: false };
  const fixtures = [
    ["data.json", "a JSON object file", `{"x":1}`, `{"x":2}`, ownImport],
    ["data.json", "a JSON number file", `1`, `2`, { required: 1, imported: 2, same: false, namespace: false }],
    ["data.toml", "a TOML file", `x = 1\n`, `x = 2\n`, ownImport],
    ["data.jsonc", "a JSONC file", `{/*comment*/"x":1,}`, `{/*comment*/"x":2,}`, ownImport],
    ["data.yaml", "a YAML file", `x: 1\n`, `x: 2\n`, ownImport],
    [
      "data.txt",
      "a text file",
      `one\n`,
      `two\n`,
      { required: { default: "one\n" }, imported: "one\n", same: false, namespace: true },
    ],
    [
      "style.css",
      "a CSS file",
      `a { color: red; }\n`,
      `a { color: blue; }\n`,
      { required: {}, imported: {}, same: false, namespace: false },
    ],
    [
      "data.cjs",
      "a CommonJS file",
      `module.exports = { v: 1 };\n`,
      `module.exports = { v: 2 };\n`,
      { required: { v: 1 }, imported: { v: 1 }, same: true, namespace: false },
    ],
  ] as const;
  for (const [file, name, before, after, native] of fixtures) {
    test(`${name}, whose bytes change between them: the import's value and its identity with the require's value match Bun`, async () => {
      const script = (cap: boolean) => `
        import { createRequire } from "node:module";
        import { writeFileSync } from "node:fs";
        import { callsOf, makeTable, report } from "./observe.mjs";
        ${cap ? `import { runText } from "bun:loader";` : ""}
        const require = createRequire(import.meta.url);
        const file = import.meta.dir + "/${file}";
        const id = file + ${JSON.stringify(cap ? "?" + Q : "")};
        ${cap ? "registerLoad(makeTable());\nrunText(id, 1);" : ""}
        const required = require(id);
        writeFileSync(file, ${JSON.stringify(after)});
        const namespace = await import(id);
        report({
          record: { required, imported: namespace.default, same: required === namespace.default, namespace: required === namespace },
          ${cap ? 'compiled: callsOf("compiled"), loads: callsOf("load"),' : ""}
        });
      `;
      const result = await pair({
        [file]: before,
        "twin.mjs": script(false),
        "cap.mjs": capPrelude + script(true),
      });
      const twin = result.twin();
      expect(twin.record).toEqual({ record: native });
      const cap = result.cap();
      expect(cap.record.record).toEqual(twin.record.record);
      const key = `<dir>/${file}?${Q}`;
      expect({ compiled: cap.record.compiled, loads: cap.record.loads }).toEqual({
        compiled: file === "data.cjs" ? [{ key, text: 1, source: before, reach: ["require", "js"] }] : [],
        loads: [{ key, user: null, text: 1 }],
      });
      expect(cap.exitCode).toBe(0);
    });
  }
});

// Oh My Pi's owned route (legacy-pi-compat.ts requireOwned): requireWithOwner, whose loadKey runs requireUnderKey with
// the request's parent, through the evaluate step for a CommonJS body and through requireStep's step for any other
// file. A code file's body runs once and every reach of its key gets one object, in any order (R1). A data file is not
// run, and its owned require is Bun's own read (5572e8e0, rule A): an import after the require parses the file again,
// and a require after an import gives the import's value, as in Bun with no load. The expected values are official
// Bun 1.4.5's rows in 5572e8e0, and the cap must equal its twin.
describe("owned requires and imports of a key that the owner's table resolves, in either order", () => {
  const body = `globalThis.bodies = (globalThis.bodies ?? 0) + 1;\nmodule.exports = { from: "file" };\n`;
  const files = [
    ["d.json", `{ "from": "file" }\n`, false],
    ["d.toml", `from = "file"\n`, false],
    ["d.cjs", body, true],
    // No package.json gives the directory a type, so Bun reads this .js file as CommonJS.
    ["d.js", body, true],
  ] as const;
  // "import+require": an import whose `load` runs the owned require, which the twin, with no table, makes just before
  // the import. Its two values are the require's and then the import's.
  const orders = [
    ["require", "import", "require", "import"],
    ["import", "require", "import"],
    ["import+require", "require"],
  ] as const;
  // Whether each reach after the first gives the first reach's value (`same`, where the row states it) and shows a change
  // made through that value (`sees`).
  const official = (code: boolean, order: readonly string[]) => {
    if (code) {
      const later = order.length + (order[0] === "import+require" ? 0 : -1);
      return { same: Array(later).fill(true), sees: Array(later).fill(true), bodies: 1 };
    }
    if (order[0] === "import") return { sees: [true, true], bodies: 0 };
    const sees = order[0] === "require" ? [false, true, false] : [false, true];
    return { same: sees, sees, bodies: 0 };
  };
  for (const [file, text, code] of files) {
    for (const order of orders) {
      test(`${file}, ${order.join(" then ")}: one object per code file and one body run, and Bun's own read of a data file, as in Bun`, async () => {
        const script = (cap: boolean) => `
          import { createRequire } from "node:module";
          import { makeTable, ownedCommonJS, plainOf, report } from "./observe.mjs";
          ${cap ? `import * as loader from "bun:loader";` : ""}
          const require = createRequire(import.meta.url);
          const file = import.meta.dir + "/${file}";
          const id = file + ${JSON.stringify(cap ? "?" + Q : "")};
          let inLoad = null;
          ${
            cap
              ? `loader.registerLoad(makeTable({
            resolve: specifier => (specifier === "./${file}" ? { key: id } : null),
            load: () => {
              const run = inLoad;
              inLoad = null;
              run?.();
              return null;
            },
          }));
          const loadKey = ${
            code
              ? "ownedCommonJS(loader)"
              : "(key, load) => load.requireUnderKey(key, (type, referrer) => loader.requireStep(plainOf(key), type, referrer))"
          };
          const required = () => loader.requireWithOwner(import.meta.dir + "/cap.mjs?${Q}", require, "./${file}", loadKey);`
              : `const required = () => require(file);`
          }
          // A require after an import of a data file gives the import's module namespace, whose default is the
          // import's value. The change goes through the first value as soon as it is reached.
          const values = [];
          const namespaces = [];
          const take = result => {
            const namespace = result?.[Symbol.toStringTag] === "Module";
            const value = namespace ? result.default : result;
            if (values.length === 0) value.mark = "first";
            values.push(value);
            namespaces.push(namespace);
          };
          for (const reach of ${JSON.stringify(order)}) {
            if (reach === "require") take(required());
            else if (reach === "import") take((await import(id)).default);
            else {
              ${cap ? "inLoad = () => take(required());" : "take(required());"}
              take((await import(id)).default);
            }
          }
          const later = values.slice(1);
          report({
            from: values.map(value => value?.from ?? null),
            namespaces,
            same: later.map(value => value === values[0]),
            sees: later.map(value => value?.mark === "first"),
            bodies: globalThis.bodies ?? 0,
          });
        `;
        const result = await pair({ [file]: text, "twin.mjs": script(false), "cap.mjs": script(true) });
        const twin = result.twin();
        const rows = official(code, order);
        expect({
          sees: twin.record.sees,
          bodies: twin.record.bodies,
          ...("same" in rows ? { same: twin.record.same } : {}),
        }).toEqual(rows);
        const cap = result.cap();
        expect(cap.record).toEqual(twin.record);
        expect(cap.exitCode).toBe(0);
      });
    }
  }
});

// A require of a made key whose load answers null runs a replaced Module._extensions handler as Bun's own require
// does, and the record that the handler fills is the key's: a later import of the key asks no table (loader.d.ts,
// registerLoad) and gets what Bun's own import of the file gives after such a require. The load throws when it is
// asked again, so an import that asks it fails.
describe("require then import of a made key through a replaced Module._extensions handler that does not delegate", () => {
  const fixtures = [
    ["data.json", "a JSON file", `{"x":1}`, `{"x":2}`, { imported: { x: 2 }, error: null }],
    [
      "subject.cjs",
      "a CommonJS file",
      `module.exports = { v: 1 };\n`,
      `module.exports = { v: 2 };\n`,
      { imported: null, error: { name: "Error", message: "Failed to evaluate module" } },
    ],
  ] as const;
  for (const [file, name, before, after, native] of fixtures) {
    test(`${name}, whose bytes change between them: the import's value or error, its identity with the handler's exports and one load call match Bun`, async () => {
      const script = (cap: boolean) => `
        import Module, { createRequire } from "node:module";
        import { writeFileSync } from "node:fs";
        import { callsOf, makeTable, report } from "./observe.mjs";
        ${cap ? `import { runText } from "bun:loader";` : ""}
        const require = createRequire(import.meta.url);
        const file = import.meta.dir + "/${file}";
        const id = file + ${JSON.stringify(cap ? "?" + Q : "")};
        const handled = [];
        const handlerExports = { fromHandler: true };
        Module._extensions[${JSON.stringify(file.slice(file.lastIndexOf(".")))}] = function(module, filename) {
          handled.push(filename);
          module.exports = handlerExports;
        };
        ${
          cap
            ? `let loads = 0;
        registerLoad(makeTable({ load: () => { if (++loads > 1) throw new Error("load asked again"); return null; } }));
        runText(id, 1);`
            : ""
        }
        const required = require(id);
        writeFileSync(file, ${JSON.stringify(after)});
        let imported = null, error = null;
        try { imported = (await import(id)).default; }
        catch (caught) { error = { name: caught.name, message: caught.message }; }
        report({
          record: { required: required === handlerExports, imported, handlerExports: imported === handlerExports, error, handled },
          ${cap ? 'compiled: callsOf("compiled"), loads: callsOf("load"),' : ""}
        });
      `;
      const result = await pair({
        [file]: before,
        "twin.mjs": script(false),
        "cap.mjs": capPrelude + script(true),
      });
      const twin = result.twin();
      expect(twin.record).toEqual({
        record: { required: true, ...native, handlerExports: false, handled: [`<dir>/${file}`] },
      });
      const cap = result.cap();
      expect(cap.record.record).toEqual(twin.record.record);
      const key = `<dir>/${file}?${Q}`;
      expect({ compiled: cap.record.compiled, loads: cap.record.loads }).toEqual({
        compiled: [],
        loads: [{ key, user: null, text: 1 }],
      });
      expect(cap.exitCode).toBe(0);
    });
  }
});

// PlainTable.record names the key K for a require of the plain path, which makes K a key of the load (loader.d.ts,
// PlainTable.record). With the load's null answer, the record that the require makes is Bun's own read of the file, or
// what a replaced Module._extensions handler that does not delegate puts in it, as Bun's own require does; so an import
// of K that no hook decides asks no table and gets what Bun's own import of the file gives after such a require. The
// load throws when it is asked again, so an import that asks it fails.
describe("require then import of a made key that PlainTable.record names for the required plain path", () => {
  const fixtures = [
    ["data.json", "a JSON object file", false, `{"x":1}`, `{"x":2}`, { imported: { x: 2 }, error: null }],
    [
      "data.json",
      "a JSON object file, rewritten as invalid JSON",
      false,
      `{"x":1}`,
      `{"x":`,
      { imported: null, error: { name: "SyntaxError", message: "JSON Parse error: Unexpected EOF" } },
    ],
    [
      "data.json",
      "a JSON file through a replaced Module._extensions handler that does not delegate",
      true,
      `{"x":1}`,
      `{"x":2}`,
      { imported: { x: 2 }, error: null },
    ],
    [
      "subject.js",
      "a JavaScript file through a replaced Module._extensions handler that does not delegate",
      true,
      `module.exports = { v: 1 };\n`,
      `module.exports = { v: 2 };\n`,
      { imported: null, error: { name: "Error", message: "Failed to evaluate module" } },
    ],
  ] as const;
  for (const [file, name, handler, before, after, native] of fixtures) {
    test(`${name}, whose bytes change between them: the import's value or error, its identity with the require's value and one load call match Bun`, async () => {
      const script = (cap: boolean) => `
        import Module, { createRequire } from "node:module";
        import { writeFileSync } from "node:fs";
        import { calls, callsOf, makeTable, report } from "./observe.mjs";
        ${cap ? `import { setPlainTable } from "bun:loader";` : ""}
        const require = createRequire(import.meta.url);
        const file = import.meta.dir + "/${file}";
        const key = file + ${JSON.stringify(cap ? "?" + Q : "")};
        const handled = [];
        ${
          handler
            ? `Module._extensions[${JSON.stringify(file.slice(file.lastIndexOf(".")))}] = function(module, filename) {
          handled.push(filename);
          module.exports = { fromHandler: true };
        };`
            : ""
        }
        ${
          cap
            ? `let loads = 0;
        registerLoad(makeTable({ load: () => { if (++loads > 1) throw new Error("load asked again"); return null; } }));
        setPlainTable({
          paths: new Set([file]),
          load: () => null,
          resolve: () => null,
          record(path, mode, type) {
            calls.push({ table: "plain", fn: "record", path, mode, type });
            return { key };
          },
        });`
            : ""
        }
        const required = require(file);
        writeFileSync(file, ${JSON.stringify(after)});
        let imported = null, error = null;
        try { imported = (await import(key)).default; }
        catch (caught) { error = { name: caught.name, message: caught.message }; }
        report({
          record: { required, imported, same: required === imported, error, handled },
          ${cap ? 'records: callsOf("record"), compiled: callsOf("compiled"), loads: callsOf("load"),' : ""}
        });
      `;
      const result = await pair({
        [file]: before,
        "twin.mjs": script(false),
        "cap.mjs": capPrelude + script(true),
      });
      const twin = result.twin();
      expect(twin.record).toEqual({
        record: {
          required: handler ? { fromHandler: true } : { x: 1 },
          ...native,
          same: false,
          handled: handler ? [`<dir>/${file}`] : [],
        },
      });
      const cap = result.cap();
      expect(cap.record.record).toEqual(twin.record.record);
      expect({ records: cap.record.records, compiled: cap.record.compiled, loads: cap.record.loads }).toEqual({
        records: [{ path: `<dir>/${file}`, mode: "require", type: null }],
        compiled: [],
        loads: [{ key: `<dir>/${file}?${Q}`, user: null, text: 1 }],
      });
      expect(cap.exitCode).toBe(0);
    });
  }
});

// A key that a load made stays the load's once the load is dropped (loader.d.ts, registerLoad), so a require of it is
// Bun's own require with no live load, and an import of it that no hook decides reads the file for itself.
describe("require then import of a made key after its load is dropped", () => {
  for (const [file, name, before, after] of [
    ["data.json", "a JSON object file", `{"x":1}`, `{"x":2}`],
    ["data.toml", "a TOML file", `x = 1\n`, `x = 2\n`],
  ] as const) {
    test(`${name}, whose bytes change between them: the import's value and its identity with the require's value match Bun`, async () => {
      const script = (cap: boolean) => `
        import { createRequire } from "node:module";
        import { writeFileSync } from "node:fs";
        import { callsOf, makeTable, report } from "./observe.mjs";
        ${cap ? `import { runText } from "bun:loader";` : ""}
        const require = createRequire(import.meta.url);
        const file = import.meta.dir + "/${file}";
        const id = file + ${JSON.stringify(cap ? "?" + Q : "")};
        ${cap ? "const drop = registerLoad(makeTable());\nrunText(id, 1);\ndrop();" : ""}
        const required = require(id);
        writeFileSync(file, ${JSON.stringify(after)});
        const imported = (await import(id)).default;
        report({
          record: { required, imported, same: required === imported },
          ${cap ? 'compiled: callsOf("compiled"), loads: callsOf("load"),' : ""}
        });
      `;
      const result = await pair({
        [file]: before,
        "twin.mjs": script(false),
        "cap.mjs": capPrelude + script(true),
      });
      const twin = result.twin();
      expect(twin.record).toEqual({ record: { required: { x: 1 }, imported: { x: 2 }, same: false } });
      const cap = result.cap();
      expect(cap.record.record).toEqual(twin.record.record);
      expect({ compiled: cap.record.compiled, loads: cap.record.loads }).toEqual({ compiled: [], loads: [] });
      expect(cap.exitCode).toBe(0);
    });
  }
});

// A CommonJS body that a require of a key whose load answers null runs, and that requires the key again and imports it
// synchronously (through a require of an ES module) while it runs, meets the key's record still running: the require
// gets its exports so far and the import binds that same record, as Bun's own require and import of the file do, and
// the body runs once. A key that a load made asks no table for the import (loader.d.ts, registerLoad); a key that no
// load made asks its load again, which answers null again, and the import's text, which goes to the record that the
// require cache already holds, is not reported (loader.d.ts, compiled).
describe("require cycle of a key whose load answers null", () => {
  for (const made of [true, false]) {
    for (const [file, loader] of [
      ["subject.cjs", "js"],
      ["subject.js", "jsx"],
    ] as const) {
      test(`${file}, ${made ? "a key that runText made" : "a key that no load made"}: the body's require and import of its own key get its running record, as in Bun`, async () => {
        const body = `globalThis.__cycleBodies++;
exports.early = true;
const self = require(globalThis.__cycleSelf);
const importer = require("./importer.mjs");
exports.seen = { self: self === exports, early: self.early, imported: importer.selfDefault === exports, keys: importer.selfKeys };
exports.late = true;
`;
        const importer = (cap: boolean) => `import * as self from "./${file}${cap ? "?" + Q : ""}";
export const selfDefault = self.default;
export const selfKeys = Object.keys(self).sort();
`;
        const script = (cap: boolean) => `
          import { createRequire } from "node:module";
          import { callsOf, makeTable, report } from "./observe.mjs";
          ${cap && made ? `import { runText } from "bun:loader";` : ""}
          const require = createRequire(import.meta.url);
          const id = import.meta.dir + "/${file}" + ${JSON.stringify(cap ? "?" + Q : "")};
          globalThis.__cycleBodies = 0;
          globalThis.__cycleSelf = id;
          ${cap ? `registerLoad(makeTable());${made ? "\nrunText(id, 1);" : ""}` : ""}
          const required = require(id);
          report({
            record: { required, bodies: globalThis.__cycleBodies },
            ${cap ? 'compiled: callsOf("compiled").map(({ text, reach }) => ({ text, reach })), loads: callsOf("load"),' : ""}
          });
        `;
        const result = await pair(
          {
            [file]: body,
            "importer.mjs": importer(false),
            "twin.mjs": script(false),
            "cap.mjs": capPrelude + script(true),
          },
          undefined,
          undefined,
          {},
          { "importer.mjs": importer(true) },
        );
        const twin = result.twin();
        expect(twin.record).toMatchObject({
          record: {
            required: { early: true, late: true, seen: { self: true, early: true, imported: true } },
            bodies: 1,
          },
        });
        const cap = result.cap();
        expect(cap.record.record).toEqual(twin.record.record);
        const key = `<dir>/${file}?${Q}`;
        expect({ compiled: cap.record.compiled, loads: cap.record.loads }).toEqual({
          compiled: [{ text: 1, reach: ["require", loader] }],
          loads: made
            ? [{ key, user: null, text: 1 }]
            : [
                { key, user: null, text: 1 },
                { key, user: null, text: 2 },
              ],
        });
        expect(cap.exitCode).toBe(0);
      });
    }
  }
});

// A require of a key whose load answers null runs a replaced Module._extensions handler as Bun's own require does, and
// a handler that does not delegate fills the record without running the file's body. An import of the key, which no
// load made, asks the load again (loader.d.ts, load), and with a null answer and no hook gets what Bun's own import of
// the file gives after such a require: that record, whose body Bun does not run, so the import fails as Bun's does. The
// import's text goes to that record, so it is not reported (loader.d.ts, compiled).
describe("require then import of a key that no load made through a replaced Module._extensions handler that does not delegate", () => {
  for (const file of ["subject.cjs", "subject.js"] as const) {
    test(`${file}: the import's error, the body that never runs and the table calls match Bun`, async () => {
      const script = (cap: boolean) => `
        import Module, { createRequire } from "node:module";
        import { callsOf, makeTable, report } from "./observe.mjs";
        const require = createRequire(import.meta.url);
        const id = import.meta.dir + "/${file}" + ${JSON.stringify(cap ? "?" + Q : "")};
        globalThis.__handlerBodies = 0;
        const handled = [];
        const handlerExports = { fromHandler: true };
        Module._extensions[${JSON.stringify(file.slice(file.lastIndexOf(".")))}] = function(module, filename) {
          handled.push(filename);
          module.exports = handlerExports;
        };
        ${cap ? "registerLoad(makeTable());" : ""}
        const required = require(id);
        let imported = null, error = null;
        try { imported = (await import(id)).default; }
        catch (caught) { error = { name: caught.name, message: caught.message }; }
        report({
          record: { required: required === handlerExports, imported, error, handled, bodies: globalThis.__handlerBodies },
          ${cap ? 'compiled: callsOf("compiled").map(({ text, reach }) => ({ text, reach })), loads: callsOf("load"),' : ""}
        });
      `;
      const result = await pair({
        [file]: `globalThis.__handlerBodies++;\nmodule.exports = { v: 1 };\n`,
        "twin.mjs": script(false),
        "cap.mjs": capPrelude + script(true),
      });
      const twin = result.twin();
      expect(twin.record).toEqual({
        record: {
          required: true,
          imported: null,
          error: { name: "Error", message: "Failed to evaluate module" },
          handled: [`<dir>/${file}`],
          bodies: 0,
        },
      });
      const cap = result.cap();
      const key = `<dir>/${file}?${Q}`;
      expect({ record: cap.record.record, compiled: cap.record.compiled, loads: cap.record.loads }).toEqual({
        record: twin.record.record,
        compiled: [],
        loads: [
          { key, user: null, text: 1 },
          { key, user: null, text: 2 },
        ],
      });
      expect(cap.exitCode).toBe(0);
    });
  }
});

// While a require of a key whose load answers null runs a replaced Module._extensions handler, the record that the
// require placed has no text yet, and only that require gives it one. An import of the key from the handler, through a
// require of an ES module, gets what Bun's own import of the file gives while Bun's own require of it waits: the record
// as it is, whose body Bun does not run, so the import fails with Bun's error, and Bun drops the record from its
// require cache. The load is asked again only for a key that no load made, as Bun's own import reads the file again,
// and that import's text is not reported; a key that runText made asks no table. A handler that delegates to the saved
// builtin afterwards runs the body then.
describe("import of a key while its require runs a replaced Module._extensions handler", () => {
  for (const made of [false, true]) {
    for (const delegates of [false, true]) {
      test(`${made ? "a key that runText made" : "a key that no load made"}, a handler that ${delegates ? "delegates to the saved builtin after the import" : "does not delegate"}: the import's error, the body counter, the require cache and the table calls match Bun`, async () => {
        const importer = (cap: boolean) =>
          `import * as self from "./subject.cjs${cap ? "?" + Q : ""}";\nexport const keys = Object.keys(self).sort();\n`;
        const script = (cap: boolean) => `
          import Module, { createRequire } from "node:module";
          import { callsOf, makeTable, report } from "./observe.mjs";
          ${cap && made ? `import { runText } from "bun:loader";` : ""}
          const require = createRequire(import.meta.url);
          const id = import.meta.dir + "/subject.cjs" + ${JSON.stringify(cap ? "?" + Q : "")};
          globalThis.__windowBodies = 0;
          const own = Module._extensions[".js"];
          const handled = [];
          const handlerExports = { fromHandler: true };
          let during = null;
          Module._extensions[".cjs"] = function(module, filename) {
            handled.push(filename);
            try { during = { keys: require("./importer.mjs").keys }; }
            catch (caught) { during = { name: caught.name, message: caught.message }; }
            ${delegates ? "own(module, filename);" : "module.exports = handlerExports;"}
          };
          ${cap ? `registerLoad(makeTable());${made ? "\nrunText(id, 1);" : ""}` : ""}
          const required = require(id);
          report({
            record: { required: ${delegates ? "required" : "required === handlerExports"}, during, handled, bodies: globalThis.__windowBodies, cached: id in require.cache },
            ${cap ? 'compiled: callsOf("compiled").map(({ text, reach }) => ({ text, reach })), loads: callsOf("load"),' : ""}
          });
        `;
        const result = await pair(
          {
            "subject.cjs": `globalThis.__windowBodies++;\nmodule.exports = { v: 1 };\n`,
            "importer.mjs": importer(false),
            "twin.mjs": script(false),
            "cap.mjs": capPrelude + script(true),
          },
          undefined,
          undefined,
          {},
          { "importer.mjs": importer(true) },
        );
        const twin = result.twin();
        expect(twin.record).toEqual({
          record: {
            required: delegates ? { v: 1 } : true,
            during: { name: "Error", message: "Failed to evaluate module" },
            handled: ["<dir>/subject.cjs"],
            bodies: delegates ? 1 : 0,
            cached: false,
          },
        });
        const cap = result.cap();
        const key = `<dir>/subject.cjs?${Q}`;
        expect({ record: cap.record.record, compiled: cap.record.compiled, loads: cap.record.loads }).toEqual({
          record: twin.record.record,
          compiled: delegates ? [{ text: made ? 2 : 3, reach: ["require", "js"] }] : [],
          loads: made
            ? [{ key, user: null, text: 1 }]
            : [
                { key, user: null, text: 1 },
                { key, user: null, text: 2 },
              ],
        });
        expect(cap.exitCode).toBe(0);
      });
    }
  }
});

// A user hook decides an import of a key that a load made, whose record a require placed and has not filled yet
// ("waiting") or a replaced Module._extensions handler that does not delegate filled without a body ("finished"). The
// hook's answer gets Bun's handling, so its errors fail the import as Bun's do; otherwise the record answers in place of
// the answer's value (loader.d.ts, registerLoad), and with no body to run it fails the import, where Bun's own import
// gets the hook's module: that one field is the named difference. The record stays in Bun's require cache, so a later
// require gets the handler's exports from it, as Bun's does. The load is asked only by the require, and no text is
// reported. A pending answer settles after the import began either with the record in place or before the require
// placed it; in the waiting state the handler settles it and drains the microtask queue (bun:jsc), so the import ends
// while the require still runs.
describe("import of a made key whose record has no body, decided by a user hook", () => {
  const answers = {
    "a throw": { body: 'throw new Error("hook threw");', native: null },
    "an answer Bun refuses": { body: "return 42;", native: null },
    "code that does not compile": { body: 'return { contents: "export default (", loader: "js" };', native: null },
    "code that compiles": { body: `return { contents: 'export default "hook";', loader: "js" };`, native: "hook" },
    "an object module": { body: 'return { exports: { default: "hook" }, loader: "object" };', native: "hook" },
  } as const;
  const pendingAnswers = {
    "a rejection": { settle: 'answer.reject(new Error("hook rejected"))', native: null },
    "code that does not compile": {
      settle: 'answer.resolve({ contents: "export default (", loader: "js" })',
      native: null,
    },
    "code that compiles": {
      settle: `answer.resolve({ contents: 'export default "hook";', loader: "js" })`,
      native: "hook",
    },
  } as const;
  const modes = {
    "a settled answer": { pending: false, importFirst: false },
    "a pending answer, the record first": { pending: true, importFirst: false },
    "a pending answer, the import first": { pending: true, importFirst: true },
  } as const;
  const failed = { error: { name: "Error", message: "Failed to evaluate module" } };
  for (const state of ["waiting", "finished"] as const) {
    for (const [modeName, mode] of Object.entries(modes)) {
      const kinds = mode.pending ? pendingAnswers : answers;
      for (const [kind, answer] of Object.entries(kinds)) {
        test(`${state}, ${modeName}: ${kind}`, async () => {
          const hookBody =
            "settle" in answer
              ? `const answer = Promise.withResolvers(); settle = () => ${answer.settle}; return answer.promise;`
              : answer.body;
          const waiting = state === "waiting";
          const before = mode.importFirst
            ? "hook(); const importing = outcome(import(id)).then(result => (imported = result)); await called; Bun.plugin.clearAll();"
            : "";
          const during = !waiting
            ? ""
            : mode.importFirst
              ? "settle(); drainMicrotasks(); settledInHandler = imported !== null;"
              : mode.pending
                ? "hook(); outcome(import(id)).then(result => (imported = result)); drainMicrotasks(); settle(); drainMicrotasks(); settledInHandler = imported !== null;"
                : 'hook(); try { imported = { value: require("./importer.mjs").value }; } catch (caught) { imported = failure(caught); }';
          const after = mode.importFirst
            ? waiting
              ? "await importing;"
              : "settle(); await importing;"
            : waiting
              ? ""
              : mode.pending
                ? "hook(); const importing = outcome(import(id)); await called; settle(); imported = await importing;"
                : "hook(); imported = await outcome(import(id));";
          const script = (cap: boolean) => `
            import Module, { createRequire } from "node:module";
            import { drainMicrotasks } from "bun:jsc";
            import { callsOf, makeTable, report } from "./observe.mjs";
            ${cap ? `import { runText } from "bun:loader";` : ""}
            const require = createRequire(import.meta.url);
            const id = import.meta.dir + "/subject.cjs" + ${JSON.stringify(cap ? "?" + Q : "")};
            globalThis.__decidedBodies = 0;
            const handled = [];
            const handlerExports = { fromHandler: true };
            let hookCalls = 0, settle, imported = null, settledInHandler = null;
            const { promise: called, resolve: hookCalled } = Promise.withResolvers();
            const failure = caught => ({ error: { name: caught.name, message: caught.message } });
            const outcome = promise => promise.then(ns => ({ value: ns.default }), failure);
            const hook = () => Bun.plugin({
              name: "deciding hook",
              setup(build) {
                build.onLoad({ filter: /subject\\.cjs$/ }, () => {
                  hookCalls++;
                  hookCalled();
                  ${hookBody}
                });
              },
            });
            Module._extensions[".cjs"] = function(module, filename) {
              handled.push(filename);
              ${during}
              module.exports = handlerExports;
            };
            ${cap ? "registerLoad(makeTable());\nrunText(id, 1);" : ""}
            ${before}
            const required = require(id);
            ${after}
            let again;
            try { again = require(id) === handlerExports; }
            catch (caught) { again = failure(caught); }
            report({
              record: {
                required: required === handlerExports,
                imported,
                settledInHandler,
                again,
                handled,
                bodies: globalThis.__decidedBodies,
                cached: require.cache[id]?.exports === handlerExports,
                hookCalls,
              },
              ${cap ? 'compiled: callsOf("compiled"), loads: callsOf("load"),' : ""}
            });
          `;
          const result = await pair(
            {
              "subject.cjs": `globalThis.__decidedBodies++;\nmodule.exports = { v: 1 };\n`,
              "importer.mjs": `import value from "./subject.cjs";\nexport { value };\n`,
              "twin.mjs": script(false),
              "cap.mjs": capPrelude + script(true),
            },
            undefined,
            undefined,
            {},
            { "importer.mjs": `import value from "./subject.cjs?${Q}";\nexport { value };\n` },
          );
          const twin = result.twin();
          const settledInHandler = waiting && mode.pending ? true : null;
          const handledOnce = {
            required: true,
            again: true,
            handled: ["<dir>/subject.cjs"],
            bodies: 0,
            cached: true,
            hookCalls: 1,
            settledInHandler,
          };
          expect(twin.record).toEqual({
            record: {
              ...handledOnce,
              imported: answer.native ? { value: answer.native } : { error: expect.any(Object) },
            },
          });
          const cap = result.cap();
          const twinImported = (twin.record.record as Rec).imported;
          expect({ record: cap.record.record, compiled: cap.record.compiled, loads: cap.record.loads }).toEqual({
            record: { ...handledOnce, imported: answer.native ? failed : twinImported },
            compiled: [],
            loads: [{ key: `<dir>/subject.cjs?${Q}`, user: null, text: 1 }],
          });
          expect(cap.exitCode).toBe(0);
        });
      }
    }
  }
});

// A require of a key that a load made, while an import of the key is still fetching it and no hook decides the
// require, binds the import's entry; the module loader then fetches the key again for that require, and that fetch is
// the require's own (loader.d.ts, registerLoad): it fills the require's record, also where the load is dropped and
// Bun's own fetch reads the file. So the body runs once, and the require returns its exports and adds its record to the
// requiring module's children, as Bun's own require does. The import waits on a hook that answers once the require is
// done; the hook is removed before the require. For a CommonJS file the import then gets the require's record in place
// of the hook's module, the difference that record reuse names, where Bun's import gets the hook's module because Bun's
// own require never touched the module loader; for an ES file the require's fetch gave the import its module, as in
// Bun. The table is asked once, for the require, and once for an ES key's own import of another key.
describe("require of a made key while an import of it is fetching", () => {
  for (const [file, name, dropped] of [
    ["subject.cjs", "a CommonJS file", false],
    ["subject.cjs", "a CommonJS file whose load is dropped before the require", true],
    ["subject.mjs", "an ES file that imports another key", false],
  ] as const) {
    test(`${name}: the body runs once, and the require's value, the requiring module's children and the import's binding match Bun`, async () => {
      const cjs = file === "subject.cjs";
      const script = (cap: boolean) => `
        import { createRequire } from "node:module";
        import { callsOf, makeTable, report } from "./observe.mjs";
        ${cap ? `import { runText } from "bun:loader";` : ""}
        const require = createRequire(import.meta.url);
        const requirer = require("./requirer.cjs");
        const id = import.meta.dir + "/${file}" + ${JSON.stringify(cap ? "?" + Q : "")};
        globalThis.__subjectBodies = 0;
        globalThis.__depBodies = 0;
        let settle;
        const { promise: called, resolve: hookCalled } = Promise.withResolvers();
        const failure = caught => ({ error: { name: caught.name, message: caught.message } });
        Bun.plugin({
          name: "pending hook",
          setup(build) {
            build.onLoad({ filter: /subject\\.[cm]js$/ }, () => {
              hookCalled();
              const answer = Promise.withResolvers();
              settle = () => answer.resolve({ contents: 'export default "hook";', loader: "js" });
              return answer.promise;
            });
          },
        });
        ${
          cap
            ? `const drop = registerLoad(makeTable({ resolve: specifier => (specifier === "./dep.cjs" ? { key: import.meta.dir + "/dep.cjs?${Q}" } : null) }));
        runText(id, 1);`
            : ""
        }
        const importing = import("./parent.mjs").then(ns => ({ value: ns.value }), failure);
        await called;
        Bun.plugin.clearAll();
        ${cap && dropped ? "drop();" : ""}
        let required;
        try { required = requirer.load(id); }
        catch (caught) { required = failure(caught); }
        settle();
        const imported = await importing;
        report({
          record: {
            required: ${cjs ? "required" : "required.default ?? required"},
            imported: imported.value ?? imported,
            same: imported.value === ${cjs ? "required" : "required.default"},
            bodies: globalThis.__subjectBodies,
            dependencyBodies: globalThis.__depBodies,
            children: requirer.children(),
          },
          ${cap ? 'compiled: callsOf("compiled").map(({ key, text, reach }) => ({ key, text, reach })), loads: callsOf("load"),' : ""}
        });
      `;
      const subject = cjs
        ? `globalThis.__subjectBodies++;\nmodule.exports = { v: 1 };\n`
        : `import dep from "./dep.cjs";\nglobalThis.__subjectBodies++;\nexport default { dep };\n`;
      const result = await pair(
        {
          [file]: subject,
          "dep.cjs": `globalThis.__depBodies++;\nmodule.exports = { d: 1 };\n`,
          "parent.mjs": `import value from "./${file}";\nexport { value };\n`,
          "requirer.cjs": `module.exports = { load: id => require(id), children: () => module.children.map(child => child.id) };\n`,
          "twin.mjs": script(false),
          "cap.mjs": capPrelude + script(true),
        },
        undefined,
        undefined,
        {},
        { "parent.mjs": `import value from "./${file}?${Q}";\nexport { value };\n` },
      );
      const twin = result.twin();
      const value = cjs ? { v: 1 } : { dep: { d: 1 } };
      expect(twin.record).toEqual({
        record: cjs
          ? {
              required: value,
              imported: "hook",
              same: false,
              bodies: 1,
              dependencyBodies: 0,
              children: [`<dir>/${file}`],
            }
          : { required: value, imported: value, same: true, bodies: 1, dependencyBodies: 1, children: [] },
      });
      const cap = result.cap();
      const key = `<dir>/${file}?${Q}`;
      const depKey = `<dir>/dep.cjs?${Q}`;
      expect({ record: cap.record.record, compiled: cap.record.compiled, loads: cap.record.loads }).toEqual({
        record: cjs
          ? { ...(twin.record.record as Rec), imported: value, same: true, children: [key] }
          : twin.record.record,
        compiled: dropped
          ? []
          : cjs
            ? [{ key, text: 1, reach: ["import", "js"] }]
            : [
                { key, text: 1, reach: ["import", "js"] },
                { key: depKey, text: 1, reach: ["import", "js"] },
              ],
        loads: dropped
          ? []
          : cjs
            ? [{ key, user: null, text: 1 }]
            : [
                { key, user: null, text: 1 },
                { key: depKey, user: null, text: 1 },
              ],
      });
      expect(cap.exitCode).toBe(0);
    });
  }

  // The hook keeps the import waiting, answers the require's own check with code, and answers the require's own fetch
  // with a promise. Bun's own require of an ES file fetches the file again in the same way and fails on the promise,
  // and the import, whose fetch is not the require's, goes on to the hook's first answer; the import here does too.
  test("an ES file whose hook answers the require's own fetch with a promise: the require fails with Bun's error, and the import gets the hook's module, as in Bun", async () => {
    const script = (cap: boolean) => `
      import { createRequire } from "node:module";
      import { callsOf, makeTable, report } from "./observe.mjs";
      ${cap ? `import { runText } from "bun:loader";` : ""}
      const require = createRequire(import.meta.url);
      const id = import.meta.dir + "/subject.mjs" + ${JSON.stringify(cap ? "?" + Q : "")};
      globalThis.__subjectBodies = 0;
      let hookCalls = 0;
      const settles = [];
      const { promise: called, resolve: hookCalled } = Promise.withResolvers();
      const failure = caught => ({ error: { name: caught.name, message: caught.message } });
      Bun.plugin({
        name: "pending hook",
        setup(build) {
          build.onLoad({ filter: /subject\\.mjs$/ }, () => {
            hookCalled();
            if (++hookCalls === 2) return { contents: 'export default "hook";', loader: "js" };
            const answer = Promise.withResolvers();
            settles.push(() => answer.resolve({ contents: 'export default "hook";', loader: "js" }));
            return answer.promise;
          });
        },
      });
      ${cap ? "registerLoad(makeTable());\nrunText(id, 1);" : ""}
      const importing = import("./parent.mjs").then(ns => ({ value: ns.value }), failure);
      await called;
      let required;
      try { required = require(id); }
      catch (caught) { required = failure(caught); }
      settles[0]();
      const imported = await importing;
      report({
        record: { required, imported, bodies: globalThis.__subjectBodies, hookCalls },
        ${cap ? 'compiled: callsOf("compiled").map(({ key, text, reach }) => ({ key, text, reach })), loads: callsOf("load"),' : ""}
      });
    `;
    const result = await pair(
      {
        "subject.mjs": `globalThis.__subjectBodies++;\nexport default { v: 1 };\n`,
        "parent.mjs": `import value from "./subject.mjs";\nexport { value };\n`,
        "twin.mjs": script(false),
        "cap.mjs": capPrelude + script(true),
      },
      undefined,
      undefined,
      {},
      { "parent.mjs": `import value from "./subject.mjs?${Q}";\nexport { value };\n` },
    );
    const twin = result.twin();
    expect(twin.record).toEqual({
      record: {
        required: {
          error: {
            name: "TypeError",
            message: `require() async module "<dir>/subject.mjs" is unsupported. use "await import()" instead.`,
          },
        },
        imported: { value: "hook" },
        bodies: 0,
        hookCalls: 3,
      },
    });
    const cap = result.cap();
    const key = `<dir>/subject.mjs?${Q}`;
    expect({ record: cap.record.record, compiled: cap.record.compiled, loads: cap.record.loads }).toEqual({
      // The require requested the key, so its refusal names the key, as Bun's own require of an id names that id.
      record: {
        ...(twin.record.record as Rec),
        required: { error: { name: "TypeError", message: `require() async module "${key}" is unsupported. use "await import()" instead.` } },
      },
      compiled: [{ key, text: 1, reach: ["import", "js"] }],
      loads: [{ key, user: { contents: 'export default "hook";', loader: "js" }, text: 1 }],
    });
    expect(cap.exitCode).toBe(0);
  });

  // requireUnderKey binds the import's entry through Bun's handler route (requireKeyedRecord), and the module loader's
  // fetch for it is the require's own too. The file's ES text then gives the import its module and is reported once, by
  // that fetch, as Bun's own require of the file fetches it once more. A CommonJS text that load answers that fetch
  // runs in the require's record, and requireUnderKey gives its module.exports, as Bun's own require of a CommonJS file
  // gives the file's; the import then gets that record, the difference that record reuse names.
  for (const [name, answered] of [
    ["requireUnderKey of an ES file", false],
    ["requireUnderKey of an ES file whose load answers a CommonJS text", true],
  ] as const) {
    test(`${name}: the body runs once, and the require's value and the import's binding match Bun`, async () => {
      const commonJS = `globalThis.__subjectBodies++;\nmodule.exports = null;\n`;
      const script = (cap: boolean) => `
        import { createRequire } from "node:module";
        import { callsOf, makeTable, report } from "./observe.mjs";
        ${cap ? `import { requireUnderKey } from "bun:loader";` : ""}
        const require = createRequire(import.meta.url);
        const id = import.meta.dir + "/subject.js" + ${JSON.stringify(cap ? "?" + Q : "")};
        globalThis.__subjectBodies = 0;
        let settle;
        const { promise: called, resolve: hookCalled } = Promise.withResolvers();
        const failure = caught => ({ error: { name: caught.name, message: caught.message } });
        Bun.plugin({
          name: "pending hook",
          setup(build) {
            build.onLoad({ filter: /subject\\.js$/ }, () => {
              hookCalled();
              const answer = Promise.withResolvers();
              settle = () => answer.resolve({ contents: 'export default "hook";', loader: "js" });
              return answer.promise;
            });
          },
        });
        ${cap ? `registerLoad(makeTable(${answered ? `{ load: (key, user) => (user === null ? { contents: ${JSON.stringify(commonJS)}, loader: "js" } : null) }` : ""}));` : ""}
        const importing = import("./parent.mjs").then(ns => ({ value: ns.value }), failure);
        await called;
        Bun.plugin.clearAll();
        let required;
        try { required = ${cap ? 'requireUnderKey(id, { loader: "js" })' : "require(id)"}; }
        catch (caught) { required = failure(caught); }
        settle();
        const imported = await importing;
        report({
          record: {
            required: ${answered ? "required" : "required.default ?? required"},
            imported,
            same: imported.value === ${answered ? "required" : "required.default"},
            bodies: globalThis.__subjectBodies,
          },
          ${cap ? 'compiled: callsOf("compiled").map(({ key, text, reach }) => ({ key, text, reach })), loads: callsOf("load"),' : ""}
        });
      `;
      const result = await pair(
        {
          "subject.js": answered ? commonJS : `globalThis.__subjectBodies++;\nexport default { v: 1 };\n`,
          "parent.mjs": `import value from "./subject.js";\nexport { value };\n`,
          "twin.mjs": script(false),
          "cap.mjs": capPrelude + script(true),
        },
        undefined,
        undefined,
        {},
        {
          "parent.mjs": `import value from "./subject.js?${Q}";\nexport { value };\n`,
          ...(answered ? { "subject.js": `export default "file";\n` } : {}),
        },
      );
      const twin = result.twin();
      expect(twin.record).toEqual({
        record: answered
          ? { required: null, imported: { value: "hook" }, same: false, bodies: 1 }
          : { required: { v: 1 }, imported: { value: { v: 1 } }, same: true, bodies: 1 },
      });
      const cap = result.cap();
      const key = `<dir>/subject.js?${Q}`;
      expect({ record: cap.record.record, compiled: cap.record.compiled, loads: cap.record.loads }).toEqual({
        record: answered
          ? { ...(twin.record.record as Rec), imported: { value: null }, same: true }
          : twin.record.record,
        compiled: answered ? [] : [{ key, text: 1, reach: ["import", "jsx"] }],
        loads: [{ key, user: null, text: 1 }],
      });
      expect(cap.exitCode).toBe(0);
    });
  }

  // A static import's first fetch of the key runs the user's onLoad callback before the module loader marks the key's
  // entry Fetching, and that callback requires the key, then decides with the file's text; the table's load answers
  // null throughout. The cap's parent is under the key, so that the table's resolve makes the subject's key, or imports
  // the key itself, unmade. The require is Bun's own require of a file whose entry is not past Fetching, or
  // requireUnderKey with requireStep's step, whose twin is Bun's own require: each hook call, the require's value, the
  // body count, the import's names and the record the require cache keeps are native Bun's, and the table is asked no
  // more often than Bun's own path reads the file, which it does not, as a hook decides each request. On the
  // requireUnderKey route the second hook call is requireStep's, which asks the hooks before requireUnderKey runs, and
  // requireUnderKey runs no hook and puts the key's module in Bun's require map only when its evaluation starts, so that
  // call sees no module of the key there (loader.d.ts, requireStep and requireUnderKey).
  for (const route of ["require", "requireUnderKey"] as const) {
    for (const made of [true, false]) {
      test(`a static import whose onLoad callback ${route === "require" ? "requires" : "runs requireUnderKey of"} the key, the key ${made ? "made by the table's resolve" : "unmade"}: ${route === "require" ? "each hook call, the require's value" : "the hook calls are the documented ones, and the require's value"}, the body, the import and the cached record match Bun`, async () => {
        const reach = (cap: boolean) =>
          cap && route === "requireUnderKey" ? "requireUnderKey(id, requireStep(file))" : "require(id)";
        const script = (cap: boolean) => `
          import { createRequire } from "node:module";
          import { readFileSync } from "node:fs";
          import { callsOf, makeTable, report } from "./observe.mjs";
          ${cap ? `import { requireStep, requireUnderKey } from "bun:loader";` : ""}
          const require = createRequire(import.meta.url);
          const file = import.meta.dir + "/subject.cjs";
          const id = file + ${JSON.stringify(cap ? "?" + Q : "")};
          globalThis.__subjectBodies = 0;
          const failure = caught => ({ error: { name: caught.name, message: caught.message } });
          const calls = [];
          let required = null;
          Bun.plugin({
            name: "requires the key",
            setup(build) {
              build.onLoad({ filter: /subject\\.cjs$/ }, () => {
                calls.push("hook cached=" + !!require.cache[id]);
                if (required === null) {
                  required = "requiring";
                  try {
                    const value = ${reach(cap)};
                    required = { type: typeof value, keys: Object.keys(value ?? {}) };
                    calls.push("required");
                  } catch (caught) {
                    required = failure(caught);
                  }
                }
                return { contents: readFileSync(file, "utf8"), loader: "js" };
              });
            },
          });
          ${cap ? `registerLoad(makeTable(${made ? `{ resolve: specifier => (specifier === "./subject.cjs" ? { key: id } : null) }` : ""}));` : ""}
          const imported = await import("./parent.mjs${cap && made ? "?" + Q : ""}").then(ns => ({ names: Object.keys(ns.ns) }), failure);
          const record = require.cache[id];
          report({
            record: {
              calls,
              required,
              imported,
              bodies: globalThis.__subjectBodies,
              cached: record ? { loaded: record.loaded, exports: Object.keys(record.exports ?? {}) } : null,
            },
            ${cap ? 'loads: callsOf("load").filter(call => call.key === id),' : ""}
          });
        `;
        const result = await pair(
          {
            "subject.cjs": `globalThis.__subjectBodies++;\nmodule.exports = { v: 1 };\n`,
            "parent.mjs": `import * as ns from "./subject.cjs";\nexport { ns };\n`,
            "twin.mjs": script(false),
            "cap.mjs": capPrelude + script(true),
          },
          undefined,
          undefined,
          {},
          made ? {} : { "parent.mjs": `import * as ns from "./subject.cjs?${Q}";\nexport { ns };\n` },
        );
        const twin = result.twin();
        expect(twin.exitCode).toBe(0);
        const native = twin.record.record as Rec;
        expect(native).toEqual({
          calls: ["hook cached=false", "hook cached=true", "required"],
          required: { type: "object", keys: [] },
          imported: { names: [] },
          bodies: 0,
          cached: { loaded: false, exports: [] },
        });
        const cap = result.cap();
        const got = unkeyed(cap.record.record) as Rec;
        expect(got.calls).toEqual(
          route === "require" ? native.calls : ["hook cached=false", "hook cached=false", "required"],
        );
        expect(got.required).toEqual(native.required);
        expect(got.bodies).toEqual(native.bodies);
        expect(got.imported).toEqual(native.imported);
        expect(got.cached).toEqual(native.cached);
        expect(cap.record.loads).toEqual([]);
        expect(cap.exitCode).toBe(0);
      });
    }
  }
});

// A throw of table.compiled for an import's CommonJS text fails the request, and the text goes nowhere: the record that
// the text made leaves Bun's require cache, a value that the callback put there in its place stays, and the record of a
// require whose own fetch the import entry's fetch is has no text again, so a later require of the key does not run it.
// Bun has no such callback, so there is no twin.
describe("a compiled callback that throws for an import's CommonJS text", () => {
  const prelude = `
    import Module, { createRequire } from "node:module";
    import { writeFileSync } from "node:fs";
    import { registerLoad } from "bun:loader";
    import { callsOf, makeTable, report } from "./observe.mjs";
    const require = createRequire(import.meta.url);
    const failure = caught => ({ error: { name: caught.name, message: caught.message } });
    globalThis.__subjectBodies = 0;
  `;
  const body = `globalThis.__subjectBodies++;\nmodule.exports = { v: 1 };\n`;
  for (const replaced of [false, true]) {
    test(`an import of a key with no record${replaced ? ", whose require cache entry the callback replaces: the value that the callback put there stays" : ": the import fails with the callback's error, and no record stays in the require cache"}`, async () => {
      using dir = tempDir("keyed-load", {
        "observe.mjs": observe,
        "subject.cjs": body,
        "cap.mjs": `${prelude}
          const id = import.meta.dir + "/subject.cjs?${Q}";
          const sentinel = { sentinel: true };
          registerLoad(makeTable({
            compiled: (key, text, source, by) => {
              ${replaced ? "require.cache[key] = sentinel;" : ""}
              if (by === "import") throw new Error("compiled threw");
            },
          }));
          const imported = await import(id).then(ns => ({ value: ns.default }), failure);
          report({
            record: {
              imported,
              cached: ${replaced ? "require.cache[id] === sentinel" : "id in require.cache"},
              bodies: globalThis.__subjectBodies,
            },
            compiled: callsOf("compiled").map(({ text, reach }) => ({ text, reach })),
            loads: callsOf("load"),
          });
        `,
      });
      const cap = await run(String(dir), ["cap.mjs"]);
      expect(cap.record).toEqual({
        record: { imported: { error: { name: "Error", message: "compiled threw" } }, cached: replaced, bodies: 0 },
        compiled: [{ text: 1, reach: ["import", "js"] }],
        loads: [{ key: `<dir>/subject.cjs?${Q}`, user: null, text: 1 }],
      });
      expect(cap.exitCode).toBe(0);
    });
  }

  // A replaced Module._extensions handler that does not delegate leaves the key's record with no body. While an import
  // of the key waits on a hook, a saved builtin handler called with that record binds the import's entry, and the
  // module loader's fetch for it is the record's own: load rewrites the file as a CommonJS body, so that fetch's text
  // goes to the record, and the callback throws for it. The saved builtin handler throws that error, and the record
  // keeps the handler's exports.
  test("a saved builtin handler's require of the key while an import of it is fetching: the require fails with the callback's error, and a later require does not run the text", async () => {
    using dir = tempDir("keyed-load", {
      "observe.mjs": observe,
      "subject.js": `export default "file";\n`,
      "parent.mjs": `import value from "./subject.js?${Q}";\nexport { value };\n`,
      "cap.mjs": `${prelude}
        const file = import.meta.dir + "/subject.js";
        const id = file + "?${Q}";
        const own = Module._extensions[".js"];
        const handlerExports = { fromHandler: true };
        Module._extensions[".js"] = function (module, filename) {
          module.exports = handlerExports;
        };
        let loads = 0;
        registerLoad(makeTable({
          load: () => {
            if (++loads === 2) writeFileSync(file, ${JSON.stringify(body)});
            return null;
          },
          compiled: (key, text, source, by) => {
            if (by === "import") throw new Error("compiled threw");
          },
        }));
        require(id);
        const record = require.cache[id];
        const { promise: called, resolve: hookCalled } = Promise.withResolvers();
        Bun.plugin({
          name: "pending hook",
          setup(build) {
            build.onLoad({ filter: /subject\\.js$/ }, () => {
              hookCalled();
              return Promise.withResolvers().promise;
            });
          },
        });
        import("./parent.mjs");
        await called;
        Bun.plugin.clearAll();
        let builtin = null;
        try { own(record, file); }
        catch (caught) { builtin = failure(caught); }
        let again;
        try { again = require(id) === handlerExports; }
        catch (caught) { again = failure(caught); }
        report({
          record: { builtin, again, same: require.cache[id] === record, bodies: globalThis.__subjectBodies },
        });
      `,
    });
    const cap = await run(String(dir), ["cap.mjs"]);
    expect(cap.record).toEqual({
      record: {
        builtin: { error: { name: "Error", message: "compiled threw" } },
        again: true,
        same: true,
        bodies: 0,
      },
    });
    expect(cap.exitCode).toBe(0);
  });
});

// A saved builtin extension handler that a keyed require's handler calls reads the file under the record's load, and
// reports and numbers its text only once an entry takes it (loader.d.ts, compiled): not a text that does not compile,
// not one for a record whose body already ran, and not an ES text whose key's entry already holds a record. Each case
// does the same with the plain path, and its outcome matches Bun's.
describe("require-route saved builtin texts that no entry takes", () => {
  test("a handler that calls the saved builtin twice: the body runs once, and only the first call's text is reported", async () => {
    const script = (cap: boolean) => `
      import Module, { createRequire } from "node:module";
      import { callsOf, makeTable, report } from "./observe.mjs";
      const require = createRequire(import.meta.url);
      const id = import.meta.dir + "/subject.js" + ${JSON.stringify(cap ? "?" + Q : "")};
      globalThis.__builtinBodies = 0;
      const own = Module._extensions[".js"];
      const handled = [];
      Module._extensions[".js"] = function(module, filename) {
        handled.push(filename);
        own(module, filename);
        own(module, filename);
      };
      ${cap ? "registerLoad(makeTable());" : ""}
      const required = require(id);
      report({
        record: { required, bodies: globalThis.__builtinBodies, handled },
        ${cap ? 'compiled: callsOf("compiled").map(({ text, reach }) => ({ text, reach })), loads: callsOf("load"),' : ""}
      });
    `;
    const result = await pair({
      "subject.js": `globalThis.__builtinBodies++;\nmodule.exports = { v: 1 };\n`,
      "twin.mjs": script(false),
      "cap.mjs": capPrelude + script(true),
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ record: { required: { v: 1 }, bodies: 1, handled: ["<dir>/subject.js"] } });
    const cap = result.cap();
    expect({ record: cap.record.record, compiled: cap.record.compiled, loads: cap.record.loads }).toEqual({
      record: twin.record.record,
      compiled: [{ text: 2, reach: ["require", "js"] }],
      loads: [{ key: `<dir>/subject.js?${Q}`, user: null, text: 1 }],
    });
    expect(cap.exitCode).toBe(0);
  });

  test("a text that does not compile: the require's error matches Bun's, and the text is not reported", async () => {
    const script = (cap: boolean) => `
      import Module, { createRequire } from "node:module";
      import { callsOf, makeTable, report } from "./observe.mjs";
      const require = createRequire(import.meta.url);
      const id = import.meta.dir + "/subject.js" + ${JSON.stringify(cap ? "?" + Q : "")};
      const own = Module._extensions[".js"];
      Module._extensions[".js"] = function(module, filename) {
        own(module, filename);
      };
      ${cap ? "registerLoad(makeTable());" : ""}
      let error = null;
      try { require(id); }
      catch (caught) { error = { name: caught.name, message: caught.message }; }
      report({
        record: { error, cached: id in require.cache },
        ${cap ? 'compiled: callsOf("compiled"), loads: callsOf("load"),' : ""}
      });
    `;
    const result = await pair({
      "subject.js": `module.exports = (;\n`,
      "twin.mjs": script(false),
      "cap.mjs": capPrelude + script(true),
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ record: { error: expect.any(Object), cached: false } });
    const cap = result.cap();
    expect({ record: cap.record.record, compiled: cap.record.compiled, loads: cap.record.loads }).toEqual({
      record: twin.record.record,
      compiled: [],
      loads: [{ key: `<dir>/subject.js?${Q}`, user: null, text: 1 }],
    });
    expect(cap.exitCode).toBe(0);
  });

  test("an ES text whose key's entry already holds a record: the require gets that record, and the text is not reported", async () => {
    const script = (cap: boolean) => `
      import Module, { createRequire } from "node:module";
      import { callsOf, makeTable, report } from "./observe.mjs";
      const require = createRequire(import.meta.url);
      const query = ${JSON.stringify(cap ? "?" + Q : "")};
      const main = import.meta.dir + "/main.js", other = import.meta.dir + "/other.js";
      globalThis.__otherBodies = 0;
      ${cap ? "registerLoad(makeTable({ keyOf: path => (path === other ? other + query : null) }));" : ""}
      const imported = await import(other + query);
      const own = Module._extensions[".js"];
      const handled = [];
      Module._extensions[".js"] = function(module, filename) {
        handled.push(filename);
        return own(module, other);
      };
      const required = require(main + query);
      report({
        record: { value: required.default, same: required === imported, bodies: globalThis.__otherBodies, handled },
        ${cap ? 'compiled: callsOf("compiled").map(({ key, text, reach }) => ({ key, text, reach })), loads: callsOf("load"),' : ""}
      });
    `;
    const result = await pair({
      "main.js": `module.exports = "main";\n`,
      "other.js": `globalThis.__otherBodies++;\nexport default "other";\n`,
      "twin.mjs": script(false),
      "cap.mjs": capPrelude + script(true),
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ record: { value: "other", same: true, bodies: 1, handled: ["<dir>/main.js"] } });
    const cap = result.cap();
    expect({ record: cap.record.record, compiled: cap.record.compiled, loads: cap.record.loads }).toEqual({
      record: twin.record.record,
      compiled: [{ key: `<dir>/other.js?${Q}`, text: 1, reach: ["import", "jsx"] }],
      loads: [
        { key: `<dir>/other.js?${Q}`, user: null, text: 1 },
        { key: `<dir>/main.js?${Q}`, user: null, text: 1 },
      ],
    });
    expect(cap.exitCode).toBe(0);
  });
});

// requireUnderKey of a key with Bun's own loader reads the file under the key and reports its text only once the key's
// ES entry takes it (loader.d.ts, compiled, requireUnderKey): not a text that does not compile, whose error matches
// Bun's own require of the file, and not a file's own CommonJS body, which requireUnderKey refuses before it runs.
describe("requireUnderKey texts that no entry takes", () => {
  for (const [file, name, contents] of [
    ["subject.js", "a text that does not compile", `export default (;\n`],
    ["subject.cjs", "a CommonJS body", `globalThis.__underKeyBodies++;\nmodule.exports = { v: 1 };\n`],
  ] as const) {
    test(`${name}: the error, the body counter and the table calls`, async () => {
      const script = (cap: boolean) => `
        import { createRequire } from "node:module";
        import { callsOf, makeTable, report } from "./observe.mjs";
        ${cap ? `import { requireUnderKey } from "bun:loader";` : ""}
        const require = createRequire(import.meta.url);
        const file = import.meta.dir + "/${file}";
        globalThis.__underKeyBodies = 0;
        ${cap ? "registerLoad(makeTable());" : ""}
        let error = null;
        try { ${cap ? `requireUnderKey(file + "?${Q}", { loader: "js" });` : "require(file);"} }
        catch (caught) { error = { name: caught.name, message: caught.message }; }
        report({
          record: { error, bodies: globalThis.__underKeyBodies },
          ${cap ? 'compiled: callsOf("compiled"), loads: callsOf("load"),' : ""}
        });
      `;
      const result = await pair({
        [file]: contents,
        "twin.mjs": script(false),
        "cap.mjs": capPrelude + script(true),
      });
      const twin = result.twin();
      const cjs = file === "subject.cjs";
      expect(twin.record).toEqual({
        record: cjs ? { error: null, bodies: 1 } : { error: expect.any(Object), bodies: 0 },
      });
      const cap = result.cap();
      const refused = {
        error: {
          name: "TypeError",
          message: `requireUnderKey does not run <dir>/${file}?${Q}: Bun compiles it as a CommonJS module`,
        },
        bodies: 0,
      };
      expect({ record: cap.record.record, compiled: cap.record.compiled, loads: cap.record.loads }).toEqual({
        record: cjs ? refused : twin.record.record,
        compiled: [],
        loads: [],
      });
      expect(cap.exitCode).toBe(0);
    });
  }
});

// A table's compiled callback that requires the key while an import's CommonJS text is reported meets the record that
// the text made, and runs the body there, as Bun's own require meets the record that an import made: the body runs
// once, the require and the import get that record, and the require asks the table nothing (loader.d.ts, compiled).
test("a compiled callback that requires the key of an import's CommonJS text gets the record that the text made", async () => {
  const script = (cap: boolean) => `
    import { createRequire } from "node:module";
    import { callsOf, makeTable, report } from "./observe.mjs";
    const require = createRequire(import.meta.url);
    const id = import.meta.dir + "/subject.cjs" + ${JSON.stringify(cap ? "?" + Q : "")};
    globalThis.__compiledBodies = 0;
    let required = null;
    ${cap ? 'registerLoad(makeTable({ compiled: (key, text, source, by) => { if (by === "import" && required === null) required = require(id); } }));' : ""}
    const imported = (await import(id)).default;
    ${cap ? "" : "required = require(id);"}
    report({
      record: { required, imported, same: required === imported, bodies: globalThis.__compiledBodies },
      ${cap ? 'compiled: callsOf("compiled").map(({ text, reach }) => ({ text, reach })), loads: callsOf("load"),' : ""}
    });
  `;
  const result = await pair({
    "subject.cjs": `globalThis.__compiledBodies++;\nmodule.exports = { v: 1 };\n`,
    "twin.mjs": script(false),
    "cap.mjs": capPrelude + script(true),
  });
  const twin = result.twin();
  expect(twin.record).toEqual({ record: { required: { v: 1 }, imported: { v: 1 }, same: true, bodies: 1 } });
  const cap = result.cap();
  expect({ record: cap.record.record, compiled: cap.record.compiled, loads: cap.record.loads }).toEqual({
    record: twin.record.record,
    compiled: [{ text: 1, reach: ["import", "js"] }],
    loads: [{ key: `<dir>/subject.cjs?${Q}`, user: null, text: 1 }],
  });
  expect(cap.exitCode).toBe(0);
});

describe("require-route native handler delegation", () => {
  for (const handler of ["saved builtin", "_compile"] as const) {
    for (const wrapper of [false, true]) {
      for (const typed of [false, true]) {
        test(`${handler}, ${wrapper ? "custom" : "default"} Module.wrapper, ${typed ? "typed" : "untyped"} require: handler receives the plain filename and delegates on the keyed target`, async () => {
          const source = `globalThis.__delegateBodies++;\nmodule.exports = { token: globalThis.__delegateToken, dependency: require("./dep.cjs"), moduleFilename: module.filename };\n`;
          const script = (cap: boolean) => `
            import Module, { createRequire } from "node:module";
            import { readFileSync } from "node:fs";
            import { callsOf, makeTable, report } from "./observe.mjs";
            const require = createRequire(import.meta.url);
            const file = import.meta.dir + "/subject.js";
            const id = file + ${JSON.stringify(cap ? "?" + Q : "")};
            globalThis.__delegateBodies = 0;
            globalThis.__delegateWrappers = 0;
            globalThis.__delegateToken = { marker: true };
            const own = Module._extensions[".js"];
            const seen = [];
            Module._extensions[".js"] = function(module, filename) {
              seen.push({
                filename,
                cache: require.cache[id] === module,
                id: module.id,
                moduleFilename: module.filename,
                thisIsModule: this === module,
              });
              ${handler === "saved builtin" ? "own(module, filename);" : 'module._compile(readFileSync(filename, "utf8"), filename);'}
            };
            ${wrapper ? `Module.wrapper = ["(function(exports,require,module,__filename,__dirname){globalThis.__delegateWrappers++;\\n", "\\n})"];` : ""}
            ${cap ? "registerLoad(makeTable());" : ""}
            const first = require(id${typed ? ', { type: "js" }' : ""});
            const second = require(id);
            report({
              outcome: {
                token: first.token === globalThis.__delegateToken,
                dependency: first.dependency,
                moduleFilename: first.moduleFilename,
                same: first === second,
                cache: require.cache[id].exports === first,
                bodies: globalThis.__delegateBodies,
                wrappers: globalThis.__delegateWrappers,
                seen,
              },
              ${cap ? 'compiled: callsOf("compiled").map(({ key, source, reach }) => ({ key, source, reach })), requires: callsOf("require"),' : ""}
            });
          `;
          const result = await pair({
            "subject.js": source,
            "dep.cjs": `module.exports = "dependency";\n`,
            "twin.mjs": script(false),
            "cap.mjs": capPrelude + script(true),
          });
          const twin = result.twin();
          expect(twin.record.outcome).toMatchObject({
            token: true,
            dependency: "dependency",
            same: true,
            cache: true,
            bodies: 1,
          });
          const cap = result.cap();
          expect(unkeyed(cap.record.outcome)).toEqual(twin.record.outcome);
          expect(((cap.record.outcome as Rec).seen as Rec[]).map(({ filename }) => filename)).toEqual(
            ((twin.record.outcome as Rec).seen as Rec[]).map(({ filename }) => filename),
          );
          // No load made this hand-written key, so the module keeps it as its filename.
          const handWritten = `<dir>/subject.js?${Q}`;
          const capOutcome = cap.record.outcome as Rec;
          expect({
            body: capOutcome.moduleFilename,
            handler: (capOutcome.seen as Rec[]).map(({ moduleFilename }) => moduleFilename),
          }).toEqual({ body: handWritten, handler: [handWritten] });
          expect(cap.record.compiled).toEqual([
            { key: `<dir>/subject.js?${Q}`, source, reach: handler === "_compile" ? ["compile"] : ["require", "js"] },
          ]);
          expect(cap.record.requires).toEqual([{ key: `<dir>/subject.js?${Q}` }]);
          expect(cap.exitCode).toBe(0);
        });
      }
    }
  }

  for (const link of ["file", "directory"] as const) {
    for (const preserve of [false, true]) {
      for (const anotherFile of [false, true]) {
        test.concurrent(`${link} symlink, ${preserve ? "preserve" : "resolve"} directory links, saved builtin delegates to ${anotherFile ? "another file" : "the handler filename"}: canonical handler filename keeps the keyed record`, async () => {
          const written = link === "file" ? "link/d.json" : "linked-dir/m.js";
          const resolved = link === "directory" ? "linked-dir/m.js" : "real/m.js";
          const script = (cap: boolean) => `
            import Module, { createRequire } from "node:module";
            import { symlinkSync } from "node:fs";
            import { callsOf, makeTable, report } from "./observe.mjs";
            ${cap ? `import { registerLoad, runText } from "bun:loader";` : ""}
            const dir = import.meta.dir;
            ${
              link === "file"
                ? 'symlinkSync(dir + "/real/m.js", dir + "/link/d.json");'
                : 'symlinkSync(dir + "/real", dir + "/linked-dir", "dir");'
            }
            const require = createRequire(import.meta.url);
            const path = dir + "/${written}";
            const resolved = require.resolve(path);
            const id = ${cap ? `path + "?${Q}"` : "resolved"};
            globalThis.handlerBodies = 0;
            globalThis.handlerToken = {};
            const own = Module._extensions[".js"];
            const handled = [];
            Module._extensions[".json"] = () => { throw new Error("the link extension selected the handler"); };
            Module._extensions[".js"] = function(module, filename) {
              handled.push({ filename, id: module.id, cached: require.cache[id] === module });
              own(module, ${anotherFile ? 'dir + "/other.js"' : "filename"});
            };
            ${cap ? "registerLoad(makeTable()); runText(id, 1);" : ""}
            const priorResolve = Module._resolveFilename;
            Module._resolveFilename = function(specifier, ...args) {
              return specifier === path ? id : priorResolve.call(this, specifier, ...args);
            };
            const first = require(path);
            const second = require(path);
            report({
              record: {
                resolved, handled, from: first.from, bodyId: first.id, bodyFilename: first.filename,
                token: first.token === globalThis.handlerToken,
                same: first === second, cached: require.cache[id]?.exports === first,
                bodies: globalThis.handlerBodies,
              },
              keyOf: callsOf("keyOf"),
            });
          `;
          const flags = preserve ? ["--preserve-symlinks"] : [];
          const result = await pair(
            {
              "package.json": '{"type":"commonjs"}',
              "link/.keep": "",
              "real/m.js": 'globalThis.handlerBodies++;\nmodule.exports = { from: "subject", id: module.id, filename: module.filename, token: globalThis.handlerToken };\n',
              "other.js": 'globalThis.handlerBodies++;\nmodule.exports = { from: "other", id: module.id, filename: module.filename, token: globalThis.handlerToken };\n',
              "twin.mjs": script(false),
              "cap.mjs": script(true),
            },
            [...flags, "twin.mjs"],
            [...flags, "cap.mjs"],
          );
          const twin = result.twin();
          const filename = `<dir>/${resolved}`;
          expect(twin.record).toEqual({
            record: {
              resolved: filename,
              handled: [{ filename, id: filename, cached: true }],
              from: anotherFile ? "other" : "subject",
              bodyId: filename,
              bodyFilename: filename,
              token: true,
              same: true,
              cached: true,
              bodies: 1,
            },
            keyOf: [],
          });
          const cap = result.cap();
          const key = `<dir>/${written}?${Q}`;
          expect(cap.record).toEqual({
            record: {
              ...(twin.record.record as Rec),
              handled: [{ filename, id: key, cached: true }],
              bodyId: key,
              // runText recorded the key, so module.filename is the key's path without its query, as __filename is
              // there; for the file link that path is the link, not the real path that the twin gives.
              bodyFilename: `<dir>/${written}`,
            },
            keyOf: anotherFile ? [{ path: "<dir>/other.js" }] : [],
          });
          expect({ stderr: twin.stderr, exitCode: twin.exitCode }).toEqual({ stderr: "", exitCode: 0 });
          expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
        });
      }
    }
  }

  /**
   * Same-record re-entry through BunLoaderUserLoadHooks.cpp's requireKeyedRecord reaches ZigGlobalObject.cpp's
   * functionEsmLoadSync with JSCommonJSModule::bindsUnread false, so BunLoaderKeyedLoad.cpp's loadPlainPath selects
   * the import reader, not a second handler. Two-record interleaving checks each handler's resolved-file borrow.
   */
  test.concurrent("custom handlers of two keyed records interleave: each saved builtin call borrows its own resolved file", async () => {
    const script = (cap: boolean) => `
      import Module, { createRequire } from "node:module";
      import { symlinkSync } from "node:fs";
      import { callsOf, makeTable, report } from "./observe.mjs";
      ${cap ? `import { registerLoad, runText } from "bun:loader";` : ""}
      const dir = import.meta.dir;
      symlinkSync(dir + "/real/x.js", dir + "/link/x.js");
      symlinkSync(dir + "/real/y.js", dir + "/link/y.js");
      const require = createRequire(import.meta.url);
      const key = name => dir + "/link/" + name + ".js" + ${JSON.stringify(cap ? "?" + Q : "")};
      globalThis.bodies = [];
      const own = Module._extensions[".js"];
      const events = [];
      let inner;
      Module._extensions[".js"] = function(module, filename) {
        const name = filename.endsWith("/x.js") ? "x" : "y";
        events.push({ enter: name, filename, id: module.id });
        if (name === "x") inner = require(dir + "/link/y.js");
        own(module, filename);
        events.push({ exit: name, cached: require.cache[module.id] === module });
      };
      const x = require.resolve(dir + "/link/x.js");
      const y = require.resolve(dir + "/link/y.js");
      ${cap ? 'registerLoad(makeTable()); runText(key("x"), 1); runText(key("y"), 1);' : ""}
      const priorResolve = Module._resolveFilename;
      Module._resolveFilename = function(specifier, ...args) {
        if (specifier === dir + "/link/x.js") return ${cap ? 'key("x")' : "x"};
        if (specifier === dir + "/link/y.js") return ${cap ? 'key("y")' : "y"};
        return priorResolve.call(this, specifier, ...args);
      };
      const outer = require(dir + "/link/x.js");
      report({ record: { events, outer, inner, bodies: globalThis.bodies }, keyOf: callsOf("keyOf") });
    `;
    const body = (name: string) =>
      `globalThis.bodies.push(${JSON.stringify(name)});\nmodule.exports = { from: ${JSON.stringify(name)}, id: module.id };\n`;
    const result = await pair({
      "package.json": '{"type":"commonjs"}',
      "link/.keep": "",
      "real/x.js": body("x"),
      "real/y.js": body("y"),
      "twin.mjs": script(false),
      "cap.mjs": script(true),
    });
    const record = (ids: { x: string; y: string }) => ({
      record: {
        events: [
          { enter: "x", filename: "<dir>/real/x.js", id: ids.x },
          { enter: "y", filename: "<dir>/real/y.js", id: ids.y },
          { exit: "y", cached: true },
          { exit: "x", cached: true },
        ],
        outer: { from: "x", id: ids.x },
        inner: { from: "y", id: ids.y },
        bodies: ["y", "x"],
      },
      keyOf: [],
    });
    const twin = result.twin();
    expect(twin.record).toEqual(record({ x: "<dir>/real/x.js", y: "<dir>/real/y.js" }));
    const cap = result.cap();
    expect(cap.record).toEqual(record({ x: `<dir>/link/x.js?${Q}`, y: `<dir>/link/y.js?${Q}` }));
    expect({ stderr: twin.stderr, exitCode: twin.exitCode }).toEqual({ stderr: "", exitCode: 0 });
    expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
  });

  for (const throwFirst of [false, true]) {
    test.concurrent(`saved builtin called after ${throwFirst ? "a throwing" : "a returned"} symlink handler: the stashed record takes the independent filename path`, async () => {
      const script = (cap: boolean) => `
        import Module, { createRequire } from "node:module";
        import { symlinkSync } from "node:fs";
        import { callsOf, makeTable, report } from "./observe.mjs";
        ${cap ? `import { registerLoad, runText } from "bun:loader";` : ""}
        const dir = import.meta.dir;
        symlinkSync(dir + "/real/m.js", dir + "/link/m.js");
        const require = createRequire(import.meta.url);
        const R = dir + "/real/m.js";
        const K = ${cap ? `dir + "/link/m.js?${Q}"` : "R"};
        ${cap ? "registerLoad(makeTable()); runText(K, 1);" : ""}
        const priorResolve = Module._resolveFilename;
        Module._resolveFilename = function(specifier, ...args) {
          return specifier === dir + "/link/m.js" ? K : priorResolve.call(this, specifier, ...args);
        };
        const own = Module._extensions[".js"];
        const original = new Error("handler failed");
        let record, calls = 0;
        Module._extensions[".js"] = function(module, filename) {
          record = module;
          calls++;
          if (${throwFirst}) throw original;
          module.exports = { from: "handler" };
        };
        let first;
        try { first = { value: require(dir + "/link/m.js") }; }
        catch (error) { first = { error: error.message, original: error === original }; }
        const before = callsOf("keyOf");
        own(record, R);
        const after = callsOf("keyOf");
        report({
          record: {
            first, calls, id: record.id, value: record.exports,
            cached: require.cache[K] === record,
          },
          before, after,
        });
      `;
      const result = await pair({
        "package.json": '{"type":"commonjs"}',
        "link/.keep": "",
        "real/m.js": 'module.exports = { from: "file" };\n',
        "twin.mjs": script(false),
        "cap.mjs": script(true),
      });
      const twin = result.twin();
      expect(twin.record).toEqual({
        record: {
          first: throwFirst
            ? { error: "handler failed", original: true }
            : { value: { from: "handler" } },
          calls: 1,
          id: "<dir>/real/m.js",
          value: { from: "file" },
          cached: !throwFirst,
        },
        before: [],
        after: [],
      });
      const cap = result.cap();
      expect(cap.record).toEqual({
        record: { ...(twin.record.record as Rec), id: `<dir>/link/m.js?${Q}` },
        before: [],
        after: [{ path: "<dir>/real/m.js" }],
      });
      expect({ stderr: twin.stderr, exitCode: twin.exitCode }).toEqual({ stderr: "", exitCode: 0 });
      expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
    });
  }
});

// Under `bun test`, Bun's own require serves a hook's answer from the copy of fetchCommonJSModule's virtual-module block
// that only `bun test` runs, which the hook-answer matrix's children, run as `bun <role>.mjs`, never reach.
test.concurrent(
  "under bun test, a require that a hook decides after the import's table is dropped leaves the import in flight its own module, as natively",
  async () => {
    const child = String.raw`
import { test } from "bun:test";
import { createRequire } from "node:module";
test("order", async () => {
  const cap = process.env.ORDER_ROLE === "cap";
  const L = cap ? await import("bun:loader") : null;
  const plain = import.meta.dir + "/v.mjs";
  const K = cap ? plain + "?omp-context=1" : plain;
  const require = createRequire(import.meta.url);
  globalThis.log = [];
  const decided = new Set();
  let hookCalls = 0;
  let release;
  const entered = Promise.withResolvers();
  const drop = cap
    ? L.registerLoad({
        queries: ["omp-context=1"],
        boundModule: {},
        resolve: () => null,
        load: () => null,
        require: key => createRequire(key.split("?")[0]),
        compiled() {},
        builtin: () => false,
        keyOf: () => null,
      })
    : () => {};
  Bun.plugin({
    name: "order",
    setup(build) {
      build.onLoad({ filter: /\/v\.mjs(\?.*)?$/ }, () => {
        const n = ++hookCalls;
        if (n > 1) {
          const value = { from: "answer " + n };
          decided.add(value);
          return { exports: { __esModule: true, default: value }, loader: "object" };
        }
        const answer = Promise.withResolvers();
        release = () =>
          answer.resolve({ contents: 'globalThis.log.push("answer:1");\nexport default { from: "answer 1" };\n', loader: "js" });
        entered.resolve();
        return answer.promise;
      });
    },
  });
  const imported = import(K);
  await entered.promise;
  drop();
  const required = require(K);
  if (cap) L.runText(K, 1);
  release();
  const ns = await imported;
  console.log(JSON.stringify({
    required: required.from,
    requiredIsDecided: decided.has(required),
    imported: ns.default?.from ?? null,
    importedIsRequired: ns.default === required,
    evaluations: globalThis.log,
    hookCalls,
  }));
});
`;
    using dir = tempDir("keyed-load-bun-test-dropped", {
      "v.mjs": 'export default { from: "the file" };\n',
      "order.test.mjs": child,
    });
    const run = async (exe: string, role: string) => {
      await using proc = Bun.spawn({
        cmd: [exe, "test", "./order.test.mjs"],
        cwd: String(dir),
        env: { ...bunEnv, ORDER_ROLE: role },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      const line = stdout.split("\n").find(text => text.startsWith("{"));
      if (!line || exitCode !== 0)
        throw new Error(`${role} exited with ${exitCode}, record ${line ? "" : "not "}printed:\n${stderr}`);
      return JSON.parse(line);
    };
    const [twin, cap] = await Promise.all([run(await officialTwinExe(), "twin"), run(bunExe(), "cap")]);
    expect(twin).toEqual({
      required: "answer 2",
      requiredIsDecided: true,
      imported: "answer 1",
      importedIsRequired: false,
      evaluations: ["answer:1"],
      hookCalls: 2,
    });
    expect(cap).toEqual(twin);
  },
);

// Three orders of a require whose hook decides while no load made the key, each beside an import of the key, run on
// the build and on official Bun 1.4.5. The hook decides with an object whose __esModule default is labelled, and
// answers an import with code that logs its evaluation, held until the order releases it in (a) and (b).
describe("a record that a hook decided while no load had made the key, and imports of the key around it", () => {
  const child = String.raw`
import { createRequire } from "node:module";
const [role, order] = process.argv.slice(2);
const cap = role === "cap";
const L = cap ? await import("bun:loader") : null;
const dir = import.meta.dir;
const K = cap ? dir + "/v.mjs?omp-context=1" : dir + "/v.mjs";
const require = createRequire(import.meta.url);
globalThis.log = [];
const hookCalls = [];
const tableCalls = [];
const labels = new Map();
const drop = cap
  ? L.registerLoad({
      queries: ["omp-context=1"],
      boundModule: {},
      resolve: () => null,
      load(key, user, text) {
        tableCalls.push({ fn: "load", key: key.replace(dir, "<dir>"), text });
        return null;
      },
      require: key => createRequire(key.split("?")[0]),
      compiled(key, text) {
        tableCalls.push({ fn: "compiled", key: key.replace(dir, "<dir>"), text });
      },
      builtin: () => false,
      keyOf: () => null,
    })
  : () => {};
const held = new Map();
const entered = new Map();
const enteredCall = n => (entered.get(n) ?? entered.set(n, Promise.withResolvers()).get(n)).promise;
const decides = order === "a" ? new Set([2]) : new Set([1]);
Bun.plugin({
  name: "orders",
  setup(build) {
    build.onLoad({ filter: /\/v\.mjs(\?.*)?$/ }, args => {
      const n = hookCalls.push(args.path.replace(dir, "<dir>"));
      (entered.get(n) ?? entered.set(n, Promise.withResolvers()).get(n)).resolve();
      if (decides.has(n)) {
        const value = { from: "answer " + n };
        labels.set(value, "answer[" + n + "].default");
        return { exports: { __esModule: true, default: value }, loader: "object" };
      }
      const code = {
        contents: 'globalThis.log.push("answer:' + n + '");\nexport default { from: "answer ' + n + '" };\n',
        loader: "js",
      };
      if (order === "c") return code;
      const answer = Promise.withResolvers();
      held.set(n, () => answer.resolve(code));
      return answer.promise;
    });
  },
});
const named = value => labels.get(value) ?? value;
const out = {};
if (order === "a") {
  const A = import(K);
  await enteredCall(1);
  out.required = named(require(K));
  const B = import(K);
  await enteredCall(3);
  if (cap) L.runText(K, 1);
  held.get(3)();
  const b = await B;
  held.get(1)();
  const a = await A;
  out.importedB = named(b.default);
  out.importedA = named(a.default);
  out.sameNamespace = a === b;
} else if (order === "b") {
  out.required = named(require(K));
  drop();
  const imported = import(K);
  await enteredCall(2);
  if (cap) L.runText(K, 1);
  held.get(2)();
  out.imported = named((await imported).default);
} else {
  out.required = named(require(K));
  if (cap) L.runText(K, 1);
  drop();
  out.imported = named((await import(K)).default);
}
out.evaluations = globalThis.log;
out.hookCalls = hookCalls;
out.tableCalls = tableCalls;
console.log(JSON.stringify(out));
`;
  const runBoth = async (order: "a" | "b" | "c") => {
    using dir = tempDir(`keyed-load-orders-${order}`, {
      "v.mjs": 'export default { from: "the file" };\n',
      "orders.mjs": child,
    });
    const run = async (exe: string, role: string) => {
      await using proc = Bun.spawn({
        cmd: [exe, "orders.mjs", role, order],
        cwd: String(dir),
        env: bunEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      const line = stdout.split("\n").find(text => text.startsWith("{"));
      if (!line || exitCode !== 0)
        throw new Error(`${role} exited with ${exitCode}, record ${line ? "" : "not "}printed:\n${stderr}`);
      return JSON.parse(line);
    };
    const [twin, cap] = await Promise.all([run(await officialTwinExe(), "twin"), run(bunExe(), "cap")]);
    return { twin, cap };
  };
  const loadOfKey = { fn: "load", key: `<dir>/v.mjs?${Q}`, text: 1 };

  test.concurrent(
    "(a) an import that began before the decision shares the module of a later import, whose own hook answers it once runText made the key, as in Bun",
    async () => {
      const { twin, cap } = await runBoth("a");
      expect(twin).toEqual({
        required: "answer[2].default",
        importedB: { from: "answer 3" },
        importedA: { from: "answer 3" },
        sameNamespace: true,
        evaluations: ["answer:3"],
        hookCalls: ["<dir>/v.mjs", "<dir>/v.mjs", "<dir>/v.mjs"],
        tableCalls: [],
      });
      // A hook decided the require's record, so it is not the load's own (loader.d.ts, registerLoad): B, which began
      // after that decision, asks load with its hook's answer once runText made the key, and A binds B's module.
      expect(cap).toEqual({
        ...twin,
        tableCalls: [
          loadOfKey,
          { fn: "load", key: `<dir>/v.mjs?${Q}`, text: 2 },
          { fn: "compiled", key: `<dir>/v.mjs?${Q}`, text: 2 },
        ],
      });
    },
  );

  test.concurrent(
    "(b) an import that began with no live table holding the key's query gets Bun's own outcome, its hook asked about the key itself",
    async () => {
      const { twin, cap } = await runBoth("b");
      expect(twin).toEqual({
        required: "answer[1].default",
        imported: { from: "answer 2" },
        evaluations: ["answer:2"],
        hookCalls: ["<dir>/v.mjs", "<dir>/v.mjs"],
        tableCalls: [],
      });
      expect(cap).toEqual({
        ...twin,
        hookCalls: ["<dir>/v.mjs", `<dir>/v.mjs?${Q}`],
        tableCalls: [loadOfKey],
      });
    },
  );

  test.concurrent(
    "(c) an import that began after a load made the key gets its hook's module, also once every table is dropped, as the hook-decided record is not the load's own",
    async () => {
      const { twin, cap } = await runBoth("c");
      expect(twin).toEqual({
        required: "answer[1].default",
        imported: { from: "answer 2" },
        evaluations: ["answer:2"],
        hookCalls: ["<dir>/v.mjs", "<dir>/v.mjs"],
        tableCalls: [],
      });
      // A hook decided the require's record, so it is not the load's own (loader.d.ts, registerLoad): with no table
      // live, the hook asked about the key itself answers the import.
      expect(cap).toEqual({
        ...twin,
        hookCalls: ["<dir>/v.mjs", `<dir>/v.mjs?${Q}`],
        tableCalls: [loadOfKey],
      });
    },
  );
});

describe.concurrent("keyed exceptional fetch cleanup", () => {
  const invalidLoaderMessage = 'Expected loader to be one of "js", "jsx", "object", "ts", "tsx", "toml", "yaml", "json", "xml", or "md"';
  for (const mode of ["import", "require"] as const) {
    for (const failure of ["call-throw", "invalid-settled"] as const) {
      test(`cached owned CommonJS ${mode}: ${failure} stops or continues the graph natively and revisits the record`, async () => {
        const retainedRejection = failure === "invalid-settled" && mode === "import";
        const source = `globalThis.evaluations = (globalThis.evaluations ?? 0) + 1;\nmodule.exports = { answer: 42 };\n`;
        const script = (cap: boolean) => `
          import { createRequire } from "node:module";
          import { calls, makeTable, report } from "./observe.mjs";
          ${cap ? `import { registerLoad, runText } from "bun:loader";` : ""}
          const require = createRequire(import.meta.url);
          const path = import.meta.dir + "/subject.cjs";
          const id = path + ${JSON.stringify(cap ? "?" + Q : "")};
          ${cap ? "registerLoad(makeTable()); runText(id, 1);" : ""}
          const cached = require(id);
          const record = require.cache[id];
          const setupCalls = calls.length;
          const original = new Error("cached hook");
          const hooks = [];
          let phase = 1, attempt = 0;
          Bun.plugin({
            name: "cached record failure",
            setup(build) {
              build.onLoad({ filter: /subject\\.cjs(?:\\?.*)?$/ }, () => {
                hooks.push({ phase, attempt: ++attempt });
                if (phase === 1 && attempt === 1) {
                  ${failure === "call-throw" ? "throw original;" : `return { contents: "ignored", loader: "not-a-loader" };`}
                }
                return attempt === 1
                  ? { exports: { default: cached }, loader: "object" }
                  : { exports: { default: ${JSON.stringify(source)} }, loader: "object" };
              });
            },
          });
          async function request(name) {
            try {
              const ns = ${mode === "import" ? "await import(import.meta.dir + name)" : "require(import.meta.dir + name)"};
              return { value: { sameCached: ns.value === cached, text: ns.text } };
            } catch (error) {
              return { error: { name: error.name, message: error.message }, original: error === original };
            }
          }
          const first = await request("/e1.mjs");
          phase = 2;
          attempt = 0;
          const second = await request("/e2.mjs");
          ${
            failure === "invalid-settled" && mode === "import"
              ? "const recovered = (await import(id)).default === cached;"
              : ""
          }
          report({
            record: {
              first, second, hooks, evaluations: globalThis.evaluations,
              ${failure === "invalid-settled" && mode === "import" ? "recovered," : ""}
              cacheUnchanged: require.cache[id] === record && record.exports === cached,
            },
            subjectCalls: calls.slice(setupCalls).filter(call => call.key === id),
          });
        `;
        const importer = (cap: boolean) =>
          `import value from "./subject.cjs${cap ? "?" + Q : ""}";\n` +
          `import text from "./subject.cjs${cap ? "?" + Q : ""}" with { type: "text" };\nexport { value, text };\n`;
        const result = await pair(
          {
            "subject.cjs": source,
            "e1.mjs": importer(false),
            "e2.mjs": importer(false),
            "twin.mjs": script(false),
            "cap.mjs": script(true),
          },
          undefined,
          undefined,
          {},
          { "e1.mjs": importer(true), "e2.mjs": importer(true) },
        );
        const twin = result.twin();
        expect(twin.record).toEqual({
          record: {
            first: {
              error: {
                name: "Error",
                message: failure === "call-throw" ? "cached hook" : invalidLoaderMessage,
              },
              original: failure === "call-throw",
            },
            second: retainedRejection
              ? {
                  error: {
                    name: "Error",
                    message: invalidLoaderMessage,
                  },
                  original: false,
                }
              : { value: { sameCached: true, text: source } },
            ...(retainedRejection ? { recovered: true } : {}),
            hooks: [
              { phase: 1, attempt: 1 },
              ...(retainedRejection ? [{ phase: 1, attempt: 2 }] : []),
              { phase: 2, attempt: 1 },
              ...(retainedRejection ? [] : [{ phase: 2, attempt: 2 }]),
            ],
            evaluations: 1,
            cacheUnchanged: true,
          },
          subjectCalls: [],
        });
        const cap = result.cap();
        expect(cap.record).toEqual(twin.record);
        expect({ stderr: twin.stderr, exitCode: twin.exitCode }).toEqual({ stderr: "", exitCode: 0 });
        expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
      });
    }
  }

  test("typed owned key without a live table: a synchronous admitted read failure revisits the recreated file", async () => {
    const text = '{"answer":42}\n';
    const script = (cap: boolean) => `
      import { createRequire } from "node:module";
      import { existsSync, unlinkSync, writeFileSync } from "node:fs";
      import { calls, makeTable, report } from "./observe.mjs";
      ${cap ? `import { registerLoad, runText } from "bun:loader";` : ""}
      const require = createRequire(import.meta.url);
      const path = import.meta.dir + "/subject.json";
      const id = path + ${JSON.stringify(cap ? "?" + Q : "")};
      ${cap ? "const drop = registerLoad(makeTable()); runText(id, 1); drop();" : ""}
      const present = existsSync(path);
      const resolved = Bun.resolveSync("./subject.json" + ${JSON.stringify(cap ? "?" + Q : "")}, import.meta.dir);
      const resolves = [];
      Bun.plugin({
        name: "admitted typed read",
        setup(build) {
          build.onResolve({ filter: /subject\\.json/ }, args => {
            resolves.push({ path: args.path, importer: args.importer });
          });
        },
      });
      unlinkSync(path);
      let first;
      try { first = { value: require("./e1.mjs").value }; }
      catch (error) { first = { error: { name: error.name, message: error.message, code: error.code ?? null } }; }
      writeFileSync(path, ${JSON.stringify(text)});
      const second = require("./e2.mjs").value;
      report({ present, resolved, first, second, resolves, calls });
    `;
    const nativeImporter = 'import value from "./subject.json" with { type: "text" };\nexport { value };\n';
    const keyedImporter = `import value from "./subject.json?${Q}" with { type: "text" };\nexport { value };\n`;
    const result = await pair(
      {
        "subject.json": text,
        "e1.mjs": nativeImporter,
        "e2.mjs": nativeImporter,
        "twin.mjs": script(false),
        "cap.mjs": script(true),
      },
      undefined,
      undefined,
      {},
      { "e1.mjs": keyedImporter, "e2.mjs": keyedImporter },
    );
    const twin = result.twin();
    expect(twin.record).toEqual({
      present: true,
      resolved: "<dir>/subject.json",
      first: {
        error: { name: "BuildMessage", message: 'ENOENT reading "<dir>/subject.json"', code: null },
      },
      second: text,
      resolves: [
        { path: "./subject.json", importer: "<dir>/e1.mjs" },
        { path: "./subject.json", importer: "<dir>/e2.mjs" },
      ],
      calls: [],
    });
    const cap = result.cap();
    expect(unkeyed(cap.record)).toEqual(twin.record);
    expect({ stderr: twin.stderr, exitCode: twin.exitCode }).toEqual({ stderr: "", exitCode: 0 });
    expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
  });

  test("a saved builtin's keyOf callback can throw and retry before any text is installed", async () => {
    const result = await pair({
      "main.js": `module.exports = "main";\n`,
      "other.js": `module.exports = globalThis.value;\n`,
      "twin.mjs": `
        import Module from "node:module";
        import { report } from "./observe.mjs";
        const original = new Error("key callback");
        const value = globalThis.value = { answer: 42 };
        const record = new Module(import.meta.dir + "/main.js");
        const compile = record._compile;
        let attempts = 0;
        record._compile = function(source, filename) {
          if (++attempts === 1) throw original;
          return compile.call(this, source, filename);
        };
        const own = Module._extensions[".js"];
        let first;
        try { own(record, import.meta.dir + "/other.js"); }
        catch (error) { first = { original: error === original, message: error.message }; }
        own(record, import.meta.dir + "/other.js");
        report({ first, same: record.exports === value });
      `,
      "cap.mjs": `
        import Module from "node:module";
        import { makeModuleRecord, registerLoad } from "bun:loader";
        import { callsOf, makeTable, report } from "./observe.mjs";
        const original = new Error("key callback");
        const value = globalThis.value = { answer: 42 };
        const other = import.meta.dir + "/other.js";
        let attempts = 0;
        registerLoad(makeTable({ keyOf(path) {
          if (path !== other) throw new Error("wrong graph path");
          if (++attempts === 1) throw original;
          return other + "?omp-context=1";
        } }));
        const record = makeModuleRecord(import.meta.dir + "/main.js?omp-context=1", null);
        const own = Module._extensions[".js"];
        let first;
        try { own(record, other); } catch (error) { first = { original: error === original, message: error.message }; }
        const before = callsOf("compiled").length;
        own(record, other);
        report({ first, same: record.exports === value, attempts, before,
          keys: callsOf("keyOf").map(call => call.path),
          compiled: callsOf("compiled").map(call => ({ key: call.key, text: call.text })),
          loads: callsOf("load") });
      `,
    });
    expect(result.twin().record).toEqual({ first: { original: true, message: "key callback" }, same: true });
    expect(result.cap().record).toEqual({
      ...result.twin().record,
      attempts: 2,
      before: 0,
      keys: ["<dir>/other.js", "<dir>/other.js"],
      compiled: [{ key: `<dir>/other.js?${Q}`, text: 1 }],
      loads: [],
    });
    expect({ stderr: result.twin().stderr, exitCode: result.twin().exitCode }).toEqual({ stderr: "", exitCode: 0 });
    expect({ stderr: result.cap().stderr, exitCode: result.cap().exitCode }).toEqual({ stderr: "", exitCode: 0 });
  });

  for (const callback of ["boundModule"] as const) {
    for (const mode of ["import", "require"] as const) {
      test(`pre-KeyedFetch ${callback} ${mode}: callback rejection or throw revisits without asking a stale entry`, async () => {
        const script = (cap: boolean) => `
          import { createRequire } from "node:module";
          import { makeTable, report } from "./observe.mjs";
          ${cap ? `import { registerLoad } from "bun:loader";` : ""}
          const require = createRequire(import.meta.url);
          const path = import.meta.dir + "/subject.mjs";
          const id = path + ${JSON.stringify(cap ? "?" + Q : "")};
          const original = new Error("pre-fetch callback");
          const value = { answer: 42 };
          const events = [];
          let phase = 1;
          function callback() {
            events.push("callback:" + phase);
            if (phase === 1) throw original;
            return { default: value };
          }
          ${
            cap
              ? `
          const table = makeTable({
            resolve(specifier) {
              if (specifier === "node:module") return { boundModule: true };
              if (/^\\.\\/later[12]\\.txt$/.test(specifier))
                return { key: import.meta.dir + specifier.slice(1) + "?${Q}" };
              return null;
            },
            keyOf: () => null,
          });
          Object.defineProperty(table, "boundModule", { get: callback });
          registerLoad(table);
          `
              : ""
          }
          Bun.plugin({
            name: "pre-fetch observers",
            setup(build) {
              ${
                !cap
                  ? `build.onLoad({ filter: /subject\\.mjs$/ }, () => ({
                    get contents() {
                      callback();
                      return "export default globalThis.callbackValue;";
                    },
                    loader: "js",
                  }));`
                  : ""
              }
              build.onLoad({ filter: /later[12]\\.txt(?:\\?.*)?$/ }, args => {
                events.push(args.path.replace(import.meta.dir + "/", "").replace("?${Q}", ""));
                return { exports: { default: "later" }, loader: "object" };
              });
            },
          });
          globalThis.callbackValue = value;
          async function request(name) {
            try {
              const ns = ${mode === "import" ? "await import(import.meta.dir + name)" : "require(import.meta.dir + name)"};
              return { value: { same: ns.value === value, later: ns.later } };
            } catch (error) {
              return { error: { name: error.name, message: error.message }, original: error === original };
            }
          }
          const first = await request("/e1.mjs${cap ? "?" + Q : ""}");
          phase = 2;
          const second = await request("/e2.mjs${cap ? "?" + Q : ""}");
          report({ first, second, events });
        `;
        const importer = (cap: boolean, n: number) => {
          const target = JSON.stringify(cap ? "node:module" : "./subject.mjs");
          const later = `import later from "./later${n}.txt" with { type: "text" };\n`;
          return mode === "import" && n === 2
            ? later + `const { default: value } = await import(${target});\nexport { value, later };\n`
            : `import value from ${target};\n` + later + "export { value, later };\n";
        };
        const result = await pair(
          {
            "subject.mjs": "export default globalThis.callbackValue;\n",
            "later1.txt": "later",
            "later2.txt": "later",
            "e1.mjs": importer(false, 1),
            "e2.mjs": importer(false, 2),
            "twin.mjs": script(false),
            "cap.mjs": script(true),
          },
          undefined,
          undefined,
          {},
          { "e1.mjs": importer(true, 1), "e2.mjs": importer(true, 2) },
        );
        const twin = result.twin();
        expect(twin.record).toEqual({
          first: { error: { name: "Error", message: "pre-fetch callback" }, original: true },
          second: { value: { same: true, later: "later" } },
          events: [
            "callback:1",
            ...(mode === "import" ? ["later1.txt"] : []),
            ...(mode === "import" ? ["later2.txt", "callback:2"] : ["callback:2", "later2.txt"]),
          ],
        });
        const cap = result.cap();
        expect(cap.record).toEqual(twin.record);
        expect({ stderr: twin.stderr, exitCode: twin.exitCode }).toEqual({ stderr: "", exitCode: 0 });
        expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
      });
    }
  }

  for (const mode of ["import", "require"] as const) {
    test(`pre-KeyedFetch keyOf ${mode}: pre-registered build.module() provider serves without asking keyOf`, async () => {
      const script = (cap: boolean) => `
        import { createRequire } from "node:module";
        import { makeTable, report } from "./observe.mjs";
        ${cap ? `import { registerLoad } from "bun:loader";` : ""}
        const require = createRequire(import.meta.url);
        const path = import.meta.dir + "/subject.mjs";
        const id = path + ${JSON.stringify(cap ? "?" + Q : "")};
        const events = [];
        ${
          cap
            ? `
        const table = makeTable({
          keyOf(requested) {
            events.push("keyOf:" + requested.replace(import.meta.dir, "<dir>"));
            throw new Error("unexpected pre-KeyedFetch keyOf");
          },
          load(key) {
            events.push("load:" + key.replace(import.meta.dir, "<dir>"));
            return null;
          },
        });
        registerLoad(table);
        `
            : ""
        }
        Bun.plugin({
          name: "pre-registered provider",
          setup(build) {
            build.module(id, () => {
              events.push("provider");
              return { exports: { default: { from: "provider" } }, loader: "object" };
            });
          },
        });
        const reached = ${mode === "import" ? "await import(id)" : "require(id)"};
        report({ from: reached.default.from, events });
      `;
      const result = await pair({
        "subject.mjs": 'export default { from: "file" };\n',
        "twin.mjs": script(false),
        "cap.mjs": script(true),
      });
      expect(result.twin().record).toEqual({ from: "provider", events: ["provider"] });
      expect(result.cap().record).toEqual(result.twin().record);
      expect({ stderr: result.twin().stderr, exitCode: result.twin().exitCode }).toEqual({ stderr: "", exitCode: 0 });
      expect({ stderr: result.cap().stderr, exitCode: result.cap().exitCode }).toEqual({ stderr: "", exitCode: 0 });
    });
  }

  for (const classified of [true, false]) {
    for (const nestedType of ["text", "json"] as const) {
      test(`${classified ? "classified" : "unclassified then registered"} outer text entry: caught same-key dynamic ${nestedType} failure preserves the outer namespace`, async () => {
        const text = '{"answer":42}\n';
        const script = (cap: boolean) => `
          import { makeTable, report } from "./observe.mjs";
          ${cap ? `import { registerLoad } from "bun:loader";` : ""}
          const id = import.meta.dir + "/subject.json" + ${JSON.stringify(cap ? "?" + Q : "")};
          const original = new Error("nested dynamic failure");
          let hooks = 0, nested, inside = false;
          ${cap && classified ? "registerLoad(makeTable());" : ""}
          Bun.plugin({
            name: "nested dynamic root",
            setup(build) {
              build.onLoad({ filter: /subject\\.json(?:\\?.*)?$/ }, () => {
                hooks++;
                if (hooks > 2) return { exports: { default: { answer: 42 } }, loader: "object" };
                if (inside) throw original;
                if (hooks === 1) {
                  ${cap && !classified ? "registerLoad(makeTable());" : ""}
                  inside = true;
                  try {
                    nested = import(id, { with: { type: "${nestedType}" } }).then(
                      ns => ({ value: ns.default }),
                      error => ({ error: { name: error.name, message: error.message }, original: error === original }),
                    );
                  } finally {
                    inside = false;
                  }
                }
                return { exports: { default: ${JSON.stringify(text)} }, loader: "object" };
              });
            },
          });
          const first = (await import("./e1.mjs")).subject;
          const inner = await nested;
          const distinct = ${nestedType === "json" ? '(await import(id, { with: { type: "json" } })).default' : "null"};
          const second = (await import("./e2.mjs")).subject;
          report({ first: first.default, inner, distinct, sameNamespace: first === second, hooks });
        `;
        const importer = (cap: boolean) =>
          `import * as subject from "./subject.json${cap ? "?" + Q : ""}" with { type: "text" };\nexport { subject };\n`;
        const result = await pair(
          {
            "subject.json": text,
            "e1.mjs": importer(false),
            "e2.mjs": importer(false),
            "twin.mjs": script(false),
            "cap.mjs": script(true),
          },
          undefined,
          undefined,
          {},
          { "e1.mjs": importer(true), "e2.mjs": importer(true) },
        );
        const twin = result.twin();
        expect(twin.record).toEqual({
          first: text,
          inner: { error: { name: "Error", message: "nested dynamic failure" }, original: true },
          sameNamespace: true,
          distinct: nestedType === "json" ? { answer: 42 } : null,
          hooks: nestedType === "json" ? 3 : 2,
        });
        const cap = result.cap();
        expect(cap.record).toEqual(twin.record);
        expect({ stderr: twin.stderr, exitCode: twin.exitCode }).toEqual({ stderr: "", exitCode: 0 });
        expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
      });
    }
  }

  for (const replacement of [false, true]) {
    test(`entry ${replacement ? "replacement" : "removal"} inside a throwing hook preserves the later typed fetch`, async () => {
      const text = '{"answer":42}\n';
      const script = (cap: boolean) => `
        import { createRequire } from "node:module";
        import { makeTable, report } from "./observe.mjs";
        ${cap ? `import { registerLoad } from "bun:loader"; registerLoad(makeTable());` : ""}
        const require = createRequire(import.meta.url);
        const id = import.meta.dir + "/subject.json" + ${JSON.stringify(cap ? "?" + Q : "")};
        const original = new Error("removed entry");
        let hooks = 0, replacement, entered = false;
        function install() {
          Bun.plugin({
            name: "entry replacement hook",
            setup(build) {
              build.onLoad({ filter: /subject\\.json(?:\\?.*)?$/ }, () => {
                if (++hooks === 1) {
                  Bun.plugin({ name: "remove old entry", setup(build) {
                    build.module(id, () => ({ exports: {}, loader: "object" }));
                  } });
                  Bun.plugin.clearAll();
                  install();
                  ${
                    replacement
                      ? `replacement = require("./e2.mjs");`
                      : ""
                  }
                  throw original;
                }
                entered = true;
                return { exports: { default: ${JSON.stringify(text)} }, loader: "object" };
              });
            },
          });
        }
        install();
        let first;
        try { first = { value: (await import("./e1.mjs")).subject.default }; }
        catch (error) {
          first = { error: { name: error.name, message: error.message }, original: error === original };
        }
        const enteredBeforeRelease = entered;
        replacement ??= import("./e2.mjs");
        const second = (await replacement).subject;
        const third = (await import("./e3.mjs")).subject;
        report({ first, enteredBeforeRelease, second: second.default, sameNamespace: second === third, hooks });
      `;
      const importer = (cap: boolean) =>
        `import * as subject from "./subject.json${cap ? "?" + Q : ""}" with { type: "text" };\nexport { subject };\n`;
      const result = await pair(
        {
          "subject.json": text,
          "e1.mjs": importer(false),
          "e2.mjs": importer(false),
          "e3.mjs": importer(false),
          "twin.mjs": script(false),
          "cap.mjs": script(true),
        },
        undefined,
        undefined,
        {},
        { "e1.mjs": importer(true), "e2.mjs": importer(true), "e3.mjs": importer(true) },
      );
      const twin = result.twin();
      expect(twin.record).toEqual({
        first: { error: { name: "Error", message: "removed entry" }, original: true },
        enteredBeforeRelease: replacement,
        second: text,
        sameNamespace: true,
        hooks: 2,
      });
      const cap = result.cap();
      expect(cap.record).toEqual(twin.record);
      expect({ stderr: twin.stderr, exitCode: twin.exitCode }).toEqual({ stderr: "", exitCode: 0 });
      expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
    });
  }

  test("native virtual retirement: a throwing provider stops the graph and a dynamic root recovers natively", async () => {
    const script = (cap: boolean) => `
      import { callsOf, makeTable, report } from "./observe.mjs";
      ${cap ? `import { registerLoad } from "bun:loader";` : ""}
      const id = import.meta.dir + "/subject.mjs" + ${JSON.stringify(cap ? "?" + Q : "")};
      const original = new Error("virtual provider");
      const value = { answer: 42 };
      let providers = 0, laterHooks = 0;
      ${cap ? "registerLoad(makeTable({ keyOf: () => null }));" : ""}
      Bun.plugin({
        name: "native virtual retirement",
        setup(build) {
          build.module(id, () => {
            if (++providers === 1) throw original;
            return { exports: { default: value }, loader: "object" };
          });
          build.onLoad({ filter: /later\\.txt$/ }, () => {
            laterHooks++;
            return { exports: { default: "later" }, loader: "object" };
          });
        },
      });
      let first;
      try { first = { value: (await import("./e1.mjs")).value }; }
      catch (error) { first = { error: { name: error.name, message: error.message }, original: error === original }; }
      const recovered = await import(id);
      const again = await import(id);
      report({
        record: { first, providers, laterHooks, sameValue: recovered.default === value, sameNamespace: recovered === again },
        keyOf: callsOf("keyOf"),
        loads: callsOf("load"),
      });
    `;
    const nativeImporter = 'import value from "./subject.mjs";\nimport later from "./later.txt" with { type: "text" };\nexport { value, later };\n';
    const keyedImporter = `import value from "./subject.mjs?${Q}";\nimport later from "./later.txt" with { type: "text" };\nexport { value, later };\n`;
    const result = await pair(
      {
        "subject.mjs": 'export default "disk";\n',
        "later.txt": "later",
        "e1.mjs": nativeImporter,
        "twin.mjs": script(false),
        "cap.mjs": script(true),
      },
      undefined,
      undefined,
      {},
      { "e1.mjs": keyedImporter },
    );
    const twin = result.twin();
    expect(twin.record).toEqual({
      record: {
        first: { error: { name: "Error", message: "virtual provider" }, original: true },
        providers: 2,
        laterHooks: 0,
        sameValue: true,
        sameNamespace: true,
      },
      keyOf: [],
      loads: [],
    });
    const cap = result.cap();
    expect(cap.record).toEqual(twin.record);
    expect({ stderr: twin.stderr, exitCode: twin.exitCode }).toEqual({ stderr: "", exitCode: 0 });
    expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
  });

  test("Worker termination inside a keyed hook runs no later table callbacks and leaves the next realm independent", async () => {
    const worker = (cap: boolean) => `
      import { workerData } from "node:worker_threads";
      import { makeTable } from "./observe.mjs";
      ${cap ? 'import { registerLoad } from "bun:loader";' : ""}
      const { stop, shared } = workerData;
      const cap = ${cap};
      const state = new Int32Array(shared);
      ${cap ? `
        registerLoad(makeTable({
          load() {
            if (Atomics.load(state, 1)) Atomics.add(state, 0, 1);
            return null;
          },
          compiled() {
            if (Atomics.load(state, 1)) Atomics.add(state, 0, 1);
          },
          resolve: specifier => specifier === "./subject.mjs"
            ? { key: import.meta.dir + "/subject.mjs?${Q}" } : null,
        }));
      ` : ""}
      Bun.plugin({
        name: "terminate during fetch",
        setup(build) {
          build.onLoad({ filter: /subject\\.mjs(?:\\?.*)?$/ }, () => {
            Atomics.store(state, 1, stop ? 1 : 0);
            if (stop) {
              postMessage({ entered: true });
              while (Atomics.load(state, 0) === 0) {}
            }
            return { contents: "export default 42;", loader: "js" };
          });
        },
      });
      onmessage = () => { Atomics.add(state, 0, 1); };
      const value = (await import(import.meta.dir + "/e.mjs" + (cap ? "?${Q}" : ""))).value;
      postMessage({ value });
    `;
    const script = (cap: boolean) => `
      import { report } from "./observe.mjs";
      const shared = new SharedArrayBuffer(8);
      async function realm(stop) {
        const worker = new Worker(import.meta.dir + "/${cap ? "cap-worker.mjs" : "twin-worker.mjs"}", {
          workerData: { stop, shared },
        });
        const ready = Promise.withResolvers();
        const closed = Promise.withResolvers();
        const messages = [], errors = [];
        let requested = false, closedBeforeRequest = false;
        worker.addEventListener("message", event => {
          messages.push(event.data);
          ready.resolve();
        });
        worker.addEventListener("error", event => {
          const error = { name: event.error?.name ?? null, message: event.message ?? null };
          errors.push(error);
          ready.reject(new Error(JSON.stringify(error)));
        });
        worker.addEventListener("close", event => {
          closedBeforeRequest = !requested;
          ready.reject(new Error("worker closed before reporting"));
          closed.resolve(event.code ?? null);
        }, { once: true });
        try {
          await ready.promise;
          requested = true;
          worker.terminate();
          const code = await closed.promise;
          return { messages, errors, requested, closedBeforeRequest, code };
        } finally {
          worker.terminate();
        }
      }
      const terminated = await realm(true);
      const afterTermination = Atomics.load(new Int32Array(shared), 0);
      Atomics.store(new Int32Array(shared), 1, 0);
      const fresh = await realm(false);
      report({ terminated, afterTermination, fresh });
    `;
    const result = await pair({
      "subject.mjs": "export default 42;\n",
      "e.mjs": 'import value from "./subject.mjs";\nexport { value };\n',
      "twin-worker.mjs": worker(false),
      "cap-worker.mjs": worker(true),
      "twin.mjs": script(false),
      "cap.mjs": script(true),
    });
    const twin = result.twin();
    const cap = result.cap();
    for (const child of [twin, cap]) {
      expect(child.record).toEqual({
        terminated: {
          messages: [{ entered: true }],
          errors: [],
          requested: true,
          closedBeforeRequest: false,
          code: expect.any(Number),
        },
        afterTermination: 0,
        fresh: {
          messages: [{ value: 42 }],
          errors: [],
          requested: true,
          closedBeforeRequest: false,
          code: expect.any(Number),
        },
      });
      expect([0, 1]).toContain((child.record.terminated as Rec).code);
      expect([0, 1]).toContain((child.record.fresh as Rec).code);
      expect({ stderr: child.stderr, exitCode: child.exitCode }).toEqual({ stderr: "", exitCode: 0 });
    }
  });
});

describe.concurrent("F12 canonical owned symlink keys", () => {
  const query = "?omp-context=1";
  const body = `globalThis.runs = (globalThis.runs ?? 0) + 1;
function linkedBoom() {
  throw new Error("linked boom");
}
let error;
try { linkedBoom(); } catch (caught) { error = caught; }
module.exports = { id: module.id, filename: module.filename, bodyFilename: __filename, bodyDirname: __dirname, error };
`;
  const driver = String.raw`
import Module, { createRequire } from "node:module";
import { readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { ownedCommonJS } from "./observe.mjs";
const dir = import.meta.dir;
const c = JSON.parse(readFileSync(dir + "/cell.json", "utf8"));
const Q = "?omp-context=1";
const suffix = c.role === "P" ? "" : Q;
const cap = c.role === "cap";
// Official twins have no bun:loader module; only the capability child may load it.
const L = cap ? await import("bun:loader") : null;
const req = createRequire(dir + "/main.mjs");
const owner = req("./o.cjs");
const json = c.scenario === "paths" || c.scenario === "direct";
const file = json ? "d.json" : "m.js";
const link = dir + "/sub/" + file;
const real = dir + "/real/" + file;
let cached = null;
if (c.scenario === "replaced") {
  writeFileSync(link, readFileSync(real));
  cached = realpathSync.native(link);
  rmSync(link);
}
symlinkSync(real, link);
if (c.scenario === "two-links") symlinkSync(real, dir + "/sub/other.js");
const calls = [];
const loadKeys = [];
const handlerFilenames = [];
const savedJs = Module._extensions[".js"];
if (c.scenario === "handler") {
  Module._extensions[".js"] = function(mod, filename) {
    handlerFilenames.push(filename);
    return savedJs.call(this, mod, filename);
  };
}
let drop = () => {};
if (cap) {
  drop = L.registerLoad({
    queries: ["omp-context=1"],
    boundModule: { default: {} },
    resolve(specifier) {
      calls.push({ fn: "resolve", specifier });
      if (specifier === "./sub/" + file || specifier === "./sub/other.js")
        return { key: (cached ?? dir + "/" + specifier.slice(2)) + Q };
      return null;
    },
    load(key, user) { calls.push({ fn: "load", key }); return user; },
    compiled(key) { calls.push({ fn: "compiled", key }); },
    require(key) { calls.push({ fn: "require", key }); return createRequire(key.slice(0, -Q.length)); },
    keyOf(path) {
      calls.push({ fn: "keyOf", path });
      return (c.keyOf === "link" ? link : real) + Q;
    },
    builtin() { return false; },
  });
}
function get(specifier, options) {
  if (!cap) return owner.require(specifier + suffix, options);
  return L.requireWithOwner(dir + "/o.cjs" + Q, owner.require, specifier, (key, load) => {
    loadKeys.push(key);
    return ownedCommonJS(L)(key, load);
  }, options);
}
function metadata(value) {
  const cacheKeys = Object.keys(owner.require.cache).filter(key =>
    key.startsWith(dir + "/sub/") || key.startsWith(dir + "/real/")).sort();
  const records = cacheKeys.map(key => owner.require.cache[key]);
  return {
    cacheKeys,
    cacheIds: records.map(record => record.id),
    cacheFilenames: records.map(record => record.filename),
    cacheExportsAreValue: records.map(record => record.exports === value),
    childIds: owner.module.children.map(child => child.id),
  };
}
let observed;
try {
  if (c.scenario === "direct") {
    if (cap && c.dropped) drop();
    const value = cap ? L.requireUnderKey(link + Q, { loader: "json" }) : owner.require(link + suffix);
    observed = { value, ...metadata(value) };
  } else if (c.scenario === "paths") {
    const options = { paths: [dir] };
    const resolved = !cap ? owner.require.resolve("./sub/d.json" + suffix, options) : null;
    const value = cap ? get("./sub/d.json", options) : owner.require(resolved);
    observed = { value, ...metadata(value), ...(!cap ? { resolved } : {}) };
  } else {
    const first = get("./sub/m.js");
    const base = { id: first.id, filename: first.filename, runs: globalThis.runs, ...metadata(first) };
    if (c.scenario === "two-links") {
      const firstRecord = owner.require.cache[real + suffix];
      const second = get("./sub/other.js");
      const byReal = owner.require(real + suffix);
      observed = {
        ...base, ...metadata(first), runs: globalThis.runs,
        same12: first === second, same1Real: first === byReal,
        sameRecord: firstRecord === owner.require.cache[real + suffix],
      };
    } else if (c.scenario === "post-drop") {
      const record = owner.require.cache[real + suffix];
      const beforeDropCalls = calls.length;
      drop();
      const cached = owner.require(real + suffix);
      const imported = await import(real + suffix);
      observed = {
        ...base, ...metadata(first), runs: globalThis.runs,
        sameCached: cached === first, sameImported: imported.default === first,
        sameRecord: record === owner.require.cache[real + suffix],
        ...(cap ? { beforeDropCalls, afterDropCalls: calls.length } : {}),
      };
    } else if (c.scenario === "replaced") {
      const imported = (await import(dir + "/e.mjs" + Q)).value;
      observed = {
        ...base, ...metadata(first), runs: globalThis.runs,
        cached, importedId: imported.id, sameImported: imported === first,
      };
    } else if (c.scenario === "handler") {
      observed = { ...base, bodyFilename: first.bodyFilename, handlerFilenames };
    } else {
      const error = first.error;
      const frames = [];
      for (const line of String(error.stack).split("\n")) {
        const match = /^\s*at (?:(.*) \()?(\/.*?):(\d+):(\d+)\)?$/.exec(line);
        if (match && [real, real + Q, link, link + Q].includes(match[2]))
          frames.push({ fn: match[1] ?? null, file: match[2], line: +match[3], column: +match[4] });
      }
      observed = {
        ...base, bodyFilename: first.bodyFilename, bodyDirname: first.bodyDirname,
        error: { name: error.name, message: error.message, line: error.line ?? null,
          column: error.column ?? null, sourceURL: error.sourceURL ?? null, frames },
      };
    }
  }
  console.log(JSON.stringify({ observed, ...(cap ? { calls, loadKeys } : {}) }, (_, value) =>
    typeof value === "string" ? value.replaceAll(dir, "<dir>") : value));
} finally {
  Module._extensions[".js"] = savedJs;
  drop();
}
`;

  type RecordValue = Record<string, any>;
  type Result = { observed: RecordValue; calls?: RecordValue[]; loadKeys?: string[] };

  async function roles(scenario: string, names: readonly string[], extra: Record<string, unknown> = {}) {
    const official = process.env.BUN_LOADER_TWIN_EXE;
    if (!official) throw new Error("BUN_LOADER_TWIN_EXE must name official Bun 1.4.5");
    await using revision = Bun.spawn({ cmd: [official, "--revision"], env: { ...bunEnv }, stdout: "pipe", stderr: "pipe" });
    const [version, versionError, versionExit] = await Promise.all([revision.stdout.text(), revision.stderr.text(), revision.exited]);
    expect({ version: version.trim(), stderr: versionError, exitCode: versionExit }).toEqual({
      version: "1.4.5+a7733435c", stderr: "", exitCode: 0,
    });
    const results: Record<string, Result> = {};
    for (const role of names) {
      using dir = tempDir("f12-canonical", {
        "main.mjs": driver,
        "observe.mjs": observe,
        "e.mjs": 'import value from "./sub/m.js";\nexport { value };\n',
        "cell.json": JSON.stringify({ scenario, role, ...extra }),
        "o.cjs": "module.exports = { require, module };\n",
        "sub/.keep": "",
        "real/m.js": body,
        "real/d.json": '{ "from": "file" }\n',
      });
      await using proc = Bun.spawn({
        cmd: [role === "cap" ? bunExe() : official, "main.mjs"], cwd: String(dir), env: { ...bunEnv },
        stdout: "pipe", stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      expect({ stderr, exitCode }).toEqual({ stderr: "", exitCode: 0 });
      results[role] = JSON.parse(stdout);
    }
    return results;
  }

  test("linked.js names module/cache/child and diagnostics by R with query, but __filename by R", async () => {
    const { P, K, cap } = await roles("linked", ["P", "K", "cap"]);
    const path = "<dir>/real/m.js";
    const key = path + query;
    expect(P.observed).toMatchObject({ id: path, filename: path, bodyFilename: path,
      bodyDirname: "<dir>/real", runs: 1, cacheKeys: [path], cacheFilenames: [path], childIds: [path], error: { sourceURL: path } });
    expect(K.observed).toMatchObject({ id: key, filename: key, runs: 1, cacheKeys: [key], childIds: [key], error: { sourceURL: path } });
    expect(P.observed.error.frames.length).toBeGreaterThan(0);
    expect(K.observed.error.frames).toEqual(P.observed.error.frames);
    expect(cap.observed).toEqual({
      ...K.observed,
      filename: P.observed.filename,
      cacheFilenames: P.observed.cacheFilenames,
      bodyFilename: P.observed.bodyFilename,
      bodyDirname: P.observed.bodyDirname,
      // Native queried frames omit the query; the keyed-text diagnostic contract requires that one substitution.
      error: { ...P.observed.error, sourceURL: path + query,
        frames: P.observed.error.frames.map((frame: RecordValue) => ({ ...frame, file: frame.file + query })) },
    });
    expect(cap.loadKeys).toEqual([key]);
    expect(cap.calls!.filter(call => call.fn === "load" || call.fn === "compiled" || call.fn === "require")).toEqual(
      [],
    );
  });

  test("two links answered by link keys share one record and one body", async () => {
    const { P, K, cap } = await roles("two-links", ["P", "K", "cap"]);
    const path = "<dir>/real/m.js";
    const key = path + query;
    expect(P.observed).toMatchObject({ id: path, filename: path, runs: 1, cacheKeys: [path], cacheFilenames: [path] });
    expect(K.observed).toMatchObject({ id: key, runs: 1, cacheKeys: [key], childIds: [key],
      same12: true, same1Real: true, sameRecord: true, cacheExportsAreValue: [true] });
    expect(cap.observed).toEqual({ ...K.observed, filename: P.observed.filename, cacheFilenames: P.observed.cacheFilenames });
    expect(cap.loadKeys).toEqual([key]);
    expect(cap.calls!.filter(call => call.fn === "load")).toEqual([]);
  });

  test.each(["real", "link"])("linked.js forwarding saved builtin still loads with keyOf returning %s key", async keyOf => {
    const { P, K, cap } = await roles("handler", ["P", "K", "cap"], { keyOf });
    const path = "<dir>/real/m.js";
    const key = path + query;
    expect(P.observed).toMatchObject({ id: path, filename: path, runs: 1, handlerFilenames: [path], bodyFilename: path,
      cacheFilenames: [path] });
    expect(K.observed).toMatchObject({ id: key, runs: 1, cacheKeys: [key], childIds: [key] });
    expect(cap.observed).toEqual({ ...K.observed, filename: P.observed.filename, cacheFilenames: P.observed.cacheFilenames,
      bodyFilename: P.observed.bodyFilename, handlerFilenames: P.observed.handlerFilenames });
    expect(cap.calls!.filter(call => call.fn === "keyOf")).toEqual([]);
    expect(cap.calls!.filter(call => call.fn === "compiled")).toEqual([{ fn: "compiled", key }]);
  });

  test("options.paths same-file exit uses real JSON key, as native paths resolution does", async () => {
    const { P, K, cap } = await roles("paths", ["P", "K", "cap"]);
    const path = "<dir>/real/d.json";
    const key = path + query;
    expect(P.observed).toMatchObject({ resolved: path, value: { from: "file" }, cacheKeys: [path], cacheIds: [path],
      cacheFilenames: [path], cacheExportsAreValue: [true], childIds: [path] });
    expect(K.observed).toEqual({ value: { from: "file" }, resolved: key, cacheKeys: [key], cacheIds: [key],
      cacheFilenames: [key], cacheExportsAreValue: [true], childIds: [key] });
    const { resolved: _resolved, ...expected } = K.observed;
    expect(cap.observed).toEqual({ ...expected, cacheFilenames: P.observed.cacheFilenames });
    expect(cap.loadKeys).toEqual([key]);
  });

  test("direct requireUnderKey preserves its supplied live key and resolves natively with no live load", async () => {
    const live = await roles("direct", ["cap"]);
    const dropped = await roles("direct", ["K", "cap"], { dropped: true });
    const link = "<dir>/sub/d.json" + query;
    expect(live.cap.observed).toMatchObject({
      value: { from: "file" },
      cacheKeys: [link],
      cacheIds: [link],
      cacheFilenames: ["<dir>/sub/d.json"],
    });
    const real = "<dir>/real/d.json" + query;
    expect(dropped.K.observed).toMatchObject({ value: { from: "file" }, cacheKeys: [real], cacheIds: [real], cacheFilenames: [real] });
    expect(dropped.cap.observed).toEqual({ ...dropped.K.observed, childIds: [] });
  });

  test("post-drop R?q keeps the same record and body without another table call", async () => {
    const { P, K, cap } = await roles("post-drop", ["P", "K", "cap"]);
    const path = "<dir>/real/m.js";
    const key = path + query;
    expect(P.observed).toMatchObject({ id: path, filename: path, runs: 1, cacheKeys: [path], cacheFilenames: [path] });
    expect(K.observed).toMatchObject({ id: key, runs: 1, sameCached: true, sameImported: true, sameRecord: true,
      cacheKeys: [key], cacheExportsAreValue: [true] });
    const { beforeDropCalls, afterDropCalls, ...observed } = cap.observed;
    expect(observed).toEqual({
      ...K.observed,
      filename: P.observed.filename,
      cacheFilenames: P.observed.cacheFilenames,
    });
    expect(beforeDropCalls).toBeGreaterThan(0);
    expect(afterDropCalls).toBe(beforeDropCalls);
  });

  test("an import answered with the link key that Oh My Pi's stale cache entry gives, for a path that was a regular file and is now a symlink, gets the name that its require gets", async () => {
    const { cap } = await roles("replaced", ["cap"]);
    const key = "<dir>/real/m.js" + query;
    // `cached` checks only this test's setup: the link path that a realpath cache taken before the swap answers.
    expect(cap.observed).toMatchObject({
      cached: "<dir>/sub/m.js",
      id: key,
      importedId: key,
      sameImported: true,
      runs: 1,
      cacheKeys: [key],
    });
    expect(cap.loadKeys).toEqual([key]);
    expect(cap.calls!.filter(call => call.fn === "load").map(call => call.key)).toEqual(["<dir>/e.mjs" + query]);
  });
});

// A CommonJS file that Bun reads itself under a key that runText recorded: module.filename shows the key's path, while
// Bun's require resolves from the key, its diagnostics name the key, and a user's assignment to module.filename wins.
describe.concurrent("a served CommonJS module's names", () => {
  const body = `const Module = require("node:module");
const at = f => {
  try {
    return f();
  } catch (e) {
    return { error: { name: e?.name, message: String(e?.message), code: e?.code ?? null, specifier: e?.specifier ?? null,
      referrer: e?.referrer ?? null, requireStack: e?.requireStack ?? null } };
  }
};
const out = { filename: module.filename };
if (globalThis.assign) {
  module.filename = globalThis.assign;
  out.assigned = module.filename;
}
out.nested = at(() => require("./dep.cjs").from);
out.resolved = at(() => require.resolve("./dep.cjs"));
out.paths = at(() => require.resolve.paths("./dep.cjs"));
out.moduleRequire = at(() => module.require("./dep.cjs").from);
out.resolveFilename = at(() => Module._resolveFilename("./dep.cjs", module));
out.missing = at(() => require("./missing.cjs"));
module.exports = out;
`;
  async function served(assign: boolean, answer: "plain" | "module" | "owned" | "dropped" = "plain") {
    const table = {
      plain: "makeTable()",
      module: "{ ...makeTable(), require: answerOnModule(L) }",
      owned: "{ ...makeTable(), require: answerOnModule(L, true) }",
      dropped: "makeTable()",
    }[answer];
    const dropped = `
      drop();
      L.setPlainTable({ paths: new Set([plain]), resolve: (specifier, referrer) => (plainResolves.push({ specifier, referrer }), null), load: () => null });`;
    const script = (cap: boolean) => `
      import { createRequire } from "node:module";
      import { answerOnModule, callsOf, makeTable, report } from "./observe.mjs";
      ${cap ? 'import * as L from "bun:loader";' : ""}
      const require = createRequire(import.meta.url);
      const plain = import.meta.dir + "/body.cjs";
      const onResolve = [];
      const plainResolves = [];
      Bun.plugin({ name: "importers", setup(build) {
        build.onResolve({ filter: /(dep|missing)\\.cjs$/ }, args => { onResolve.push({ path: args.path, importer: args.importer }); });
      } });
      globalThis.assign = ${assign ? 'import.meta.dir + "/sub/x.cjs"' : "null"};
      ${cap ? `const drop = L.registerLoad(${table});\n      L.runText(plain + "?${Q}", 1);${answer === "dropped" ? dropped : ""}` : ""}
      const value = require(plain${cap ? ` + "?${Q}"` : ""});
      report({ value, onResolve${cap ? ', resolves: callsOf("resolve").map(({ specifier, referrer }) => ({ specifier, referrer }))' : ""}${cap && answer === "dropped" ? ", plainResolves" : ""} });
    `;
    return pair({
      "body.cjs": body,
      "dep.cjs": 'module.exports = { from: "dir" };\n',
      "sub/dep.cjs": 'module.exports = { from: "sub" };\n',
      "twin.mjs": script(false),
      "cap.mjs": script(true),
    });
  }

  test("Bun's require, require.resolve, module.require and Module._resolveFilename resolve as the twin's, with the importer its hooks see, and no table is asked", async () => {
    const result = await served(false);
    const twin = result.twin();
    const cap = result.cap();
    expect(twin.record.value).toMatchObject({ filename: "<dir>/body.cjs", nested: "dir", resolved: "<dir>/dep.cjs" });
    const pick = (value: Rec) => ({
      nested: value.nested,
      resolved: value.resolved,
      moduleRequire: value.moduleRequire,
      resolveFilename: value.resolveFilename,
    });
    expect({
      ...pick(cap.record.value as Rec),
      onResolve: cap.record.onResolve,
      resolves: cap.record.resolves,
    }).toEqual({
      ...pick(twin.record.value as Rec),
      onResolve: twin.record.onResolve,
      resolves: [],
    });
    expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
  });

  test("module.filename is the twin's, and a nested require of a missing file names the twin's referrer and require stack", async () => {
    const result = await served(false);
    const twin = result.twin();
    const cap = result.cap();
    expect((twin.record.value as Rec).missing).toMatchObject({
      error: { name: "ResolveMessage", requireStack: ["<dir>/body.cjs"] },
    });
    expect({ filename: (cap.record.value as Rec).filename, missing: (cap.record.value as Rec).missing }).toEqual({
      filename: (twin.record.value as Rec).filename,
      missing: (twin.record.value as Rec).missing,
    });
  });

  test("a user's module.filename assignment wins: the getter gives it, and the body's requires resolve from it, as the twin's do, through a table answer on the module that Bun passes", async () => {
    const result = await served(true, "module");
    const twin = result.twin();
    expect(twin.record.value).toMatchObject({
      assigned: "<dir>/sub/x.cjs",
      nested: "sub",
      resolved: "<dir>/sub/dep.cjs",
      paths: ["<dir>/sub"],
    });
    expect(result.cap().record).toEqual({ ...twin.record, resolves: [] });
  });

  test("after module.filename = <dir>/x.cjs, an owned require on the module that Bun passes gets the load's record of a file that the load holds, whose body runs once, as the twin's require does", async () => {
    const body = `module.filename = __dirname + "/x.cjs";
module.exports = { dep: require("./dep.cjs"), viaModule: module.require("./dep.cjs") };
`;
    const script = (cap: boolean) => `
      import { createRequire } from "node:module";
      import { answerOnModule, callsOf, makeTable, report } from "./observe.mjs";
      ${cap ? 'import * as L from "bun:loader";' : ""}
      const require = createRequire(import.meta.url);
      const suffix = ${cap ? `"?${Q}"` : '""'};
      const depId = import.meta.dir + "/dep.cjs" + suffix;
      const onResolve = [];
      Bun.plugin({ name: "importers", setup(build) {
        build.onResolve({ filter: /^\\.\\/dep\\.cjs$/ }, args => { onResolve.push({ path: args.path, importer: args.importer }); });
      } });
      ${cap ? `L.registerLoad({ ...makeTable({ resolve: specifier => (specifier === "./dep.cjs" ? { key: depId } : null) }), require: answerOnModule(L, true) });` : ""}
      const first = require(depId);
      const value = require(import.meta.dir + "/body.cjs" + suffix);
      report({ same: value.dep === first && value.viaModule === first, bodies: globalThis.depBodies, onResolve${cap ? ', resolves: callsOf("resolve").map(({ specifier, referrer }) => ({ specifier, referrer }))' : ""} });
    `;
    const result = await pair({
      "body.cjs": body,
      "dep.cjs": 'globalThis.depBodies = (globalThis.depBodies ?? 0) + 1;\nmodule.exports = { from: "dir" };\n',
      "twin.mjs": script(false),
      "cap.mjs": script(true),
    });
    const twin = result.twin();
    expect(twin.record).toEqual({
      same: true,
      bodies: 1,
      onResolve: [
        { path: "./dep.cjs", importer: "<dir>/x.cjs" },
        { path: "./dep.cjs", importer: "<dir>/x.cjs" },
      ],
    });
    const asked = { specifier: "./dep.cjs", referrer: "<dir>/x.cjs" };
    expect(result.cap().record).toEqual({ ...twin.record, resolves: [asked, asked] });
  });

  test("after its load is dropped, Bun's own require of a body under the key resolves from the key, as the twin's from its path, and a plain table for the key's path is not asked", async () => {
    const result = await served(false, "dropped");
    const twin = result.twin();
    const cap = result.cap();
    const pick = (value: Rec) => ({
      nested: value.nested,
      resolved: value.resolved,
      moduleRequire: value.moduleRequire,
      resolveFilename: value.resolveFilename,
    });
    expect(pick(twin.record.value as Rec)).toMatchObject({
      nested: "dir",
      resolved: "<dir>/dep.cjs",
      moduleRequire: "dir",
    });
    expect({
      ...pick(cap.record.value as Rec),
      onResolve: cap.record.onResolve,
      plainResolves: cap.record.plainResolves,
    }).toEqual({
      ...pick(twin.record.value as Rec),
      onResolve: twin.record.onResolve,
      plainResolves: [],
    });
  });

  test("an owned require on the module that Bun passes, with no assignment, names the key in a missing file's referrer, require stack and Require stack line, where the twin names its path", async () => {
    const result = await served(false, "owned");
    const key = `<dir>/body.cjs?${Q}`;
    const twinMissing = (result.twin().record.value as Rec).missing as Rec;
    const capMissing = (result.cap().record.value as Rec).missing as { error: Rec };
    expect(twinMissing).toMatchObject({ error: { name: "ResolveMessage", referrer: "<dir>/body.cjs" } });
    expect(capMissing.error.referrer).toBe(key);
    expect((capMissing.error.requireStack as string[])[0]).toBe(key);
    expect((capMissing.error.message as string).split("\n")).toContain(`- ${key}`);
    expect(unkeyed(capMissing)).toEqual(twinMissing);
  });

  test("an import of a CommonJS body under a key that runText recorded: after module.filename = <dir>/sub/x.cjs, its require resolves from it, as the twin's does, through a table answer on the module that Bun passes", async () => {
    const body = `module.filename = __dirname + "/sub/x.cjs";\nmodule.exports = { from: require("./dep.cjs").from, module };\n`;
    const script = (cap: boolean) => `
      import { answerOnModule, makeTable, report } from "./observe.mjs";
      ${cap ? 'import * as L from "bun:loader";' : ""}
      const id = import.meta.dir + "/body.cjs"${cap ? ` + "?${Q}"` : ""};
      const asked = [];
      ${
        cap
          ? `const answer = answerOnModule(L);
      L.registerLoad({ ...makeTable(), require: (key, module) => (asked.push({ key, module }), answer(key, module)) });
      L.runText(id, 1);`
          : ""
      }
      const exported = (await import(id)).default;
      report({ from: exported.from${cap ? ", asked: asked.map(({ key, module }) => ({ key, body: module === exported.module }))" : ""} });
    `;
    const result = await pair({
      "body.cjs": body,
      "dep.cjs": 'module.exports = { from: "dir" };\n',
      "sub/dep.cjs": 'module.exports = { from: "sub" };\n',
      "twin.mjs": script(false),
      "cap.mjs": script(true),
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ from: "sub" });
    // The body's module is the first in an empty require map, so Bun gives it the id "." rather than the key.
    const key = `<dir>/body.cjs?${Q}`;
    expect(result.cap().record).toEqual({ ...twin.record, asked: [{ key, body: true }] });
  });

  test("a user's module.filename assignment of the module's own key wins over the key's path", async () => {
    const script = (cap: boolean) => `
      import { createRequire } from "node:module";
      import { makeTable, report } from "./observe.mjs";
      ${cap ? 'import { registerLoad, runText } from "bun:loader";' : ""}
      const require = createRequire(import.meta.url);
      const id = import.meta.dir + "/own.cjs"${cap ? ` + "?${Q}"` : ""};
      ${cap ? `registerLoad(makeTable());\n      runText(id, 1);` : ""}
      const own = require(id).module;
      const before = own.filename;
      own.filename = own.id;
      report({ before, after: own.filename, id: own.id });
    `;
    const result = await pair({
      "own.cjs": "module.exports = { module };\n",
      "twin.mjs": script(false),
      "cap.mjs": script(true),
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ before: "<dir>/own.cjs", after: "<dir>/own.cjs", id: "<dir>/own.cjs" });
    const key = `<dir>/own.cjs?${Q}`;
    expect(result.cap().record).toEqual({ before: twin.record.before, after: key, id: key });
  });

  test("a .js handler that writes module.exports itself, with no body, under a key that runText recorded: module.filename and the cache entry's filename are the twin's plain path, and module.id keeps the key", async () => {
    const script = (cap: boolean) => `
      import Module, { createRequire } from "node:module";
      import { makeTable, report } from "./observe.mjs";
      ${cap ? 'import { registerLoad, runText } from "bun:loader";' : ""}
      const require = createRequire(import.meta.url);
      const id = import.meta.dir + "/subject.js"${cap ? ` + "?${Q}"` : ""};
      const seen = [];
      Module._extensions[".js"] = function (module, filename) {
        seen.push({ filename, moduleFilename: module.filename });
        module.exports = { from: "handler" };
      };
      ${cap ? `registerLoad(makeTable());\n      runText(id, 1);` : ""}
      const value = require(id);
      const cached = require.cache[id];
      report({ value, seen, filename: cached.filename, id: cached.id, same: cached.exports === value });
    `;
    const result = await pair({
      "subject.js": 'module.exports = { from: "body" };\n',
      "twin.mjs": script(false),
      "cap.mjs": script(true),
    });
    const twin = result.twin();
    expect(twin.record).toEqual({
      value: { from: "handler" },
      seen: [{ filename: "<dir>/subject.js", moduleFilename: "<dir>/subject.js" }],
      filename: "<dir>/subject.js",
      id: "<dir>/subject.js",
      same: true,
    });
    const cap = result.cap();
    expect({ record: cap.record, stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({
      record: { ...twin.record, id: `<dir>/subject.js?${Q}` },
      stderr: "",
      exitCode: 0,
    });
  });

  test.each(["require", "import"] as const)(
    "%s of a key that a table's own CommonJS text makes first: the body's __filename and module.filename are one name, the twin's plain path",
    async form => {
      const body = "module.exports = { filename: __filename, moduleFilename: module.filename };\n";
      const script = (cap: boolean) => `
        import { createRequire } from "node:module";
        import { makeTable, report } from "./observe.mjs";
        ${cap ? 'import { registerLoad } from "bun:loader";' : ""}
        const require = createRequire(import.meta.url);
        const id = import.meta.dir + "/v.cjs"${cap ? ` + "?${Q}"` : ""};
        ${cap ? `registerLoad(makeTable({ load: key => (key === id ? { contents: ${JSON.stringify(body)}, loader: "js" } : null) }));` : ""}
        const value = ${form === "require" ? "require(id)" : "(await import(id)).default"};
        report({ value, cached: require.cache[id].filename });
      `;
      const result = await pair(
        { "v.cjs": body, "twin.mjs": script(false), "cap.mjs": script(true) },
        undefined,
        undefined,
        {},
        { "v.cjs": 'throw new Error("the file on disk ran");\n' },
      );
      const twin = result.twin();
      expect(twin.record).toEqual({
        value: { filename: "<dir>/v.cjs", moduleFilename: "<dir>/v.cjs" },
        cached: "<dir>/v.cjs",
      });
      const cap = result.cap();
      expect({ record: cap.record, stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({
        record: twin.record,
        stderr: "",
        exitCode: 0,
      });
    },
  );

  test("an import's CommonJS module under a key that runText recorded, read through require.cache from a sibling import's onLoad hook, after its fetch and before its body: its filename is the twin's plain path", async () => {
    const script = (cap: boolean) => `
      import { createRequire } from "node:module";
      import { makeTable, report } from "./observe.mjs";
      ${cap ? 'import { registerLoad, runText } from "bun:loader";' : ""}
      const require = createRequire(import.meta.url);
      const id = import.meta.dir + "/v.cjs"${cap ? ` + "?${Q}"` : ""};
      let seen = null;
      Bun.plugin({
        name: "window reader",
        setup(build) {
          build.onLoad({ filter: /later\\.txt$/ }, () => {
            const entry = require.cache[id];
            seen = entry ? { filename: entry.filename, loaded: entry.loaded } : null;
            return { exports: { default: "later" }, loader: "object" };
          });
        },
      });
      ${cap ? `registerLoad(makeTable());\n      runText(id, 1);` : ""}
      const { value } = await import("./e.mjs");
      report({ seen, value, after: require.cache[id].filename });
    `;
    const later = 'import later from "./later.txt" with { type: "text" };\nexport { value, later };\n';
    const result = await pair(
      {
        "v.cjs": "module.exports = { filename: module.filename };\n",
        "later.txt": "later",
        "e.mjs": 'import value from "./v.cjs";\n' + later,
        "twin.mjs": script(false),
        "cap.mjs": script(true),
      },
      undefined,
      undefined,
      {},
      { "e.mjs": `import value from "./v.cjs?${Q}";\n` + later },
    );
    const twin = result.twin();
    expect(twin.record).toEqual({
      seen: { filename: "<dir>/v.cjs", loaded: false },
      value: { filename: "<dir>/v.cjs" },
      after: "<dir>/v.cjs",
    });
    const cap = result.cap();
    expect({ record: cap.record, stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({
      record: twin.record,
      stderr: "",
      exitCode: 0,
    });
  });

  test("a .js handler that assigns the module's own key to module.filename and then compiles the file: the assignment stands through the body and after it", async () => {
    const script = (cap: boolean) => `
      import Module, { createRequire } from "node:module";
      import { readFileSync } from "node:fs";
      import { makeTable, report } from "./observe.mjs";
      ${cap ? 'import { registerLoad, runText } from "bun:loader";' : ""}
      const require = createRequire(import.meta.url);
      const id = import.meta.dir + "/subject.js"${cap ? ` + "?${Q}"` : ""};
      Module._extensions[".js"] = function (module, filename) {
        module.filename = module.id;
        module._compile(readFileSync(filename, "utf8"), filename);
      };
      ${cap ? `registerLoad(makeTable());\n      runText(id, 1);` : ""}
      const value = require(id);
      report({ value, after: require.cache[id].filename });
    `;
    const result = await pair({
      "subject.js": "module.exports = { filename: module.filename };\n",
      "twin.mjs": script(false),
      "cap.mjs": script(true),
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ value: { filename: "<dir>/subject.js" }, after: "<dir>/subject.js" });
    const key = `<dir>/subject.js?${Q}`;
    const cap = result.cap();
    expect({ record: cap.record, stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({
      record: { value: { filename: key }, after: key },
      stderr: "",
      exitCode: 0,
    });
  });

  test("a CommonJS child that an ES module under a key that runText recorded requires through import.meta.require: its module.parent's filename is the twin's plain path", async () => {
    const script = (cap: boolean) => `
      import { makeTable, report } from "./observe.mjs";
      ${cap ? 'import { registerLoad, runText } from "bun:loader";' : ""}
      const id = import.meta.dir + "/e.mjs"${cap ? ` + "?${Q}"` : ""};
      ${cap ? `registerLoad(makeTable());\n      runText(id, 1);` : ""}
      const { child } = await import(id);
      report({ child });
    `;
    const result = await pair({
      "e.mjs": 'export const child = import.meta.require("./child.cjs");\n',
      "child.cjs": "module.exports = { parentFilename: module.parent?.filename ?? null };\n",
      "twin.mjs": script(false),
      "cap.mjs": script(true),
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ child: { parentFilename: "<dir>/e.mjs" } });
    const cap = result.cap();
    expect({ record: cap.record, stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({
      record: twin.record,
      stderr: "",
      exitCode: 0,
    });
  });

  test("a CommonJS child of the module that createRequire makes for a key that runText recorded: its module.parent's filename is the key that user code gave, as the twin's", async () => {
    const script = (cap: boolean) => `
      import { createRequire } from "node:module";
      import { makeTable, report } from "./observe.mjs";
      ${cap ? 'import { registerLoad, runText } from "bun:loader";' : ""}
      const id = import.meta.dir + "/owner.cjs?${Q}";
      ${cap ? `registerLoad(makeTable());\n      runText(id, 1);` : ""}
      const child = createRequire(id)("./child.cjs");
      report({ child });
    `;
    const result = await pair({
      "owner.cjs": "",
      "child.cjs": "module.exports = { parentFilename: module.parent?.filename ?? null };\n",
      "twin.mjs": script(false),
      "cap.mjs": script(true),
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ child: { parentFilename: `<dir>/owner.cjs?${Q}` } });
    const cap = result.cap();
    expect({ record: cap.record, stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({
      record: twin.record,
      stderr: "",
      exitCode: 0,
    });
  });
});

describe.concurrent("an owned require after module.filename = x", () => {
  const body = `const at = f => {
  try {
    return f();
  } catch (e) {
    return { error: { name: e?.name ?? null, code: e?.code ?? null, message: String(e?.message), referrer: e?.referrer ?? null,
      requireStack: e?.requireStack ?? null } };
  }
};
const cases = {
  relative: ["set", "sub/x.cjs"],
  bare: ["set", "foo"],
  ownNumber: ["own", 42],
  ownUndefined: ["own", undefined],
  fileUrl: ["set", "file://" + __dirname + "/sub/x.cjs"],
};
const out = {};
for (const [name, [how, value]] of Object.entries(cases)) {
  if (how === "own") Object.defineProperty(module, "filename", { value, configurable: true, writable: true });
  else module.filename = value;
  const importers = onResolve.length;
  const resolves = tableResolves.length;
  const dep = at(() => require("./dep.cjs").from);
  const missing = at(() => require("./missing.cjs"));
  out[name] = { dep, missing, importers: onResolve.slice(importers), resolves: tableResolves.slice(resolves) };
  if (how === "own") delete module.filename;
}
module.exports = out;
`;
  const script = (cap: boolean) => `
    import { createRequire } from "node:module";
    import { answerOnModule, makeTable, report } from "./observe.mjs";
    ${cap ? 'import * as L from "bun:loader";' : ""}
    const require = createRequire(import.meta.url);
    const id = import.meta.dir + "/body.cjs"${cap ? ` + "?${Q}"` : ""};
    globalThis.onResolve = [];
    globalThis.tableResolves = [];
    Bun.plugin({ name: "importers", setup(build) {
      build.onResolve({ filter: /^\\.\\/(dep|missing)\\.cjs$/ }, args => { onResolve.push({ path: args.path, importer: args.importer }); });
    } });
    ${cap ? `L.registerLoad({ ...makeTable({ resolve: (specifier, referrer) => (tableResolves.push({ specifier, referrer }), null) }), require: answerOnModule(L, true) });\n    L.runText(id, 1);` : ""}
    process.chdir(import.meta.dir + "/cwd");
    report({ value: require(id) });
  `;
  const shared = once(() =>
    pair({
      "body.cjs": body,
      "dep.cjs": 'module.exports = { from: "dir" };\n',
      "sub/dep.cjs": 'module.exports = { from: "sub" };\n',
      "cwd/dep.cjs": 'module.exports = { from: "cwd" };\n',
      "twin.mjs": script(false),
      "cap.mjs": script(true),
    }),
  );

  test.each([
    ["relative", "sub/x.cjs", "cwd"],
    ["bare", "foo", "cwd"],
    ["ownNumber", "42", "cwd"],
    ["ownUndefined", "undefined", "cwd"],
    ["fileUrl", "file://<dir>/sub/x.cjs", "sub"],
  ])(
    "%s: after module.filename = %s, the dependency, the importer, the referrer and the require stack are the twin's, and the owner's table is asked with that string",
    async (name, referrer, dep) => {
      const result = await shared();
      const twin = (result.twin().record.value as Rec)[name] as Rec;
      expect(twin).toMatchObject({ dep, resolves: [] });
      expect((result.cap().record.value as Rec)[name]).toEqual({
        ...twin,
        resolves: [
          { specifier: "./dep.cjs", referrer },
          { specifier: "./missing.cjs", referrer },
        ],
      });
    },
  );

  test("an own module.filename object whose toString drops the load: the require's result, stderr and exit code are the twin's, and the owner's table, taken before that conversion, is asked with the string", async () => {
    const body = `const at = f => {
  try {
    return f();
  } catch (e) {
    return { error: { name: e?.name ?? null, message: String(e?.message) } };
  }
};
Object.defineProperty(module, "filename", {
  value: { toString: () => (globalThis.drop(), __dirname + "/sub/x.cjs") },
  configurable: true,
  writable: true,
});
module.exports = { dep: at(() => require("./dep.cjs").from), importers: onResolve };
`;
    const script = (cap: boolean) => `
      import { createRequire } from "node:module";
      import { answerOnModule, makeTable, report } from "./observe.mjs";
      ${cap ? 'import * as L from "bun:loader";' : ""}
      const require = createRequire(import.meta.url);
      const id = import.meta.dir + "/body.cjs"${cap ? ` + "?${Q}"` : ""};
      globalThis.onResolve = [];
      const tableResolves = [];
      Bun.plugin({ name: "importers", setup(build) {
        build.onResolve({ filter: /^\\.\\/dep\\.cjs$/ }, args => { onResolve.push({ path: args.path, importer: args.importer }); });
      } });
      globalThis.drop = ${cap ? `L.registerLoad({ ...makeTable({ resolve: (specifier, referrer) => (tableResolves.push({ specifier, referrer }), null) }), require: answerOnModule(L, true) });\n      L.runText(id, 1)` : "() => {}"};
      report({ value: require(id)${cap ? ", tableResolves" : ""} });
    `;
    const result = await pair({
      "body.cjs": body,
      "dep.cjs": 'module.exports = { from: "dir" };\n',
      "sub/dep.cjs": 'module.exports = { from: "sub" };\n',
      "twin.mjs": script(false),
      "cap.mjs": script(true),
    });
    const twin = result.twin();
    expect(twin.record).toEqual({
      value: { dep: "sub", importers: [{ path: "./dep.cjs", importer: "<dir>/sub/x.cjs" }] },
    });
    const cap = result.cap();
    expect({ record: cap.record, stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({
      record: { ...twin.record, tableResolves: [{ specifier: "./dep.cjs", referrer: "<dir>/sub/x.cjs" }] },
      stderr: twin.stderr,
      exitCode: twin.exitCode,
    });
  });
});

describe.concurrent("nativeRequireOf", () => {
  test("nativeRequireOf of a module that Bun's own require runs, with no table, resolves as the module's own require before and after module.filename = <dir>/sub/x.cjs, and throws a TypeError for a value that is not a CommonJS module", async () => {
    const body = `const r = globalThis.requireOf ? globalThis.requireOf(module) : require;
const look = () => ({ from: r("./dep.cjs").from, resolved: r.resolve("./dep.cjs"), paths: r.resolve.paths("./dep.cjs") });
const before = look();
module.filename = __dirname + "/sub/x.cjs";
module.exports = { before, after: look(), installed: module.require === require };
`;
    const script = (cap: boolean) => `
      import { createRequire } from "node:module";
      import { report } from "./observe.mjs";
      ${cap ? 'import * as L from "bun:loader";' : ""}
      const require = createRequire(import.meta.url);
      const attempt = f => {
        try {
          return { value: f() };
        } catch (e) {
          return { error: { name: e?.name ?? null, message: String(e?.message) } };
        }
      };
      ${cap ? "globalThis.requireOf = module => L.nativeRequireOf(module);" : ""}
      const value = attempt(() => require(import.meta.dir + "/body.cjs"));
      report({ value${cap ? ", refused: [{}, undefined].map(v => attempt(() => L.nativeRequireOf(v)))" : ""} });
    `;
    const result = await pair({
      "body.cjs": body,
      "dep.cjs": 'module.exports = { from: "dir" };\n',
      "sub/dep.cjs": 'module.exports = { from: "sub" };\n',
      "twin.mjs": script(false),
      "cap.mjs": script(true),
    });
    const twin = result.twin();
    expect(twin.record).toMatchObject({
      value: {
        value: {
          before: { from: "dir", resolved: "<dir>/dep.cjs" },
          after: { from: "sub", resolved: "<dir>/sub/dep.cjs" },
          installed: true,
        },
      },
    });
    const refusal = { error: { name: "TypeError", message: "nativeRequireOf expects a CommonJS module" } };
    expect(result.cap().record).toEqual({ ...twin.record, refused: [refusal, refusal] });
  });
});

// Expected values come from the module kinds that Bun makes: a graph means the bypass of requireWithOwner and the
// graph's cache, as for a createRequire made in graph.run.
describe.concurrent("makeModuleOfKey", () => {
  const cap = String.raw`
import Module, { createRequire } from "node:module";
import { callsOf, makeTable, report } from "./observe.mjs";
import * as L from "bun:loader";
const require = createRequire(import.meta.url);
const dir = import.meta.dir;
const P = dir + "/body.cjs";
const K = P + "?omp-context=1";
const attempt = f => {
  try {
    return { value: f() };
  } catch (e) {
    return { error: { name: e?.name ?? null, message: String(e?.message) } };
  }
};
L.registerLoad(makeTable());
L.runText(K, 1);
const parent = require("./parent.cjs");
const made = attempt(() => {
  const m = L.makeModuleOfKey(K);
  const first = {
    filename: m.filename,
    id: m.id,
    parent: m.parent === undefined ? "undefined" : m.parent === null ? null : "other",
    loaded: m.loaded,
    cached: K in require.cache,
  };
  m.filename = dir + "/sub/x.cjs";
  return { ...first, assigned: m.filename, from: L.nativeRequireOf(m)("./dep.cjs").from };
});
const given = attempt(() => L.makeModuleOfKey(K, parent).parent === parent);
const refused = attempt(() => L.makeModuleOfKey(dir + "/a.cjs?other=1"));
let keyRead = false;
const nonString = attempt(() => L.makeModuleOfKey({ toString: () => ((keyRead = true), K) }));
const graph = new Bun.ModuleGraph();
const loadKey = key => {
  throw new Error("loadKey " + key);
};
const reach = (module, file) => {
  const before = callsOf("resolve").length;
  const got = attempt(() => L.requireWithOwner(K, L.nativeRequireOf(module), "./" + file, loadKey).from);
  return { got, resolves: callsOf("resolve").length - before, host: (dir + "/" + file) in require.cache };
};
const graphModule = graph.run(() => new Module(P));
const graphs = attempt(() => ({
  noParentInRun: reach(graph.run(() => L.makeModuleOfKey(K)), "g1.cjs"),
  graphParent: reach(L.makeModuleOfKey(K, graphModule), "g2.cjs"),
  hostParentInRun: reach(graph.run(() => L.makeModuleOfKey(K, parent)), "g3.cjs"),
}));
report({ made, given, refused, nonString, keyRead, graphs });
`;
  const shared = once(async () => {
    using dir = tempDir("keyed-load", {
      "observe.mjs": observe,
      "cap.mjs": cap,
      "parent.cjs": "module.exports = module;\n",
      "sub/dep.cjs": 'module.exports = { from: "sub" };\n',
      ...Object.fromEntries(["g1", "g2", "g3"].map(name => [`${name}.cjs`, `module.exports = { from: "${name}" };\n`])),
    });
    return await run(String(dir), ["cap.mjs"]);
  });

  test("makeModuleOfKey of a key that a live load holds: module.filename is the key's path, module.id the key, module.parent undefined, not loaded and not in require.cache; an assignment moves module.filename and the base of its nativeRequireOf; a given parent is kept; a key that no live load holds throws a TypeError, and a key that is not a string throws a TypeError without being converted", async () => {
    const { record } = await shared();
    expect({
      made: record.made,
      given: record.given,
      refused: record.refused,
      nonString: record.nonString,
      keyRead: record.keyRead,
    }).toEqual({
      made: {
        value: {
          filename: "<dir>/body.cjs",
          id: `<dir>/body.cjs?${Q}`,
          parent: "undefined",
          loaded: false,
          cached: false,
          assigned: "<dir>/sub/x.cjs",
          from: "sub",
        },
      },
      given: { value: true },
      nonString: { error: { name: "TypeError", message: "makeModuleOfKey expects a key" } },
      keyRead: false,
      refused: {
        error: { name: "TypeError", message: "No live load of this realm holds the query of <dir>/a.cjs?other=1" },
      },
    });
  });

  test("makeModuleOfKey's Bun.ModuleGraph: none with no module parent, also made in graph.run, and a module parent's own, so an owned require on its nativeRequireOf asks the table and loads into the host's cache unless that parent is a graph's", async () => {
    const { record } = await shared();
    const load = (from: string) => ({ got: { value: from }, resolves: 1, host: true });
    const graph = (from: string) => ({ got: { value: from }, resolves: 0, host: false });
    expect(record.graphs).toEqual({
      value: { noParentInRun: load("g1"), graphParent: graph("g2"), hostParentInRun: load("g3") },
    });
  });
});

// `table.load`'s fourth argument, the module of the `require` whose fetch reads the file, by identity, and the requests
// that a getter on the `require`'s second argument changes after Bun's `require` placed that module. Each cell runs one
// request of c.cjs (or t.cjs, whose body throws) from unowned code: the cap with a table that answers null for K, the
// twin on official Bun with the plain path, the same steps and no table. A held import is one whose `onLoad` answer a
// hook holds while the `require` runs; only the `require`'s own fields are compared there.
describe("table.load record", () => {
  const driver = String.raw`
import Module, { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { makeTable, report } from "./observe.mjs";
const [role, kase] = process.argv.slice(2);
const cap = role === "cap";
const require = createRequire(import.meta.url);
const dir = import.meta.dir;
const P = dir + (kase.startsWith("throw-") ? "/t.cjs" : "/c.cjs");
const K = cap ? P + "?omp-context=1" : P;
const text = readFileSync(P, "utf8");
// outer: the module that Bun's require placed for the request; replaced: the module that a getter put in its place.
const marks = { outer: undefined, replaced: undefined };
const which = value =>
  value === undefined ? "absent" : value === null ? null : (Object.keys(marks).find(name => marks[name] === value) ?? "other");
const loads = [];
if (cap) {
  // The twin runs on official Bun, which has no bun:loader.
  const { registerLoad } = await import("bun:loader");
  registerLoad(makeTable({
    resolve: specifier => (specifier === "./c.cjs" ? { key: K } : null),
    load(key, user, _text, record) {
      if (key === K) loads.push({ user: user ? user.loader : null, record: which(record) });
      return /\/e2\.mjs\?/.test(key) ? { contents: readFileSync(dir + "/e2.mjs", "utf8"), loader: "js" } : null;
    },
  }));
}
const exportsOf = value =>
  marks.outer && value === marks.outer.exports ? "outer" : marks.replaced && value === marks.replaced.exports ? "replaced" : (value?.from ?? null);
const shape = value => {
  if (value === null || typeof value !== "object") return { primitive: String(value) };
  if (Object.prototype.toString.call(value) === "[object Module]")
    return { namespace: Object.keys(value).sort(), default: "default" in value ? exportsOf(value.default) : null };
  return { keys: Object.keys(value).sort(), exports: exportsOf(value) };
};
let hooks = 0;
const answer = () => ({ contents: text, loader: "js" });
function hook(onCall) {
  Bun.plugin({ name: "record", setup: build => build.onLoad({ filter: /\/c\.cjs$/ }, () => (++hooks, onCall())) });
}
// The hook holds its first call, the fetch of the import that start() makes; a decided hook answers every later call,
// and an undecided one is removed once that fetch waits.
async function hold(decided, start) {
  const asked = Promise.withResolvers();
  const held = Promise.withResolvers();
  hook(() => (decided && hooks > 1 ? answer() : (asked.resolve(), held.promise)));
  const inner = start();
  await asked.promise;
  if (!decided) Bun.plugin.clearAll();
  return async () => {
    held.resolve(answer());
    await inner.catch(() => {});
  };
}
const getters = {
  read: () => {},
  delete: () => delete require.cache[K],
  replace: () => {
    const module = new Module(K);
    module.filename = P;
    module.loaded = true;
    module.exports = { from: "replaced" };
    require.cache[K] = marks.replaced = module;
  },
};
const requireWith = change =>
  require(K, {
    get type() {
      marks.outer ??= require.cache[K];
      change();
      return undefined;
    },
  });
let first;
let out;
// One request, and what it leaves right after it ends, before a held import goes on.
async function request(fn) {
  const loadsBefore = loads.length;
  const hooksBefore = hooks;
  let result;
  try {
    result = { value: shape(await fn()) };
  } catch (error) {
    result = { error: { name: error?.name ?? null, message: String(error?.message ?? error) }, isFirst: first !== undefined && error === first };
  }
  out = {
    request: result,
    runs: globalThis.__runs ?? 0,
    bodies: (globalThis.__bodies ?? []).map(which),
    cacheAfter: which(require.cache[K]),
    hooks: hooks - hooksBefore,
    ...(cap ? { loads: loads.slice(loadsBefore) } : {}),
  };
}
const e2 = dir + "/e2.mjs" + (cap ? "?omp-context=1" : "");
const [form, getter] = /^(.*?)(?:-getter-(delete|replace))?$/.exec(kase).slice(1);
switch (form) {
  case "require":
    await request(() => requireWith(getters.read));
    break;
  case "direct":
    await request(() => requireWith(getters[getter]));
    break;
  case "held":
  case "decided-unmade-held": {
    const after = await hold(form !== "held", () => import(dir + "/parent.mjs"));
    await request(() => requireWith(getters[getter ?? "read"]));
    await after();
    break;
  }
  case "decided-binder":
  case "decided-held": {
    const after = await hold(true, () => import(e2));
    await request(() => (getter ? requireWith(getters[getter]) : require(K)));
    await after();
    break;
  }
  case "decided-direct":
    hook(answer);
    await request(() => requireWith(getters[getter]));
    break;
  case "import":
    await request(() => import(K));
    break;
  case "pending-import": {
    const asked = Promise.withResolvers();
    const held = Promise.withResolvers();
    hook(() => (asked.resolve(), held.promise));
    await request(async () => {
      const importing = import(K);
      await asked.promise;
      held.resolve(answer());
      return importing;
    });
    break;
  }
  case "throw-import": {
    try {
      await import(K);
    } catch (error) {
      first = error;
    }
    await request(() => requireWith(getters[getter]));
    break;
  }
  case "evaluated-unset": {
    await import(K);
    require.cache[K] = undefined;
    await request(() => requireWith(getters[getter]));
    break;
  }
  default:
    throw new Error("unknown case " + kase);
}
report(out);
`;
  const files = {
    "main.mjs": driver,
    "c.cjs": `globalThis.__runs = (globalThis.__runs ?? 0) + 1;\n(globalThis.__bodies ??= []).push(module);\nmodule.exports = { from: "disk", run: globalThis.__runs };\n`,
    "t.cjs": `globalThis.__runs = (globalThis.__runs ?? 0) + 1;\n(globalThis.__bodies ??= []).push(module);\nthrow new Error("t body threw on run " + globalThis.__runs);\n`,
    "e2.mjs": `import c from "./c.cjs";\nexport default c;\n`,
    "parent.mjs": `import * as ns from "./c.cjs";\nexport default ns;\n`,
  };
  const capFiles = { "parent.mjs": `import * as ns from "./c.cjs?${Q}";\nexport default ns;\n` };

  async function cell(kase: string) {
    const result = await pair(files, ["main.mjs", "twin", kase], ["main.mjs", "cap", kase], {}, capFiles);
    const twin = result.twin();
    const cap = result.cap();
    expect({ twin: twin.exitCode, cap: cap.exitCode }).toEqual({ twin: 0, cap: 0 });
    const { loads, ...outcome } = cap.record;
    return { twin: twin.record, cap: outcome, loads };
  }

  const fileExports = { value: { keys: ["from", "run"], exports: "outer" } };
  const emptyNamespace = { value: { namespace: [], default: null } };

  // [name, case, the twin's outcome, the cap's `load` calls of K during the request]
  test.each([
    [
      "a require: its own module",
      "require",
      { request: fileExports, runs: 1, bodies: ["outer"], cacheAfter: "outer", hooks: 0 },
      [{ user: null, record: "outer" }],
    ],
    [
      "a require whose getter deletes its module: that module, which the file runs in",
      "direct-getter-delete",
      { request: fileExports, runs: 1, bodies: ["outer"], cacheAfter: "absent", hooks: 0 },
      [{ user: null, record: "outer" }],
    ],
    [
      "a require whose getter replaces its module: that module, which the file runs in",
      "direct-getter-replace",
      { request: fileExports, runs: 1, bodies: ["outer"], cacheAfter: "replaced", hooks: 0 },
      [{ user: null, record: "outer" }],
    ],
    [
      "a require of a held import's entry: its own module, which binds the entry",
      "held",
      { request: fileExports, runs: 1, bodies: ["outer"], cacheAfter: "outer", hooks: 0 },
      [{ user: null, record: "outer" }],
    ],
    [
      "a require of a held import's entry whose getter deletes its module: that module, which the file runs in",
      "held-getter-delete",
      { request: fileExports, runs: 1, bodies: ["outer"], cacheAfter: "absent", hooks: 0 },
      [{ user: null, record: "outer" }],
    ],
    [
      "a require of a held import's entry whose getter replaces its module: that module, which the file runs in",
      "held-getter-replace",
      { request: fileExports, runs: 1, bodies: ["outer"], cacheAfter: "replaced", hooks: 0 },
      [{ user: null, record: "outer" }],
    ],
    [
      "an import: null",
      "import",
      {
        request: { value: { namespace: ["default", "from", "run"], default: "disk" } },
        runs: 1,
        bodies: ["other"],
        cacheAfter: "other",
        hooks: 0,
      },
      [{ user: null, record: null }],
    ],
    [
      "an import whose hook answer was pending: null",
      "pending-import",
      { request: emptyNamespace, runs: 0, bodies: [], cacheAfter: "other", hooks: 1 },
      [{ user: "js", record: null }],
    ],
    [
      "the fetch by which a require that a hook decided binds a held import's entry of a made key: null",
      "decided-binder",
      { request: emptyNamespace, runs: 0, bodies: [], cacheAfter: "other", hooks: 2 },
      [{ user: "js", record: null }],
    ],
    [
      "a require that a hook decided, whose getter deletes its module: that module",
      "decided-direct-getter-delete",
      { request: emptyNamespace, runs: 0, bodies: [], cacheAfter: "other", hooks: 1 },
      [{ user: "js", record: "outer" }],
    ],
    [
      "a require that a hook decided, whose getter replaces its module: that module",
      "decided-direct-getter-replace",
      { request: emptyNamespace, runs: 0, bodies: [], cacheAfter: "replaced", hooks: 1 },
      [{ user: "js", record: "outer" }],
    ],
  ] as const)("%s", async (_name, kase, outcome, loads) => {
    const result = await cell(kase);
    expect(result.twin).toEqual(outcome);
    expect(result.cap).toEqual(result.twin);
    expect(result.loads).toEqual(loads);
  });

  // A require of a key whose import entry is past Fetching binds that entry, as Bun's own does, whatever its getter left
  // in the cache: it asks no `load` and does not run the body again.
  test("a require whose getter replaces its module after an import whose body threw: the import's error, no load", async () => {
    const result = await cell("throw-import-getter-replace");
    expect(result.twin).toEqual({
      request: { error: { name: "Error", message: "t body threw on run 1" }, isFirst: true },
      runs: 1,
      bodies: ["other"],
      cacheAfter: "absent",
      hooks: 0,
    });
    expect(result.cap).toEqual(result.twin);
    expect(result.loads).toEqual([]);
  });

  test("a require whose getter replaces its module after an import of the key finished and its cache entry was unset: the import's module, no load", async () => {
    const result = await cell("evaluated-unset-getter-replace");
    expect(result.twin).toEqual({
      request: { value: { namespace: ["default", "from", "run"], default: "disk" } },
      runs: 1,
      bodies: ["other"],
      cacheAfter: "replaced",
      hooks: 0,
    });
    expect(result.cap).toEqual(result.twin);
    expect(result.loads).toEqual([]);
  });

  // A hook decides the require of a held import's entry. Where the getter removed or replaced the require's module, the
  // require gets the decision for its own module, as Bun's own does, and not the module that the cache holds.
  test.each([
    ["a made key, whose getter replaces its module", "decided-held-getter-replace", "replaced"],
    ["a made key, whose getter deletes its module", "decided-held-getter-delete", "other"],
    ["a key that no load made, whose getter replaces its module", "decided-unmade-held-getter-replace", "replaced"],
    ["a key that no load made, whose getter deletes its module", "decided-unmade-held-getter-delete", "other"],
  ] as const)(
    "a require that a hook decided, of a held import's entry of %s: the decision",
    async (_name, kase, cacheAfter) => {
      const result = await cell(kase);
      expect(result.twin).toEqual({ request: emptyNamespace, runs: 0, bodies: [], cacheAfter, hooks: 2 });
      expect(result.cap).toEqual(result.twin);
    },
  );
});

// `bodyThrew(value)`, the answer of a `load` whose CommonJS body threw, against official Bun running t.cjs, whose body
// throws. Each cell compares which requests settle and which throw the first request's error; the cap's table answers
// a decision with the decision, and every other call of the key with `bodyThrew` (KF4's form throws from `load`, and
// KF7's form answers null).
describe("table.load bodyThrew", () => {
  const driver = String.raw`
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { makeTable, report } from "./observe.mjs";
const [role, kase] = process.argv.slice(2);
const cap = role === "cap";
const require = createRequire(import.meta.url);
const dir = import.meta.dir;
const file = kase.startsWith("compile-") ? "b.cjs" : "t.cjs";
const P = dir + "/" + file;
const K = cap ? P + "?omp-context=1" : P;
let loads = 0;
let L = null;
if (cap) {
  // The twin runs on official Bun, which has no bun:loader.
  L = await import("bun:loader");
  L.registerLoad(makeTable({
    load(key, user) {
      if (key !== K) return null;
      loads++;
      if (user) return user;
      if (kase === "compile-import-import") throw new Error("load threw " + loads);
      if (kase === "compile-held-require") return null;
      return L.bodyThrew(new Error("load run " + loads));
    },
  }));
}
const outcomes = [];
const caught = [];
async function request(fn) {
  try {
    await fn();
    outcomes.push("settled");
    caught.push(undefined);
  } catch (error) {
    outcomes.push("threw");
    caught.push(error);
  }
}
const failure = error => ({ name: error?.name ?? null, message: String(error?.message ?? error) });
let requireLoads = null;
switch (kase) {
  case "import-import-require":
    await request(() => import(K));
    await request(() => import(K));
    await request(() => require(K));
    break;
  case "import-delete-require-import":
    await request(() => import(K));
    delete require.cache[K];
    await request(() => require(K));
    await request(() => import(K));
    break;
  case "require-import":
    await request(() => require(K));
    await request(() => import(K));
    break;
  case "compile-import-import":
    await request(() => import(K));
    await request(() => import(K));
    break;
  // A parent's static import of K waits for the hook's first answer; with every hook removed, require(K) binds that
  // entry by a fetch of its own, and only then does the hook answer the import.
  case "held-require":
  case "compile-held-require": {
    const asked = Promise.withResolvers();
    const held = Promise.withResolvers();
    Bun.plugin({ name: "hold", setup: build => build.onLoad({ filter: /\/[tb]\.cjs$/ }, () => (asked.resolve(), held.promise)) });
    const parentImport = import(dir + "/parent-" + file.replace(".cjs", ".mjs"));
    await asked.promise;
    Bun.plugin.clearAll();
    const loadsBefore = loads;
    await request(() => require(K));
    requireLoads = loads - loadsBefore;
    const compiles = { contents: 'module.exports = { from: "hook" };\n', loader: "js" };
    held.resolve(file === "b.cjs" ? compiles : { contents: readFileSync(P, "utf8"), loader: "js" });
    await request(() => parentImport);
    await request(() => import(K));
    break;
  }
  case "refused": {
    Bun.plugin({ name: "answers", setup: build => build.onLoad({ filter: /\/t\.cjs$/ }, () => L.bodyThrew(new Error("hook"))) });
    await request(() => import(K));
    Bun.plugin.clearAll();
    L.setPlainTable({ paths: new Set([dir + "/p.cjs"]), load: () => L.bodyThrew(new Error("plain")), resolve: () => null });
    await request(() => import(dir + "/p.cjs"));
    report({ hook: failure(caught[0]), plain: failure(caught[1]) });
    process.exit(0);
  }
  default:
    throw new Error("unknown case " + kase);
}
report({
  outcomes,
  sameAsFirst: caught.map(error => error !== undefined && error === caught[0]),
  // The run a thrown error names: the twin's body run, or the cap's load call (0: neither, as for a compile error).
  thrown: caught.map(error => (error === undefined ? null : Number(/run (\d+)/.exec(String(error?.message))?.[1] ?? 0))),
  runs: globalThis.__runs ?? 0,
  ...(cap ? { loads, requireLoads } : {}),
});
`;
  const files = {
    "main.mjs": driver,
    "t.cjs": `globalThis.__runs = (globalThis.__runs ?? 0) + 1;\nmodule.exports = {};\nthrow new Error("t body threw on run " + globalThis.__runs);\n`,
    "b.cjs": "module.exports = {;\n",
    "p.cjs": "module.exports = { from: 'plain' };\n",
    "parent-t.mjs": `import * as ns from "./t.cjs";\nexport default ns;\n`,
    "parent-b.mjs": `import * as ns from "./b.cjs";\nexport default ns;\n`,
  };
  const capFiles = {
    "parent-t.mjs": `import * as ns from "./t.cjs?${Q}";\nexport default ns;\n`,
    "parent-b.mjs": `import * as ns from "./b.cjs?${Q}";\nexport default ns;\n`,
  };

  async function cell(kase: string) {
    const result = await pair(files, ["main.mjs", "twin", kase], ["main.mjs", "cap", kase], {}, capFiles);
    const twin = result.twin();
    const cap = result.cap();
    expect({ twin: twin.exitCode, cap: cap.exitCode }).toEqual({ twin: 0, cap: 0 });
    return { twin: twin.record, cap: cap.record };
  }

  // [name, case, the twin's requests and body runs, the cap's `load` calls of K (and of them, the require's)]
  test.each([
    [
      "KF1 import, import, require: one load, the same error each time, as the body's kept throw",
      "import-import-require",
      { outcomes: ["threw", "threw", "threw"], sameAsFirst: [true, true, true], thrown: [1, 1, 1], runs: 1 },
      { loads: 1, requireLoads: null },
    ],
    [
      "KF2 import, delete, require, import: each request asks load again and throws its own error",
      "import-delete-require-import",
      { outcomes: ["threw", "threw", "threw"], sameAsFirst: [true, false, false], thrown: [1, 2, 3], runs: 3 },
      { loads: 3, requireLoads: null },
    ],
    [
      "require, then import: a require keeps nothing, so the import asks load again",
      "require-import",
      { outcomes: ["threw", "threw"], sameAsFirst: [true, false], thrown: [1, 2], runs: 2 },
      { loads: 2, requireLoads: null },
    ],
    [
      "KF6 a require that binds a held import's entry: the require throws, and the import settles with its hook's answer",
      "held-require",
      {
        outcomes: ["threw", "settled", "settled"],
        sameAsFirst: [true, false, false],
        thrown: [1, null, null],
        runs: 1,
      },
      { loads: 2, requireLoads: 1 },
    ],
    [
      "KF4 a load that throws is not kept: the second import asks load again and gets a new error",
      "compile-import-import",
      { outcomes: ["threw", "threw"], sameAsFirst: [true, false], thrown: [0, 0], runs: 0 },
      { loads: 2, requireLoads: null },
    ],
    [
      "KF7 a require of a held import's entry whose text does not compile: only the require throws",
      "compile-held-require",
      {
        outcomes: ["threw", "settled", "settled"],
        sameAsFirst: [true, false, false],
        thrown: [0, null, null],
        runs: 0,
      },
      { loads: 2, requireLoads: 1 },
    ],
  ] as const)("%s", async (_name, kase, outcome, loads) => {
    const result = await cell(kase);
    expect(result.twin).toEqual(outcome);
    const { loads: loadCalls, requireLoads, runs: _runs, ...requests } = result.cap;
    expect(requests).toEqual({ outcomes: outcome.outcomes, sameAsFirst: outcome.sameAsFirst, thrown: outcome.thrown });
    expect({ loads: loadCalls, requireLoads }).toEqual(loads);
  });

  test("bodyThrew from a user hook or a plain table's load is refused with a TypeError", async () => {
    using dir = tempDir("keyed-load", { "observe.mjs": observe, ...files, ...capFiles });
    const { record, exitCode } = await run(String(dir), ["main.mjs", "cap", "refused"]);
    const refused = { name: "TypeError", message: "bodyThrew() is an answer of LoadTable.load only" };
    expect({ record, exitCode }).toEqual({ record: { hook: refused, plain: refused }, exitCode: 0 });
  });
});

require("./hook-answer-matrix").hookAnswerCells("keyed-load");
require("./hook-answer-matrix").recordMatrixCells();
require("./hook-answer-matrix").reentryMatrixCells();
require("./hook-answer-matrix").provenanceMatrixCells();
require("./hook-answer-matrix").windowEdgeCells();
require("./hook-answer-matrix").supersedeEdgeCells();
require("./hook-answer-matrix").overlapMatrixCells();
require("./hook-answer-matrix").observerControlCells();
require("./hook-answer-matrix").missingFileMatrixCells();
require("./hook-answer-matrix").rfMatrixCells(["import", "esm-require", "require", "require-step"]);
