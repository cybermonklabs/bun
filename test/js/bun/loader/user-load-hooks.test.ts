// user-load-hooks: Bun runs the user's `file` onLoad hooks for a keyed module and hands their settled
// decision to `table.load`; `requireStep` and `requireUnderKey` give a load's `require` the step Bun's
// own `require` takes next and serve it under the key.
//
// Each case runs two children at once, each over its own copy of the same files: `cap.mjs`, which uses
// `bun:loader`, and `twin.mjs`, its native twin, which loads the same files with Bun's own `require` or
// `import` and no table. Each child prints one JSON record, with its directory written as "<dir>"; the
// test compares the two records.
import { describe, expect, test } from "bun:test";
import { bunEnv, bunExe, tempDir } from "harness";
import { officialTwinExe } from "./hook-answer-matrix";

const HELPER = String.raw`
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

export const QUERY = "omp-context=1";
export const at = name => join(import.meta.dir, name);
export const key = name => at(name) + "?" + QUERY;
export const read = path => readFileSync(path, "utf8");
export const nodeRequire = createRequire(at("h.mjs"));

export function emit(record) {
  process.stdout.write("\n" + JSON.stringify(record).replaceAll(import.meta.dir, "<dir>") + "\n");
}

// Messages are compared without the load's query, since a keyed text's messages carry its key.
export function failure(error) {
  return { name: error?.name ?? typeof error, message: String(error?.message ?? error).replaceAll("?" + QUERY, "") };
}

export async function attempt(fn) {
  try {
    return { value: await fn() };
  } catch (error) {
    return { error: failure(error) };
  }
}

export function frames(stack, file) {
  const out = [];
  for (const line of String(stack).split("\n")) {
    const match = /^\s*at (?:(.*?) \()?(\S+?):(\d+):(\d+)\)?$/.exec(line);
    if (!match) continue;
    const [url, query = null] = match[2].split("?");
    if (url === file) out.push({ name: match[1] ?? null, line: +match[3], column: +match[4], query });
  }
  return out;
}

export function positions(stack, file) {
  return frames(stack, file).map(({ name, line, column }) => ({ name, line, column }));
}

// A JSON view of a value: functions as their text, and a "stack" string as the positions of file's frames.
export function view(value, file) {
  return JSON.parse(
    JSON.stringify(value === undefined ? null : value, (k, v) => {
      if (typeof v === "function") return "function " + String(v);
      if (typeof v === "string" && file && k === "stack") return positions(v, file);
      if (typeof v === "bigint" || typeof v === "symbol") return String(v);
      return v === undefined ? null : v;
    }),
  );
}

// A pending onLoad answer: one that is still unsettled when the hook returns and after the microtasks drain.
export function later(value) {
  const { promise, resolve } = Promise.withResolvers();
  setImmediate(() => resolve(value));
  return promise;
}

// A load table that records every call it receives. load passes the user's decision on unchanged, as
// the loader does; builtin answers false (Bun's own result) unless the case says otherwise.
export function recordingTable(loader, options = {}) {
  const calls = [];
  const requires = new Map();
  const bound = options.bound ?? { bound: true };
  const table = {
    queries: [QUERY],
    boundModule: options.boundModule ?? { default: bound },
    resolve(specifier, referrer, type, user) {
      calls.push({ fn: "resolve", specifier, referrer, type, user });
      return options.resolve ? options.resolve(specifier, referrer, type, user) : null;
    },
    load(k, user, text) {
      calls.push({ fn: "load", key: k, user: view(user), text });
      return options.load ? options.load(k, user, text) : user;
    },
    require(k) {
      calls.push({ fn: "require", key: k });
      let fn = requires.get(k);
      if (!fn) {
        const real = createRequire(k.slice(0, k.indexOf("?")));
        fn = function require(id) {
          calls.push({ fn: "require-call", key: k, id });
          return real(id);
        };
        fn.resolve = real.resolve;
        fn.cache = real.cache;
        requires.set(k, fn);
      }
      return fn;
    },
    compiled(k, text, source, ...reach) {
      calls.push({ fn: "compiled", key: k, text, source, reach });
      if (options.compiled) options.compiled(k, text, source, ...reach);
    },
    keyOf(path) {
      calls.push({ fn: "keyOf", path });
      return options.keyOf ? options.keyOf(path) : null;
    },
    builtin(k, text, line, column) {
      calls.push({ fn: "builtin", key: k, text, line, column });
      return options.builtin ? options.builtin(k, text, line, column) : false;
    },
  };
  loader.registerLoad(table);
  const requireKeyOf = fn => [...requires].filter(([, f]) => f === fn).map(([k]) => k);
  return { requireKeyOf, of: fn => calls.filter(call => call.fn === fn) };
}

// The twin's record of where each process.getBuiltinModule call of file is, as a stack trace maps it.
export function watchBuiltinCalls(file) {
  const sites = [];
  const original = process.getBuiltinModule;
  process.getBuiltinModule = function getBuiltinModule(id) {
    const site = frames(new Error().stack, file)[0];
    sites.push(site ? { line: site.line, column: site.column } : null);
    return original.call(process, id);
  };
  return sites;
}
`;

const CAP = String.raw`import * as loader from "bun:loader";
import Module from "node:module";
import * as h from "./h.mjs";
`;

const TWIN = String.raw`import Module from "node:module";
import * as h from "./h.mjs";
`;

type Side = "cap" | "twin";
type ChildRecord = Record<string, unknown>;

/**
 * One child's record. A child that `exits` may end with any exit code; its record then also holds that code and the
 * message of each rejection that nothing handled, as Bun printed it.
 */
