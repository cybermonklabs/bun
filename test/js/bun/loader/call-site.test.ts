// call-site: a `process.getBuiltinModule` call from a module under a registered key asks `table.builtin`
// with the key, the number of the text the calling frame runs, and the line and column a stack trace
// shows for that frame; an owned call with `module` or `node:module` gets the default export of the
// table's bound record, and every other call gets Bun's own result. Each case runs a native twin (the
// same files loaded by Bun's own `import` or `require`, no table registered, `process.getBuiltinModule`
// watched to record the frame below each call) and the capability child, each in its own process, and
// compares what they print.
//
// Every owned call here stays outside tail position as Bun runs it: Bun's runtime transpile turns
// `const m = <call>; return m;` into `return <call>;`, a tail call in strict code, so an owned call is a
// module-level const, a call inside an argument or a const read twice. The tail forms are written as
// tail calls on purpose.
import { describe, expect, test } from "bun:test";
import { bunEnv, bunExe, tempDir } from "harness";
import { officialTwinExe } from "./hook-answer-matrix";

const Q = "omp-context=1";
const R_QUERY = "omp-context=2";

// Shared by both children. The capability child registers recording tables; the twin watches
// process.getBuiltinModule. Each child prints one JSON line with the temporary directory replaced by
// "<dir>".
const HELPER = String.raw`
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname } from "node:path";
import { pathToFileURL } from "node:url";

export const QUERY = "omp-context=1";
export const dir = import.meta.dir;
export const at = name => dir + "/" + name;
export const key = (name, query = QUERY) => at(name) + "?" + query;
export const read = path => readFileSync(path, "utf8");
export const nodeRequire = createRequire(at("h.mjs"));

export function rel(value) {
  return JSON.parse(JSON.stringify(value ?? null, (_, v) => (typeof v === "string" ? v.replaceAll(dir, "<dir>") : v)));
}

export function emit(record) {
  process.stdout.write("\n" + JSON.stringify(rel(record)) + "\n");
}

// The name of the entry of named that value is, by identity; an array item by item; a string by the
// text of an entry, for a result passed through String(); a function by its text; else its type.
export function which(value, named) {
  if (Array.isArray(value)) return value.map(item => which(item, named));
  for (const [name, candidate] of Object.entries(named)) {
    if (value === candidate) return name;
    if (typeof value === "string" && value === String(candidate)) return "String(" + name + ")";
  }
  return typeof value === "function" ? String(value) : typeof value;
}

// eval and new Function frames carry the caller's file URL; frames of builtin code carry no path.
const positioned = /^\s*at (?:.* \()?(?:file:\/\/)?(\/.*?):(\d+):(\d+)\)?$/;

// The twin's record of each call: the first frame with a file position below the call, as a stack
// trace shows it, which is the frame the capability reads.
export function watch() {
  const sites = [];
  const original = process.getBuiltinModule;
  process.getBuiltinModule = function watchedGetBuiltinModule(id) {
    const lines = String(new Error().stack).split("\n");
    const below = lines.slice(lines.findIndex(line => line.includes("watchedGetBuiltinModule")) + 1);
    const match = below.map(line => positioned.exec(line)).find(Boolean);
    sites.push(match ? { file: match[1], line: +match[2], column: +match[3] } : null);
    return original.call(process, id);
  };
  return sites;
}

// A load table that records every call it receives. load answers null, so Bun reads each key's file
// and gives its bytes to compiled; resolve binds module and node:module to the bound record and sends
// each specifier of keyed to that file's key in this load; require gives the bound record for module
// and node:module, as the loader's require does; builtin answers owns when it is a boolean, else
// whether the ask is one of the listed sites, each { file, query?, text, line, column }.
export function recordingTable(loader, options = {}) {
  const query = options.query ?? QUERY;
  const bound = { bound: query };
  const owns = options.owns ?? [];
  const keyed = options.keyed ?? {};
  const held = Array.isArray(owns)
    ? new Set(owns.map(site => [key(site.file, site.query ?? query), site.text, site.line, site.column].join(" ")))
    : null;
  const calls = [];
  loader.registerLoad({
    queries: [query],
    boundModule: { default: bound },
    resolve(specifier, referrer, type, user) {
      calls.push({ fn: "resolve", specifier, referrer, type, user });
      if (specifier === "module" || specifier === "node:module") return { boundModule: true };
      return specifier in keyed ? { key: key(keyed[specifier], query) } : null;
    },
    load(k, user, text) {
      calls.push({ fn: "load", key: k, text });
      return null;
    },
    require(k) {
      calls.push({ fn: "require", key: k });
      const real = createRequire(k.slice(0, k.indexOf("?")));
      const require = id => (id === "module" || id === "node:module" ? bound : real(id));
      return Object.assign(require, { resolve: real.resolve, cache: real.cache });
    },
    compiled(k, text, source, ...reach) {
      calls.push({ fn: "compiled", key: k, text, source, reach });
    },
    keyOf(path) {
      calls.push({ fn: "keyOf", path });
      return null;
    },
    builtin(k, text, line, column) {
      calls.push({ fn: "builtin", key: k, text, line, column });
      return held ? held.has([k, text, line, column].join(" ")) : owns;
    },
  });
  const of = fn => calls.filter(call => call.fn === fn).map(({ fn: _, ...rest }) => rest);
  return { bound, of };
}

// Calls a module function as Bun's own loading calls it: this is the record, then exports, require,
// module, __filename, __dirname and, when Bun passes six, import.meta.
export function callModule(result, file) {
  const module = { exports: {}, id: file, filename: file, loaded: false, children: [] };
  const args = [module.exports, createRequire(file), module, file, dirname(file)];
  if (result.argumentCount === 6) {
    args.push({ url: pathToFileURL(file).href, path: file, dir: dirname(file), file: basename(file), filename: file, dirname: dirname(file) });
  }
  result.fn.apply(module, args);
  return module.exports;
}

export function callHost(fn, how) {
  let result;
  if (how === "new") {
    result = new fn();
  } else {
    result = fn();
  }
  return result;
}

// Brings caller to JavaScriptCore's DFG tier: calls that warm caller and its callee for the baseline
// tier, then optimizeNextInvocation and calls until the DFG count moves, for a bounded number of rounds.
// The DFG compiles on its own thread and signals nothing to await, so each round polls its count after
// a short pause in which a compile on a slow build can finish.
export async function tierUp(caller, jsc) {
  for (let i = 0; i < 1500; i++) caller("node:module");
  jsc.optimizeNextInvocation(caller);
  for (let round = 0; round < 300 && jsc.numberOfDFGCompiles(caller) < 1; round++) {
    for (let i = 0; i < 200; i++) caller("node:module");
    await Bun.sleep(1);
  }
  return jsc.numberOfDFGCompiles(caller);
}
`;

type Site = { line: number; column: number };
type Seen = { file: string; line: number; column: number };
type Rec = { readonly [key: string]: unknown };
type Run = { record: Rec; stderr: string; exitCode: number | null };

