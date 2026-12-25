// load-require: the lexical `require` and `import.meta.require` of an ES module that runs under a
// registered key are the function `table.require(key)` returns, asked once per module record before
// its body runs. Each case runs a native twin (the same files loaded by Bun's own `import`, no table
// registered) and the capability child, each in its own process, and compares what they print.
import { describe, expect, test } from "bun:test";
import { bunEnv, bunExe, isDebug, tempDir } from "harness";
import { officialTwinExe, withoutDebugFrames, type StackFrame } from "./hook-answer-matrix";

const Q = "omp-context=1";
const DEBUG_FRAMES: StackFrame[] = [{ fn: "capture", file: "<dir>/observe.mjs", line: 37, column: 5 }];

// Shared by both children: records every call a table receives and prints one JSON line with the
// temporary directory replaced by "<dir>".
const observe = String.raw`
import { createRequire } from "node:module";
const dir = import.meta.dir;
export const log = (globalThis.log ??= []);
export const calls = [];
export const requires = new Map();
export const plainOf = key => key.split("?")[0];
export function rel(value) {
  return JSON.parse(JSON.stringify(value ?? null, (_, v) => (typeof v === "string" ? v.replaceAll(dir, "<dir>") : v)));
}
export function report(record) {
  console.log(JSON.stringify(rel(record)));
}
export function frames(error) {
  const out = [];
  for (const line of String(error?.stack ?? "").split("\n")) {
    const match = /^\s*at (?:(.*) \()?(\/.*?):(\d+):(\d+)\)?$/.exec(line);
    if (match && match[2].startsWith(dir) && plainOf(match[2]) !== Bun.main)
      out.push({ fn: match[1] ?? null, file: match[2], line: +match[3], column: +match[4] });
  }
  return out;
}
export async function capture(fn) {
  try {
    await fn();
    return null;
  } catch (error) {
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
}
export function callsOf(fn) {
  return calls.filter(call => call.fn === fn).map(({ fn: _fn, ...rest }) => rest);
}
export function makeTable(spec = {}) {
  return {
    queries: ["omp-context=1"],
    boundModule: { default: { bound: true } },
    resolve(specifier, referrer, type, user) {
      calls.push({ fn: "resolve", specifier, referrer, type, user });
      return spec.resolve ? spec.resolve(specifier, referrer, type, user) : null;
    },
    load(key, user, text) {
      calls.push({ fn: "load", key, text });
      return null;
    },
    require(key) {
      calls.push({ fn: "require", key });
      log.push("table.require " + key);
      const fn = createRequire(plainOf(key));
      requires.set(key, fn);
      return fn;
    },
    compiled(key, text, source, ...reach) {
      calls.push({ fn: "compiled", key, text, reach });
    },
    builtin(key, text, line, column) {
      calls.push({ fn: "builtin", key, text, line, column });
      return false;
    },
    keyOf(path) {
      calls.push({ fn: "keyOf", path });
      return null;
    },
  };
}
`;

/** One JSON line a child printed; each test checks the fields it reads with the assertion that reads them. */
type Rec = { readonly [key: string]: unknown };
type Run = { record: Rec; stderr: string; exitCode: number | null };
type Pair = { twin: () => Run; cap: () => Run };