async function child(dir: string, entry: string, args: string[], exits = false, exe = bunExe()): Promise<ChildRecord> {
  await using proc = Bun.spawn({
    cmd: [exe, ...args, entry],
    cwd: dir,
    env: bunEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  const record = stdout.trim().split("\n").at(-1) ?? "";
  if ((exitCode !== 0 && !exits) || !record.startsWith("{")) {
    throw new Error(`${entry} exited with code ${exitCode} and wrote no record:\n${stderr}${stdout}`);
  }
  if (!exits) return JSON.parse(record);
  return {
    ...JSON.parse(record),
    exitCode,
    rejections: Array.from(stderr.matchAll(/^error: (.*)$/gm), match => match[1]),
  };
}

// Runs the twin and the capability child, each in its own copy of the files so that neither reads what the other
// writes; a failure of the twin is reported first.
async function run(files: Record<string, string>, cap: string, twin: string, args: string[] = [], exits = false) {
  const copy = () =>
    tempDir("bun-loader-user-load-hooks", { ...files, "h.mjs": HELPER, "cap.mjs": cap, "twin.mjs": twin });
  using twinDir = copy();
  using capDir = copy();
  const [t, c] = await Promise.allSettled([
    child(String(twinDir), "twin.mjs", args, exits, await officialTwinExe()),
    child(String(capDir), "cap.mjs", args, exits),
  ]);
  if (t.status === "rejected") throw t.reason;
  if (c.status === "rejected") throw c.reason;
  return { twin: t.value, cap: c.value };
}

const TARGET = `export const value = "file";\n`;
const CLASSIC = `/** @jsxRuntime classic */\n/** @jsx h */\n`;
const JSX_CJS = `${CLASSIC}const h = (t, p, ...c) => ({ t, c });\nmodule.exports = <b>el</b>;\n`;

// One `file` hook that matches target.js and answers `answer`, then an import of target.js: under the
// load's key in cap.mjs, and of its plain path in twin.mjs.
function hookAnswer(side: Side, answer: unknown, pending = false) {
  const prefix = side === "cap" ? CAP : TWIN;
  const hook = String.raw`
const answer = ${JSON.stringify(answer)};
const hookCalls = [];
Bun.plugin({
  name: "user",
  setup(build) {
    build.onLoad({ filter: /target\.js$/ }, args => {
      hookCalls.push({ path: args.path });
      return ${pending ? "h.later(answer)" : "answer"};
    });
  },
});
`;
  if (side === "twin") {
    return (
      prefix +
      hook +
      String.raw`
const result = await h.attempt(async () => h.view(await import(h.at("target.js"))));
h.emit({ file: h.at("target.js"), hookCalls, result });
`
    );
  }
  return (
    prefix +
    hook +
    String.raw`
const t = h.recordingTable(loader);
const result = await h.attempt(async () => h.view(await import(h.key("target.js"))));
h.emit({ file: h.at("target.js"), key: h.key("target.js"), hookCalls, result, load: t.of("load") });
`
  );
}

const ANSWERS: [string, Record<string, unknown>][] = [
  [
    "contents with each loader: js",
    { contents: `export const value = "js";\nexport function f(a) { return a + 1; }\n`, loader: "js" },
  ],
  [
    "contents with each loader: jsx",
    { contents: `${CLASSIC}const h = (t, p, ...c) => ({ t, c });\nexport const value = <b>jsx</b>;\n`, loader: "jsx" },
  ],
  [
    "contents with each loader: ts",
    { contents: `const typed: string = "ts";\nexport const value = typed;\n`, loader: "ts" },
  ],
  [
    "contents with each loader: tsx",
    {
      contents: `${CLASSIC}const h = (t: string, p: unknown, ...c: unknown[]) => ({ t, c });\nexport const value = <b>tsx</b>;\n`,
      loader: "tsx",
    },
  ],
  ["an object answer with exports", { exports: { value: "object", default: "the default" }, loader: "object" }],
  ["json answers", { contents: `{ "value": "json", "list": [1, 2] }`, loader: "json" }],
  ["toml answers", { contents: `value = "toml"\n[table]\nkey = 1\n`, loader: "toml" }],
  ["yaml answers", { contents: `value: yaml\nlist: [1, 2]\n`, loader: "yaml" }],
  ["md answers", { contents: `# Title\n\nbody text\n`, loader: "md" }],
  ["xml answers", { contents: `<root><value>xml</value></root>`, loader: "xml" }],
];

// Files for a user handler that calls Bun's saved original handler. The load's require calls the handler
// requireStep gives with a record from makeModuleRecord, as Bun's require calls it with its own record.
const BODY_JS =
  `globalThis.__evals = (globalThis.__evals ?? 0) + 1;\n` +
  `const dep = require("./dep.cjs");\n` +
  `function where() {\n  return new Error("here").stack;\n}\n` +
  `module.exports = { dep, id: module.id, sameRequire: module.require === require, req: require, stack: where() };\n`;
const OTHER_JS =
  `globalThis.__otherEvals = (globalThis.__otherEvals ?? 0) + 1;\n` +
  `function where() {\n  return new Error("other").stack;\n}\n` +
  `module.exports = { other: true, req: require, stack: where() };\n`;
const OUTSIDE_MJS =
  `globalThis.__outsideEvals = (globalThis.__outsideEvals ?? 0) + 1;\n` +
  `export const outside = true;\n` +
  `export default "outside";\n`;
const SAVED_ORIGINAL_FILES = {
  "body.js": BODY_JS,
  "other.js": OTHER_JS,
  "outside.mjs": OUTSIDE_MJS,
  "dep.cjs": `module.exports = "dep";\n`,
};

// A user .js handler that calls Bun's saved original with `target` ("self" for the record's own
// filename), reached through requireStep in cap.mjs and through Bun's own require in twin.mjs.
function savedOriginal(side: Side, target: string, frameFile: string) {
  const common = String.raw`
const target = ${JSON.stringify(target)};
const frameFile = h.at(${JSON.stringify(frameFile)});
const own = Module._extensions[".js"];
const seen = [];
function handler(module, filename) {
  seen.push({ thisIsModule: this === module, filename });
  return own(module, target === "self" ? filename : h.at(target));
}
Module._extensions[".js"] = handler;
const evals = () => ({ body: globalThis.__evals ?? 0, other: globalThis.__otherEvals ?? 0, outside: globalThis.__outsideEvals ?? 0 });
const exportsView = exports =>
  h.view(exports && typeof exports === "object" && "req" in exports ? { ...exports, req: null } : exports, frameFile);
`;
  if (side === "twin") {
    return (
      TWIN +
      common +
      String.raw`
const exports = h.nodeRequire(h.at("body.js"));
const outsideNs = target.endsWith(".mjs") ? await import(h.at(target)) : null;
h.emit({
  file: h.at("body.js"),
  seen,
  exports: exportsView(exports),
  sameOutsideRecord: outsideNs ? outsideNs === exports || outsideNs === exports?.["module.exports"] : null,
  evals: evals(),
});
`
    );
  }
  return (
    CAP +
    common +
    String.raw`
const t = h.recordingTable(loader, { keyOf: path => (path === h.at("other.js") ? h.key("other.js") : null) });
const step = loader.requireStep(h.at("body.js"));
const record = loader.makeModuleRecord(h.key("body.js"), null);
step.handler.call(record, record, h.at("body.js"));
const exports = record.exports;
const outsideNs = target.endsWith(".mjs") ? await import(h.at(target)) : null;
const queries = h.frames(exports?.stack, frameFile).map(f => f.query);
h.emit({
  bodyKey: h.key("body.js"),
  otherKey: h.key("other.js"),
  targetFile: h.at(target === "self" ? "body.js" : target),
  handlerIsStep: step.handler === handler,
  seen,
  id: record.id,
  filename: record.filename,
  exports: exportsView(exports),
  keyedFrames: queries.filter(q => q === h.QUERY).length,
  unkeyedFrames: queries.filter(q => q !== h.QUERY).length,
  requireIs: exports?.req ? t.requireKeyOf(exports.req) : null,
  sameOutsideRecord: outsideNs ? outsideNs === exports || outsideNs === exports?.["module.exports"] : null,
  evals: evals(),
  plainInBunsMap: h.at("body.js") in h.nodeRequire.cache,
  compiled: t.of("compiled").map(({ source, ...call }) => ({ ...call, sourceIsFile: source === h.read(call.key.split("?")[0]) })),
  keyOf: t.of("keyOf"),
  load: t.of("load").length,
});
`
  );
}

// A hook that decides `name`'s load (none when `decision` is null), requireStep for its plain path, then
// requireUnderKey under its key; twin.mjs requires the plain path. With `importAfter`, each side then
// imports the module under the key or the plain path, to see whether the record is the one require made.
function underKey(
  side: Side,
  name: string,
  decision: unknown,
  options: { setup?: string; importAfter?: boolean } = {},
) {
  const hook =
    decision === null
      ? ""
      : String.raw`
Bun.plugin({
  name: "user",
  setup(build) {
    build.onLoad({ filter: /${name.replaceAll(".", "\\.")}$/ }, args => {
      hookCalls.push(args.path);
      return ${JSON.stringify(decision)};
    });
  },
});
`;
  const common = String.raw`
const hookCalls = [];
const name = ${JSON.stringify(name)};
const importAfter = ${options.importAfter === true};
${options.setup ?? ""}
${hook}
const shape = value => ({
  esModule: value?.__esModule ?? null,
  keys: value && typeof value === "object" ? Object.keys(value).sort() : null,
});
`;
  if (side === "twin") {
    return (
      TWIN +
      common +
      String.raw`
const result = await h.attempt(() => h.nodeRequire(h.at(name)));
const value = result.value;
const hooksAfterRequire = hookCalls.length;
const sameAsImport = importAfter ? value === (await import(h.at(name))) : null;
h.emit({
  file: h.at(name),
  result: result.error ? result : { value: h.view(value, h.at(name)) },
  ...shape(value),
  hookCalls: hookCalls.slice(0, hooksAfterRequire),
  hooksAfterImport: hookCalls.length,
  sameAsImport,
  evals: globalThis.__evals ?? 0,
  siteLine: globalThis.__sites?.[0]?.line ?? null,
  siteColumn: globalThis.__sites?.[0]?.column ?? null,
});
`
    );
  }
  return (
    CAP +
    common +
    String.raw`
const t = h.recordingTable(loader, globalThis.__tableOptions ?? {});
const step = loader.requireStep(h.at(name));
const result = await h.attempt(() => loader.requireUnderKey(h.key(name), step));
const value = result.value;
const hooksAfterRequire = hookCalls.length;
const loadsAfterRequire = t.of("load").length;
const sameAsImport = importAfter ? value === (await import(h.key(name))) : null;
h.emit({
  file: h.at(name),
  key: h.key(name),
  step: h.view(step),
  result: result.error ? result : { value: h.view(value, h.at(name)) },
  ...shape(value),
  hookCalls: hookCalls.slice(0, hooksAfterRequire),
  hooksAfterImport: hookCalls.length,
  sameAsImport,
  evals: globalThis.__evals ?? 0,
  compiled: t.of("compiled"),
  builtin: t.of("builtin"),
  load: loadsAfterRequire,
  probe: globalThis.__probe ?? null,
});
`
  );
}

function expectServedAsNatively(cap: ChildRecord, twin: ChildRecord) {
  expect(twin.result).toHaveProperty("value");
  expect(cap.result).toEqual(twin.result);
  expect(cap.esModule).toBe(twin.esModule);
  expect(cap.keys).toEqual(twin.keys);
  expect(cap.hookCalls).toEqual(twin.hookCalls);
  expect(cap.evals).toBe(twin.evals);
  expect(cap.load).toBe(0);
}

const ES_BODY = (typed: boolean) =>
  `globalThis.__evals = (globalThis.__evals ?? 0) + 1;\n` +
  `export const value${typed ? ": string" : ""} = "es";\n` +
  `export default function printed(a${typed ? ": number" : ""}) { return a + 1; }\n` +
  `export const stack = new Error("here").stack;\n`;

describe.concurrent("user-load-hooks", () => {
  for (const [label, answer] of ANSWERS) {
    test(`a user file hook whose filter matches a keyed module's plain path, returning ${label}`, async () => {
      const { cap, twin } = await run({ "target.js": TARGET }, hookAnswer("cap", answer), hookAnswer("twin", answer));
      expect(cap.hookCalls).toEqual([{ path: cap.file }]);
      expect(cap.hookCalls).toEqual(twin.hookCalls);
      expect(cap.result).toEqual(twin.result);
      expect(cap.load).toEqual([{ fn: "load", key: cap.key, user: answer, text: 1 }]);
    });
  }

  test("a pending answer by import: table.load gets the settled answer", async () => {
    const answer = { contents: `export const value = "settled";\n`, loader: "js" };
    const files = { "target.js": TARGET };
    const { cap, twin } = await run(files, hookAnswer("cap", answer, true), hookAnswer("twin", answer, true));
    expect(twin.result).toHaveProperty("value");
    expect(cap.result).toEqual(twin.result);
    expect(cap.hookCalls).toEqual(twin.hookCalls);
    expect(cap.load).toEqual([{ fn: "load", key: cap.key, user: answer, text: 1 }]);
  });

  test("a pending answer by require: requireStep throws Bun's own error", async () => {
    const hook = String.raw`
const hookCalls = [];
Bun.plugin({
  name: "user",
  setup(build) {
    build.onLoad({ filter: /target\.js$/ }, args => {
      hookCalls.push(args.path);
      return h.later({ contents: "module.exports = 1;", loader: "js" });
    });
  },
});
`;
    const cap =
      CAP +
      hook +
      String.raw`
const t = h.recordingTable(loader);
const result = await h.attempt(() => h.view(loader.requireStep(h.at("target.js"))));
h.emit({ hookCalls, result, load: t.of("load") });
`;
    const twin =
      TWIN +
      hook +
      String.raw`
const result = await h.attempt(() => h.view(h.nodeRequire(h.at("target.js"))));
h.emit({ hookCalls, result });
`;
    const result = await run({ "target.js": TARGET }, cap, twin);
    expect(result.twin.result).toHaveProperty("error");
    expect(result.cap.result).toEqual(result.twin.result);
    expect(result.cap.hookCalls).toEqual(result.twin.hookCalls);
    expect(result.cap.load).toEqual([]);
  });

  // requireStep refuses a pending answer of the user's hook as Bun's own require does, as an async module, and, as Bun's
  // own require does, still gives its value to Bun's validator, whose refusal, or the answer's rejection, rejects a
  // promise that nothing handles. Bun's hook runner refuses a null or undefined that the hook returns.
  for (const [answered, answer, refusal, pending] of [
    ["null", "null", { name: "TypeError", message: "onLoad() expects an object returned" }, false],
    ["undefined", "undefined", { name: "TypeError", message: "onLoad() expects an object returned" }, false],
    [
      "a pending null",
      "(async () => { await null; return null; })()",
      { name: "Error", message: "Expected module mock to return an object" },
      true,
    ],
    [
      "a pending undefined",
      "(async () => { await null; return undefined; })()",
      { name: "Error", message: "Expected module mock to return an object" },
      true,
    ],
    [
      "a pending rejection",
      `(async () => { await null; throw new Error("hook rejected later"); })()`,
      { name: "Error", message: "hook rejected later" },
      true,
    ],
  ] as const) {
    test(`requireStep of a path whose user file hook answers ${answered}: it throws what Bun's own require of the file throws, and the process reports what Bun's own require leaves`, async () => {
      const hook = String.raw`
const hookCalls = [];
const answers = [];
Bun.plugin({
  name: "user",
  setup(build) {
    build.onLoad({ filter: /target\.js$/ }, args => {
      hookCalls.push(args.path);
      const answer = ${answer};
      answers.push(answer);
      return answer;
    });
  },
});
`;
      // The answers settle after Bun's own reactions to them.
      const settled = "await Promise.allSettled(answers);\n";
      const cap =
        CAP +
        hook +
        String.raw`
const t = h.recordingTable(loader);
const result = await h.attempt(() => h.view(loader.requireStep(h.at("target.js"))));
` +
        settled +
        `h.emit({ hookCalls, result, load: t.of("load") });\n`;
      const twin =
        TWIN +
        hook +
        String.raw`
const result = await h.attempt(() => h.view(h.nodeRequire(h.at("target.js"))));
` +
        settled +
        `h.emit({ hookCalls, result });\n`;
      const result = await run({ "target.js": TARGET }, cap, twin, [], true);
      const error = pending
        ? {
            name: "TypeError",
            message: `require() async module "<dir>/target.js" is unsupported. use "await import()" instead.`,
          }
        : refusal;
      const exits = pending ? { exitCode: 1, rejections: [refusal.message] } : { exitCode: 0, rejections: [] };
      expect(result.twin).toEqual({ hookCalls: ["<dir>/target.js"], result: { error }, ...exits });
      expect(result.cap).toEqual({ ...result.twin, load: [] });
    });
  }

  // requireStep refuses a pending answer of the user's hook as an async module, and, as Bun's own require does, gives
  // its value, once it settles, to Bun's own handling of a hook's answer (handleVirtualModuleResult), which compiles its
  // contents and runs nothing: contents that do not parse reject a promise that nothing handles.
  for (const [answered, contents, exits] of [
    ["contents that do not parse", "module.exports = (;", { exitCode: 1, rejections: ["Unexpected ;"] }],
    [
      "contents that parse",
      "globalThis.__evals = (globalThis.__evals ?? 0) + 1;\nmodule.exports = 1;\n",
      { exitCode: 0, rejections: [] },
    ],
  ] as const) {
    test(`requireStep of a path whose user file hook gives a pending answer with ${answered}: it throws what Bun's own require of the file throws, and the process reports what Bun's own require leaves`, async () => {
      const hook = String.raw`
const hookCalls = [];
const answers = [];
Bun.plugin({
  name: "user",
  setup(build) {
    build.onLoad({ filter: /target\.js$/ }, args => {
      hookCalls.push(args.path);
      const answer = (async () => { await null; return { contents: ${JSON.stringify(contents)}, loader: "js" }; })();
      answers.push(answer);
      return answer;
    });
  },
});
`;
      // The answers settle after Bun's own reactions to them.
      const settled = "await Promise.allSettled(answers);\n";
      const cap =
        CAP +
        hook +
        String.raw`
const t = h.recordingTable(loader);
const result = await h.attempt(() => h.view(loader.requireStep(h.at("target.js"))));
` +
        settled +
        `h.emit({ hookCalls, result, evals: globalThis.__evals ?? 0, load: t.of("load") });\n`;
      const twin =
        TWIN +
        hook +
        String.raw`
const result = await h.attempt(() => h.view(h.nodeRequire(h.at("target.js"))));
` +
        settled +
        `h.emit({ hookCalls, result, evals: globalThis.__evals ?? 0 });\n`;
      const result = await run({ "target.js": TARGET }, cap, twin, [], true);
      const error = {
        name: "TypeError",
        message: `require() async module "<dir>/target.js" is unsupported. use "await import()" instead.`,
      };
      expect(result.twin).toEqual({ hookCalls: ["<dir>/target.js"], result: { error }, evals: 0, ...exits });
      expect(result.cap).toEqual({ ...result.twin, load: [] });
    });
  }

  // A require of a key that no load made, whose ES record an import made, gives the hook's decision to Bun's own
  // handling of a hook's answer before that record serves it, as Bun's own require does: contents that do not parse
  // throw Bun's error, an object answer with an __esModule default is the require's exports, and contents that compile
  // leave the import's record and do not run.
  const IMPORTED_ES = `globalThis.__evals = (globalThis.__evals ?? 0) + 1;\nexport default { from: "disk" };\n`;
  const settledHook = (answer: string) => String.raw`
let hookCalls = 0;
Bun.plugin({
  name: "user",
  setup(build) {
    build.onLoad({ filter: /es\.js$/ }, () => {
      hookCalls++;
      return ${answer};
    });
  },
});
`;
  // What a require gave: whether it is the import's record, and the `from` of its default export or of itself.
  const OUTCOME = String.raw`
const outcome = value => ({ isImport: value === ns, from: value?.default?.from ?? value?.from ?? null });
`;
  for (const [answered, answer, result] of [
    [
      "contents that do not parse",
      `{ contents: "module.exports = (;", loader: "js" }`,
      { error: { name: "BuildMessage", message: "Unexpected ;" } },
    ],
    [
      "contents that compile",
      `{ contents: "globalThis.__evals = (globalThis.__evals ?? 0) + 1; module.exports = 1;", loader: "js" }`,
      { value: { isImport: true, from: "disk" } },
    ],
    [
      "an object module with an __esModule default",
      `{ exports: { __esModule: true, default: { from: "hook" } }, loader: "object" }`,
      { value: { isImport: false, from: "hook" } },
    ],
  ] as const) {
    test(`requireUnderKey for a key that no load made, imported first, whose user file hook then answers ${answered}: it gives what Bun's own require of the file gives`, async () => {
      const cap =
        CAP +
        OUTCOME +
        String.raw`
const t = h.recordingTable(loader);
const ns = await import(h.key("es.js"));
` +
        settledHook(answer) +
        String.raw`
const result = await h.attempt(() => outcome(loader.requireUnderKey(h.key("es.js"), loader.requireStep(h.at("es.js")))));
h.emit({ result, hookCalls, evals: globalThis.__evals ?? 0, load: t.of("load").length });
`;
      const twin =
        TWIN +
        OUTCOME +
        String.raw`
const ns = await import(h.at("es.js"));
` +
        settledHook(answer) +
        String.raw`
const result = await h.attempt(() => outcome(h.nodeRequire(h.at("es.js"))));
h.emit({ result, hookCalls, evals: globalThis.__evals ?? 0 });
`;
      const { cap: got, twin: native } = await run({ "es.js": IMPORTED_ES }, cap, twin);
      expect(native).toEqual({ result, hookCalls: 1, evals: 1 });
      expect(got).toEqual({ ...native, load: 1 });
    });
  }

  // The first requireUnderKey leaves the key's module in Bun's require map, so a second one gives that module before
  // any decision and compiles nothing, as Bun's own second require of the file gets the same record from its require
  // cache and runs no hook. The cap's one hook call is requireStep's own.
  test("requireUnderKey for a key that a first requireUnderKey made, whose user file hook then answers contents that do not parse: the existing record serves it, and the contents are not compiled", async () => {
    const bad = `{ contents: "module.exports = (;", loader: "js" }`;
    const cap =
      CAP +
      String.raw`
const t = h.recordingTable(loader);
const first = loader.requireUnderKey(h.key("es.js"), loader.requireStep(h.at("es.js")));
` +
      settledHook(bad) +
      String.raw`
const result = await h.attempt(() => loader.requireUnderKey(h.key("es.js"), loader.requireStep(h.at("es.js"))) === first);
h.emit({ result, hookCalls, evals: globalThis.__evals ?? 0 });
`;
    const twin =
      TWIN +
      String.raw`
const first = h.nodeRequire(h.at("es.js"));
` +
      settledHook(bad) +
      String.raw`
const result = await h.attempt(() => h.nodeRequire(h.at("es.js")) === first);
h.emit({ result, hookCalls, evals: globalThis.__evals ?? 0 });
`;
    const { cap: got, twin: native } = await run({ "es.js": IMPORTED_ES }, cap, twin);
    expect(native).toEqual({ result: { value: true }, hookCalls: 0, evals: 1 });
    expect(got).toEqual({ result: { value: true }, hookCalls: 1, evals: 1 });
  });

  // Bun's own require answers from any truthy entry of its require map, and user code can put any value there through
  // require.cache.
  test("requireUnderKey of a key whose entry in Bun's require map is no module object gives that entry's exports, as Bun's own require does, reading no decision, compiling nothing and running no hook", async () => {
    const bad = `{ contents: "module.exports = (;", loader: "js" }`;
    const cap =
      CAP +
      String.raw`
const t = h.recordingTable(loader);
` +
      settledHook(bad) +
      String.raw`
const exports = { from: "cache" };
h.nodeRequire.cache[h.key("es.js")] = { exports };
let reads = 0;
const decision = {
  get contents() {
    reads++;
    return "globalThis.__evals = (globalThis.__evals ?? 0) + 1;\nexport default { from: \"decision\" };\n";
  },
  loader: "js",
};
const result = await h.attempt(() => loader.requireUnderKey(h.key("es.js"), { decision }) === exports);
h.emit({ result, hookCalls, evals: globalThis.__evals ?? 0, reads, compiled: t.of("compiled").length });
`;
    const twin =
      TWIN +
      settledHook(bad) +
      String.raw`
const exports = { from: "cache" };
h.nodeRequire.cache[h.at("es.js")] = { exports };
const result = await h.attempt(() => h.nodeRequire(h.at("es.js")) === exports);
h.emit({ result, hookCalls, evals: globalThis.__evals ?? 0, reads: 0, compiled: 0 });
`;
    const { cap: got, twin: native } = await run({ "es.js": IMPORTED_ES }, cap, twin);
    expect(native).toEqual({ result: { value: true }, hookCalls: 0, evals: 0, reads: 0, compiled: 0 });
    expect(got).toEqual(native);
  });

  // A require map hit answers as Bun's own require of the key does, whatever the state of the key's load.
  test("requireUnderKey of a key whose module a first requireUnderKey left in Bun's require map, once its load is dropped: it gives that module, as Bun's own second require of the file does, running no hook", async () => {
    const bad = `{ contents: "module.exports = (;", loader: "js" }`;
    const table = `{ queries: [h.QUERY], boundModule: {}, resolve: () => null, load: () => null, require: () => h.nodeRequire, compiled() {}, keyOf: () => null, builtin: () => false }`;
    const cap =
      CAP +
      String.raw`
const drop = loader.registerLoad(${table});
const first = loader.requireUnderKey(h.key("es.js"), { loader: "js" });
drop();
` +
      settledHook(bad) +
      String.raw`
const result = await h.attempt(() => loader.requireUnderKey(h.key("es.js"), { loader: "js" }) === first);
h.emit({ result, hookCalls, evals: globalThis.__evals ?? 0 });
`;
    const twin =
      TWIN +
      String.raw`
const first = h.nodeRequire(h.at("es.js"));
` +
      settledHook(bad) +
      String.raw`
const result = await h.attempt(() => h.nodeRequire(h.at("es.js")) === first);
h.emit({ result, hookCalls, evals: globalThis.__evals ?? 0 });
`;
    const { cap: got, twin: native } = await run({ "es.js": IMPORTED_ES }, cap, twin);
    expect(native).toEqual({ result: { value: true }, hookCalls: 0, evals: 1 });
    expect(got).toEqual(native);
  });

  // With no live load holding the key's query, requireUnderKey is Bun's own require of the key, whatever the step: it
  // reads no step, and the file loads once, under the key, as Bun's own require of the key loads it.
  test("requireUnderKey of a key whose load is dropped, with nothing in Bun's require map: it gives Bun's own require of the key and reads no step", async () => {
    const table = `{ queries: [h.QUERY], boundModule: {}, resolve: () => null, load: () => null, require: () => h.nodeRequire, compiled() {}, keyOf: () => null, builtin: () => false }`;
    const cached = `Object.keys(h.nodeRequire.cache).filter(id => id.includes("es.js"))`;
    const cap =
      CAP +
      String.raw`
loader.registerLoad(${table})();
let reads = 0;
const step = {
  get decision() {
    reads++;
    return undefined;
  },
  get loader() {
    reads++;
    return "js";
  },
};
const result = await h.attempt(() => loader.requireUnderKey(h.key("es.js"), step).default.from);
h.emit({ result, reads, evals: globalThis.__evals ?? 0, cached: ${cached} });
`;
    const twin =
      TWIN +
      String.raw`
const result = await h.attempt(() => h.nodeRequire(h.key("es.js")).default.from);
h.emit({ result, reads: 0, evals: globalThis.__evals ?? 0, cached: ${cached} });
`;
    const { cap: got, twin: native } = await run({ "es.js": IMPORTED_ES }, cap, twin);
    expect(native).toEqual({ result: { value: "disk" }, reads: 0, evals: 1, cached: ["<dir>/es.js?omp-context=1"] });
    expect(got).toEqual(native);
  });

  // Bun's own require of a key whose file is missing runs the onResolve hooks for the key once, then fails to resolve
  // it. The step is not read.
  test("requireUnderKey of a missing file's key whose load is dropped: it throws Bun's own resolution error, and the onResolve hook sees the key once", async () => {
    const table = `{ queries: [h.QUERY], boundModule: {}, resolve: () => null, load: () => null, require: () => h.nodeRequire, compiled() {}, keyOf: () => null, builtin: () => false }`;
    const program = (setup: string, request: string, reads: string) => String.raw`
${setup}
const hooks = [];
Bun.plugin({
  name: "resolve",
  setup(build) {
    build.onResolve({ filter: /gone\.js/ }, args => {
      hooks.push(args.path);
    });
  },
});
let error = null;
try {
  ${request};
} catch (caught) {
  error = { name: caught?.name ?? null, code: caught?.code ?? null, message: String(caught?.message).split("\n")[0] };
}
h.emit({ error, hooks, reads: ${reads} });
`;
    const cap =
      CAP +
      program(
        `loader.registerLoad(${table})();
let reads = 0;
const step = {
  get loader() {
    reads++;
    return "js";
  },
};`,
        `loader.requireUnderKey(h.key("gone.js"), step)`,
        "reads",
      );
    const twin = TWIN + program("", `h.nodeRequire(h.key("gone.js"))`, "0");
    const { cap: got, twin: native } = await run({}, cap, twin);
    expect(native).toEqual({
      error: { name: "ResolveMessage", code: "MODULE_NOT_FOUND", message: expect.any(String) },
      hooks: ["<dir>/gone.js?omp-context=1"],
      reads: 0,
    });
    expect(got).toEqual(native);
  });

  test("a CommonJS file reached by import, with the hook calls counted: the hooks run once per record", async () => {
    const body = `globalThis.__evals = (globalThis.__evals ?? 0) + 1;\nmodule.exports = { value: "cjs" };\n`;
    const hook = String.raw`
let hookCalls = 0;
Bun.plugin({
  name: "user",
  setup(build) {
    build.onLoad({ filter: /body\.cjs$/ }, () => {
      hookCalls++;
      return { contents: ${JSON.stringify(body)}, loader: "js" };
    });
  },
});
`;
    const cap =
      CAP +
      hook +
      String.raw`
const t = h.recordingTable(loader);
const first = await h.attempt(async () => h.view(await import(h.key("body.cjs"))));
const again = await h.attempt(async () => h.view(await import(h.key("body.cjs"))));
h.emit({ hookCalls, evals: globalThis.__evals ?? 0, first, again, load: t.of("load").length });
`;
    const twin =
      TWIN +
      hook +
      String.raw`
const first = await h.attempt(async () => h.view(await import(h.at("body.cjs"))));
const again = await h.attempt(async () => h.view(await import(h.at("body.cjs"))));
h.emit({ hookCalls, evals: globalThis.__evals ?? 0, first, again });
`;
    const result = await run({ "body.cjs": body }, cap, twin);
    expect(result.twin.hookCalls).toBe(1);
    expect(result.cap.hookCalls).toBe(result.twin.hookCalls);
    expect(result.cap.evals).toBe(result.twin.evals);
    expect(result.cap.first).toEqual(result.twin.first);
    expect(result.cap.again).toEqual(result.twin.again);
    expect(result.cap.load).toBe(1);
  });

  test("two matching hooks: the first match decides", async () => {
    const first = { contents: `export const value = "first";\n`, loader: "js" };
    const hook = String.raw`
const hookCalls = [];
Bun.plugin({
  name: "user",
  setup(build) {
    build.onLoad({ filter: /target\.js$/ }, args => {
      hookCalls.push("first:" + args.path);
      return ${JSON.stringify(first)};
    });
    build.onLoad({ filter: /\.js$/ }, args => {
      hookCalls.push("second:" + args.path);
      return { contents: "export const value = 'second';", loader: "js" };
    });
  },
});
`;
    const cap =
      CAP +
      hook +
      String.raw`
const t = h.recordingTable(loader);
const result = await h.attempt(async () => h.view(await import(h.key("target.js"))));
h.emit({ hookCalls, result, key: h.key("target.js"), load: t.of("load") });
`;
    const twin =
      TWIN +
      hook +
      String.raw`
const result = await h.attempt(async () => h.view(await import(h.at("target.js"))));
h.emit({ hookCalls, result });
`;
    const result = await run({ "target.js": TARGET }, cap, twin);
    expect(result.twin.hookCalls).toHaveLength(1);
    expect(result.cap.hookCalls).toEqual(result.twin.hookCalls);
    expect(result.cap.result).toEqual(result.twin.result);
    expect(result.cap.load).toEqual([{ fn: "load", key: result.cap.key, user: first, text: 1 }]);
  });

  // Each reach loads its own file, so that a failed load of one leaves nothing behind for the other.
  test.each([
    ["a hook that throws", `throw new Error("the hook failed");`],
    ["one that returns what Bun refuses: contents that are not text", `return { contents: 42 };`],
    ["one that returns what Bun refuses: a value that is not an object", `return 42;`],
  ])("%s gives the native error at that load, by import and by require", async (_, hookBody) => {
    const hook = String.raw`
const hookCalls = [];
Bun.plugin({
  name: "user",
  setup(build) {
    build.onLoad({ filter: /(imported|required)\.js$/ }, args => {
      hookCalls.push(args.path);
      ${hookBody}
    });
  },
});
`;
    const cap =
      CAP +
      hook +
      String.raw`
const t = h.recordingTable(loader);
const byImport = await h.attempt(async () => h.view(await import(h.key("imported.js"))));
const byRequire = await h.attempt(() => h.view(loader.requireStep(h.at("required.js"))));
h.emit({ hookCalls, byImport, byRequire, load: t.of("load") });
`;
    const twin =
      TWIN +
      hook +
      String.raw`
const byImport = await h.attempt(async () => h.view(await import(h.at("imported.js"))));
const byRequire = await h.attempt(() => h.view(h.nodeRequire(h.at("required.js"))));
h.emit({ hookCalls, byImport, byRequire });
`;
    const result = await run({ "imported.js": TARGET, "required.js": TARGET }, cap, twin);
    expect(result.twin.byImport).toHaveProperty("error");
    expect(result.twin.byRequire).toHaveProperty("error");
    expect(result.cap.byImport).toEqual(result.twin.byImport);
    expect(result.cap.byRequire).toEqual(result.twin.byRequire);
    expect(result.cap.hookCalls).toEqual(result.twin.hookCalls);
    expect(result.cap.load).toEqual([]);
  });

  test("blob and data hooks with catch-all filters do not run for a file load", async () => {
    const hook = String.raw`
const hookCalls = [];
Bun.plugin({
  name: "user",
  setup(build) {
    for (const namespace of ["blob", "data"]) {
      build.onLoad({ filter: /.*/, namespace }, args => {
        hookCalls.push(namespace + ":" + args.path);
        return { contents: "export const value = 'from " + namespace + "';", loader: "js" };
      });
    }
  },
});
`;
    const cap =
      CAP +
      hook +
      String.raw`
const t = h.recordingTable(loader);
const imported = await h.attempt(async () => h.view(await import(h.key("target.js"))));
const step = await h.attempt(() => h.view(loader.requireStep(h.at("plain.js"))));
h.emit({ hookCalls, imported, step, key: h.key("target.js"), load: t.of("load") });
`;
    const twin =
      TWIN +
      hook +
      String.raw`
const imported = await h.attempt(async () => h.view(await import(h.at("target.js"))));
const required = await h.attempt(() => h.view(h.nodeRequire(h.at("plain.js"))));
h.emit({ hookCalls, imported, required });
`;
    const files = { "target.js": TARGET, "plain.js": `module.exports = { value: "plain" };\n` };
    const result = await run(files, cap, twin);
    expect(result.twin.hookCalls).toEqual([]);
    expect(result.twin.required).toEqual({ value: { value: "plain" } });
    expect(result.cap.hookCalls).toEqual([]);
    expect(result.cap.imported).toEqual(result.twin.imported);
    expect(result.cap.step).toEqual({ value: { loader: "jsx" } });
    expect(result.cap.load).toEqual([{ fn: "load", key: result.cap.key, user: null, text: 1 }]);
  });

  test("requireStep for a CommonJS file with a matching hook returns the hook's decision, and no handler is called", async () => {
    const decision = { contents: `module.exports = { value: "hook" };\n`, loader: "js" };
    const setup = String.raw`
const decision = ${JSON.stringify(decision)};
const hookCalls = [];
let handlerCalls = 0;
Module._extensions[".js"] = function handler(module, filename) {
  handlerCalls++;
  module.exports = "handler";
};
Bun.plugin({
  name: "user",
  setup(build) {
    build.onLoad({ filter: /plain\.js$/ }, args => {
      hookCalls.push(args.path);
      return decision;
    });
  },
});
`;
    const cap =
      CAP +
      setup +
      String.raw`
const step = await h.attempt(() => h.view(loader.requireStep(h.at("plain.js"))));
h.emit({ file: h.at("plain.js"), step, hookCalls, handlerCalls });
`;
    const twin =
      TWIN +
      setup +
      String.raw`
const result = await h.attempt(() => h.view(h.nodeRequire(h.at("plain.js"))));
h.emit({ file: h.at("plain.js"), result, hookCalls, handlerCalls });
`;
    const result = await run({ "plain.js": `module.exports = { value: "file" };\n` }, cap, twin);
    expect(result.twin.handlerCalls).toBe(0);
    expect(result.cap.step).toEqual({ value: { decision } });
    expect(result.cap.hookCalls).toEqual([result.cap.file]);
    expect(result.cap.hookCalls).toEqual(result.twin.hookCalls);
    expect(result.cap.handlerCalls).toBe(0);
  });

  test("requireStep with a handler user code assigned to Module._extensions['.js'] returns that handler", async () => {
    const setup = String.raw`
const calls = [];
function handler(module, filename) {
  calls.push({ filename, thisIsModule: this === module });
  module.exports = "handler";
}
Module._extensions[".js"] = handler;
`;
    const cap =
      CAP +
      setup +
      String.raw`
const step = loader.requireStep(h.at("plain.js"));
h.emit({ keys: Object.keys(step), isHandler: step.handler === handler, calls });
`;
    const twin =
      TWIN +
      setup +
      String.raw`
const result = h.nodeRequire(h.at("plain.js"));
h.emit({ result, calls: calls.map(call => ({ ...call, filename: call.filename === h.at("plain.js") })) });
`;
    const result = await run({ "plain.js": `module.exports = "file";\n` }, cap, twin);
    expect(result.twin).toEqual({ result: "handler", calls: [{ filename: true, thisIsModule: true }] });
    expect(result.cap).toEqual({ keys: ["handler"], isHandler: true, calls: [] });
  });

  // Read (b) of Bun's registry: for an extension that Bun's loader map does not know, while no built-in
  // extension has an entry, once the main module has been transpiled; so both while the main module
  // runs and after it has finished.
  test("requireStep with a handler user code assigned for an extension Bun's loader map does not know", async () => {
    const setup = String.raw`
const calls = [];
function handler(module, filename) {
  calls.push(filename.slice(-8));
  module.exports = "coffee";
}
Module._extensions[".coffee"] = handler;
`;
    const cap =
      CAP +
      setup +
      String.raw`
const stepView = step => ({ keys: Object.keys(step), isHandler: step.handler === handler, loader: step.loader ?? null });
const during = stepView(loader.requireStep(h.at("a.coffee")));
setImmediate(() => {
  const after = stepView(loader.requireStep(h.at("b.coffee")));
  h.emit({ during, after, calls });
});
`;
    const twin =
      TWIN +
      setup +
      String.raw`
await h.attempt(() => h.nodeRequire(h.at("a.coffee")));
setImmediate(async () => {
  await h.attempt(() => h.nodeRequire(h.at("b.coffee")));
  h.emit({ during: calls.includes("a.coffee"), after: calls.includes("b.coffee") });
});
`;
    const files = { "a.coffee": `module.exports = "a";\n`, "b.coffee": `module.exports = "b";\n` };
    const result = await run(files, cap, twin);
    const handlerStep = { keys: ["handler"], isHandler: true, loader: null };
    expect(result.twin).toEqual({ during: true, after: true });
    expect(result.cap).toEqual({ during: handlerStep, after: handlerStep, calls: [] });
  });

  // Read (b) is skipped for a path the loader map gives a loader, here from bunfig, while read (a), which
  // applies once a built-in extension has an entry, comes before the loader map for every path.
  test("requireStep follows both registry reads: a handler for an extension a bunfig [loader] entry maps is the step only once a built-in extension has an entry", async () => {
    const setup = String.raw`
const calls = [];
function handler(module, filename) {
  calls.push(filename.slice(-8));
  module.exports = "handler";
}
Module._extensions[".coffee"] = handler;
`;
    const cap =
      CAP +
      setup +
      String.raw`
const stepView = step => ({ keys: Object.keys(step), isHandler: step.handler === handler, loader: step.loader ?? null });
const mapped = stepView(loader.requireStep(h.at("a.coffee")));
Module._extensions[".js"] = Module._extensions[".js"];
const builtIn = stepView(loader.requireStep(h.at("b.coffee")));
h.emit({ mapped, builtIn, calls });
`;
    const twin =
      TWIN +
      setup +
      String.raw`
const mapped = await h.attempt(() => h.nodeRequire(h.at("a.coffee")));
Module._extensions[".js"] = Module._extensions[".js"];
const builtIn = await h.attempt(() => h.nodeRequire(h.at("b.coffee")));
h.emit({ mapped, builtIn, calls });
`;
    const files = {
      "bunfig.toml": `[loader]\n".coffee" = "js"\n`,
      "a.coffee": `module.exports = "a";\n`,
      "b.coffee": `module.exports = "b";\n`,
    };
    const result = await run(files, cap, twin);
    expect(result.twin).toEqual({ mapped: { value: "a" }, builtIn: { value: "handler" }, calls: ["b.coffee"] });
    expect(result.cap).toEqual({
      mapped: { keys: ["loader"], isHandler: false, loader: "js" },
      builtIn: { keys: ["handler"], isHandler: true, loader: null },
      calls: [],
    });
  });

  test("requireStep with Bun's own .js handler written back after a wrap (so its registry holds the js loader)", async () => {
    const setup = String.raw`
const own = Module._extensions[".js"];
function wrap(module, filename) {
  return own(module, filename);
}
`;
    const cap =
      CAP +
      setup +
      String.raw`
const before = h.view(loader.requireStep(h.at("before.js")));
Module._extensions[".js"] = wrap;
const wrapped = loader.requireStep(h.at("after.js")).handler === wrap;
Module._extensions[".js"] = own;
const after = h.view(loader.requireStep(h.at("after.js")));
h.emit({ before, wrapped, after });
`;
    const twin =
      TWIN +
      setup +
      String.raw`
const before = await h.attempt(() => h.view(h.nodeRequire(h.at("before.js"))));
Module._extensions[".js"] = wrap;
Module._extensions[".js"] = own;
const after = await h.attempt(() => h.view(h.nodeRequire(h.at("after.js"))));
h.emit({ before, after });
`;
    const result = await run({ "before.js": JSX_CJS, "after.js": JSX_CJS }, cap, twin);
    // The JSX body parses with the default `jsx` loader and fails with Bun's own `js` loader.
    expect(result.twin.before).toHaveProperty("value");
    expect(result.twin.after).toHaveProperty("error");
    expect(result.cap).toEqual({ before: { loader: "jsx" }, wrapped: true, after: { loader: "js" } });
  });

  test("requireStep with Bun's .js handler assigned to .jsx", async () => {
    const cap =
      CAP +
      String.raw`
const before = h.view(loader.requireStep(h.at("before.jsx")));
Module._extensions[".jsx"] = Module._extensions[".js"];
const after = h.view(loader.requireStep(h.at("after.jsx")));
h.emit({ before, after });
`;
    const twin =
      TWIN +
      String.raw`
const before = await h.attempt(() => h.view(h.nodeRequire(h.at("before.jsx"))));
Module._extensions[".jsx"] = Module._extensions[".js"];
const after = await h.attempt(() => h.view(h.nodeRequire(h.at("after.jsx"))));
h.emit({ before, after });
`;
    const result = await run({ "before.jsx": JSX_CJS, "after.jsx": JSX_CJS }, cap, twin);
    expect(result.twin.before).toHaveProperty("value");
    expect(result.twin.after).toHaveProperty("error");
    expect(result.cap).toEqual({ before: { loader: "jsx" }, after: { loader: "js" } });
  });

  test("requireStep with a bunfig [loader] entry mapping .js", async () => {
    const files = {
      "bunfig.toml": `[loader]\n".js" = "ts"\n`,
      "typed.js": `const v: number = 1;\nmodule.exports = { v };\n`,
    };
    const result = await run(
      files,
      CAP + `h.emit({ step: h.view(loader.requireStep(h.at("typed.js"))) });\n`,
      TWIN + `h.emit({ result: await h.attempt(() => h.nodeRequire(h.at("typed.js"))) });\n`,
    );
    expect(result.twin.result).toEqual({ value: { v: 1 } });
    expect(result.cap.step).toEqual({ loader: "ts" });
  });

  test("requireStep with none: the path's default loader", async () => {
    const files: Record<string, string> = {
      "plain.js": JSX_CJS,
      "plain.jsx": JSX_CJS,
      "plain.cjs": `module.exports = "cjs";\n`,
      "plain.mjs": `export default "mjs";\n`,
      "plain.ts": `module.exports = "ts" as string;\n`,
      "plain.cts": `module.exports = "cts" as string;\n`,
      "plain.mts": `export default "mts" as string;\n`,
      "plain.tsx": `${CLASSIC}const h = (t: string, p: unknown, ...c: unknown[]) => ({ t, c });\nmodule.exports = <b>tsx</b>;\n`,
      "data.json": `{ "value": 1 }`,
      "data.toml": `value = 1\n`,
    };
    const names = JSON.stringify(Object.keys(files));
    const result = await run(
      files,
      CAP + `h.emit(Object.fromEntries(${names}.map(name => [name, h.view(loader.requireStep(h.at(name)))])));\n`,
      TWIN +
        String.raw`
const failed = [];
for (const name of ${names}) if ("error" in (await h.attempt(() => h.nodeRequire(h.at(name))))) failed.push(name);
h.emit({ failed });
`,
    );
    expect(result.twin).toEqual({ failed: [] });
    expect(result.cap).toEqual({
      "plain.js": { loader: "jsx" },
      "plain.jsx": { loader: "jsx" },
      "plain.cjs": { loader: "js" },
      "plain.mjs": { loader: "js" },
      "plain.ts": { loader: "ts" },
      "plain.cts": { loader: "ts" },
      "plain.mts": { loader: "ts" },
      "plain.tsx": { loader: "tsx" },
      "data.json": { loader: "json" },
      "data.toml": { loader: "toml" },
    });
  });

  test.each([
    ["a toml decision", "config.toml", { contents: `value = "toml"\n[table]\nkey = 1\n`, loader: "toml" }],
    ["a yaml decision", "config.yaml", { contents: `value: yaml\nlist: [1, 2]\n`, loader: "yaml" }],
    ["an exports decision", "config.js", { exports: { value: "object", default: "the default" }, loader: "object" }],
  ])("requireUnderKey for %s returns what Bun's own require returns, with no hook run", async (_, name, decision) => {
    const files = { [name]: `module.exports = "file";\n` };
    const { cap, twin } = await run(files, underKey("cap", name, decision), underKey("twin", name, decision));
    expect(cap.step).toEqual({ decision });
    expectServedAsNatively(cap, twin);
    expect(cap.hookCalls).toEqual([cap.file]);
    expect(cap.compiled).toEqual([]);
  });

  test("requireUnderKey for a json file with no decision", async () => {
    const files = { "data.json": `{ "value": "json", "list": [1, 2] }` };
    const { cap, twin } = await run(files, underKey("cap", "data.json", null), underKey("twin", "data.json", null));
    expect(cap.step).toEqual({ loader: "json" });
    expectServedAsNatively(cap, twin);
    expect(cap.compiled).toEqual([]);
  });

  test.each([
    ["an ES .js file", "es.js", ES_BODY(false), "jsx"],
    ["an ES .ts file", "es.ts", ES_BODY(true), "ts"],
  ])(
    "requireUnderKey for %s: module.exports ?? namespace and __esModule as natively, from the key's ES record",
    async (_, name, body, loaderName) => {
      const options = { importAfter: true };
      const { cap, twin } = await run(
        { [name]: body },
        underKey("cap", name, null, options),
        underKey("twin", name, null, options),
      );
      expect(cap.step).toEqual({ loader: loaderName });
      expectServedAsNatively(cap, twin);
      expect(twin.sameAsImport).toBe(true);
      expect(cap.sameAsImport).toBe(true);
      expect(cap.hooksAfterImport).toBe(twin.hooksAfterImport);
      expect(cap.compiled).toEqual([
        { fn: "compiled", key: cap.key, text: 1, source: body, reach: ["require", loaderName] },
      ]);
    },
  );

  test("requireUnderKey for an ES decision", async () => {
    const decision = { contents: ES_BODY(true), loader: "ts" };
    const files = { "es.js": TARGET };
    const { cap, twin } = await run(files, underKey("cap", "es.js", decision), underKey("twin", "es.js", decision));
    expect(cap.step).toEqual({ decision });
    expectServedAsNatively(cap, twin);
    expect(cap.hookCalls).toEqual([cap.file]);
    expect(cap.compiled).toEqual([
      { fn: "compiled", key: cap.key, text: 1, source: decision.contents, reach: ["require", "ts"] },
    ]);
  });

  test.each(["js", "jsx", "ts", "tsx"])(
    "requireUnderKey gives each JS-family text to compiled with by require and the loader Bun compiles it with: %s",
    async loaderName => {
      const typed = loaderName.startsWith("t");
      const jsx = loaderName.endsWith("x");
      const factory = typed
        ? `const h = (t: string, p: unknown, ...c: unknown[]) => ({ t, c });\n`
        : `const h = (t, p, ...c) => ({ t, c });\n`;
      const contents =
        (jsx ? CLASSIC + factory : "") +
        `export const value${typed ? ": string" : ""} = ${JSON.stringify(loaderName)};\n` +
        (jsx ? `export const element = <b>{value}</b>;\n` : "");
      const decision = { contents, loader: loaderName };
      const files = { "es.js": TARGET };
      const { cap, twin } = await run(files, underKey("cap", "es.js", decision), underKey("twin", "es.js", decision));
      expectServedAsNatively(cap, twin);
      expect(cap.compiled).toEqual([
        { fn: "compiled", key: cap.key, text: 1, source: contents, reach: ["require", loaderName] },
      ]);
    },
  );

  // A hook's answer whose fields count their reads, so that any read of it beyond Bun's own parse shows.
  const COUNTED = `export const value = "hook";\n`;
  function countedAnswer(side: Side, forward: boolean, reach: "import" | "require") {
    const hook = String.raw`
const reads = { contents: 0, loader: 0 };
const answer = {
  get contents() {
    reads.contents++;
    return ${JSON.stringify(COUNTED)};
  },
  get loader() {
    reads.loader++;
    return "js";
  },
};
const hookCalls = [];
Bun.plugin({
  name: "user",
  setup(build) {
    build.onLoad({ filter: /target\.js$/ }, args => {
      hookCalls.push(args.path);
      return answer;
    });
  },
});
`;
    const reached = (specifier: string) =>
      reach === "import" ? `await import(${specifier})` : `h.nodeRequire(${specifier})`;
    if (side === "twin")
      return (
        TWIN +
        hook +
        String.raw`
const result = await h.attempt(async () => h.view(${reached(`h.at("target.js")`)}));
h.emit({ hookCalls, reads, result });
`
      );
    return (
      CAP +
      hook +
      String.raw`
const calls = [];
loader.registerLoad({
  queries: [h.QUERY],
  boundModule: {},
  resolve: () => null,
  load(key, user, text) {
    calls.push({ fn: "load", key, user: user === answer ? "the hook's answer" : user === null ? null : "another value", text });
    return ${forward ? "user" : "null"};
  },
  require: () => h.nodeRequire,
  compiled(key, text, source, ...reach) {
    calls.push({ fn: "compiled", key, text, source, reach });
  },
  keyOf: () => null,
  builtin: () => false,
});
const result = await h.attempt(async () => h.view(${reached(`h.key("target.js")`)}));
h.emit({ key: h.key("target.js"), hookCalls, reads, result, calls });
`
    );
  }

  // `by` names the path that compiles the text. An import of the key is Bun's import path. A require of a key that the
  // module loader holds nothing for is Bun's require path with a CommonJS target, whatever kind of module the text is.
  const reaches = [
    ["import, Bun's import path", "import"],
    ["require of a key with no module loader entry, Bun's require path with a CommonJS target", "require"],
  ] as const;
  for (const [forward, route] of [
    [true, "returns unchanged"],
    [false, "answers null after"],
  ] as const) {
    test.each(reaches)(
      `a user hook's decision with counting accessors that table.load ${route}, reached by %s: compiled gets its contents under load's number with by %s, and nothing reads the answer beyond Bun's one parse`,
      async (_, reach) => {
        const { cap, twin } = await run(
          { "target.js": TARGET },
          countedAnswer("cap", forward, reach),
          countedAnswer("twin", forward, reach),
        );
        expect(twin.result).toHaveProperty("value.value", "hook");
        // One comparison, so that its diff names every field that differs.
        expect({ result: cap.result, hookCalls: cap.hookCalls, reads: cap.reads, calls: cap.calls }).toEqual({
          result: twin.result,
          hookCalls: twin.hookCalls,
          reads: twin.reads,
          calls: [
            { fn: "load", key: cap.key, user: "the hook's answer", text: 1 },
            { fn: "compiled", key: cap.key, text: 1, source: COUNTED, reach: [reach, "js"] },
          ],
        });
      },
    );
  }

  // Bun's own error for a hook's answer whose loader it does not know, as official Bun 1.4.5 (a7733435c) gives it to
  // an import and to a require of the file.
  const UNKNOWN_LOADER = {
    name: "Error",
    message: 'Expected loader to be one of "js", "jsx", "object", "ts", "tsx", "toml", "yaml", "json", "xml", or "md"',
  };

  type Route = "forward" | "null" | "dropped" | "step" | "reuse";
  const routeNames: Record<Route, string> = {
    forward: "under a table whose load returns the hook's answer unchanged",
    null: "under a table whose load answers null after the hook decided",
    dropped: "with no table holding the key, which the hook dropped",
    step: "through requireStep and requireUnderKey",
    reuse: "on record reuse, after an import with no hook made the key's record",
  };
  /**
   * A user file hook of target.js that answers what the expression `answer` gives, then a request of target.js: under
   * the load's key by `route` in cap.mjs, and of its plain path in twin.mjs. On record reuse the hook is installed
   * after the first import, so it runs for the later require, whose record answers.
   */
  function hookRoute(side: Side, route: Route, reach: "import" | "require", answer: string, pending = false) {
    const common = String.raw`
const reads = [];
const hookCalls = [];
let drop = () => {};
const answerOf = () => ${answer};
const installHook = () =>
  Bun.plugin({
    name: "user",
    setup(build) {
      build.onLoad({ filter: /target\.js$/ }, args => {
        hookCalls.push(args.path);
        ${route === "dropped" ? "drop();" : ""}
        const answer = answerOf();
        return ${pending ? "h.later(answer)" : "answer"};
      });
    },
  });
`;
    const request = (target: string) =>
      route === "step" && side === "cap"
        ? `loader.requireUnderKey(${target}, loader.requireStep(h.at("target.js")))`
        : reach === "import"
          ? `await import(${target})`
          : `h.nodeRequire(${target})`;
    // A JSON view cannot tell the import's record from another module of the same file, so on record reuse each side
    // also notes whether the require got the import's namespace.
    const reached = (target: string) =>
      route === "reuse"
        ? `const imported = await import(${target});\ninstallHook();\nlet got;\n` +
          `const result = await h.attempt(async () => h.view((got = ${request(target)})));\nconst isImport = got === imported;\n`
        : `installHook();\nconst result = await h.attempt(async () => h.view(${request(target)}));\n`;
    const fields = route === "reuse" ? "hookCalls, reads, result, isImport" : "hookCalls, reads, result";
    if (side === "twin") return TWIN + common + reached(`h.at("target.js")`) + `h.emit({ ${fields} });\n`;
    return (
      CAP +
      common +
      String.raw`
const loads = [];
const file = h.read(h.at("target.js"));
drop = loader.registerLoad({
  queries: [h.QUERY],
  boundModule: {},
  resolve: () => null,
  load(key, user, text) {
    loads.push({ key, user: user === null ? null : "the hook's answer", text });
    return ${route === "forward" ? "user" : route === "reuse" ? `{ contents: file, loader: "js" }` : "null"};
  },
  require: () => h.nodeRequire,
  compiled() {},
  keyOf: () => null,
  builtin: () => false,
});
` +
      reached(`h.key("target.js")`) +
      `h.emit({ ${fields}, loads });\n`
    );
  }

  for (const route of ["forward", "null", "dropped"] as const) {
    for (const reach of ["import", "require"] as const) {
      test(`a user hook that answers a commonjs answer, ${routeNames[route]}, reached by ${reach}: it is refused as Bun's own ${reach} of the file refuses it, and table.load is not called`, async () => {
        const answer = `({ loader: "commonjs", exports: { from: "hook" } })`;
        const { cap, twin } = await run(
          { "target.js": TARGET },
          hookRoute("cap", route, reach, answer),
          hookRoute("twin", route, reach, answer),
        );
        expect(twin.result).toEqual({ error: UNKNOWN_LOADER });
        expect({ result: cap.result, hookCalls: cap.hookCalls, loads: cap.loads }).toEqual({
          result: twin.result,
          hookCalls: twin.hookCalls,
          loads: [],
        });
      });
    }
  }

  // An answer whose `loader` reads "js" once and "commonjs" after, and whose `contents` counts its reads: Bun reads a
  // hook's answer once, so a second read of it is refused where Bun's own load serves it.
  const SHIFTING = String.raw`(() => {
  const count = { loader: 0, contents: 0 };
  reads.push(count);
  return {
    get loader() {
      count.loader++;
      return count.loader === 1 ? "js" : "commonjs";
    },
    get contents() {
      count.contents++;
      return ${JSON.stringify(COUNTED)};
    },
  };
})()`;
  const shifting: [Route, "import" | "require", boolean][] = [
    ...(["forward", "null", "dropped"] as const).flatMap(route => [
      [route, "import", false] as [Route, "import" | "require", boolean],
      [route, "import", true] as [Route, "import" | "require", boolean],
      [route, "require", false] as [Route, "import" | "require", boolean],
    ]),
    ["step", "require", false],
    ["reuse", "require", false],
  ];
  for (const [route, reach, pending] of shifting) {
    test(`a user hook whose answer's loader reads "js" first and "commonjs" after, ${pending ? "pending" : "settled"}, ${routeNames[route]}, reached by ${reach}: Bun reads the answer once, with the outcome and reads of Bun's own ${reach} of the file`, async () => {
      const { cap, twin } = await run(
        { "target.js": TARGET },
        hookRoute("cap", route, reach, SHIFTING, pending),
        hookRoute("twin", route, reach, SHIFTING, pending),
      );
      // Bun's own require serves the hook's answer, and on record reuse the record the import made answers.
      expect(twin.result).toHaveProperty("value.value", route === "reuse" ? "file" : "hook");
      if (route === "reuse") expect(twin.isImport).toBe(true);
      expect({ result: cap.result, hookCalls: cap.hookCalls, reads: cap.reads, isImport: cap.isImport }).toEqual({
        result: twin.result,
        hookCalls: twin.hookCalls,
        reads: twin.reads,
        isImport: twin.isImport,
      });
    });
  }

  test("requireUnderKey of a hand-built decision step with a commonjs answer: it is refused as Bun's own require of the file refuses a hook's commonjs answer", async () => {
    const exports = `{ from: "step" }`;
    const capScript =
      CAP +
      String.raw`
const t = h.recordingTable(loader);
const result = await h.attempt(() =>
  h.view(loader.requireUnderKey(h.key("target.js"), { decision: { loader: "commonjs", exports: ${exports} } })),
);
h.emit({ result, load: t.of("load"), compiled: t.of("compiled") });
`;
    const twinScript =
      TWIN +
      String.raw`
Bun.plugin({
  name: "user",
  setup(build) {
    build.onLoad({ filter: /target\.js$/ }, () => ({ loader: "commonjs", exports: ${exports} }));
  },
});
const result = await h.attempt(() => h.view(h.nodeRequire(h.at("target.js"))));
h.emit({ result });
`;
    const { cap, twin } = await run({ "target.js": TARGET }, capScript, twinScript);
    expect(twin.result).toEqual({ error: UNKNOWN_LOADER });
    expect(cap).toEqual({ result: twin.result, load: [], compiled: [] });
  });

  test.each([
    ["a .js", "marked.js"],
    ["a .ts", "marked.ts"],
  ])(
    "requireUnderKey for %s that starts with a byte-order mark and a shebang serves what Bun's own require serves",
    async (_, name) => {
      const files = { [name]: `\uFEFF#!/usr/bin/env node\nexport const value = "marked";\n` };
      const { cap, twin } = await run(files, underKey("cap", name, null), underKey("twin", name, null));
      expectServedAsNatively(cap, twin);
    },
  );

  test.each([
    ["a .js", "marked.js"],
    ["a .ts", "marked.ts"],
  ])(
    "requireUnderKey for %s that starts with a byte-order mark gives the stack positions of Bun's own require",
    async (_, name) => {
      const files = { [name]: `\uFEFFexport const stack = new Error("here").stack;\n` };
      const { cap, twin } = await run(files, underKey("cap", name, null), underKey("twin", name, null));
      expect(twin.result).toHaveProperty("value.stack.0.line", 1);
      expectServedAsNatively(cap, twin);
    },
  );

  test("requireUnderKey for a file whose read fails throws the error of Bun's own require", async () => {
    // Bun resolves the file and it is then removed: the read fails for every user, where a file without read
    // permission is still read by root. Each side removes a file of its own, named "<file>" in what it records.
    const capScript =
      CAP +
      String.raw`import { rmSync } from "node:fs";
const t = h.recordingTable(loader);
const file = h.at("cap-gone.js");
const step = loader.requireStep(file);
rmSync(file);
const result = await h.attempt(() => loader.requireUnderKey(file + "?" + h.QUERY, step));
h.emit({ result: JSON.parse(JSON.stringify(result).replaceAll(file, "<file>")), compiled: t.of("compiled") });
`;
    const twinScript =
      TWIN +
      String.raw`import { rmSync } from "node:fs";
const file = h.at("twin-gone.js");
h.nodeRequire.resolve(file);
rmSync(file);
const result = await h.attempt(() => h.nodeRequire(file));
h.emit({ result: JSON.parse(JSON.stringify(result).replaceAll(file, "<file>")) });
`;
    const { cap, twin } = await run({ "cap-gone.js": TARGET, "twin-gone.js": TARGET }, capScript, twinScript);
    expect(twin.result).toMatchObject({ error: { name: "BuildMessage" } });
    expect(cap.result).toEqual(twin.result);
    expect(cap.compiled).toEqual([]);
  });

  // A neutral text: no import, export, module, exports or require, so whether its body runs shows its module type.
  const NEUTRAL = { contents: `globalThis.__evals = (globalThis.__evals ?? 0) + 1;\n`, loader: "js" };
  const ON_DISK = { "plain.cjs": `throw new Error("the file on disk ran");\n` };

  test("a user file hook answering a neutral text for a .cjs file: the key runs it as Bun's own import does", async () => {
    const hook = String.raw`
Bun.plugin({
  name: "user",
  setup(build) {
    build.onLoad({ filter: /plain\.cjs$/ }, () => (${JSON.stringify(NEUTRAL)}));
  },
});
`;
    const cap =
      CAP +
      hook +
      String.raw`
const t = h.recordingTable(loader);
const result = await h.attempt(async () => h.view(await import(h.key("plain.cjs"))));
h.emit({ result, evals: globalThis.__evals ?? 0, load: t.of("load").length });
`;
    const twin =
      TWIN +
      hook +
      String.raw`
const result = await h.attempt(async () => h.view(await import(h.at("plain.cjs"))));
h.emit({ result, evals: globalThis.__evals ?? 0 });
`;
    const result = await run(ON_DISK, cap, twin);
    expect(result.twin.evals).toBe(1);
    expect(result.cap.result).toEqual(result.twin.result);
    expect(result.cap.evals).toBe(result.twin.evals);
    expect(result.cap.load).toBe(1);
  });

  test("requireUnderKey for a hook decision of a neutral text for a .cjs file serves what Bun's own require serves", async () => {
    const { cap, twin } = await run(
      ON_DISK,
      underKey("cap", "plain.cjs", NEUTRAL),
      underKey("twin", "plain.cjs", NEUTRAL),
    );
    expect(cap.step).toEqual({ decision: NEUTRAL });
    expect(twin.evals).toBe(1);
    expectServedAsNatively(cap, twin);
  });

  test("requireUnderKey for an ES file imported and then required with the hook calls counted: the hooks run once more at its first require", async () => {
    const decision = { contents: ES_BODY(false), loader: "js" };
    const hook = String.raw`
let hookCalls = 0;
Bun.plugin({
  name: "user",
  setup(build) {
    build.onLoad({ filter: /es\.js$/ }, () => {
      hookCalls++;
      return ${JSON.stringify(decision)};
    });
  },
});
`;
    const cap =
      CAP +
      hook +
      String.raw`
const t = h.recordingTable(loader);
const ns = await import(h.key("es.js"));
const afterImport = hookCalls;
const step = loader.requireStep(h.at("es.js"));
const required = loader.requireUnderKey(h.key("es.js"), step);
h.emit({
  afterImport,
  hookCalls,
  step: h.view(step),
  same: required === ns,
  esModule: required.__esModule ?? null,
  evals: globalThis.__evals ?? 0,
  load: t.of("load").length,
});
`;
    const twin =
      TWIN +
      hook +
      String.raw`
const ns = await import(h.at("es.js"));
const afterImport = hookCalls;
const required = h.nodeRequire(h.at("es.js"));
h.emit({ afterImport, hookCalls, same: required === ns, esModule: required.__esModule ?? null, evals: globalThis.__evals ?? 0 });
`;
    const result = await run({ "es.js": TARGET }, cap, twin);
    expect(result.twin.afterImport).toBe(1);
    expect(result.cap.afterImport).toBe(result.twin.afterImport);
    expect(result.cap.hookCalls).toBe(result.twin.hookCalls);
    expect(result.cap.step).toEqual({ decision });
    expect(result.cap.same).toBe(result.twin.same);
    expect(result.cap.esModule).toBe(result.twin.esModule);
    expect(result.cap.evals).toBe(result.twin.evals);
    expect(result.cap.load).toBe(1);
  });

  test("requireUnderKey for an ES hook decision reached by require whose owned call gets the load's node:module", async () => {
    // The owned call's result is a const used twice, since Bun's transpile turns `const m = call; return m;`
    // into `return call;`, a tail call in strict code.
    const contents =
      `const M = process.getBuiltinModule("module");\n` +
      `export const isBound = M === globalThis.__bound;\n` +
      `export const isBun = M === globalThis.__bunModule;\n`;
    const decision = { contents, loader: "js" };
    const capSetup = String.raw`
const bound = { bound: true };
globalThis.__bound = bound;
globalThis.__bunModule = Module;
globalThis.__tableOptions = { bound, builtin: () => true };
`;
    const twinSetup = String.raw`
globalThis.__bunModule = Module;
globalThis.__sites = h.watchBuiltinCalls(h.at("owned.js"));
`;
    const files = { "owned.js": TARGET };
    const { cap, twin } = await run(
      files,
      underKey("cap", "owned.js", decision, { setup: capSetup }),
      underKey("twin", "owned.js", decision, { setup: twinSetup }),
    );
    expect(twin.result).toEqual({ value: { isBound: false, isBun: true } });
    expect(twin.siteLine).toBe(1);
    expect(twin.siteColumn).toEqual(expect.any(Number));
    expect(cap.result).toEqual({ value: { isBound: true, isBun: false } });
    expect(cap.compiled).toEqual([
      { fn: "compiled", key: cap.key, text: 1, source: contents, reach: ["require", "js"] },
    ]);
    expect(cap.builtin).toEqual([
      { fn: "builtin", key: cap.key, text: 1, line: twin.siteLine, column: twin.siteColumn },
    ]);
  });

  test("requireUnderKey for a tsx hook decision whose @jsx list no table has probed: compiled calls compileCommonJS on a key no table holds", async () => {
    const contents =
      `${CLASSIC}const h = (t: string, p: unknown, ...c: unknown[]) => ({ t, c });\n` +
      `export const element = <b>tsx</b>;\n` +
      `export function where(): string {\n  return new Error("here").stack!;\n}\n` +
      `export const stack = where();\n`;
    const decision = { contents, loader: "tsx" };
    const probe = String.raw`
globalThis.__tableOptions = {
  compiled() {
    const r = loader.compileCommonJS({
      key: h.at("el.js") + "?omp-probe=1",
      source: ${JSON.stringify(CLASSIC + "module.exports = <b />;\n")},
      loader: "tsx",
      reach: "require",
      wrapper: null,
    });
    globalThis.__probe = { fn: typeof r.fn, argumentCount: r.argumentCount, text: r.text, classic: String(r.fn).includes("h(") };
  },
};
`;
    const files = { "el.js": TARGET };
    const { cap, twin } = await run(
      files,
      underKey("cap", "el.js", decision, { setup: probe }),
      underKey("twin", "el.js", decision),
    );
    expectServedAsNatively(cap, twin);
    expect(cap.probe).toEqual({ fn: "function", argumentCount: 5, text: null, classic: true });
    expect(cap.compiled).toEqual([
      { fn: "compiled", key: cap.key, text: 1, source: contents, reach: ["require", "tsx"] },
    ]);
  });

  // What a require gave, as JSON cannot carry it whole: a namespace prints as {} whatever its keys. globalThis.__evals
  // counts the bodies that the require ran.
  const OBSERVE_REQUIRE = String.raw`
const observe = async fn => {
  const before = globalThis.__evals ?? 0;
  const result = await h.attempt(() => {
    const value = fn();
    return { tag: Object.prototype.toString.call(value), keys: Reflect.ownKeys(value).map(String), esModule: value.__esModule ?? null, exports: h.view(value) };
  });
  return { ...result, evals: (globalThis.__evals ?? 0) - before };
};
`;

  test("requireUnderKey refuses a file's own CommonJS body before it runs, and serves a decision's CommonJS text as Bun's require serves a hook's, without running it", async () => {
    const body = `globalThis.__evals = (globalThis.__evals ?? 0) + 1;\nmodule.exports = { value: "cjs" };\n`;
    const cap =
      CAP +
      OBSERVE_REQUIRE +
      String.raw`
const t = h.recordingTable(loader);
const fromLoader = await h.attempt(() => loader.requireUnderKey(h.key("body.js"), loader.requireStep(h.at("body.js"))));
const evals = globalThis.__evals ?? 0;
const decision = { contents: ${JSON.stringify(body)}, loader: "js" };
h.emit({ fromLoader: "error" in fromLoader, evals, fromDecision: await observe(() => loader.requireUnderKey(h.key("decided.js"), { decision })) });
`;
    const twin =
      TWIN +
      OBSERVE_REQUIRE +
      String.raw`
Bun.plugin({
  name: "user",
  setup(build) {
    build.onLoad({ filter: /decided\.js$/ }, () => ({ contents: ${JSON.stringify(body)}, loader: "js" }));
  },
});
const fromLoader = await h.attempt(() => h.nodeRequire(h.at("body.js")));
const evals = globalThis.__evals ?? 0;
h.emit({ fromLoader, evals, fromDecision: await observe(() => h.nodeRequire(h.at("decided.js"))) });
`;
    const result = await run({ "body.js": body, "decided.js": TARGET }, cap, twin);
    const { fromDecision: capDecision, ...capFile } = result.cap;
    const { fromDecision: twinDecision, ...twinFile } = result.twin;
    // Bun's own require runs a file's CommonJS body; requireUnderKey refuses it before it runs.
    expect(twinFile).toEqual({ fromLoader: { value: { value: "cjs" } }, evals: 1 });
    expect(capFile).toEqual({ fromLoader: true, evals: 0 });
    // Bun's require serves a hook's text as one ES record of what Bun printed, and never runs a CommonJS body in it.
    expect(twinDecision).toHaveProperty("value");
    expect(twinDecision).toMatchObject({ evals: 0 });
    expect(capDecision).toEqual(twinDecision);
  });

  test("requireUnderKey for a hook decision with no loader of a JSX .js CommonJS body, reached by require after Bun's own .js handler is written back, serves what Bun's require gives", async () => {
    const body = `${CLASSIC}const h = (tag, props, ...children) => ({ tag, children });\nmodule.exports = <b>el</b>;\n`;
    const setup = String.raw`
Module._extensions[".js"] = Module._extensions[".js"];
Bun.plugin({
  name: "user",
  setup(build) {
    build.onLoad({ filter: /el\.js$/ }, () => ({ contents: ${JSON.stringify(body)} }));
  },
});
`;
    const cap =
      CAP +
      OBSERVE_REQUIRE +
      setup +
      String.raw`
const t = h.recordingTable(loader);
const step = loader.requireStep(h.at("el.js"));
h.emit({ step: h.view(step), required: await observe(() => loader.requireUnderKey(h.key("el.js"), step)) });
`;
    const twin =
      TWIN +
      OBSERVE_REQUIRE +
      setup +
      String.raw`
h.emit({ required: await observe(() => h.nodeRequire(h.at("el.js"))) });
`;
    const result = await run({ "el.js": `module.exports = "file";\n` }, cap, twin);
    expect(result.cap.step).toEqual({ decision: { contents: body } });
    expect(result.twin.required).toMatchObject({ value: { keys: ["Symbol(Symbol.toStringTag)"] } });
    expect(result.cap.required).toEqual(result.twin.required);
  });

  test("requireUnderKey refuses a step with both decision and loader, and one with neither, also before an ES record the key already has serves the require", async () => {
    const es = `globalThis.__evals = (globalThis.__evals ?? 0) + 1;\nexport const value = "es";\n`;
    const fresh = `globalThis.__freshEvals = (globalThis.__freshEvals ?? 0) + 1;\nexport const value = "fresh";\n`;
    const cap =
      CAP +
      String.raw`
const t = h.recordingTable(loader);
const ns = await import(h.key("es.mjs"));
const compiledBefore = t.of("compiled").length;
const decision = { contents: ${JSON.stringify(fresh)}, loader: "js" };
const steps = [{ decision, loader: "js" }, {}, { handler: () => {} }, { loader: "no-such-loader" }];
const refusals = [];
for (const name of ["es.mjs", "fresh.mjs"]) {
  for (const step of steps) {
    const result = await h.attempt(() => loader.requireUnderKey(h.key(name), step));
    refusals.push(result.error?.name ?? "served");
  }
}
const compiledAfter = t.of("compiled").length;
const required = loader.requireUnderKey(h.key("es.mjs"), { loader: "js" });
h.emit({ refusals, compiledBefore, compiledAfter, same: required === ns, evals: globalThis.__evals ?? 0, freshEvals: globalThis.__freshEvals ?? 0 });
`;
    const twin =
      TWIN +
      String.raw`
const ns = await import(h.at("es.mjs"));
h.emit({ same: h.nodeRequire(h.at("es.mjs")) === ns, evals: globalThis.__evals ?? 0 });
`;
    const result = await run({ "es.mjs": es, "fresh.mjs": fresh }, cap, twin);
    expect(result.twin).toEqual({ same: true, evals: 1 });
    expect(result.cap.refusals).toEqual(Array(8).fill("TypeError"));
    expect(result.cap.compiledAfter).toBe(result.cap.compiledBefore);
    expect(result.cap).toMatchObject({ same: true, evals: 1, freshEvals: 0 });
  });

  test("a CommonJS file reached through a user handler that calls Bun's saved original handler with the record's own filename", async () => {
    const { cap, twin } = await run(
      SAVED_ORIGINAL_FILES,
      savedOriginal("cap", "self", "body.js"),
      savedOriginal("twin", "self", "body.js"),
    );
    expect(twin.seen).toEqual([{ thisIsModule: true, filename: twin.file }]);
    expect(cap.handlerIsStep).toBe(true);
    expect(cap.seen).toEqual(twin.seen);
    expect(cap.id).toBe(twin.file);
    expect(cap.filename).toBe(twin.file);
    expect(cap.exports).toEqual(twin.exports);
    expect(cap.keyedFrames).toBeGreaterThan(0);
    expect(cap.unkeyedFrames).toBe(0);
    expect(cap.requireIs).toEqual([cap.bodyKey]);
    expect(cap.evals).toEqual(twin.evals);
    expect(cap.plainInBunsMap).toBe(false);
    expect(cap.compiled).toEqual([
      { fn: "compiled", key: cap.bodyKey, text: 1, reach: ["require", "js"], sourceIsFile: true },
    ]);
    expect(cap.keyOf).toEqual([]);
    expect(cap.load).toBe(0);
  });

  test("the saved original called with another filename that is a graph file of the load runs it under its key in the load", async () => {
    const { cap, twin } = await run(
      SAVED_ORIGINAL_FILES,
      savedOriginal("cap", "other.js", "other.js"),
      savedOriginal("twin", "other.js", "other.js"),
    );
    expect(twin.evals).toEqual({ body: 0, other: 1, outside: 0 });
    expect(cap.seen).toEqual(twin.seen);
    expect(cap.exports).toEqual(twin.exports);
    expect(cap.evals).toEqual(twin.evals);
    expect(cap.keyOf).toEqual([{ fn: "keyOf", path: cap.targetFile }]);
    expect(cap.keyedFrames).toBeGreaterThan(0);
    expect(cap.unkeyedFrames).toBe(0);
    expect(cap.requireIs).toEqual([cap.otherKey]);
    expect(cap.compiled).toEqual([
      { fn: "compiled", key: cap.otherKey, text: 1, reach: ["require", "js"], sourceIsFile: true },
    ]);
    expect(cap.load).toBe(0);
  });

  test("the saved original called with another filename outside the graph runs it under its plain path and makes the plain-path ES record", async () => {
    const { cap, twin } = await run(
      SAVED_ORIGINAL_FILES,
      savedOriginal("cap", "outside.mjs", "outside.mjs"),
      savedOriginal("twin", "outside.mjs", "outside.mjs"),
    );
    expect(twin.evals).toEqual({ body: 0, other: 0, outside: 1 });
    expect(twin.sameOutsideRecord).toBe(true);
    expect(cap.seen).toEqual(twin.seen);
    expect(cap.exports).toEqual(twin.exports);
    expect(cap.evals).toEqual(twin.evals);
    expect(cap.sameOutsideRecord).toBe(true);
    expect(cap.keyOf).toEqual([{ fn: "keyOf", path: cap.targetFile }]);
    expect(cap.compiled).toEqual([]);
    expect(cap.load).toBe(0);
  });

  // At a file's first require the load asks requireStep, which runs the user's hooks again, as Bun's own
  // require runs them before it checks for an existing ES record. With no matching hook the step is the
  // handler, which neither requireStep nor Bun calls; returning the key's ES record then is the load's
  // own code, which no capability performs. With a matching hook the step is its decision, which
  // requireUnderKey serves from the key's ES record.
  test("a replaced handler for an ES file whose ES record the load already holds at its first require is not called, and the hooks run again", async () => {
    const body = (name: string) => `globalThis.__evals.${name}++;\nexport const value = ${JSON.stringify(name)};\n`;
    const decision = { contents: body("hooked"), loader: "js" };
    const setup = String.raw`
globalThis.__evals = { es: 0, hooked: 0 };
let handlerCalls = 0;
function handler(module, filename) {
  handlerCalls++;
  module.exports = "handler";
}
Module._extensions[".mjs"] = handler;
let hookCalls = 0;
Bun.plugin({
  name: "user",
  setup(build) {
    build.onLoad({ filter: /hooked\.mjs$/ }, () => {
      hookCalls++;
      return ${JSON.stringify(decision)};
    });
  },
});
`;
    const cap =
      CAP +
      setup +
      String.raw`
const t = h.recordingTable(loader);
const ns = await import(h.key("es.mjs"));
const step = loader.requireStep(h.at("es.mjs"));
const hooked = await import(h.key("hooked.mjs"));
const hooksAfterImport = hookCalls;
const hookedStep = loader.requireStep(h.at("hooked.mjs"));
const hookedRequired = loader.requireUnderKey(h.key("hooked.mjs"), hookedStep);
h.emit({
  isHandler: step.handler === handler,
  hookedStep: h.view(hookedStep),
  handlerCalls,
  hooksAfterImport,
  hookCalls,
  hookedValue: h.view(hookedRequired),
  hookedSame: hookedRequired === hooked,
  evals: globalThis.__evals,
});
`;
    const twin =
      TWIN +
      setup +
      String.raw`
const ns = await import(h.at("es.mjs"));
const required = h.nodeRequire(h.at("es.mjs"));
const hooked = await import(h.at("hooked.mjs"));
const hooksAfterImport = hookCalls;
const hookedRequired = h.nodeRequire(h.at("hooked.mjs"));
h.emit({
  handlerCalls,
  same: required === ns,
  hooksAfterImport,
  hookCalls,
  hookedValue: h.view(hookedRequired),
  hookedSame: hookedRequired === hooked,
  evals: globalThis.__evals,
});
`;
    const result = await run({ "es.mjs": body("es"), "hooked.mjs": TARGET }, cap, twin);
    const { same, ...native } = result.twin;
    expect(same).toBe(true);
    expect(native).toMatchObject({ handlerCalls: 0, hooksAfterImport: 1, hookCalls: 2, evals: { es: 1 } });
    expect(result.cap).toEqual({ ...native, isHandler: true, hookedStep: { decision } });
  });

  // The default export of the load's bound node:module keeps Bun's own _extensions object and accessors,
  // so a write through it reaches Bun. That default export is the loader's object; cap.mjs builds it as a
  // view of Bun's Module that differs only in createRequire.
  test("a write to Module._extensions[ext], Module.wrapper and Module._resolveFilename through the load's bound node:module from inside a load reaches Bun as natively", async () => {
    const pair = [
      "(function (exports, require, module, __filename, __dirname) { globalThis.__log.push('wrapper:' + __filename.slice(-9)); ",
      "\n})",
    ];
    const writer =
      `import M, { createRequire } from "node:module";\n` +
      `globalThis.__writer = { boundDefault: M === globalThis.__boundModule, boundCreateRequire: createRequire === globalThis.__boundCreateRequire };\n` +
      `M._extensions[".txt2"] = globalThis.__handler;\n` +
      `M.wrapper = globalThis.__pair;\n` +
      `M._resolveFilename = globalThis.__resolveFilename;\n` +
      `export {};\n`;
    const setup = String.raw`
const log = [];
globalThis.__log = log;
globalThis.__handler = function handler(module, filename) {
  log.push("handler:" + filename.slice(-9));
  module.exports = "txt2";
};
globalThis.__pair = ${JSON.stringify(pair)};
const ownResolve = Module._resolveFilename;
globalThis.__resolveFilename = function resolveFilename(request, ...rest) {
  log.push("resolve:" + request);
  return request === "virtual-x" ? h.at("plain2.cjs") : ownResolve.call(this, request, ...rest);
};
`;
    const cap =
      CAP +
      setup +
      String.raw`
const createRequire = function createRequire(path) {
  return Module.createRequire(path);
};
const boundDefault = new Proxy(Module, {
  get(target, property) {
    return property === "createRequire" ? createRequire : Reflect.get(target, property);
  },
  set(target, property, value) {
    return Reflect.set(target, property, value);
  },
});
globalThis.__boundModule = boundDefault;
globalThis.__boundCreateRequire = createRequire;
const t = h.recordingTable(loader, {
  boundModule: { default: boundDefault, createRequire },
  resolve: specifier => (specifier === "node:module" || specifier === "module" ? { boundModule: true } : null),
});
await import(h.key("writer.mjs"));
const step = loader.requireStep(h.at("data.txt2"));
const wrapper = loader.moduleWrapper();
const plain = h.nodeRequire(h.at("plain.cjs"));
const virtual = h.nodeRequire("virtual-x");
h.emit({
  plainFile: h.at("plain.cjs"),
  writer: globalThis.__writer,
  stepIsHandler: step.handler === globalThis.__handler,
  wrapper,
  plain,
  virtual,
  log,
  resolve: t.of("resolve").map(({ specifier }) => specifier),
});
`;
    const twin =
      TWIN +
      setup +
      String.raw`
await import(h.at("writer.mjs"));
const data = h.nodeRequire(h.at("data.txt2"));
const plain = h.nodeRequire(h.at("plain.cjs"));
const virtual = h.nodeRequire("virtual-x");
h.emit({ dataFile: h.at("data.txt2"), plainFile: h.at("plain.cjs"), data, plain, virtual, log });
`;
    const files = {
      "writer.mjs": writer,
      "data.txt2": `raw\n`,
      "plain.cjs": `module.exports = "plain";\n`,
      "plain2.cjs": `module.exports = "plain2";\n`,
    };
    const result = await run(files, cap, twin);
    const afterData = [
      `resolve:${result.twin.plainFile}`,
      "wrapper:plain.cjs",
      "resolve:virtual-x",
      "wrapper:lain2.cjs",
    ];
    expect(result.twin).toEqual({
      dataFile: result.twin.dataFile,
      plainFile: result.twin.plainFile,
      data: "txt2",
      plain: "plain",
      virtual: "plain2",
      log: [`resolve:${result.twin.dataFile}`, "handler:data.txt2", ...afterData],
    });
    expect(result.cap).toEqual({
      plainFile: result.twin.plainFile,
      writer: { boundDefault: true, boundCreateRequire: true },
      stepIsHandler: true,
      wrapper: pair,
      plain: "plain",
      virtual: "plain2",
      log: afterData,
      resolve: ["node:module"],
    });
  });
});

test.concurrent("a static import whose table load requires its New entry serves the require's ES source once", async () => {
  const source = `globalThis.__reentrantEvals = (globalThis.__reentrantEvals ?? 0) + 1;\nexport const value = "reentrant";\n`;
  const observe = `
const imported = await import(h.at(entry));
h.emit({ imported: imported.value, required, evals: globalThis.__reentrantEvals });
`;
  const cap =
    CAP +
    `
const entry = "cap-entry.mjs";
let reentered = false;
let required;
h.recordingTable(loader, {
  load(key) {
    if (key !== h.key("target.js")) return null;
    if (!reentered) {
      reentered = true;
      required = h.nodeRequire(key).value;
    }
    return { contents: ${JSON.stringify(source)}, loader: "js" };
  },
});
` +
    observe;
  const twin =
    TWIN +
    `
const entry = "twin-entry.mjs";
let reentered = false;
let required;
Bun.plugin({
  name: "reentrant-static-import",
  setup(build) {
    build.onLoad({ filter: /target\\.js$/ }, () => {
      if (!reentered) {
        reentered = true;
        required = h.nodeRequire(h.at("target.js")).value;
      }
      return { contents: ${JSON.stringify(source)}, loader: "js" };
    });
  },
});
` +
    observe;
  const result = await run(
    {
      "target.js": TARGET,
      "cap-entry.mjs": `export { value } from "./target.js?omp-context=1";\n`,
      "twin-entry.mjs": `export { value } from "./target.js";\n`,
    },
    cap,
    twin,
  );
  expect(result.twin).toEqual({ imported: "reentrant", required: "reentrant", evals: 1 });
  expect(result.cap).toEqual(result.twin);
});

describe("require-route requireUnderKey controls", () => {
  for (const wrapper of [false, true]) {
    for (const extension of [false, true]) {
      for (const loaderName of ["js", "jsx", "ts", "tsx"] as const) {
        for (const kind of ["ES file", "CommonJS decision"] as const) {
          test(`${kind}, ${loaderName}, ${wrapper ? "custom" : "default"} Module.wrapper, ${extension ? "replaced" : "native"} Module._extensions: requireUnderKey keeps native value identity and compiled by require`, async () => {
            const source =
              kind === "ES file"
                ? `globalThis.__underBodies++;\nexport default globalThis.__underValue;\n`
                : `globalThis.__underBodies++;\nmodule.exports = globalThis.__underValue;\n`;
            const setup = `
              globalThis.__underBodies = 0;
              globalThis.__underWrappers = 0;
              globalThis.__underValue = { x: 1 };
              const handled = [];
              const hooks = [];
              const file = h.at("subject.${loaderName}");
              ${wrapper ? `Module.wrapper = ["(function(exports,require,module,__filename,__dirname){globalThis.__underWrappers++;\\n", "\\n})"];` : ""}
              ${extension ? `Module._extensions[".${loaderName}"] = function(module, filename) { handled.push(filename); module.exports = { wrongHandler: true }; };` : ""}
              ${
                kind === "CommonJS decision"
                  ? `
                Bun.plugin({
                  name: "under-key-hook",
                  setup(build) {
                    build.onLoad({ filter: /subject\\.${loaderName}$/ }, args => {
                      hooks.push(args.path);
                      return { contents: ${JSON.stringify(source)}, loader: ${JSON.stringify(loaderName)} };
                    });
                  },
                });
              `
                  : ""
              }
            `;
            const observe = `
              const second = h.nodeRequire(id);
              h.emit({
                value: value?.default ?? value,
                token: value?.default === globalThis.__underValue || value === globalThis.__underValue,
                same: value === second,
                cache: h.nodeRequire.cache[id].exports === value,
                bodies: globalThis.__underBodies,
                wrappers: globalThis.__underWrappers,
                handled,
                hooks,
                ${"compiled: typeof t === 'undefined' ? null : t.of('compiled').map(({ source, reach }) => ({ source, reach }))"}
              });
            `;
            const cap =
              CAP +
              setup +
              `
              const t = h.recordingTable(loader);
              const id = h.key("subject.${loaderName}");
              const step = ${kind === "ES file" ? `{ loader: "${loaderName}" }` : "loader.requireStep(file)"};
              const value = loader.requireUnderKey(id, step);
            ` +
              observe;
            const twin =
              TWIN +
              setup +
              `
              const id = file;
              const saved = Module._extensions[".${loaderName}"];
              ${kind === "ES file" && extension ? `delete Module._extensions[".${loaderName}"];` : ""}
              const value = h.nodeRequire(id);
              ${kind === "ES file" && extension ? `Module._extensions[".${loaderName}"] = saved;` : ""}
            ` +
              observe;
            const result = await run({ [`subject.${loaderName}`]: source }, cap, twin);
            const { compiled: _none, ...native } = result.twin;
            const { compiled, ...observed } = result.cap;
            expect(observed).toEqual(native);
            expect(compiled).toEqual([{ source, reach: ["require", loaderName] }]);
          });
        }
      }
    }
  }
});

require("./hook-answer-matrix").hookAnswerCells("user-load-hooks");