async function run(cwd: string, file: string, exe = bunExe()): Promise<Run> {
  await using proc = Bun.spawn({ cmd: [exe, file], cwd, env: bunEnv, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  const records = stdout.split("\n").filter(line => line.startsWith("{"));
  if (records.length === 0) throw new Error(`${file} wrote no record (exit code ${exitCode}):\n${stderr}`);
  return { record: JSON.parse(records[records.length - 1]), stderr, exitCode };
}

/** Runs the twin and the capability child at once; each getter throws what its child threw. */
async function pair(files: Record<string, string>, cap: string, twin: string) {
  using dir = tempDir("call-site", { "h.mjs": HELPER, ...files, "cap.mjs": cap, "twin.mjs": twin });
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

/**
 * Removes each ⟦name⟧ marker from `template` and gives the text and each marker's line and column,
 * 1-based and in UTF-16 code units, as Bun reports them. A marker sits where Bun reports the call: in a
 * transpiled file at the start of the callee's last name (the property, the subscript string, the
 * binding, `call` or `apply`), since the source map gives the segment at or before the call's `(`; in
 * text Bun runs untranspiled, at the `(` itself.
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

/** Where the twin's stack trace shows a frame of `file`. */
const siteIn = (file: string, site: Site) => ({ file: `<dir>/${file}`, line: site.line, column: site.column });

/** The ask that the capability child's table records for a frame of `file` that runs the key's first text. */
const asked = (file: string, site: Site, query = Q) => ({ key: `<dir>/${file}?${query}`, text: 1, line: site.line, column: site.column });

/** The table entry that owns a site of `file`'s first text. */
const owned = (file: string, site: Site, query?: string) => ({ file, query, text: 1, line: site.line, column: site.column });

/**
 * The asks a table records for frames the twin's stack trace showed: one for each frame in a module
 * under a key of the load, with that key's text number, and none for a frame of host code.
 */
function asksAt(sites: Seen[], texts: { key: string; text: number }[]) {
  const byKey = new Map(texts.map(({ key, text }) => [key, text]));
  return sites.flatMap(({ file, line, column }) => {
    const key = `${file}?${Q}`;
    return byKey.has(key) ? [{ key, text: byKey.get(key), line, column }] : [];
  });
}

const CAP_HEAD = `import * as loader from "bun:loader";
import BunModule from "node:module";
import BunPath from "node:path";
import * as h from "./h.mjs";
`;

const TWIN_HEAD = `import BunModule from "node:module";
import BunPath from "node:path";
import * as h from "./h.mjs";
const sites = h.watch();
`;

interface Imported {
  name: string;
  exports: string[];
  /** false imports the file by its plain path in the capability child too. */
  keyed?: false;
}

/**
 * Both children import each file in order, the capability child under the key unless `keyed` is false,
 * and print which value each listed export is. The capability child's one table owns `owns`.
 */
function importCase(o: { files: Record<string, string>; imports: Imported[]; owns: unknown; keyed?: Record<string, string> }) {
  const imports = JSON.stringify(o.imports);
  const cap =
    CAP_HEAD +
    `const t = h.recordingTable(loader, { owns: ${JSON.stringify(o.owns)}, keyed: ${JSON.stringify(o.keyed ?? {})} });
const named = { bound: t.bound, bun: BunModule, "bun node:path": BunPath };
const results = {};
for (const { name, exports, keyed } of ${imports}) {
  const ns = await import(keyed === false ? h.at(name) : h.key(name));
  results[name] = Object.fromEntries(exports.map(e => [e, h.which(ns[e], named)]));
}
h.emit({ results, loads: t.of("load"), asks: t.of("builtin") });
`;
  const twin =
    TWIN_HEAD +
    `const named = { bun: BunModule, "bun node:path": BunPath };
const results = {};
for (const { name, exports } of ${imports}) {
  const ns = await import(h.at(name));
  results[name] = Object.fromEntries(exports.map(e => [e, h.which(ns[e], named)]));
}
h.emit({ results, sites });
`;
  return pair(o.files, cap, twin);
}

type Fixture = { name: string; text: string; sites: Site[]; cap: unknown; twin: unknown };

// The probe's file kinds: each fixture is the kind's head lines, the code, then the exports.
const kinds: Record<string, string[]> = {
  ".mjs": [`const probeKind = "mjs";`],
  ".js": [`const probeKind = "js";`],
  ".ts": [`type ProbeKind = string;`, `const probeKind: ProbeKind = "ts";`],
  ".tsx": [`/** @jsxRuntime classic */`, `/** @jsx h */`, `const h = (..._args: unknown[]) => null;`, `const probeKind = <b id="tsx" />;`],
};

function formFixture(
  ext: string,
  base: string,
  code: string,
  o: { order?: string[]; proc?: boolean; cap?: unknown; twin?: unknown } = {},
): Fixture {
  const head = [...(o.proc ? [`import proc from "node:process";`] : []), ...kinds[ext]];
  const { text, at } = place([...head, code, `export { probeKind, m };`, ``].join("\n"));
  return { name: base + ext, text, sites: (o.order ?? ["S"]).map(name => at[name]), cap: o.cap ?? "bound", twin: o.twin ?? "bun" };
}

/**
 * Module-level fixtures whose every marked call the table owns: each call is asked once, in call
 * order, with the key, the text's number and the position the twin's stack trace shows, and its result
 * is the bound record's default export.
 */
async function expectOwnedAtSites(fixtures: Fixture[]) {
  const result = await importCase({
    files: Object.fromEntries(fixtures.map(f => [f.name, f.text])),
    imports: fixtures.map(f => ({ name: f.name, exports: ["m"] })),
    owns: fixtures.flatMap(f => f.sites.map(site => owned(f.name, site))),
  });
  const twin = result.twin();
  expect(twin.record).toEqual({
    results: Object.fromEntries(fixtures.map(f => [f.name, { m: f.twin }])),
    sites: fixtures.flatMap(f => f.sites.map(site => siteIn(f.name, site))),
  });
  expect(twin.exitCode).toBe(0);
  const cap = result.cap();
  expect(cap.record).toEqual({
    results: Object.fromEntries(fixtures.map(f => [f.name, { m: f.cap }])),
    loads: fixtures.map(f => ({ key: `<dir>/${f.name}?${Q}`, text: 1 })),
    asks: fixtures.flatMap(f => f.sites.map(site => asked(f.name, site))),
  });
  expect(cap.exitCode).toBe(0);
}

// R1's calling forms, as the probe wrote them, on one line and across lines.
const forms: { label: string; variants: { base: string; one: string; multi: string; proc?: boolean }[] }[] = [
  {
    label: "dot",
    variants: [{ base: "dot", one: `const m = process.⟦S⟧getBuiltinModule("module");`, multi: `const m = process\n  .⟦S⟧getBuiltinModule(\n    "module",\n  );` }],
  },
  {
    label: "computed member",
    variants: [
      { base: "computed-member", one: `const m = process[⟦S⟧"getBuiltinModule"]("module");`, multi: `const m = process[\n  ⟦S⟧"getBuiltinModule"\n](\n  "module",\n);` },
    ],
  },
  {
    label: "destructured",
    variants: [
      {
        base: "destructured",
        one: `const { getBuiltinModule } = process; const m = ⟦S⟧getBuiltinModule("module");`,
        multi: `const {\n  getBuiltinModule,\n} = process;\nconst m = ⟦S⟧getBuiltinModule(\n  "module",\n);`,
      },
    ],
  },
  {
    label: "once-assigned binding (const, let and var)",
    variants: ["const", "let", "var"].map(declaration => ({
      base: `${declaration}-binding`,
      one: `${declaration} g = process.getBuiltinModule; const m = ⟦S⟧g("module");`,
      multi: `${declaration} g =\n  process.getBuiltinModule;\nconst m = ⟦S⟧g(\n  "module",\n);`,
    })),
  },
  {
    label: "`.call`",
    variants: [
      {
        base: "call",
        one: `const m = process.getBuiltinModule.⟦S⟧call(process, "module");`,
        multi: `const m = process.getBuiltinModule\n  .⟦S⟧call(\n    process,\n    "module",\n  );`,
      },
    ],
  },
  {
    label: "`.apply`",
    variants: [
      {
        base: "apply",
        one: `const m = process.getBuiltinModule.⟦S⟧apply(process, ["module"]);`,
        multi: `const m = process.getBuiltinModule\n  .⟦S⟧apply(\n    process,\n    ["module"],\n  );`,
      },
    ],
  },
  {
    label: "globalThis.process",
    variants: [
      {
        base: "globalThis-process",
        one: `const m = globalThis.process.⟦S⟧getBuiltinModule("module");`,
        multi: `const m = globalThis\n  .process\n  .⟦S⟧getBuiltinModule(\n    "module",\n  );`,
      },
    ],
  },
  {
    label: "the default export of node:process",
    variants: [
      { base: "node-process-default", proc: true, one: `const m = proc.⟦S⟧getBuiltinModule("module");`, multi: `const m = proc\n  .⟦S⟧getBuiltinModule(\n    "module",\n  );` },
    ],
  },
  {
    label: "process?.getBuiltinModule(…)",
    variants: [
      { base: "optional-base", one: `const m = process?.⟦S⟧getBuiltinModule("module");`, multi: `const m = process\n  ?.⟦S⟧getBuiltinModule(\n    "module",\n  );` },
    ],
  },
  {
    label: "process.getBuiltinModule?.(…)",
    variants: [
      { base: "optional-call", one: `const m = process.⟦S⟧getBuiltinModule?.("module");`, multi: `const m = process\n  .⟦S⟧getBuiltinModule?.(\n    "module",\n  );` },
    ],
  },
];

describe.concurrent("each calling form R1 lists, at module level of a module under a registered key, on one line and across lines", () => {
  for (const form of forms) {
    for (const ext of Object.keys(kinds)) {
      test(`${form.label} in ${ext}`, async () => {
        await expectOwnedAtSites(
          form.variants.flatMap(variant => [
            formFixture(ext, `${variant.base}.one-line`, variant.one, { proc: variant.proc }),
            formFixture(ext, `${variant.base}.across-lines`, variant.multi, { proc: variant.proc }),
          ]),
        );
      });
    }
  }
});

describe.concurrent("call layouts under a registered key", () => {
  const allKinds = (base: string, code: string, o: Parameters<typeof formFixture>[3] = {}) =>
    Object.keys(kinds).map(ext => formFixture(ext, base, code, o));

  test("two calls on one line, left call first, in .mjs, .js, .ts and .tsx", async () => {
    await expectOwnedAtSites(
      allKinds("dot.two-on-one-line", `const m = [process.⟦S1⟧getBuiltinModule("module"), process.⟦S2⟧getBuiltinModule("node:module")];`, {
        order: ["S1", "S2"],
        cap: ["bound", "bound"],
        twin: ["bun", "bun"],
      }),
    );
  });

  test("a call inside another's argument, which runs first, in .mjs, .js, .ts and .tsx", async () => {
    await expectOwnedAtSites(
      allKinds(
        "dot.inside-argument",
        `const m = String(process.⟦S2⟧getBuiltinModule(String(process.⟦S1⟧getBuiltinModule("module") && "module")));`,
        { order: ["S1", "S2"], cap: "String(bound)", twin: "String(bun)" },
      ),
    );
  });

  test("a call after non-ASCII text on the same line, its column counted in UTF-16 code units, in .mjs, .js, .ts and .tsx", async () => {
    await expectOwnedAtSites(allKinds("dot.after-non-ascii", `const s = "héllo — ✓ 😀"; const m = process.⟦S⟧getBuiltinModule("module");`));
  });

  test("a call around an erased TypeScript wrapper of process (as, satisfies, ! and <T>), in .ts and .tsx", async () => {
    const wrappers = [
      { base: "dot.ts-as", exts: [".ts", ".tsx"], code: `const m = (process as any).⟦S⟧getBuiltinModule("module");` },
      { base: "dot.ts-satisfies", exts: [".ts", ".tsx"], code: `const m = (process satisfies object).⟦S⟧getBuiltinModule("module");` },
      { base: "dot.ts-non-null", exts: [".ts", ".tsx"], code: `const m = process!.⟦S⟧getBuiltinModule("module");` },
      // .tsx parses <any> as JSX.
      { base: "dot.ts-angle-bracket", exts: [".ts"], code: `const m = (<any>process).⟦S⟧getBuiltinModule("module");` },
    ];
    await expectOwnedAtSites(wrappers.flatMap(({ base, exts, code }) => exts.map(ext => formFixture(ext, base, code))));
  });

  test("a CommonJS body under a multi-line wrapper start, compiled by compileCommonJS with that start: each owned call is asked at the position Bun reports under the start", async () => {
    const start = "(function (exports, require, module, __filename, __dirname) {\n// user wrapper line 2\n// user wrapper line 3\n";
    const body = [
      `globalThis.__probeBodyRan = (globalThis.__probeBodyRan ?? 0) + 1;`,
      `const a = process.getBuiltinModule("module");`,
      `const b = process["getBuiltinModule"]("node:module");`,
      `const { getBuiltinModule } = process; const c = getBuiltinModule("module");`,
      `const d = process.getBuiltinModule.call(process, "module");`,
      `module.exports = { a, b, c, d };`,
      ``,
    ].join("\n");
    // Under this start Bun's require reach keeps the transpile's source map, so these are not the
    // file's own positions (2:19, 3:19, 4:49, 5:36); they are the ones Bun 1.4.5 reports for this body.
    const reported = [
      { line: 4, column: 66 },
      { line: 5, column: 19 },
      { line: 6, column: 31 },
      { line: 10, column: 42 },
    ];
    const cap =
      CAP_HEAD +
      `const t = h.recordingTable(loader, { owns: ${JSON.stringify(reported.map(site => owned("wrapped.cjs", site)))} });
const file = h.at("wrapped.cjs");
const compiled = loader.compileCommonJS({ key: h.key("wrapped.cjs"), source: h.read(file), loader: "js", reach: "require", wrapper: [${JSON.stringify(start)}, BunModule.wrapper[1]] });
const exports = h.callModule(compiled, file);
const named = { bound: t.bound, bun: BunModule };
h.emit({ text: compiled.text, results: h.which([exports.a, exports.b, exports.c, exports.d], named), asks: t.of("builtin") });
`;
    const twin =
      TWIN_HEAD +
      `BunModule.wrapper[0] = ${JSON.stringify(start)};
const exports = h.nodeRequire(h.at("wrapped.cjs"));
h.emit({ results: h.which([exports.a, exports.b, exports.c, exports.d], { bun: BunModule }), sites });
`;
    const result = await pair({ "wrapped.cjs": body }, cap, twin);
    const twinRun = result.twin();
    expect(twinRun.record).toEqual({ results: ["bun", "bun", "bun", "bun"], sites: reported.map(site => siteIn("wrapped.cjs", site)) });
    expect(twinRun.exitCode).toBe(0);
    const capRun = result.cap();
    expect(capRun.record).toEqual({
      text: 1,
      results: ["bound", "bound", "bound", "bound"],
      asks: reported.map(site => asked("wrapped.cjs", site)),
    });
    expect(capRun.exitCode).toBe(0);
  });
});

function callerSource(name: string, typed: boolean) {
  return [
    `function ${name}(fn${typed ? ": (() => unknown) & (new () => unknown)" : ""}, how${typed ? ": How" : ""})${typed ? ": unknown" : ""} {`,
    `  let result${typed ? ": unknown" : ""};`,
    `  if (how === "new") {`,
    `    result = new fn();`,
    `  } else {`,
    `    result = fn();`,
    `  }`,
    `  return result;`,
    `}`,
  ].join("\n");
}

const CONTROL = `const control = process.⟦control⟧getBuiltinModule("module");`;

const tailKinds = [
  {
    label: ".mjs",
    file: "tail.mjs",
    source: (define: string) => [`const yes = true;`, CONTROL, define, `export ${callerSource("callSame", false)}`, `export { control, tail };`, ``],
  },
  {
    label: ".ts",
    file: "tail.ts",
    source: (define: string) => [
      `type How = "call" | "new";`,
      `const yes: boolean = true;`,
      CONTROL,
      define,
      `export ${callerSource("callSame", true)}`,
      `export { control, tail };`,
      ``,
    ],
  },
  {
    label: `a "use strict" CommonJS body`,
    file: "tail.cjs",
    source: (define: string) => [`"use strict";`, `const yes = true;`, CONTROL, define, callerSource("callSame", false), `module.exports = { control, tail, callSame };`, ``],
  },
];

const tailForms = [
  { label: "concise arrow body", define: `const tail = () => process.getBuiltinModule("module");`, arrow: true },
  { label: "return in a strict function", define: `function tail() { return process.getBuiltinModule("module"); }` },
  { label: "return g.call(…)", define: `function tail() { const g = process.getBuiltinModule; return g.call(process, "module"); }` },
  { label: "return g.apply(…)", define: `function tail() { const g = process.getBuiltinModule; return g.apply(process, ["module"]); }` },
  { label: "conditional tail", define: `function tail() { return yes ? process.getBuiltinModule("module") : null; }` },
  { label: "logical tail", define: `function tail() { return yes && process.getBuiltinModule("module"); }` },
];

describe.concurrent("a tail form, whose site a table that holds no tail-position site never holds, gives Bun's own module whatever frame the engine keeps", () => {
  for (const form of tailForms) {
    for (const kind of tailKinds) {
      test(`${form.label} in ${kind.label}`, async () => {
        const { text, at } = place(kind.source(form.define).join("\n"));
        const file = JSON.stringify(kind.file);
        const hows = JSON.stringify(form.arrow ? ["call"] : ["call", "new"]);
        // A CommonJS body under a key is compiled by compileCommonJS, as the loader's route compiles it.
        const capLoad = kind.file.endsWith(".cjs")
          ? `const compiled = loader.compileCommonJS({ key: h.key(${file}), source: h.read(h.at(${file})), loader: "js", reach: "require", wrapper: null });
texts.push({ key: h.key(${file}), text: compiled.text });
const ns = h.callModule(compiled, h.at(${file}));`
          : `const ns = await import(h.key(${file}));`;
        const cap =
          CAP_HEAD +
          `const t = h.recordingTable(loader, { owns: ${JSON.stringify([owned(kind.file, at.control)])} });
const texts = [];
${capLoad}
const { callOther } = await import(h.key("caller.mjs"));
texts.push(...t.of("load"));
const controlAsks = t.of("builtin");
const named = { bound: t.bound, bun: BunModule };
const runs = [];
for (const how of ${hows}) {
  for (const [caller, call] of Object.entries({ same: ns.callSame, other: callOther, host: h.callHost })) {
    const before = t.of("builtin").length;
    const result = h.which(call(ns.tail, how), named);
    runs.push({ caller, how, result, asks: t.of("builtin").slice(before) });
  }
}
h.emit({ control: h.which(ns.control, named), controlAsks, texts, tail: String(ns.tail), runs });
`;
        const twin =
          TWIN_HEAD +
          `const ns = ${kind.file.endsWith(".cjs") ? `h.nodeRequire(h.at(${file}))` : `await import(h.at(${file}))`};
const { callOther } = await import(h.at("caller.mjs"));
const controlSites = sites.splice(0);
const runs = [];
for (const how of ${hows}) {
  for (const [caller, call] of Object.entries({ same: ns.callSame, other: callOther, host: h.callHost })) {
    const result = h.which(call(ns.tail, how), { bun: BunModule });
    runs.push({ caller, how, result, sites: sites.splice(0) });
  }
}
h.emit({ control: h.which(ns.control, { bun: BunModule }), controlSites, tail: String(ns.tail), runs });
`;
        const result = await pair({ [kind.file]: text, "caller.mjs": `export ${callerSource("callOther", false)}\n` }, cap, twin);
        const twinRun = result.twin();
        const { runs, ...twinRest } = twinRun.record;
        const twinRuns = runs as { caller: string; how: string; result: string; sites: Seen[] }[];
        expect(twinRest).toEqual({ control: "bun", controlSites: [siteIn(kind.file, at.control)], tail: expect.any(String) });
        expect(twinRuns.map(({ result, sites }) => ({ result, frames: sites.length }))).toEqual(twinRuns.map(() => ({ result: "bun", frames: 1 })));
        expect(twinRun.exitCode).toBe(0);
        const capRun = result.cap();
        const { texts, ...capRest } = capRun.record;
        const capTexts = texts as { key: string; text: number }[];
        expect(capTexts.toSorted((a, b) => a.key.localeCompare(b.key))).toEqual([
          { key: `<dir>/caller.mjs?${Q}`, text: 1 },
          { key: `<dir>/${kind.file}?${Q}`, text: 1 },
        ]);
        expect(capRest).toEqual({
          control: "bound",
          controlAsks: [asked(kind.file, at.control)],
          tail: twinRest.tail,
          runs: twinRuns.map(({ caller, how, sites }) => ({ caller, how, result: "bun", asks: asksAt(sites, capTexts) })),
        });
        expect(capRun.exitCode).toBe(0);
      });
    }
  }
});

describe.concurrent("table.builtin and the frame it is asked for", () => {
  const ownedModule = place(
    [
      `import nodeModule from "node:module";`,
      `const viaModule = process.⟦module⟧getBuiltinModule("module");`,
      `const viaNodeModule = process.⟦nodeModule⟧getBuiltinModule("node:module");`,
      `const viaPath = process.⟦path⟧getBuiltinModule("node:path");`,
      `const viaRequire = require("module");`,
      `export { nodeModule, viaModule, viaNodeModule, viaPath, viaRequire };`,
      ``,
    ].join("\n"),
  );
  const { at } = ownedModule;
  const imports = [{ name: "owned.mjs", exports: ["nodeModule", "viaModule", "viaNodeModule", "viaPath", "viaRequire"] }];
  const twinResults = { "owned.mjs": { nodeModule: "bun", viaModule: "bun", viaNodeModule: "bun", viaPath: "bun node:path", viaRequire: "bun" } };
  const twinSites = [siteIn("owned.mjs", at.module), siteIn("owned.mjs", at.nodeModule), siteIn("owned.mjs", at.path)];
  // Whether Bun asks the table about a call for another builtin is left open; its result is Bun's own either way.
  const withoutPath = (asks: unknown) => (asks as Site[]).filter(ask => !(ask.line === at.path.line && ask.column === at.path.column));

  test(`table.builtin answering true: an owned call with module and with node:module gives the bound record's default export, the object an import of node:module and table.require(key)("module") give; one with node:path gives Bun's own`, async () => {
    const result = await importCase({
      files: { "owned.mjs": ownedModule.text },
      imports,
      owns: [owned("owned.mjs", at.module), owned("owned.mjs", at.nodeModule), owned("owned.mjs", at.path)],
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ results: twinResults, sites: twinSites });
    expect(twin.exitCode).toBe(0);
    const cap = result.cap();
    expect(cap.record.results).toEqual({
      "owned.mjs": { nodeModule: "bound", viaModule: "bound", viaNodeModule: "bound", viaPath: "bun node:path", viaRequire: "bound" },
    });
    expect(cap.record.loads).toEqual([{ key: `<dir>/owned.mjs?${Q}`, text: 1 }]);
    expect(withoutPath(cap.record.asks)).toEqual([asked("owned.mjs", at.module), asked("owned.mjs", at.nodeModule)]);
    expect(cap.exitCode).toBe(0);
  });

  test("table.builtin answering false: the same calls give Bun's own module, asked at the same sites", async () => {
    const result = await importCase({ files: { "owned.mjs": ownedModule.text }, imports, owns: false });
    const twin = result.twin();
    expect(twin.record).toEqual({ results: twinResults, sites: twinSites });
    expect(twin.exitCode).toBe(0);
    const cap = result.cap();
    expect(cap.record.results).toEqual({
      "owned.mjs": { nodeModule: "bound", viaModule: "bun", viaNodeModule: "bun", viaPath: "bun node:path", viaRequire: "bound" },
    });
    expect(cap.record.loads).toEqual([{ key: `<dir>/owned.mjs?${Q}`, text: 1 }]);
    expect(withoutPath(cap.record.asks)).toEqual([asked("owned.mjs", at.module), asked("owned.mjs", at.nodeModule)]);
    expect(cap.exitCode).toBe(0);
  });

  test("a call from a module under no key gets Bun's own module and asks no table, while a table that owns every site is registered", async () => {
    const result = await importCase({
      files: { "owned.mjs": ownedModule.text },
      imports: imports.map(i => ({ ...i, keyed: false as const })),
      owns: true,
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ results: twinResults, sites: twinSites });
    expect(twin.exitCode).toBe(0);
    const cap = result.cap();
    expect(cap.record).toEqual({ results: twinResults, loads: [], asks: [] });
    expect(cap.exitCode).toBe(0);
  });

  test("a call through Reflect.apply, at a site the table does not hold, gives Bun's own module, asked for the frame below the builtin", async () => {
    const { text, at } = place(
      [
        `const listed = process.⟦listed⟧getBuiltinModule("module");`,
        `const viaReflect = Reflect.⟦reflect⟧apply(process.getBuiltinModule, process, ["module"]);`,
        `export { listed, viaReflect };`,
        ``,
      ].join("\n"),
    );
    const result = await importCase({
      files: { "reflect.mjs": text },
      imports: [{ name: "reflect.mjs", exports: ["listed", "viaReflect"] }],
      owns: [owned("reflect.mjs", at.listed)],
    });
    const twin = result.twin();
    expect(twin.record).toEqual({
      results: { "reflect.mjs": { listed: "bun", viaReflect: "bun" } },
      sites: [siteIn("reflect.mjs", at.listed), siteIn("reflect.mjs", at.reflect)],
    });
    expect(twin.exitCode).toBe(0);
    const cap = result.cap();
    expect(cap.record).toEqual({
      results: { "reflect.mjs": { listed: "bound", viaReflect: "bun" } },
      loads: [{ key: `<dir>/reflect.mjs?${Q}`, text: 1 }],
      asks: [asked("reflect.mjs", at.listed), asked("reflect.mjs", at.reflect)],
    });
    expect(cap.exitCode).toBe(0);
  });

  // eval and new Function code runs untranspiled under the module's own URL, so its raw position can
  // equal an owned site of the module's text; each fixture puts an owned call at that position.
  test("a call in a direct eval inside a keyed module gets Bun's own module and no ask, although its position equals an owned site of the module", async () => {
    const { text, at } = place(
      [
        `const own_mod = process.⟦own⟧getBuiltinModule("module");`,
        `const viaEval = eval('process.getBuiltinModule("module")');`,
        `export { own_mod, viaEval };`,
        ``,
      ].join("\n"),
    );
    // The `(` of the call in the eval text, which has no source map.
    const evalSite = { line: 1, column: 25 };
    expect(at.own).toEqual(evalSite);
    const result = await importCase({
      files: { "evaled.mjs": text },
      imports: [{ name: "evaled.mjs", exports: ["own_mod", "viaEval"] }],
      owns: [owned("evaled.mjs", at.own)],
    });
    const twin = result.twin();
    expect(twin.record).toEqual({
      results: { "evaled.mjs": { own_mod: "bun", viaEval: "bun" } },
      sites: [siteIn("evaled.mjs", at.own), siteIn("evaled.mjs", evalSite)],
    });
    expect(twin.exitCode).toBe(0);
    const cap = result.cap();
    expect(cap.record).toEqual({
      results: { "evaled.mjs": { own_mod: "bound", viaEval: "bun" } },
      loads: [{ key: `<dir>/evaled.mjs?${Q}`, text: 1 }],
      asks: [asked("evaled.mjs", at.own)],
    });
    expect(cap.exitCode).toBe(0);
  });

  test("a call in new Function code inside a keyed module gets Bun's own module and no ask, although its position equals an owned site of the module", async () => {
    const { text, at } = place(
      [
        `const made = new Function('return process.getBuiltinModule("module")');`,
        `const viaFunction = made();`,
        `const ownAtColumn_32 = process.⟦own⟧getBuiltinModule("module");`,
        `export { viaFunction, ownAtColumn_32 };`,
        ``,
      ].join("\n"),
    );
    // JavaScriptCore puts the body on line 3 of "(function anonymous(\n) {\n<body>\n})"; the column is the call's `(`.
    const functionSite = { line: 3, column: 32 };
    expect(at.own).toEqual(functionSite);
    const result = await importCase({
      files: { "made.mjs": text },
      imports: [{ name: "made.mjs", exports: ["viaFunction", "ownAtColumn_32"] }],
      owns: [owned("made.mjs", at.own)],
    });
    const twin = result.twin();
    expect(twin.record).toEqual({
      results: { "made.mjs": { viaFunction: "bun", ownAtColumn_32: "bun" } },
      sites: [siteIn("made.mjs", functionSite), siteIn("made.mjs", at.own)],
    });
    expect(twin.exitCode).toBe(0);
    const cap = result.cap();
    expect(cap.record).toEqual({
      results: { "made.mjs": { viaFunction: "bun", ownAtColumn_32: "bound" } },
      loads: [{ key: `<dir>/made.mjs?${Q}`, text: 1 }],
      asks: [asked("made.mjs", at.own)],
    });
    expect(cap.exitCode).toBe(0);
  });
});

// The owned call's result is a const read twice, so Bun's transpile keeps the holder's frame.
const HOLDER = place(
  [`export function holder(id) {`, `  const m = process.⟦holder⟧getBuiltinModule(id);`, `  globalThis.__lastModule = m;`, `  return m;`, `}`, ``].join("\n"),
);

test.concurrent("a function that holds an owned call, called from another keyed module, is answered for the module that holds it", async () => {
  const result = await importCase({
    files: {
      "a.mjs": HOLDER.text,
      "b.mjs": `import { holder } from "./a.mjs";\nconst viaHolder = holder("module");\nexport { holder, viaHolder };\n`,
    },
    imports: [{ name: "b.mjs", exports: ["viaHolder", "holder"] }],
    owns: [owned("a.mjs", HOLDER.at.holder)],
    keyed: { "./a.mjs": "a.mjs" },
  });
  const twin = result.twin();
  expect(twin.record).toEqual({
    results: { "b.mjs": { viaHolder: "bun", holder: expect.stringMatching(/^function holder\(id\)/) } },
    sites: [siteIn("a.mjs", HOLDER.at.holder)],
  });
  expect(twin.exitCode).toBe(0);
  const cap = result.cap();
  const loads = cap.record.loads as { key: string; text: number }[];
  expect(loads.toSorted((a, b) => a.key.localeCompare(b.key))).toEqual([
    { key: `<dir>/a.mjs?${Q}`, text: 1 },
    { key: `<dir>/b.mjs?${Q}`, text: 1 },
  ]);
  expect({ results: cap.record.results, asks: cap.record.asks }).toEqual({
    results: { "b.mjs": { viaHolder: "bound", holder: (twin.record.results as Record<string, Rec>)["b.mjs"].holder } },
    asks: [asked("a.mjs", HOLDER.at.holder)],
  });
  expect(cap.exitCode).toBe(0);
});

describe.concurrent("a function of keyed text A holding an owned call, inlined into a caller that JavaScriptCore's DFG tier compiled", () => {
  const callerB = `import { holder } from "./holder.mjs";\nexport function callerB(id) {\n  const m = holder(id);\n  globalThis.__lastCaller = m;\n  return m;\n}\n`;
  const callerHost = `function callerHost(id) {\n  const m = holder(id);\n  globalThis.__lastCaller = m;\n  return m;\n}\n`;
  const cases = [
    { name: "inlined into a caller in keyed text B, is answered for A's text", cap: `const { callerB: caller } = await import(h.key("caller-b.mjs"));`, twin: `const { callerB: caller } = await import(h.at("caller-b.mjs"));` },
    { name: "inlined into a caller in host code, is answered for A's text", cap: `${callerHost}const caller = callerHost;`, twin: `${callerHost}const caller = callerHost;` },
  ];
  for (const c of cases) {
    test(c.name, async () => {
      const cap =
        `import * as jsc from "bun:jsc";\n` +
        CAP_HEAD +
        `const t = h.recordingTable(loader, { owns: ${JSON.stringify([owned("holder.mjs", HOLDER.at.holder)])}, keyed: { "./holder.mjs": "holder.mjs" } });
const { holder } = await import(h.key("holder.mjs"));
${c.cap}
const dfg = await h.tierUp(caller, jsc);
const before = t.of("builtin").length;
const result = h.which(caller("module"), { bound: t.bound, bun: BunModule });
h.emit({ dfg, result, asks: t.of("builtin").slice(before), loads: t.of("load"), holder: String(holder) });
`;
      const twin =
        `import * as jsc from "bun:jsc";\n` +
        TWIN_HEAD +
        `const { holder } = await import(h.at("holder.mjs"));
${c.twin}
const dfg = await h.tierUp(caller, jsc);
sites.splice(0);
const result = h.which(caller("module"), { bun: BunModule });
h.emit({ dfg, result, sites, holder: String(holder) });
`;
      const result = await pair({ "holder.mjs": HOLDER.text, "caller-b.mjs": callerB }, cap, twin);
      const twinRun = result.twin();
      expect(twinRun.record.dfg).toBeGreaterThanOrEqual(1);
      expect(twinRun.record).toMatchObject({ result: "bun", sites: [siteIn("holder.mjs", HOLDER.at.holder)] });
      expect(twinRun.exitCode).toBe(0);
      const capRun = result.cap();
      expect(capRun.record.dfg).toBeGreaterThanOrEqual(1);
      expect(capRun.record.loads).toContainEqual({ key: `<dir>/holder.mjs?${Q}`, text: 1 });
      expect(capRun.record).toMatchObject({ result: "bound", asks: [asked("holder.mjs", HOLDER.at.holder)], holder: twinRun.record.holder });
      expect(capRun.exitCode).toBe(0);
    });
  }
});

// The architect's ruling on a user replacement of process.getBuiltinModule that calls the original: the
// replacement's own call of Bun's function decides, by R1's rules for that code. Installed by host code,
// it gives Bun's own module in every form; in a graph file of another load, a call of the original
// outside tail position gives that load's module and a tail call Bun's own; the extension's own load
// never gets ownership through a replacement.
describe.concurrent("a strict user replacement of process.getBuiltinModule that calls the original, and an extension's listed call through it", () => {
  const EXT = place(`const m = process.⟦listed⟧getBuiltinModule("module");\nexport { m };\n`);
  const INSTALLERS = place(
    [
      `export function installTail() {`,
      `  const original = process.getBuiltinModule;`,
      `  process.getBuiltinModule = function getBuiltinModule(id) {`,
      `    "use strict";`,
      `    return original(id);`,
      `  };`,
      `  return original;`,
      `}`,
      `export function installPlain() {`,
      `  const original = process.getBuiltinModule;`,
      `  process.getBuiltinModule = function getBuiltinModule(id) {`,
      `    "use strict";`,
      `    const m = ⟦plain⟧original(id);`,
      `    globalThis.__lastModule = m;`,
      `    return m;`,
      `  };`,
      `  return original;`,
      `}`,
      ``,
    ].join("\n"),
  );
  const listed = EXT.at.listed;
  const plain = INSTALLERS.at.plain;
  const files = {
    "ext.mjs": EXT.text,
    "ext-plain.mjs": EXT.text,
    "ext-tail.mjs": EXT.text,
    "replace.mjs": INSTALLERS.text,
    "host-replace.mjs": INSTALLERS.text,
  };

  /**
   * Both children import the installers, host code's by its plain path or the other load's graph file
   * under that load's key, and for each run install one replacement, import the extension file under
   * the extension's load, and put the original back. Load E is the extension's, with `ownsE`; load R
   * installs the replacement in the graph-file cases, with `ownsR`.
   */
  async function replacementCase(o: { installer: "host-replace.mjs" | "replace.mjs"; runs: [string, string][]; ownsE: unknown; ownsR: unknown }) {
    const runs = JSON.stringify(o.runs);
    const cap =
      CAP_HEAD +
      `const E = h.recordingTable(loader, { owns: ${JSON.stringify(o.ownsE)} });
const R = h.recordingTable(loader, { owns: ${JSON.stringify(o.ownsR)}, query: ${JSON.stringify(R_QUERY)} });
const named = { "own load's bound": E.bound, "other load's bound": R.bound, bun: BunModule };
const installers = await import(${o.installer === "replace.mjs" ? `h.key("replace.mjs", ${JSON.stringify(R_QUERY)})` : `h.at("host-replace.mjs")`});
const runs = [];
for (const [install, ext] of ${runs}) {
  const original = installers[install]();
  const replacement = String(process.getBuiltinModule);
  const e = E.of("builtin").length;
  const r = R.of("builtin").length;
  const ns = await import(h.key(ext));
  process.getBuiltinModule = original;
  runs.push({ install, result: h.which(ns.m, named), replacement, asksE: E.of("builtin").slice(e), asksR: R.of("builtin").slice(r) });
}
h.emit({ runs });
`;
    const twin =
      TWIN_HEAD +
      `const installers = await import(h.at(${JSON.stringify(o.installer)}));
const runs = [];
for (const [install, ext] of ${runs}) {
  const original = installers[install]();
  const replacement = String(process.getBuiltinModule);
  sites.splice(0);
  const ns = await import(h.at(ext));
  process.getBuiltinModule = original;
  runs.push({ install, result: h.which(ns.m, { bun: BunModule }), replacement, sites: sites.splice(0) });
}
h.emit({ runs });
`;
    const result = await pair(files, cap, twin);
    const runsOf = ({ record, exitCode }: Run) => ({ runs: record.runs as Rec[], exitCode });
    return { twin: () => runsOf(result.twin()), cap: () => runsOf(result.cap()) };
  }

  const ownsE = [owned("ext.mjs", listed)];
  const ownsR = [owned("replace.mjs", plain, R_QUERY)];

  test("a replacement that tail-calls it, installed by host code, gives Bun's own module although the frame left is the extension's owned listed call", async () => {
    const result = await replacementCase({ installer: "host-replace.mjs", runs: [["installTail", "ext.mjs"]], ownsE, ownsR });
    const twin = result.twin();
    expect(twin.runs).toEqual([{ install: "installTail", result: "bun", replacement: expect.any(String), sites: [siteIn("ext.mjs", listed)] }]);
    expect(twin.exitCode).toBe(0);
    const cap = result.cap();
    const [{ asksE: _asksE, ...run }] = cap.runs;
    expect(run).toEqual({ install: "installTail", result: "bun", replacement: twin.runs[0].replacement, asksR: [] });
    expect(cap.exitCode).toBe(0);
  });

  test("a replacement that does not tail-call it, installed by host code, gives Bun's own module and asks no table", async () => {
    const result = await replacementCase({ installer: "host-replace.mjs", runs: [["installPlain", "ext.mjs"]], ownsE, ownsR });
    const twin = result.twin();
    expect(twin.runs).toEqual([{ install: "installPlain", result: "bun", replacement: expect.any(String), sites: [siteIn("host-replace.mjs", plain)] }]);
    expect(twin.exitCode).toBe(0);
    const cap = result.cap();
    expect(cap.runs).toEqual([{ install: "installPlain", result: "bun", replacement: twin.runs[0].replacement, asksE: [], asksR: [] }]);
    expect(cap.exitCode).toBe(0);
  });

  test("a replacement that tail-calls it, installed by a graph file of another load, gives Bun's own module although the frame left is the extension's owned listed call", async () => {
    const result = await replacementCase({ installer: "replace.mjs", runs: [["installTail", "ext.mjs"]], ownsE, ownsR });
    const twin = result.twin();
    expect(twin.runs).toEqual([{ install: "installTail", result: "bun", replacement: expect.any(String), sites: [siteIn("ext.mjs", listed)] }]);
    expect(twin.exitCode).toBe(0);
    const cap = result.cap();
    const [{ asksE: _asksE, asksR: _asksR, ...run }] = cap.runs;
    expect(run).toEqual({ install: "installTail", result: "bun", replacement: twin.runs[0].replacement });
    expect(cap.exitCode).toBe(0);
  });

  test("a replacement that does not tail-call it, installed by a graph file of another load, gives that load's module, asked for the replacement's own call", async () => {
    const result = await replacementCase({ installer: "replace.mjs", runs: [["installPlain", "ext.mjs"]], ownsE, ownsR });
    const twin = result.twin();
    expect(twin.runs).toEqual([{ install: "installPlain", result: "bun", replacement: expect.any(String), sites: [siteIn("replace.mjs", plain)] }]);
    expect(twin.exitCode).toBe(0);
    const cap = result.cap();
    expect(cap.runs).toEqual([
      {
        install: "installPlain",
        result: "other load's bound",
        replacement: twin.runs[0].replacement,
        asksE: [],
        asksR: [asked("replace.mjs", plain, R_QUERY)],
      },
    ]);
    expect(cap.exitCode).toBe(0);
  });

  test("an extension's listed call through a replacement installed by another load gets that load's answer or Bun's, never its own load's, though its own table owns every site", async () => {
    const result = await replacementCase({
      installer: "replace.mjs",
      runs: [
        ["installPlain", "ext-plain.mjs"],
        ["installTail", "ext-tail.mjs"],
      ],
      ownsE: true,
      ownsR: false,
    });
    const twin = result.twin();
    expect(twin.runs).toEqual([
      { install: "installPlain", result: "bun", replacement: expect.any(String), sites: [siteIn("replace.mjs", plain)] },
      { install: "installTail", result: "bun", replacement: expect.any(String), sites: [siteIn("ext-tail.mjs", listed)] },
    ]);
    expect(twin.exitCode).toBe(0);
    const cap = result.cap();
    const [plainRun, { asksE: _asksE, asksR: _asksR, ...tailRun }] = cap.runs;
    expect(plainRun).toEqual({
      install: "installPlain",
      result: "bun",
      replacement: twin.runs[0].replacement,
      asksE: [],
      asksR: [asked("replace.mjs", plain, R_QUERY)],
    });
    expect(tailRun).toEqual({ install: "installTail", result: "bun", replacement: twin.runs[1].replacement });
    expect(cap.exitCode).toBe(0);
  });
});

// What counts as replacing process.getBuiltinModule: an own property of process that is an accessor,
// or a function other than Bun's. A value that is not a function replaces nothing. A bound function
// counts as its target, so a bound copy of Bun's function is Bun's function and a bound replacement's
// target is the installed function. Under an accessor no function is installed, because Bun does not
// run the getter; a Proxy is installed and its target is not, because Bun does not run its handler.
describe.concurrent("what counts as replacing process.getBuiltinModule, and the installed function whose own call alone is answered for its site while it is replaced", () => {
  // Load E's file: a listed call, and a call through Bun's function saved when the file runs, before
  // any replacement; each outside tail position.
  const CALLS = place(
    [
      `const saved = process.getBuiltinModule;`,
      `export function listed() {`,
      `  const m = process.⟦listed⟧getBuiltinModule("module");`,
      `  globalThis.__lastModule = m;`,
      `  return m;`,
      `}`,
      `export function viaSaved() {`,
      `  const m = ⟦saved⟧saved("module");`,
      `  globalThis.__lastModule = m;`,
      `  return m;`,
      `}`,
      ``,
    ].join("\n"),
  );
  // Load R's replacement P: its own call of Bun's function, saved before P is installed, outside tail
  // position.
  const REPLACEMENT = place(
    [
      `const saved = process.getBuiltinModule;`,
      `export function P(id) {`,
      `  const m = ⟦own⟧saved(id);`,
      `  globalThis.__lastModule = m;`,
      `  return m;`,
      `}`,
      ``,
    ].join("\n"),
  );
  // What a run puts on process, the same text in both children; `original` is the value
  // process.getBuiltinModule holds when the child starts, in the twin its watcher.
  const INSTALLS = `{
  "a number": () => { process.getBuiltinModule = 42; },
  "a plain object": () => { process.getBuiltinModule = {}; },
  "a bound copy of Bun's function": () => { process.getBuiltinModule = original.bind(process); },
  "a bound copy of that bound copy": () => { process.getBuiltinModule = original.bind(process).bind(null); },
  "P bound": () => { process.getBuiltinModule = P.bind(process); },
  "a Proxy over P": () => { process.getBuiltinModule = new Proxy(P, {}); },
  "an accessor whose getter returns Bun's function": () => {
    Object.defineProperty(process, "getBuiltinModule", { configurable: true, enumerable: true, get: () => original });
  },
  "a function": () => { process.getBuiltinModule = function replacement(id) { return original.call(process, id); }; },
  "the original put back": () => {},
  "the property deleted": () => { delete process.getBuiltinModule; },
}`;
  const site = {
    listed: siteIn("calls.mjs", CALLS.at.listed),
    viaSaved: siteIn("calls.mjs", CALLS.at.saved),
    own: siteIn("replacement.mjs", REPLACEMENT.at.own),
  };
  const ask = {
    listed: asked("calls.mjs", CALLS.at.listed),
    viaSaved: asked("calls.mjs", CALLS.at.saved),
    own: asked("replacement.mjs", REPLACEMENT.at.own, R_QUERY),
  };
  const ownsE = [owned("calls.mjs", CALLS.at.listed), owned("calls.mjs", CALLS.at.saved)];
  const ownsR = [owned("replacement.mjs", REPLACEMENT.at.own, R_QUERY)];

  type Expected = { install: string; call: "listed" | "viaSaved"; result: string; asksE: unknown[]; asksR: unknown[]; site: Seen };

  /**
   * Both children import E's file and R's replacement, the capability child under the loads' keys,
   * and for each run make its install, call one function of E's file and put process's own
   * getBuiltinModule back. The twin gets Bun's own module from the frame below each call; the
   * capability child gets `result`, with the asks each load's table records.
   */
  async function expectRuns(expected: Expected[]) {
    const runs = JSON.stringify(expected.map(({ install, call }) => [install, call]));
    const cap =
      CAP_HEAD +
      `const E = h.recordingTable(loader, { owns: ${JSON.stringify(ownsE)} });
const R = h.recordingTable(loader, { owns: ${JSON.stringify(ownsR)}, query: ${JSON.stringify(R_QUERY)} });
const named = { "E's bound": E.bound, "R's bound": R.bound, bun: BunModule };
const calls = await import(h.key("calls.mjs"));
const { P } = await import(h.key("replacement.mjs", ${JSON.stringify(R_QUERY)}));
const original = process.getBuiltinModule;
const descriptor = Object.getOwnPropertyDescriptor(process, "getBuiltinModule");
const installs = ${INSTALLS};
const runs = [];
for (const [install, call] of ${runs}) {
  installs[install]();
  const e = E.of("builtin").length;
  const r = R.of("builtin").length;
  const result = h.which(calls[call](), named);
  Object.defineProperty(process, "getBuiltinModule", descriptor);
  runs.push({ install, call, result, asksE: E.of("builtin").slice(e), asksR: R.of("builtin").slice(r) });
}
h.emit({ runs });
`;
    const twin =
      TWIN_HEAD +
      `const calls = await import(h.at("calls.mjs"));
const { P } = await import(h.at("replacement.mjs"));
const original = process.getBuiltinModule;
const descriptor = Object.getOwnPropertyDescriptor(process, "getBuiltinModule");
const installs = ${INSTALLS};
const runs = [];
for (const [install, call] of ${runs}) {
  installs[install]();
  sites.splice(0);
  const result = h.which(calls[call](), { bun: BunModule });
  Object.defineProperty(process, "getBuiltinModule", descriptor);
  runs.push({ install, call, result, sites: sites.splice(0) });
}
h.emit({ runs });
`;
    const result = await pair({ "calls.mjs": CALLS.text, "replacement.mjs": REPLACEMENT.text }, cap, twin);
    const twinRun = result.twin();
    expect(twinRun.record.runs).toEqual(expected.map(({ install, call, site }) => ({ install, call, result: "bun", sites: [site] })));
    expect(twinRun.exitCode).toBe(0);
    const capRun = result.cap();
    expect(capRun.record.runs).toEqual(expected.map(({ install, call, result, asksE, asksR }) => ({ install, call, result, asksE, asksR })));
    expect(capRun.exitCode).toBe(0);
  }

  test("a value that is not a function as process's own getBuiltinModule (a number, a plain object) replaces nothing: a call through a binding that holds Bun's function gets its load's module", async () => {
    await expectRuns(
      ["a number", "a plain object"].map(install => ({
        install,
        call: "viaSaved" as const,
        result: "E's bound",
        asksE: [ask.viaSaved],
        asksR: [],
        site: site.viaSaved,
      })),
    );
  });

  test("a bound copy of Bun's function, or a bound copy of that bound copy, replaces nothing: a listed call and a call through a binding that holds Bun's function get their load's module", async () => {
    await expectRuns(
      ["a bound copy of Bun's function", "a bound copy of that bound copy"].flatMap(install => [
        { install, call: "listed" as const, result: "E's bound", asksE: [ask.listed], asksR: [], site: site.listed },
        { install, call: "viaSaved" as const, result: "E's bound", asksE: [ask.viaSaved], asksR: [], site: site.viaSaved },
      ]),
    );
  });

  test("a bound replacement counts as its target: with P, a graph file of another load, installed as P.bind(process), P's own call of its saved binding outside tail position gets that load's module", async () => {
    await expectRuns([{ install: "P bound", call: "listed", result: "R's bound", asksE: [], asksR: [ask.own], site: site.own }]);
  });

  test("a Proxy installed over P counts as the installed function and P does not: P's call of its saved binding is under the saved-binding limit, gets Bun's own module and asks no table", async () => {
    await expectRuns([{ install: "a Proxy over P", call: "listed", result: "bun", asksE: [], asksR: [], site: site.own }]);
  });

  test("an accessor installed counts as replaced with no function installed: a graph file's listed call through the Bun function its getter returns gets Bun's own module and asks no table", async () => {
    await expectRuns([
      { install: "an accessor whose getter returns Bun's function", call: "listed", result: "bun", asksE: [], asksR: [], site: site.listed },
    ]);
  });

  test("the saved-binding limit: a binding saved before a replacement, called at an owned site while the replacement is installed, gets Bun's own module and asks no table; with the original put back, or the property deleted, the same binding gets its load's module", async () => {
    await expectRuns([
      { install: "a function", call: "viaSaved", result: "bun", asksE: [], asksR: [], site: site.viaSaved },
      { install: "the original put back", call: "viaSaved", result: "E's bound", asksE: [ask.viaSaved], asksR: [], site: site.viaSaved },
      { install: "the property deleted", call: "viaSaved", result: "E's bound", asksE: [ask.viaSaved], asksR: [], site: site.viaSaved },
    ]);
  });
});

test.concurrent("a user `_extensions` handler that passes transformed content holding owned calls to Bun's own _compile on a keyed record: each call gets the answer for its site in the content", async () => {
  // Content Bun runs untranspiled: the markers sit at each call's `(`.
  const content = place(
    [`const a = process.getBuiltinModule⟦a⟧("module");`, `const b = process.getBuiltinModule⟦b⟧("node:module");`, `module.exports = { a, b };`, ``].join("\n"),
  );
  // Bun's _compile puts its own 55-character wrapper start before the content's first line.
  const BUN_COMPILE_START = 55;
  const reported = [{ line: content.at.a.line, column: content.at.a.column + BUN_COMPILE_START }, content.at.b];
  const handler = `import { readFileSync } from "node:fs";
// The transform drops the file's first line, so the content's positions are not the file's.
function handler(module, filename) {
  const text = readFileSync(filename, "utf8");
  module._compile(text.slice(text.indexOf("\\n") + 1), filename);
}
BunModule._extensions[".js"] = handler;
`;
  const cap =
    CAP_HEAD +
    handler +
    `const t = h.recordingTable(loader, { owns: ${JSON.stringify(reported.map(site => owned("main.js", site)))} });
const record = loader.makeModuleRecord(h.key("main.js"), null);
handler.call(record, record, h.at("main.js"));
const named = { bound: t.bound, bun: BunModule };
h.emit({ results: h.which([record.exports.a, record.exports.b], named), loads: t.of("load"), compiled: t.of("compiled"), asks: t.of("builtin") });
`;
  const twin =
    TWIN_HEAD +
    handler +
    `const exports = h.nodeRequire(h.at("main.js"));
h.emit({ results: h.which([exports.a, exports.b], { bun: BunModule }), sites });
`;
  const result = await pair({ "main.js": `// the handler drops this line\n${content.text}` }, cap, twin);
  const twinRun = result.twin();
  expect(twinRun.record).toEqual({ results: ["bun", "bun"], sites: reported.map(site => siteIn("main.js", site)) });
  expect(twinRun.exitCode).toBe(0);
  const capRun = result.cap();
  expect(capRun.record).toEqual({
    results: ["bound", "bound"],
    loads: [],
    compiled: [{ key: `<dir>/main.js?${Q}`, text: 1, source: content.text, reach: ["compile"] }],
    asks: reported.map(site => asked("main.js", site)),
  });
  expect(capRun.exitCode).toBe(0);
});

// runText gives, for a numbered text, the text Bun runs and the mapping from its positions to the ones a stack trace
// shows. A function's span is found where the mapping puts the function's first line, never by a search for the
// source text, and must equal the native twin's Function.prototype.toString, which reads the same text; each mapped
// position must equal the native twin's stack trace.
describe.concurrent("runText: the text Bun runs for a numbered text, and the stack-trace position of each of its positions", () => {
  // Each function and the call start a line, so the mapping is read at column 1 of a line of the text; `folded` is the
  // form Bun's transpile prints as `return <call>;`.
  const FUNCTIONS = (head: string[], typed: boolean, exported: string) =>
    [
      ...head,
      `⟦plain⟧function plain(a${typed ? ": number" : ""})${typed ? ": string" : ""} {`,
      `  return a + label;`,
      `}`,
      `⟦folded⟧function folded()${typed ? ": unknown" : ""} {`,
      `  const m = process.getBuiltinModule("module");`,
      `  return m;`,
      `}`,
      `⟦call⟧const viaModule = process.getBuiltinModule("module");`,
      exported,
      ``,
    ].join("\n");

  /**
   * Both children load `file`: by import, the capability child under the key, or as `_compile` content on a module
   * record, the capability child's from makeModuleRecord, under `wrapperStart` as `Module.wrapper[0]` when given. The
   * capability child reads text 1 of the key through runText, with a table that owns no site, and records the mapped
   * position of each line's first column and of each `getBuiltinModule(` call in the text.
   */
  async function expectRunText(o: {
    file: string;
    template: string;
    transpiled: boolean;
    compile?: boolean;
    wrapperStart?: string;
    files?: Record<string, string>;
  }) {
    const { text, at } = place(o.template);
    const { call, ...functionSites } = at;
    const names = Object.keys(functionSites);
    const file = JSON.stringify(o.file);
    // The child's `ns`: the module's namespace, or the exports of `record` once its `_compile` ran the content.
    const load = (key: string, record: string) =>
      o.compile
        ? `${o.wrapperStart === undefined ? "" : `BunModule.wrapper[0] = ${JSON.stringify(o.wrapperStart)};\n`}const record = ${record};
record._compile(h.read(h.at(${file})), h.at(${file}));
const ns = record.exports;`
        : `const ns = await import(${key});`;
    const cap =
      CAP_HEAD +
      `const t = h.recordingTable(loader, { owns: false });
${load(`h.key(${file})`, `loader.makeModuleRecord(h.key(${file}), null)`)}
const outcome = { result: h.which(ns.viaModule, { bound: t.bound, bun: BunModule }), asks: t.of("builtin") };
if (typeof loader.runText !== "function") {
  h.emit({ runText: typeof loader.runText, ...outcome });
} else {
  const read = () => {
    const run = loader.runText(h.key(${file}), 1);
    const lines = run.text.split("\\n");
    const calls = lines.flatMap((line, i) => {
      const at = line.indexOf("getBuiltinModule(");
      if (at < 0) return [];
      const column = at + "getBuiltinModule(".length;
      return [{ line: i + 1, column, mapped: run.position(i + 1, column) }];
    });
    return { text: run.text, lineStarts: lines.map((_, i) => run.position(i + 1, 1)), calls };
  };
  const first = read();
  ${
    o.compile
      ? `// Another pair, assigned after the compile, which a second read of the same text must not see.
  BunModule.wrapper[0] = "(function (exports, require, module, __filename, __dirname) {\\n\\n\\n";
  BunModule.wrapper[1] = "\\n\\n});";
  const again = read();`
      : "const again = null;"
  }
  h.emit({ runText: "function", ...outcome, ...first, again });
}
`;
    const twin =
      TWIN_HEAD +
      `${load(`h.at(${file})`, `Object.assign(new BunModule(h.at(${file})), { filename: h.at(${file}) })`)}
h.emit({ functions: Object.fromEntries(${JSON.stringify(names)}.map(name => [name, String(ns[name])])), result: h.which(ns.viaModule, { bun: BunModule }), sites });
`;
    const result = await pair({ ...o.files, [o.file]: text }, cap, twin);
    const twinRun = result.twin();
    const twinRecord = twinRun.record as { functions: Record<string, string>; result: string; sites: Seen[] };
    expect(twinRecord.result).toBe("bun");
    expect(twinRecord.sites.map(({ file }) => file)).toEqual([`<dir>/${o.file}`]);
    expect(twinRecord.functions.folded.includes("const m")).toBe(!o.transpiled);
    expect(twinRun.exitCode).toBe(0);
    const [site] = twinRecord.sites;
    // How many lines the native stack trace puts before the text's own lines: a wrapper start's line breaks.
    const offset = site.line - call.line;
    expect(offset).toBe(o.wrapperStart === undefined ? 0 : o.wrapperStart.split("\n").length - 1);
    const capRun = result.cap();
    expect(capRun.record.runText).toBe("function");
    const capRecord = capRun.record as {
      text: string;
      lineStarts: (Site | null)[];
      calls: { line: number; column: number; mapped: Site }[];
    } & Rec;
    if (!o.transpiled) expect(capRecord.text).toBe(text);
    expect(capRecord.again).toEqual(o.compile ? { text: capRecord.text, lineStarts: capRecord.lineStarts, calls: capRecord.calls } : null);
    const linesAt = (s: Site) =>
      capRecord.lineStarts.flatMap((p, i) => (p && p.line === s.line + offset && p.column === s.column ? [i + 1] : []));
    const lines = capRecord.text.split("\n");
    const startOf = (line: number) => lines.slice(0, line - 1).reduce((sum, text) => sum + text.length + 1, 0);
    const spans = Object.fromEntries(
      Object.entries(twinRecord.functions).map(([name, text]) => {
        const found = linesAt(functionSites[name]);
        return [name, found.length === 1 ? capRecord.text.slice(startOf(found[0]), startOf(found[0]) + text.length) : found];
      }),
    );
    expect(spans).toEqual(twinRecord.functions);
    const callLines = linesAt(call);
    expect(callLines).toHaveLength(1);
    expect(capRecord.calls.filter(c => c.line === callLines[0]).map(c => c.mapped)).toEqual([{ line: site.line, column: site.column }]);
    expect({ result: capRecord.result, asks: capRecord.asks }).toEqual({ result: "bun", asks: [asked(o.file, site)] });
    expect(capRun.exitCode).toBe(0);
  }

  test("runText of an ES text (.mjs): each function's span is its native toString, and the asked call maps to its native stack position", async () => {
    await expectRunText({ file: "run.mjs", template: FUNCTIONS([`const label = "mjs";`], false, `export { plain, folded, viaModule };`), transpiled: true });
  });

  test("runText of a TypeScript text (.ts), whose types the transpile strips: each function's span is its native toString, and the asked call maps to its native stack position", async () => {
    await expectRunText({
      file: "run.ts",
      template: FUNCTIONS([`type Label = string;`, `const label: Label = "ts";`], true, `export { plain, folded, viaModule };`),
      transpiled: true,
    });
  });

  test("runText of a JSX text (.tsx) under a bunfig define and tsconfig JSX factories, run from the fixture directory: each function's span is its native toString, and the asked call maps to its native stack position", async () => {
    await expectRunText({
      file: "run.tsx",
      template: FUNCTIONS(
        [
          `const make = (...parts: unknown[]) => parts;`,
          `const Group = "group";`,
          `const label = "tsx";`,
          `⟦view⟧function view(): unknown {`,
          `  return <><b id="tsx">{PROBE_LABEL}</b></>;`,
          `}`,
        ],
        true,
        `export { view, plain, folded, viaModule };`,
      ),
      transpiled: true,
      files: {
        "bunfig.toml": `[define]\nPROBE_LABEL = "'defined'"\n`,
        "tsconfig.json": JSON.stringify({ compilerOptions: { jsx: "react", jsxFactory: "make", jsxFragmentFactory: "Group" } }),
      },
    });
  });

  test("runText of a _compile content under Bun's own wrapper: the text is the content without the wrapper, also when read again after Module.wrapper is assigned another pair, each function's span is its native toString, and the asked call maps to its native stack position", async () => {
    await expectRunText({
      file: "compiled.js",
      template: FUNCTIONS([`// Bun's _compile puts its wrapper start before this line.`, `const label = "compile";`], false, `module.exports = { plain, folded, viaModule };`),
      transpiled: false,
      compile: true,
    });
  });

  test("runText of a _compile content under a user Module.wrapper start that holds a line break: the text is the content without that wrapper, also when read again after Module.wrapper is assigned another pair, each function's span is its native toString, and the asked call maps to its native stack position", async () => {
    await expectRunText({
      file: "wrapped.js",
      template: FUNCTIONS([`// The user's wrapper start puts two lines before this one.`, `const label = "wrapped";`], false, `module.exports = { plain, folded, viaModule };`),
      transpiled: false,
      compile: true,
      wrapperStart: "(function (exports, require, module, __filename, __dirname) {\n// user wrapper line 2\n",
    });
  });

  test("runText of a // @bun text, which Bun runs untranspiled: the text is the content, each function's span is its native toString, and the asked call maps to its native stack position", async () => {
    await expectRunText({ file: "pragma.mjs", template: FUNCTIONS([`// @bun`, `const label = "pragma";`], false, `export { plain, folded, viaModule };`), transpiled: false });
  });

  test("runText of a text no load numbered gives null, and a key that is not a string or a text that is not a positive integer throws a TypeError", async () => {
    const cap =
      CAP_HEAD +
      `h.recordingTable(loader, { owns: false });
await import(h.key("numbered.mjs"));
const thrown = f => {
  try {
    f();
    return "no throw";
  } catch (error) {
    return error?.name;
  }
};
h.emit(typeof loader.runText !== "function" ? { runText: typeof loader.runText } : {
  runText: "function",
  numbered: typeof loader.runText(h.key("numbered.mjs"), 1)?.text,
  unnumbered: [loader.runText(h.key("numbered.mjs"), 2), loader.runText(h.key("numbered.mjs", "omp-context=9"), 1), loader.runText(h.at("numbered.mjs"), 1), loader.runText(h.key("never.mjs"), 1)],
  wrongInput: [() => loader.runText(1, 1), () => loader.runText(h.key("numbered.mjs"), 0), () => loader.runText(h.key("numbered.mjs"), 1.5), () => loader.runText(h.key("numbered.mjs"), 1).position(0, 1)].map(thrown),
});
`;
    const twin = TWIN_HEAD + `await import(h.at("numbered.mjs"));\nh.emit({ sites });\n`;
    const result = await pair({ "numbered.mjs": `export const n = 1;\n`, "never.mjs": `export const n = 2;\n` }, cap, twin);
    expect(result.twin().record).toEqual({ sites: [] });
    const capRun = result.cap();
    expect(capRun.record).toEqual({
      runText: "function",
      numbered: "string",
      unnumbered: [null, null, null, null],
      wrongInput: ["TypeError", "TypeError", "TypeError", "TypeError"],
    });
    expect(capRun.exitCode).toBe(0);
  });

  // A later `bun test --isolate` realm has a live table of the same id and query as the realm before it, whose texts
  // can outlive it; runText answers only for the realm it is called in.
  test("runText in a bun test --isolate realm after one that numbered the same key: null until this realm numbers it, then this realm's text", async () => {
    const testFile = (version: string) => `import { expect, test } from "bun:test";
import * as loader from "bun:loader";
import BunModule from "node:module";
import { existsSync, writeFileSync } from "node:fs";
const dir = import.meta.dir;
const key = dir + "/run.mjs?omp-context=1";
test("realm ${version}", async () => {
  loader.registerLoad({
    queries: ["omp-context=1"],
    boundModule: { default: {} },
    resolve: () => null,
    load: () => null,
    require: k => BunModule.createRequire(k.slice(0, k.indexOf("?"))),
    compiled() {},
    keyOf: () => null,
    builtin: () => false,
  });
  const earlier = existsSync(dir + "/numbered");
  console.log("EARLIER", earlier);
  if (earlier) expect(loader.runText(key, 1)).toBeNull();
  writeFileSync(dir + "/run.mjs", 'export const version = "${version}";\\n');
  expect((await import(key)).version).toBe("${version}");
  expect(loader.runText(key, 1).text).toContain('"${version}"');
  writeFileSync(dir + "/numbered", "");
});
`;
    using dir = tempDir("call-site-isolate", { "first.test.mjs": testFile("first"), "second.test.mjs": testFile("second") });
    await using proc = Bun.spawn({
      cmd: [bunExe(), "test", "--isolate", "./first.test.mjs", "./second.test.mjs"],
      cwd: String(dir),
      env: bunEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    expect({ earlier: stdout.match(/EARLIER (true|false)/g)?.toSorted(), passed: /\b2 pass\b/.test(stderr), stderr: exitCode === 0 ? "" : stderr }).toEqual({
      earlier: ["EARLIER false", "EARLIER true"],
      passed: true,
      stderr: "",
    });
    expect(exitCode).toBe(0);
  });
});