async function run(cwd: string, file: string, exe = bunExe()): Promise<Run> {
  await using proc = Bun.spawn({ cmd: [exe, file], cwd, env: bunEnv, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  const records = stdout
    .split("\n")
    .filter(line => line.startsWith("{"))
    .map((line): Rec => JSON.parse(line));
  if (records.length === 0) throw new Error(`${file} wrote no record (exit code ${exitCode}):\n${stderr}`);
  return { record: records[records.length - 1], stderr, exitCode };
}

/** Runs the twin and the capability child at once; each getter throws what its child threw. */
async function pair(files: Record<string, string>): Promise<Pair> {
  using dir = tempDir("load-require", { "observe.mjs": observe, ...files });
  const [t, c] = await Promise.allSettled([
    run(String(dir), "twin.mjs", await officialTwinExe()),
    run(String(dir), "cap.mjs"),
  ]);
  const settled = (result: PromiseSettledResult<Run>) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  };
  return { twin: () => settled(t), cap: () => settled(c) };
}

const dep = `module.exports = { dep: true };\n`;

describe.concurrent("an ES module under a registered key using", () => {
  const module = [
    `import { log } from "./observe.mjs";`,
    `log.push("body");`,
    `export const free = require;`,
    `export const kind = typeof require;`,
    `export const meta = import.meta.require;`,
    `export const metaKeys = Reflect.ownKeys(import.meta).map(String);`,
    `export const resolved = require.resolve("./dep.cjs");`,
    `export const dep = require("./dep.cjs");`,
    `export const cached = Object.keys(require.cache).includes(resolved);`,
    `export function boom() {`,
    `  if (typeof require === "function") throw new Error("after typeof require");`,
    `}`,
    ``,
  ].join("\n");
  const outcome = `{
    kind: ns.kind,
    freeIsMeta: ns.free === ns.meta,
    metaKeys: ns.metaKeys,
    resolved: ns.resolved,
    dep: ns.dep,
    cached: ns.cached,
    error: await capture(() => ns.boom()),
    order: log,
  }`;
  let shared: Promise<Pair> | undefined;
  const result = () =>
    (shared ??= pair({
      "dep.cjs": dep,
      "m.mjs": module,
      "twin.mjs": `
        import { capture, log, report } from "./observe.mjs";
        const ns = await import(import.meta.dir + "/m.mjs");
        report(${outcome});
      `,
      "cap.mjs": `
        import { registerLoad } from "bun:loader";
        import { callsOf, capture, log, makeTable, report, requires } from "./observe.mjs";
        registerLoad(makeTable());
        const key = import.meta.dir + "/m.mjs?omp-context=1";
        const ns = await import(key);
        report({
          ...${outcome},
          freeIsTable: ns.free === requires.get(key),
          metaIsTable: ns.meta === requires.get(key),
          requires: callsOf("require"),
        });
      `,
    }));
  const key = `<dir>/m.mjs?${Q}`;

  test("a free require gets table.require(key)'s function, asked once and before the body runs", async () => {
    const pairResult = await result();
    expect(pairResult.twin().record).toMatchObject({ dep: { dep: true }, order: ["body"] });
    const cap = pairResult.cap();
    expect(cap.record).toMatchObject({
      freeIsTable: true,
      requires: [{ key }],
      order: [`table.require ${key}`, "body"],
      dep: { dep: true },
    });
    expect(cap.exitCode).toBe(0);
  });

  test("typeof require, with every compared position equal to native", async () => {
    const pairResult = await result();
    const twin = pairResult.twin();
    expect(twin.record).toMatchObject({
      kind: "function",
      error: { message: "after typeof require", at: "<dir>/m.mjs" },
    });
    const cap = pairResult.cap();
    const error = JSON.parse(JSON.stringify(cap.record.error).replaceAll(`?${Q}`, ""));
    const compared = { kind: cap.record.kind, error };
    expect(isDebug ? withoutDebugFrames(compared, DEBUG_FRAMES) : compared).toEqual({
      kind: twin.record.kind,
      error: twin.record.error,
    });
    expect(cap.record.error).toMatchObject({ at: key, sourceURL: key });
    expect(cap.exitCode).toBe(0);
  });

  test("import.meta.require gets the same function, and import.meta keeps its own property names", async () => {
    const pairResult = await result();
    const twin = pairResult.twin();
    expect(twin.record).toHaveProperty("metaKeys");
    const cap = pairResult.cap();
    expect({
      metaIsTable: cap.record.metaIsTable,
      freeIsMeta: cap.record.freeIsMeta,
      metaKeys: cap.record.metaKeys,
    }).toEqual({
      metaIsTable: true,
      freeIsMeta: twin.record.freeIsMeta,
      metaKeys: twin.record.metaKeys,
    });
    expect(cap.exitCode).toBe(0);
  });

  test("require.resolve gives the plain-path result", async () => {
    const pairResult = await result();
    const twin = pairResult.twin();
    expect(twin.record.resolved).toBe("<dir>/dep.cjs");
    const cap = pairResult.cap();
    expect(cap.record.resolved).toBe(twin.record.resolved);
    expect(cap.exitCode).toBe(0);
  });

  test("require.cache holds what the require loaded", async () => {
    const pairResult = await result();
    const twin = pairResult.twin();
    expect(twin.record.cached).toBe(true);
    const cap = pairResult.cap();
    expect({ cached: cap.record.cached, dep: cap.record.dep }).toEqual({
      cached: twin.record.cached,
      dep: twin.record.dep,
    });
    expect(cap.exitCode).toBe(0);
  });
});

test("a debug run leaves out only the frame that a debug build adds, and every other frame stays compared", () => {
  const twin: StackFrame[] = [
    { fn: "boom", file: "<dir>/m.mjs", line: 11, column: 48 },
    { fn: "capture", file: "<dir>/observe.mjs", line: 25, column: 11 },
  ];
  const debugRun = (frames: StackFrame[]) => ({ error: { frames: [...frames, DEBUG_FRAMES[0]] } });
  const compared = { error: { frames: twin } };
  expect(withoutDebugFrames(debugRun(twin), DEBUG_FRAMES)).toEqual(compared);
  const otherFrames = twin.flatMap((frame, n) => [
    twin.with(n, { ...frame, line: frame.line + 1 }),
    twin.with(n, { ...frame, column: frame.column + 1 }),
    twin.with(n, { ...frame, file: "<dir>/other.mjs" }),
    twin.with(n, { ...frame, fn: "other" }),
    twin.toSpliced(n, 1),
    twin.toSpliced(n, 0, { ...frame, fn: "added" }),
  ]);
  for (const frames of otherFrames) expect(withoutDebugFrames(debugRun(frames), DEBUG_FRAMES)).not.toEqual(compared);
  const unnamed = DEBUG_FRAMES.flatMap(debug => [
    { ...debug, line: debug.line + 1 },
    { ...debug, column: debug.column + 1 },
    { ...debug, file: "<dir>/other.mjs" },
    { ...debug, fn: "other" },
  ]);
  for (const frame of unnamed)
    expect(withoutDebugFrames({ error: { frames: [...twin, frame] } }, DEBUG_FRAMES)).not.toEqual(compared);
});

test.concurrent("one module record reached twice asks table.require once", async () => {
  const reach = (suffix: string) => `
    const first = await import(import.meta.dir + "/m.mjs${suffix}");
    const second = await import(import.meta.dir + "/m.mjs${suffix}");
    const viaOther = await import(import.meta.dir + "/n.mjs${suffix}");
    const outcome = {
      bodies: log.filter(entry => entry === "body m").length,
      sameRecord: first === second && first.req === viaOther.req,
    };
  `;
  const result = await pair({
    "dep.cjs": dep,
    "m.mjs": `import { log } from "./observe.mjs";\nlog.push("body m");\nexport const req = require;\n`,
    "n.mjs": `import { req } from "./m.mjs";\nexport { req };\n`,
    "twin.mjs": `
      import { log, report } from "./observe.mjs";
      ${reach("")}
      report(outcome);
    `,
    "cap.mjs": `
      import { registerLoad } from "bun:loader";
      import { callsOf, log, makeTable, report, requires } from "./observe.mjs";
      const m = import.meta.dir + "/m.mjs?omp-context=1";
      registerLoad(makeTable({ resolve: specifier => (specifier === "./m.mjs" ? { key: m } : null) }));
      ${reach("?omp-context=1")}
      report({ ...outcome, isTable: first.req === requires.get(m), requiresOfM: callsOf("require").filter(call => call.key === m) });
    `,
  });
  const twin = result.twin();
  expect(twin.record).toEqual({ bodies: 1, sameRecord: true });
  const cap = result.cap();
  expect(cap.record).toEqual({ ...twin.record, isTable: true, requiresOfM: [{ key: `<dir>/m.mjs?${Q}` }] });
  expect(cap.exitCode).toBe(0);
});

test.concurrent("a module with no registered key keeps Bun's own require", async () => {
  const module = [
    `export const req = require;`,
    `export const kind = typeof require;`,
    `export const resolved = require.resolve("./dep.cjs");`,
    `export const dep = require("./dep.cjs");`,
    `export const sameAsMeta = require === import.meta.require;`,
    ``,
  ].join("\n");
  const outcome = `{ kind: ns.kind, resolved: ns.resolved, dep: ns.dep, sameAsMeta: ns.sameAsMeta }`;
  const result = await pair({
    "dep.cjs": dep,
    "m.mjs": module,
    "twin.mjs": `
      import { report } from "./observe.mjs";
      const ns = await import(import.meta.dir + "/m.mjs");
      report(${outcome});
    `,
    "cap.mjs": `
      import { registerLoad } from "bun:loader";
      import { calls, makeTable, report, requires } from "./observe.mjs";
      registerLoad(makeTable());
      const ns = await import(import.meta.dir + "/m.mjs");
      report({ ...${outcome}, isTable: [...requires.values()].includes(ns.req), calls });
    `,
  });
  const twin = result.twin();
  expect(twin.record).toMatchObject({ kind: "function", resolved: "<dir>/dep.cjs", dep: { dep: true } });
  const cap = result.cap();
  expect(cap.record).toEqual({ ...twin.record, isTable: false, calls: [] });
  expect(cap.exitCode).toBe(0);
});
