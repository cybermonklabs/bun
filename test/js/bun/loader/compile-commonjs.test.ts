// compile-commonjs: `compileCommonJS` compiles one file as CommonJS, as Bun's own require or import compiles a
// CommonJS file, whatever module type Bun's resolver gives the file's path, refuses text that is an ES module by its
// own syntax, and returns its module function; `makeModuleRecord` gives a record bound to a key, on which Bun's own
// `_compile` and Bun's own `Module._extensions` handlers run under the key.
//
// Each case runs two children over the same files in one directory: `cap.mjs`, which uses `bun:loader`,
// and `twin.mjs`, its native twin on official Bun 1.4.5, which loads the same files with Bun's own `require`
// or `import` and no table. Each child prints one JSON record; the test compares the two records.
import { describe, expect, test } from "bun:test";
import { bunEnv, bunExe, tempDir } from "harness";
import { officialTwinExe } from "./hook-answer-matrix";

const HELPER = String.raw`
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export const QUERY = "omp-context=1";
export const at = name => join(import.meta.dir, name);
export const key = name => at(name) + "?" + QUERY;
export const read = path => readFileSync(path, "utf8");
export const write = (path, text) => writeFileSync(path, text);
export const nodeRequire = createRequire(at("h.mjs"));

export function emit(record) {
  process.stdout.write("\n" + JSON.stringify(record) + "\n");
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

// A JSON view of a value: functions as their text, a "stack" string as the positions of file's frames,
// and a "req" value, which is a body's require, as null, since requires are compared by identity.
export function view(value, file) {
  return JSON.parse(
    JSON.stringify(value === undefined ? null : value, (k, v) => {
      if (k === "req") return null;
      if (typeof v === "function") return "function " + String(v);
      if (typeof v === "string" && file && k === "stack") return positions(v, file);
      if (typeof v === "bigint" || typeof v === "symbol") return String(v);
      return v === undefined ? null : v;
    }),
  );
}

// A load table that records every call it receives. load passes the user's decision on unchanged, as
// the loader does; builtin answers from options.owned, the owned lines of each text number, or false; require answers
// options.require(key, module) where given.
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
      return user;
    },
    require(k, module) {
      calls.push({ fn: "require", key: k });
      if (options.require) return options.require(k, module);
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
    },
    keyOf(path) {
      calls.push({ fn: "keyOf", path });
      return options.keyOf ? options.keyOf(path) : null;
    },
    builtin(k, text, line, column) {
      calls.push({ fn: "builtin", key: k, text, line, column });
      return options.owned ? (options.owned[text] ?? []).includes(line) : false;
    },
  };
  const drop = loader.registerLoad(table);
  const requireKeyOf = fn => [...requires].filter(([, f]) => f === fn).map(([k]) => k);
  return { drop, bound, requireKeyOf, of: fn => calls.filter(call => call.fn === fn) };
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
globalThis.__log = [];
globalThis.__bunModule = Module;
`;

const TWIN = String.raw`import Module from "node:module";
import * as h from "./h.mjs";
globalThis.__log = [];
globalThis.__bunModule = Module;
`;

type ChildRecord = Record<string, unknown>;

async function child(dir: string, entry: string, args: string[], exe: string): Promise<ChildRecord> {
  await using proc = Bun.spawn({
    cmd: [exe, ...args, entry],
    cwd: dir,
    env: bunEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  const record = stdout.trim().split("\n").at(-1) ?? "";
  if (exitCode !== 0 || !record.startsWith("{")) {
    throw new Error(`${entry} exited with code ${exitCode} and wrote no record:\n${stderr}${stdout}`);
  }
  return JSON.parse(record);
}

// Runs the twin, on official Bun 1.4.5, and the capability child over the same files; a failure of the twin is
// reported first.
async function run(files: Record<string, string>, cap: string, twin: string, args: string[] = []) {
  using dir = tempDir("bun-loader-compile-commonjs", { ...files, "h.mjs": HELPER, "cap.mjs": cap, "twin.mjs": twin });
  const twinExe = await officialTwinExe();
  const [t, c] = await Promise.allSettled([
    child(String(dir), "twin.mjs", args, twinExe),
    child(String(dir), "cap.mjs", args, bunExe()),
  ]);
  if (t.status === "rejected") throw t.reason;
  if (c.status === "rejected") throw c.reason;
  return { twin: t.value, cap: c.value };
}

const CLASSIC = `/** @jsxRuntime classic */\n/** @jsx h */\n`;
const BUN_PAIR = ["(function(exports,require,module,__filename,__dirname){", "})"] as const;
const USER_PAIR = [
  "(globalThis.__log.push('outer'), function (exports, require, module, __filename, __dirname) { globalThis.__log.push('inner:' + arguments.length); ",
  "\n})",
] as const;

// A CommonJS body that logs its run, prints a function and its own module function, and throws a
// stack trace from a named function, written for `loaderName`.
function loaderBody(loaderName: string) {
  const typed = loaderName.startsWith("t");
  const jsx = loaderName.endsWith("x");
  const type = (annotation: string) => (typed ? annotation : "");
  return (
    (jsx ? CLASSIC + `const h = (tag${type(": string")}, props${type(": unknown")}, ...children${type(": unknown[]")}) => ({ tag, children });\n` : "") +
    `globalThis.__log.push("body");\n` +
    `globalThis.__argc = arguments.length;\n` +
    `function printed(a${type(": number")}, b${type(": number")})${type(": number")} {\n  return a + b;\n}\n` +
    `function where() {\n  return new Error("here").stack;\n}\n` +
    (jsx ? `const element = <b title="t">{printed(1, 2)}</b>;\n` : `const element = null;\n`) +
    `module.exports = { printed: String(printed), wrapper: String(arguments.callee), value: printed(1, 2), element, stack: where() };\n`
  );
}

// A body without its own module function's text, for the wrapper cases, where only the wrapper's calls,
// the body's run, the exports and the positions are compared.
const WRAPPED_BODY =
  `globalThis.__log.push("body");\n` +
  `globalThis.__argc = arguments.length;\n` +
  `function where() {\n  return new Error("here").stack;\n}\n` +
  `module.exports = { value: 42, stack: where() };\n`;

interface CompileCase {
  /** The file whose key compileCommonJS compiles under, relative to the case's directory. */
  file: string;
  /** The file the twin loads; the case's file by default. */
  twinFile?: string;
  /** compileCommonJS's source; the file's own text by default. */
  source?: string;
  loader: string | null;
  reach: "require" | "import";
  wrapper?: readonly [string, string] | null;
  /** The pair the twin writes to Module.wrapper before it loads the file. */
  twinWrapper?: readonly [string, string];
  /** Code both children run first. */
  setup?: string;
  /** Code only the capability child runs, after `setup`. */
  capSetup?: string;
  /** The key's query; a table registers QUERY unless `register` is false. */
  query?: string;
  register?: boolean;
}

function compileCase(o: CompileCase) {
  const capFile = JSON.stringify(o.file);
  const cap =
    CAP +
    (o.setup ?? "") +
    "\n" +
    (o.capSetup ?? "") +
    String.raw`
const file = h.at(${capFile});
const key = file + "?" + ${JSON.stringify(o.query ?? "omp-context=1")};
const t = ${o.register === false ? "null" : "h.recordingTable(loader)"};
const source = ${o.source === undefined ? "h.read(file)" : JSON.stringify(o.source)};
let result = null;
let failedAt = null;
let compiled = null;
let logBeforeCall = null;
let exports;
try {
  compiled = loader.compileCommonJS({ key, source, loader: ${JSON.stringify(o.loader)}, reach: ${JSON.stringify(o.reach)}, wrapper: ${JSON.stringify(o.wrapper ?? null)} });
  logBeforeCall = [...globalThis.__log];
  try {
    exports = h.callModule(compiled, file);
  } catch (error) {
    failedAt = "call";
    result = { error: h.failure(error) };
  }
} catch (error) {
  failedAt = "compile";
  result = { error: h.failure(error) };
}
result ??= { value: h.view(exports, file) };
h.emit({
  file,
  key,
  result,
  failedAt,
  log: globalThis.__log,
  logBeforeCall,
  argc: globalThis.__argc ?? null,
  argumentCount: compiled?.argumentCount ?? null,
  text: compiled ? compiled.text : "none",
  fnType: typeof compiled?.fn,
  queries: h.frames(exports?.stack, file).map(f => f.query),
  cached: Object.keys(h.nodeRequire.cache).filter(k => k.startsWith(file)),
  hookCalls: globalThis.__hookCalls ?? [],
});
`;
  const twin =
    TWIN +
    (o.setup ?? "") +
    "\n" +
    (o.twinWrapper ? `Module.wrapper = ${JSON.stringify(o.twinWrapper)};\n` : "") +
    String.raw`
const file = h.at(${JSON.stringify(o.twinFile ?? o.file)});
let result = null;
let exports;
try {
  exports = ${o.reach === "require" ? "h.nodeRequire(file)" : "(await import(file)).default"};
} catch (error) {
  result = { error: h.failure(error) };
}
result ??= { value: h.view(exports, file) };
h.emit({ file, result, failedAt: "error" in result ? "load" : null, log: globalThis.__log, argc: globalThis.__argc ?? null });
`;
  return { cap, twin };
}

// The outcome of a compile equals the twin's: printed text, exports when called, positions, the body's
// side-effect log and the arity; it runs under the key and makes no module record or cache entry.
function expectCompiledAsNatively(cap: ChildRecord, twin: ChildRecord) {
  expect(cap.result).toEqual(twin.result);
  expect(cap.log).toEqual(twin.log);
  expect(cap.argc).toBe(twin.argc);
  expect(cap.cached).toEqual([]);
}

// A compile whose body ran in full at the call, with nothing run before it.
function expectFullRun(cap: ChildRecord, twin: ChildRecord) {
  expect(twin.result).toHaveProperty("value");
  expectCompiledAsNatively(cap, twin);
  expect(cap.argumentCount).toBe(twin.argc);
  expect(cap.logBeforeCall).toEqual([]);
  expect(cap.fnType).toBe("function");
}

// Every frame of the compared file in the body's stack carries the key's query, so the text ran under the key.
function expectKeyedFrames(cap: ChildRecord, query = "omp-context=1") {
  expect(cap.queries).not.toHaveLength(0);
  expect(new Set(cap.queries as string[])).toEqual(new Set([query]));
}

// Each owned call's result is a const used twice, or the call is an argument or a property value, since
// Bun's transpile turns `const m = call; return m;` into `return call;`, a tail call in strict code.
const OWNED_EXPORTS = `module.exports = { isBound: M === globalThis.__bound, isBun: M === globalThis.__bunModule };\n`;

interface HandlerCase {
  /** The record's file, relative to the case's directory. */
  file: string;
  /** The file whose stack frames and process.getBuiltinModule sites are compared; the record's file by default. */
  frameFile?: string;
  /** Code both children run to define `handler` and install it in Module._extensions. */
  handler: string;
  /** Code both children run first. */
  setup?: string;
  /** Code only the capability child runs, after the handler is installed and before the table registers. */
  capSetup?: string;
  /** recordingTable options, as code. */
  table?: string;
  /** Code only the capability child runs between makeModuleRecord and the handler call. */
  beforeHandler?: string;
  /** Code both children run after the load; it may set `extra`. */
  after?: string;
}

function handlerCase(o: HandlerCase) {
  const frameFile = JSON.stringify(o.frameFile ?? o.file);
  const common =
    (o.setup ?? "") +
    "\n" +
    String.raw`
globalThis.__seen = [];
const file = h.at(${JSON.stringify(o.file)});
const frameFile = h.at(${frameFile});
let extra = null;
` +
    o.handler +
    "\n";
  const cap =
    CAP +
    common +
    (o.capSetup ?? "") +
    String.raw`
const key = h.key(${JSON.stringify(o.file)});
const t = h.recordingTable(loader, ${o.table ?? "{}"});
globalThis.__bound = t.bound;
const step = loader.requireStep(file);
const record = loader.makeModuleRecord(key, null);
${o.beforeHandler ?? ""}
let result = null;
try {
  (step.handler ?? handler).call(record, record, file);
} catch (error) {
  result = { error: h.failure(error) };
}
const exports = record.exports;
${o.after ?? ""}
result ??= { value: h.view(exports, frameFile) };
const queries = h.frames(exports?.stack, frameFile).map(f => f.query);
h.emit({
  file,
  key,
  result,
  extra,
  stepIsHandler: step.handler === handler,
  seen: globalThis.__seen,
  id: record.id,
  filename: record.filename,
  queries,
  requireIs: exports?.req ? t.requireKeyOf(exports.req) : null,
  evals: globalThis.__evals ?? 0,
  plainInBunsMap: file in h.nodeRequire.cache,
  compiled: t.of("compiled"),
  keyOf: t.of("keyOf"),
  load: t.of("load").length,
  builtin: t.of("builtin"),
  resolve: t.of("resolve"),
  hookCalls: globalThis.__hookCalls ?? [],
});
`;
  const twin =
    TWIN +
    common +
    String.raw`
const sites = h.watchBuiltinCalls(frameFile);
let result = null;
let exports;
try {
  exports = h.nodeRequire(file);
} catch (error) {
  result = { error: h.failure(error) };
}
${o.after ?? ""}
result ??= { value: h.view(exports, frameFile) };
h.emit({ file, result, extra, seen: globalThis.__seen, evals: globalThis.__evals ?? 0, sites });
`;
  return { cap, twin };
}

const SAVED_JS = String.raw`
const own = Module._extensions[".js"];
function handler(module, filename) {
  globalThis.__seen.push({ thisIsModule: this === module, filename });
  return own.call(this, module, filename);
}
Module._extensions[".js"] = handler;
`;

const CJS_BODY =
  `globalThis.__evals = (globalThis.__evals ?? 0) + 1;\n` +
  `const dep = require("./dep.cjs");\n` +
  `function printed(a, b) { return a + b; }\n` +
  `function where() {\n  return new Error("here").stack;\n}\n` +
  `module.exports = { dep, printed: String(printed), id: module.id, sameRequire: module.require === require, req: require, stack: where() };\n`;

const DEP = { "dep.cjs": `module.exports = "dep";\n` };

function expectKeyedRequire(cap: ChildRecord, twin: ChildRecord) {
  expect(twin.result).toHaveProperty("value");
  expect(cap.result).toEqual(twin.result);
  expect(cap.seen).toEqual(twin.seen);
  expect(cap.evals).toBe(twin.evals);
  expect(cap.queries).not.toHaveLength(0);
  expect(new Set(cap.queries as string[])).toEqual(new Set(["omp-context=1"]));
  expect(cap.load).toBe(0);
}

describe.concurrent("compile-commonjs", () => {
  test.each([
    ["js", "body.cjs"],
    ["jsx", "body.jsx"],
    ["ts", "body.ts"],
    ["tsx", "body.tsx"],
  ])("each loader: %s compiles the file as Bun's require compiles it, under the key, running nothing before the call", async (loaderName, file) => {
    const { cap, twin } = compileCase({ file, loader: loaderName, reach: "require" });
    const result = await run({ [file]: loaderBody(loaderName) }, cap, twin);
    expectFullRun(result.cap, result.twin);
    expectKeyedFrames(result.cap);
    expect(result.cap.text).toBe(1);
  });

  test("a bunfig [jsx] factory and fragment apply to the compile", async () => {
    const files = {
      "bunfig.toml": `jsx = "react"\njsxFactory = "h"\njsxFragment = "Frag"\n`,
      "el.jsx":
        `globalThis.__log.push("body");\n` +
        `globalThis.__argc = arguments.length;\n` +
        `const h = (tag, props, ...children) => ({ tag: typeof tag === "string" ? tag : "fragment", children });\n` +
        `const Frag = "F";\n` +
        `function printed() {\n  return <><b>x</b></>;\n}\n` +
        `module.exports = { printed: String(printed), element: printed() };\n`,
    };
    const { cap, twin } = compileCase({ file: "el.jsx", loader: "jsx", reach: "require" });
    const result = await run(files, cap, twin);
    expectFullRun(result.cap, result.twin);
  });

  test("tsconfig decorators: the compile honours experimentalDecorators as Bun's require does", async () => {
    const files = {
      "tsconfig.json": `{ "compilerOptions": { "experimentalDecorators": true, "useDefineForClassFields": false } }\n`,
      "dec.ts":
        `globalThis.__log.push("body");\n` +
        `function mark(target: any, key: string) {}\n` +
        `class A {\n  @mark field: number;\n}\n` +
        `module.exports = { printed: String(A) };\n`,
    };
    const { cap, twin } = compileCase({ file: "dec.ts", loader: "ts", reach: "require" });
    const result = await run(files, cap, twin);
    expectCompiledAsNatively(result.cap, result.twin);
  });

  test("tsconfig class fields: the compile honours useDefineForClassFields as Bun's require does", async () => {
    const files = {
      "tsconfig.json": `{ "compilerOptions": { "experimentalDecorators": true, "useDefineForClassFields": false } }\n`,
      "fields.ts":
        `globalThis.__log.push("body");\n` +
        `globalThis.__argc = arguments.length;\n` +
        `class A {\n  field: number;\n  other = 1;\n}\n` +
        `module.exports = { printed: String(A), own: Object.keys(new A()) };\n`,
    };
    const { cap, twin } = compileCase({ file: "fields.ts", loader: "ts", reach: "require" });
    const result = await run(files, cap, twin);
    expectFullRun(result.cap, result.twin);
  });

  test("--jsx-side-effects keeps an unused JSX element in the compile as Bun's require does", async () => {
    const files = {
      "el.jsx":
        `globalThis.__log.push("body");\n` +
        `globalThis.__argc = arguments.length;\n` +
        `const h = (tag, props, ...children) => ({ tag, children });\n` +
        `function printed() {\n  <div />;\n  return 1;\n}\n` +
        `module.exports = { printed: String(printed) };\n`,
    };
    const { cap, twin } = compileCase({ file: "el.jsx", loader: "jsx", reach: "require" });
    const result = await run(files, cap, twin, ["--jsx-runtime", "classic", "--jsx-factory", "h", "--jsx-side-effects"]);
    expectFullRun(result.cap, result.twin);
  });

  test("per-file pragmas (@jsxRuntime, @jsx, @jsxFrag) apply to the compile", async () => {
    const files = {
      "el.jsx":
        `/** @jsxRuntime classic */\n/** @jsx h */\n/** @jsxFrag Frag */\n` +
        `globalThis.__log.push("body");\n` +
        `globalThis.__argc = arguments.length;\n` +
        `const h = (tag, props, ...children) => ({ tag, children });\n` +
        `const Frag = "F";\n` +
        `function printed() {\n  return <><b>x</b></>;\n}\n` +
        `module.exports = { printed: String(printed), element: printed() };\n`,
    };
    const { cap, twin } = compileCase({ file: "el.jsx", loader: "jsx", reach: "require" });
    const result = await run(files, cap, twin);
    expectFullRun(result.cap, result.twin);
  });

  test.each([
    ["a parse error", "bad.cjs", "js", `globalThis.__log.push("body");\nmodule.exports = {;\n`],
    ["an automatic-JSX error", "auto.jsx", "jsx", `globalThis.__log.push("body");\nmodule.exports = <b>el</b>;\n`],
  ])("%s throws from compileCommonJS the error Bun's require throws for the same text and loader", async (_, file, loaderName, body) => {
    const { cap, twin } = compileCase({ file, loader: loaderName, reach: "require" });
    const result = await run({ [file]: body }, cap, twin);
    expect(result.twin.result).toHaveProperty("error");
    expect(result.cap.result).toEqual(result.twin.result);
    expect(result.cap.failedAt).toBe("compile");
    expect(result.cap.log).toEqual([]);
  });

  test("no user hook runs: a user Bun.plugin onLoad for namespaces file, blob and data, replaced Module._extensions handlers and replaced Module.prototype._compile", async () => {
    const capSetup = String.raw`
globalThis.__hookCalls = [];
Bun.plugin({
  name: "user",
  setup(build) {
    for (const namespace of ["file", "blob", "data"]) {
      build.onLoad({ filter: /.*/, namespace }, args => {
        globalThis.__hookCalls.push(namespace + ":" + args.path);
        return { contents: "module.exports = 'from a hook';", loader: "js" };
      });
    }
  },
});
for (const ext of [".js", ".cjs", ".ts", ".jsx"]) {
  Module._extensions[ext] = function handler(module, filename) {
    globalThis.__hookCalls.push("handler:" + filename);
    module.exports = "from a handler";
  };
}
Module.prototype._compile = function _compile(content, filename) {
  globalThis.__hookCalls.push("_compile:" + filename);
};
`;
    const { cap, twin } = compileCase({ file: "body.cjs", loader: "js", reach: "require", capSetup });
    const result = await run({ "body.cjs": loaderBody("js") }, cap, twin);
    expectFullRun(result.cap, result.twin);
    expectKeyedFrames(result.cap);
    expect(result.cap.hookCalls).toEqual([]);
  });

  test.each([
    ["a user Module.wrapper", "require", USER_PAIR],
    ["a user Module.wrapper", "import", USER_PAIR],
    ["Bun's own pair", "require", BUN_PAIR],
    ["Bun's own pair", "import", BUN_PAIR],
  ] as const)("%s passed for reach %s gives the wrapper's calls, the body's run, exports and positions of native", async (_, reach, pair) => {
    const { cap, twin } = compileCase({ file: "body.cjs", loader: reach === "require" ? "js" : null, reach, wrapper: pair, twinWrapper: pair });
    const result = await run({ "body.cjs": WRAPPED_BODY }, cap, twin);
    expectCompiledAsNatively(result.cap, result.twin);
    expect(result.cap.argumentCount).toBe(5);
    // A user wrapper's program runs when Bun evaluates it to obtain the module function; the body runs at the call.
    expect(result.cap.logBeforeCall).toEqual(pair === USER_PAIR ? ["outer"] : []);
    expect(result.twin.log).toEqual(pair === USER_PAIR ? (reach === "require" ? ["outer", "inner:5", "body"] : ["outer", "inner:5"]) : ["body"]);
  });

  test("a body using import.meta: compileCommonJS reports six arguments and the body reads import.meta", async () => {
    const body = `globalThis.__argc = arguments.length;\nglobalThis.__log.push("body");\nmodule.exports = { url: import.meta.url, path: import.meta.path };\n`;
    const { cap, twin } = compileCase({ file: "meta.cjs", loader: "js", reach: "require" });
    const result = await run({ "meta.cjs": body }, cap, twin);
    expect(result.twin.argc).toBe(6);
    expect(result.cap.argumentCount).toBe(6);
    expectCompiledAsNatively(result.cap, result.twin);
  });

  // The module's own source under a key: an import() is resolved by table.resolve, and an owned
  // process.getBuiltinModule call is answered by table.builtin with the text's number.
  const OWNED_AND_IMPORT =
    `// owned call and import() of the module's own text\n` +
    `const M = process.getBuiltinModule("module");\n` +
    `const own = { isBound: M === globalThis.__bound, isBun: M === globalThis.__bunModule };\n` +
    `module.exports = import("node:module").then(ns => ({ ...own, importBound: ns.default === globalThis.__bound, importBun: ns.default === globalThis.__bunModule }));\n`;
  const BOUND_TABLE = `{ owned: { 1: [2], 2: [2] }, resolve: specifier => (specifier === "node:module" ? { boundModule: true } : null) }`;

  test("an import() and an owned process.getBuiltinModule call in a body compiled under a registered key count as that key's own source", async () => {
    const cap =
      CAP +
      String.raw`
const file = h.at("owned.cjs");
const key = h.key("owned.cjs");
const t = h.recordingTable(loader, ${BOUND_TABLE});
globalThis.__bound = t.bound;
const compiled = loader.compileCommonJS({ key, source: h.read(file), loader: "js", reach: "require", wrapper: null });
const value = await h.callModule(compiled, file);
h.emit({ key, file, text: compiled.text, value, builtin: t.of("builtin"), resolve: t.of("resolve") });
`;
    const twin =
      TWIN +
      String.raw`
const file = h.at("owned.cjs");
const sites = h.watchBuiltinCalls(file);
const value = await h.nodeRequire(file);
h.emit({ value, sites });
`;
    const result = await run({ "owned.cjs": OWNED_AND_IMPORT }, cap, twin);
    expect(result.twin.value).toEqual({ isBound: false, isBun: true, importBound: false, importBun: true });
    expect(result.cap.value).toEqual({ isBound: true, isBun: false, importBound: true, importBun: false });
    expect(result.cap.text).toBe(1);
    expect(result.twin.sites).toEqual([{ line: 2, column: expect.any(Number) }]);
    expect(result.cap.builtin).toEqual([{ fn: "builtin", key: result.cap.key, text: 1, ...(result.twin.sites as object[])[0] }]);
    expect(result.cap.resolve).toEqual([{ fn: "resolve", specifier: "node:module", referrer: result.cap.file, type: null, user: null }]);
  });

  test("an import() and an owned process.getBuiltinModule call in content a user handler passes to Bun's own _compile on a keyed record count as that key's own source", async () => {
    const handler = String.raw`
const content = ${JSON.stringify(OWNED_AND_IMPORT)};
function handler(module, filename) {
  globalThis.__seen.push({ thisIsModule: this === module });
  module._compile(content, filename);
}
Module._extensions[".js"] = handler;
`;
    const after = `extra = await exports;\n`;
    const { cap, twin } = handlerCase({ file: "owned.js", handler, table: BOUND_TABLE, after });
    const result = await run({ "owned.js": `module.exports = "file";\n` }, cap, twin);
    expect(result.twin.extra).toEqual({ isBound: false, isBun: true, importBound: false, importBun: true });
    expect(result.cap.extra).toEqual({ isBound: true, isBun: false, importBound: true, importBun: false });
    expect(result.cap.compiled).toEqual([{ fn: "compiled", key: result.cap.key, text: 1, source: OWNED_AND_IMPORT, reach: ["compile"] }]);
    expect(result.twin.sites).toEqual([{ line: 2, column: expect.any(Number) }]);
    expect(result.cap.builtin).toEqual([{ fn: "builtin", key: result.cap.key, text: 1, ...(result.twin.sites as object[])[0] }]);
    expect(result.cap.resolve).toEqual([{ fn: "resolve", specifier: "node:module", referrer: result.cap.file, type: null, user: null }]);
  });

  const COMPILE_CONTENT =
    `globalThis.__evals = (globalThis.__evals ?? 0) + 1;\n` +
    `function printed(a, b) { return a + b; }\n` +
    `function where() {\n  return new Error("here").stack;\n}\n` +
    `module.exports = { printed: String(printed), id: module.id, sameRequire: module.require === require, req: require, dep: require("./dep.cjs"), stack: where() };\n`;
  const COMPILE_HANDLER = String.raw`
const content = ${JSON.stringify(COMPILE_CONTENT)};
function handler(module, filename) {
  globalThis.__seen.push({
    thisIsModule: this === module,
    sharedCompile: module._compile === Module.prototype._compile,
    compileName: module._compile.name,
    compileText: String(module._compile),
  });
  module._compile(content, filename);
}
Module._extensions[".js"] = handler;
`;

  test("Bun's own Module.prototype._compile called by a user Module._extensions handler on a record from makeModuleRecord runs under the key with table.require(key)", async () => {
    // A compile of the same key first, so that the handler's content takes the key's next text number.
    const capSetup = String.raw`
globalThis.__first = () => loader.compileCommonJS({ key: h.key("lib.js"), source: "module.exports = 0;\n", loader: "js", reach: "require", wrapper: null }).text;
`;
    const beforeHandler = `globalThis.__firstText = globalThis.__first();\n`;
    const after = `extra = globalThis.__firstText ?? null;\n`;
    const { cap, twin } = handlerCase({ file: "lib.js", handler: COMPILE_HANDLER, capSetup, beforeHandler, after });
    const result = await run({ "lib.js": `module.exports = "file";\n`, ...DEP }, cap, twin);
    expectKeyedRequire(result.cap, result.twin);
    expect(result.cap.extra).toBe(1);
    expect(result.cap.compiled).toEqual([{ fn: "compiled", key: result.cap.key, text: 2, source: COMPILE_CONTENT, reach: ["compile"] }]);
    expect(result.cap.requireIs).toEqual([result.cap.key]);
    expect(result.cap.id).toBe(result.twin.file);
    expect(result.cap.filename).toBe(result.twin.file);
  });

  test("the same on a record whose table was dropped behaves as Bun's own _compile", async () => {
    const beforeHandler = `t.drop();\n`;
    const { cap, twin } = handlerCase({ file: "lib.js", handler: COMPILE_HANDLER, beforeHandler });
    const result = await run({ "lib.js": `module.exports = "file";\n`, ...DEP }, cap, twin);
    expect(result.twin.result).toHaveProperty("value");
    expect(result.cap.result).toEqual(result.twin.result);
    expect(result.cap.seen).toEqual(result.twin.seen);
    expect(result.cap.evals).toBe(result.twin.evals);
    expect(result.cap.queries).not.toHaveLength(0);
    expect(new Set(result.cap.queries as (string | null)[])).toEqual(new Set([null]));
    expect(result.cap.requireIs).toEqual([]);
    expect(result.cap.compiled).toEqual([]);
  });

  test("a user Module._extensions['.js'] handler that calls the saved original on a keyed record runs no hook, reads the plain path and compiles it under the key", async () => {
    // A matching file hook whose answer would change the outcome, installed once requireStep has given
    // the handler: Bun's own handler runs no hook.
    const beforeHandler = String.raw`
globalThis.__hookCalls = [];
Bun.plugin({
  name: "user",
  setup(build) {
    build.onLoad({ filter: /body\.js$/ }, args => {
      globalThis.__hookCalls.push(args.path);
      return { contents: "module.exports = 'from a hook';", loader: "js" };
    });
  },
});
`;
    const { cap, twin } = handlerCase({ file: "body.js", handler: SAVED_JS, beforeHandler });
    const result = await run({ "body.js": CJS_BODY, ...DEP }, cap, twin);
    expectKeyedRequire(result.cap, result.twin);
    expect(result.cap.stepIsHandler).toBe(true);
    expect(result.cap.hookCalls).toEqual([]);
    expect(result.cap.compiled).toEqual([{ fn: "compiled", key: result.cap.key, text: 1, source: CJS_BODY, reach: ["require", "js"] }]);
    expect(result.cap.requireIs).toEqual([result.cap.key]);
    expect(result.cap.plainInBunsMap).toBe(false);
    expect(result.cap.keyOf).toEqual([]);
  });

  test("a user .js handler that calls the saved .ts handler on a keyed record passes ts to compiled", async () => {
    const body =
      `globalThis.__evals = (globalThis.__evals ?? 0) + 1;\n` +
      `const typed: string = "ts in a .js file";\n` +
      `function where(): string {\n  return new Error("here").stack!;\n}\n` +
      `module.exports = { typed, req: require, stack: where() };\n`;
    const handler = String.raw`
const ownTs = Module._extensions[".ts"];
function handler(module, filename) {
  globalThis.__seen.push({ thisIsModule: this === module, filename });
  return ownTs.call(this, module, filename);
}
Module._extensions[".js"] = handler;
`;
    const { cap, twin } = handlerCase({ file: "typed.js", handler });
    const result = await run({ "typed.js": body }, cap, twin);
    expectKeyedRequire(result.cap, result.twin);
    expect(result.cap.compiled).toEqual([{ fn: "compiled", key: result.cap.key, text: 1, source: body, reach: ["require", "ts"] }]);
    expect(result.cap.requireIs).toEqual([result.cap.key]);
  });

  test("the same handler for an ES file on a keyed record gives the key's ES record, evaluated once, with no plain-path record", async () => {
    const body =
      `globalThis.__evals = (globalThis.__evals ?? 0) + 1;\n` +
      `export const value = "es";\n` +
      `export function where() {\n  return new Error("here").stack;\n}\n`;
    // After the load: whether the key's (or the plain path's) ES record is what the record exports, and
    // how many evaluations a later import of the plain path makes.
    const after = String.raw`
const sameAsKeyRecord = typeof key === "string" ? (await import(key)) === exports : null;
const evalsBeforePlain = globalThis.__evals;
const sameAsPlainRecord = (await import(file)) === exports;
extra = { sameAsKeyRecord, sameAsPlainRecord, evalsBeforePlain, evalsAfterPlain: globalThis.__evals, esModule: exports.__esModule ?? null, keys: Object.keys(exports) };
`;
    const { cap, twin } = handlerCase({ file: "es.js", handler: SAVED_JS, after });
    const result = await run({ "es.js": body }, cap, twin);
    expect(result.twin.extra).toEqual({
      sameAsKeyRecord: null,
      sameAsPlainRecord: true,
      evalsBeforePlain: 1,
      evalsAfterPlain: 1,
      esModule: true,
      keys: expect.any(Array),
    });
    expect(result.cap.extra).toEqual({
      sameAsKeyRecord: true,
      sameAsPlainRecord: false,
      evalsBeforePlain: 1,
      evalsAfterPlain: 2,
      esModule: (result.twin.extra as ChildRecord).esModule,
      keys: (result.twin.extra as ChildRecord).keys,
    });
    expect(result.cap.seen).toEqual(result.twin.seen);
    expect(result.cap.compiled).toEqual([{ fn: "compiled", key: result.cap.key, text: 1, source: body, reach: ["require", "js"] }]);
    expect(result.cap.load).toBe(0);
  });

  const REDIRECT_FILES = {
    "body.js": CJS_BODY,
    "other.js":
      `globalThis.__otherEvals = (globalThis.__otherEvals ?? 0) + 1;\n` +
      `function where() {\n  return new Error("other").stack;\n}\n` +
      `module.exports = { other: true, req: require, stack: where() };\n`,
    "outside.mjs": `globalThis.__outsideEvals = (globalThis.__outsideEvals ?? 0) + 1;\nexport const outside = true;\nexport default "outside";\n`,
    ...DEP,
  };
  const redirect = (target: string) => String.raw`
const own = Module._extensions[".js"];
function handler(module, filename) {
  globalThis.__seen.push({ thisIsModule: this === module, filename });
  return own.call(this, module, h.at(${JSON.stringify(target)}));
}
Module._extensions[".js"] = handler;
`;
  const countAfter = String.raw`
const outsideNs = frameFile.endsWith(".mjs") ? await import(frameFile) : null;
extra = {
  body: globalThis.__evals ?? 0,
  other: globalThis.__otherEvals ?? 0,
  outside: globalThis.__outsideEvals ?? 0,
  sameOutsideRecord: outsideNs ? outsideNs === exports || outsideNs === exports?.["module.exports"] : null,
};
`;

  test("a handler that calls the saved original with another graph file's name runs that file under its key in the record's load", async () => {
    const table = `{ keyOf: path => (path === h.at("other.js") ? h.key("other.js") : null) }`;
    const { cap, twin } = handlerCase({ file: "body.js", frameFile: "other.js", handler: redirect("other.js"), table, after: countAfter });
    const result = await run(REDIRECT_FILES, cap, twin);
    expect(result.twin.extra).toEqual({ body: 0, other: 1, outside: 0, sameOutsideRecord: null });
    expect(result.cap.extra).toEqual(result.twin.extra);
    expect(result.cap.result).toEqual(result.twin.result);
    expect(result.cap.seen).toEqual(result.twin.seen);
    const otherKey = (result.cap.key as string).replace("body.js", "other.js");
    expect(result.cap.keyOf).toEqual([{ fn: "keyOf", path: otherKey.split("?")[0] }]);
    expect(new Set(result.cap.queries as string[])).toEqual(new Set(["omp-context=1"]));
    expect(result.cap.requireIs).toEqual([otherKey]);
    expect(result.cap.compiled).toEqual([
      { fn: "compiled", key: otherKey, text: 1, source: REDIRECT_FILES["other.js"], reach: ["require", "js"] },
    ]);
    expect(result.cap.load).toBe(0);
  });

  test("a handler that calls the saved original with a file outside the load's graph runs it under its plain path and makes the plain-path ES record", async () => {
    const { cap, twin } = handlerCase({ file: "body.js", frameFile: "outside.mjs", handler: redirect("outside.mjs"), after: countAfter });
    const result = await run(REDIRECT_FILES, cap, twin);
    expect(result.twin.extra).toEqual({ body: 0, other: 0, outside: 1, sameOutsideRecord: true });
    expect(result.cap.extra).toEqual(result.twin.extra);
    expect(result.cap.result).toEqual(result.twin.result);
    expect(result.cap.seen).toEqual(result.twin.seen);
    expect(result.cap.keyOf).toEqual([{ fn: "keyOf", path: (result.cap.key as string).replace("body.js?omp-context=1", "outside.mjs") }]);
    expect(result.cap.compiled).toEqual([]);
    expect(result.cap.load).toBe(0);
  });

  const MODULE_REQUIRE = `require: (k, module) => (module ? loader.nativeRequireOf(module) : Module.createRequire(k.slice(0, k.indexOf("?"))))`;
  const SUB_DEPS = { "dep.cjs": `module.exports = "dir";\n`, "sub/dep.cjs": `module.exports = "sub";\n` };

  test("a handler that sets module.filename before it calls the saved original: the body's require resolves from that filename, as the twin's does, through a table answer on the record that Bun passes", async () => {
    const handler = String.raw`
const own = Module._extensions[".js"];
function handler(module, filename) {
  globalThis.__seen.push({ thisIsModule: this === module, filename });
  module.filename = h.at("sub/x.cjs");
  return own.call(this, module, filename);
}
Module._extensions[".js"] = handler;
`;
    const { cap, twin } = handlerCase({ file: "body.js", handler, table: `{ ${MODULE_REQUIRE} }` });
    const result = await run(
      { "body.js": `module.exports = { dep: require("./dep.cjs") };\n`, ...SUB_DEPS },
      cap,
      twin,
    );
    expect(result.twin.result).toEqual({ value: { dep: "sub" } });
    expect(result.cap.result).toEqual(result.twin.result);
    expect(result.cap.seen).toEqual(result.twin.seen);
  });

  test("a handler that sets module.filename and then calls module._compile: the body's require resolves from that filename, as the twin's does, through a table answer on the record that Bun passes", async () => {
    const handler = String.raw`
function handler(module, filename) {
  globalThis.__seen.push({ thisIsModule: this === module, filename });
  module.filename = h.at("sub/x.cjs");
  module._compile(h.read(filename), filename);
}
Module._extensions[".js"] = handler;
`;
    const { cap, twin } = handlerCase({ file: "body.js", handler, table: `{ ${MODULE_REQUIRE} }` });
    const result = await run(
      { "body.js": `module.exports = { dep: require("./dep.cjs") };\n`, ...SUB_DEPS },
      cap,
      twin,
    );
    expect(result.twin.result).toEqual({ value: { dep: "sub" } });
    expect(result.cap.result).toEqual(result.twin.result);
    expect(result.cap.seen).toEqual(result.twin.seen);
    expect(result.cap.compiled).toEqual([
      {
        fn: "compiled",
        key: result.cap.key,
        text: 1,
        source: `module.exports = { dep: require("./dep.cjs") };\n`,
        reach: ["compile"],
      },
    ]);
  });

  test("a handler that calls the saved original with a graph file in another directory: that file's require resolves from the record's own filename, as the twin's does, through a table answer on the record that Bun passes", async () => {
    const table = `{ keyOf: path => (path === h.at("sub/other.js") ? h.key("sub/other.js") : null), ${MODULE_REQUIRE} }`;
    const files = {
      "body.js": `module.exports = "body";\n`,
      "sub/other.js": `module.exports = { dep: require("./dep.cjs") };\n`,
      ...SUB_DEPS,
    };
    const { cap, twin } = handlerCase({ file: "body.js", handler: redirect("sub/other.js"), table });
    const result = await run(files, cap, twin);
    expect(result.twin.result).toEqual({ value: { dep: "dir" } });
    expect(result.cap.result).toEqual(result.twin.result);
    expect(result.cap.seen).toEqual(result.twin.seen);
    expect(result.cap.keyOf).toEqual([
      { fn: "keyOf", path: (result.cap.key as string).replace("body.js?omp-context=1", "sub/other.js") },
    ]);
  });

  test("the record as this of each handler: a user handler that wraps another user handler that calls the saved original", async () => {
    const handler = String.raw`
const own = Module._extensions[".js"];
function inner(module, filename) {
  globalThis.__seen.push({ handler: "inner", thisIsModule: this === module });
  return own.call(this, module, filename);
}
Module._extensions[".js"] = inner;
const wrapped = Module._extensions[".js"];
function handler(module, filename) {
  globalThis.__seen.push({ handler: "outer", thisIsModule: this === module });
  return wrapped.call(this, module, filename);
}
Module._extensions[".js"] = handler;
`;
    const { cap, twin } = handlerCase({ file: "body.js", handler });
    const result = await run({ "body.js": CJS_BODY, ...DEP }, cap, twin);
    expect(result.twin.seen).toEqual([
      { handler: "outer", thisIsModule: true },
      { handler: "inner", thisIsModule: true },
    ]);
    expectKeyedRequire(result.cap, result.twin);
    expect(result.cap.requireIs).toEqual([result.cap.key]);
  });

  // Owned process.getBuiltinModule calls through the saved original on a keyed record: Bun asks
  // table.builtin with the position a stack trace reports for the call, in the file's own coordinates.
  test.each([
    [
      "in a .ts file after an erased type on the same line",
      "owned.ts",
      ".ts",
      `const n: number = 1; const M = process.getBuiltinModule("module");\n${OWNED_EXPORTS}`,
      "ts",
    ],
    [
      "in a .js file whose line Bun's printer reflows",
      "owned.js",
      ".js",
      `const o = { a: 1, b: [2, 3], M: process.getBuiltinModule("module") }; const M = o.M;\n${OWNED_EXPORTS}`,
      "js",
    ],
    [
      "in an ES file",
      "owned-es.js",
      ".js",
      `const M = process.getBuiltinModule("module");\nexport const isBound = M === globalThis.__bound;\nexport const isBun = M === globalThis.__bunModule;\n`,
      "js",
    ],
  ])("through the saved original on a keyed record, an owned process.getBuiltinModule('module') call %s gets the bound record", async (_, file, ext, body, loaderName) => {
    const handler = String.raw`
const own = Module._extensions[${JSON.stringify(ext)}];
function handler(module, filename) {
  return own.call(this, module, filename);
}
Module._extensions[${JSON.stringify(ext)}] = handler;
`;
    const after = `extra = { isBound: exports.isBound, isBun: exports.isBun };\n`;
    const { cap, twin } = handlerCase({ file, handler, table: `{ owned: { 1: [1] } }`, after });
    const result = await run({ [file]: body }, cap, twin);
    expect(result.twin.extra).toEqual({ isBound: false, isBun: true });
    expect(result.cap.extra).toEqual({ isBound: true, isBun: false });
    expect(result.twin.sites).toEqual([{ line: 1, column: expect.any(Number) }]);
    expect(result.cap.builtin).toEqual([{ fn: "builtin", key: result.cap.key, text: 1, ...(result.twin.sites as object[])[0] }]);
    expect(result.cap.compiled).toEqual([{ fn: "compiled", key: result.cap.key, text: 1, source: body, reach: ["require", loaderName] }]);
  });

  test("Bun's own .js handler written back: compileCommonJS with requireStep's loader refuses a JSX .js CommonJS body as natively", async () => {
    const body = `${CLASSIC}const h = (tag, props, ...children) => ({ tag, children });\nmodule.exports = <b>el</b>;\n`;
    const setup = String.raw`
Module._extensions[".js"] = Module._extensions[".js"];
`;
    const cap =
      CAP +
      setup +
      String.raw`
const file = h.at("el.js");
const t = h.recordingTable(loader);
const step = loader.requireStep(file);
const compiled = await h.attempt(() =>
  loader.compileCommonJS({ key: h.key("el.js"), source: h.read(file), loader: step.loader, reach: "require", wrapper: null }),
);
h.emit({ step: h.view(step), compiled });
`;
    const twin =
      TWIN +
      setup +
      String.raw`
h.emit({ required: await h.attempt(() => h.nodeRequire(h.at("el.js"))) });
`;
    const result = await run({ "el.js": body }, cap, twin);
    expect(result.twin.required).toHaveProperty("error");
    expect(result.cap.step).toEqual({ loader: "js" });
    expect(result.cap.compiled).toEqual(result.twin.required);
  });

  const IMPORT_FILES: [string, string, string][] = [
    [".js without JSX", "plain.js", `globalThis.__argc = arguments.length;\nfunction printed(a, b) { return a + b; }\nmodule.exports = { printed: String(printed), kind: "js" };\n`],
    [".js with JSX", "jsx.js", `${CLASSIC}globalThis.__argc = arguments.length;\nconst h = (tag, props, ...children) => ({ tag, children });\nfunction printed() { return <b>js</b>; }\nmodule.exports = { printed: String(printed), element: printed() };\n`],
    [".jsx", "el.jsx", `${CLASSIC}globalThis.__argc = arguments.length;\nconst h = (tag, props, ...children) => ({ tag, children });\nfunction printed() { return <b>jsx</b>; }\nmodule.exports = { printed: String(printed), element: printed() };\n`],
    [".cjs", "plain.cjs", `globalThis.__argc = arguments.length;\nfunction printed(a, b) { return a + b; }\nmodule.exports = { printed: String(printed), kind: "cjs" };\n`],
    [".ts", "typed.ts", `globalThis.__argc = arguments.length;\nfunction printed(a: number, b: number): number { return a + b; }\nmodule.exports = { printed: String(printed), kind: "ts" };\n`],
    [".cts", "typed.cts", `globalThis.__argc = arguments.length;\nfunction printed(a: number, b: number): number { return a + b; }\nmodule.exports = { printed: String(printed), kind: "cts" };\n`],
    [".tsx", "el.tsx", `${CLASSIC}globalThis.__argc = arguments.length;\nconst h = (tag: string, props: unknown, ...children: unknown[]) => ({ tag, children });\nfunction printed(): unknown { return <b>tsx</b>; }\nmodule.exports = { printed: String(printed), element: printed() };\n`],
    ["a CommonJS .mjs", "cjs.mjs", `globalThis.__argc = arguments.length;\nfunction printed(a, b) { return a + b; }\nmodule.exports = { printed: String(printed), kind: "cjs in mjs" };\n`],
    ["a CommonJS .mts", "cjs.mts", `globalThis.__argc = arguments.length;\nfunction printed(a: number, b: number): number { return a + b; }\nmodule.exports = { printed: String(printed), kind: "cjs in mts" };\n`],
  ];

  test.each(IMPORT_FILES)("loader: null by reach import for %s equals the native twin", async (_, file, body) => {
    const { cap, twin } = compileCase({ file, loader: null, reach: "import" });
    const result = await run({ [file]: body }, cap, twin);
    expect(result.twin.result).toHaveProperty("value");
    expectCompiledAsNatively(result.cap, result.twin);
    expect(result.cap.argumentCount).toBe(result.twin.argc);
  });

  // The hook's contents are what compileCommonJS is given; the twin loads a file that holds those
  // contents, beside the file on disk, which holds other text.
  test("loader: null by reach import for hook contents with no loader takes the key's path's pick", async () => {
    const contents = `globalThis.__argc = arguments.length;\nconst typed: string = "hook";\nfunction printed(a: number): number { return a; }\nmodule.exports = { typed, printed: String(printed) };\n`;
    const capSetup = String.raw`
globalThis.__hookCalls = [];
Bun.plugin({
  name: "user",
  setup(build) {
    build.onLoad({ filter: /hooked\.ts$/ }, args => {
      globalThis.__hookCalls.push(args.path);
      return { contents: ${JSON.stringify(contents)} };
    });
  },
});
`;
    const { cap, twin } = compileCase({ file: "hooked.ts", twinFile: "twin-hooked.ts", source: contents, loader: null, reach: "import", capSetup });
    const result = await run({ "hooked.ts": `module.exports = "disk";\n`, "twin-hooked.ts": contents }, cap, twin);
    expect(result.twin.result).toHaveProperty("value");
    expect(result.cap.result).toEqual(result.twin.result);
    expect(result.cap.argumentCount).toBe(result.twin.argc);
    expect(result.cap.cached).toEqual([]);
    expect(result.cap.hookCalls).toEqual([]);
  });

  // A body that no use of module, exports, require, __filename or __dirname makes CommonJS: only a module type does.
  const NEUTRAL_BODY = `globalThis.__log.push("body");\nglobalThis.__argc = arguments.length;\n`;

  test.each(["mjs", "mts"])("a neutral .%s file in a type: commonjs package by reach import compiles as CommonJS, as Bun's own import runs it", async ext => {
    const file = `pkg/subject.${ext}`;
    const { cap, twin } = compileCase({ file, loader: null, reach: "import" });
    const result = await run({ "pkg/package.json": `{"type":"commonjs"}\n`, [file]: NEUTRAL_BODY }, cap, twin);
    expectFullRun(result.cap, result.twin);
    expect(result.cap.argumentCount).toBe(5);
  });

  test.each(["require", "import"] as const)('a typeless .js file with "use strict" and import.meta compiles as CommonJS with six arguments by reach %s, as Bun\'s own reach runs it', async reach => {
    const { cap, twin } = compileCase({ file: "pkg/meta.js", loader: null, reach });
    const body = `"use strict";\n${NEUTRAL_BODY}import.meta.url;\n`;
    const result = await run({ "pkg/package.json": `{"name":"fixture"}\n`, "pkg/meta.js": body }, cap, twin);
    expectFullRun(result.cap, result.twin);
    expect(result.cap.argumentCount).toBe(6);
  });

  test("a .js file whose package.json Bun read while it was malformed compiles as CommonJS once the file says type: commonjs, as a fresh process imports it", async () => {
    const capSetup = String.raw`
await import(h.at("pkg/nested/probe.js"));
h.write(h.at("pkg/nested/package.json"), ${JSON.stringify(`{"type":"commonjs"}\n`)});
`;
    const { cap, twin } = compileCase({ file: "pkg/nested/subject.js", loader: null, reach: "import", capSetup });
    // A malformed nested manifest leaves the nearest named package's type in force, which Bun keeps once it has read it.
    using dir = tempDir("bun-loader-compile-commonjs", {
      "pkg/package.json": `{"name":"fixture","type":"module"}\n`,
      "pkg/nested/package.json": "{\n",
      "pkg/nested/probe.js": "export const probe = 1;\n",
      "pkg/nested/subject.js": NEUTRAL_BODY,
      "h.mjs": HELPER,
      "cap.mjs": cap,
      "twin.mjs": twin,
    });
    // The capability child repairs the manifest after Bun has read it malformed, so it runs to its exit before the
    // twin, whose fresh process reads only the repaired manifest.
    const capResult = await child(String(dir), "cap.mjs", [], bunExe());
    const result = { cap: capResult, twin: await child(String(dir), "twin.mjs", [], await officialTwinExe()) };
    expectFullRun(result.cap, result.twin);
    expect(result.cap.argumentCount).toBe(5);
  });

  test.each([
    ["an export statement", "export const value = 1;\n"],
    ["an import statement", 'import "node:fs";\n'],
    ["a top-level await", "await 0;\n"],
    ["import.meta alone", "import.meta.url;\n"],
  ])("a typeless .js file with %s is still refused, as Bun's own import gives it an ES module", async (_, statement) => {
    const body = `globalThis.__log.push("body");\nglobalThis.__argc = typeof arguments === "undefined" ? "none" : arguments.length;\n${statement}`;
    const { cap, twin } = compileCase({ file: "pkg/es.js", loader: null, reach: "import" });
    const result = await run({ "pkg/package.json": `{"name":"fixture"}\n`, "pkg/es.js": body }, cap, twin);
    expect(result.twin.argc).toBe("none");
    expect(result.cap.failedAt).toBe("compile");
    expect(result.cap.result).toEqual({
      error: { name: "TypeError", message: `compileCommonJS does not compile ${result.cap.file}: Bun compiles it as an ES module` },
    });
    expect(result.cap.log).toEqual([]);
  });

  test("compileCommonJS for a key whose query no live table holds compiles and returns text: null", async () => {
    const { cap, twin } = compileCase({ file: "body.cjs", loader: "js", reach: "require", query: "omp-probe=1", register: false });
    const result = await run({ "body.cjs": loaderBody("js") }, cap, twin);
    expect(result.cap.text).toBeNull();
    expect(result.twin.result).toHaveProperty("value");
    expectCompiledAsNatively(result.cap, result.twin);
    expect(result.cap.argumentCount).toBe(result.twin.argc);
    expectKeyedFrames(result.cap, "omp-probe=1");
  });

  test("a replaced _compile reached through the saved original receives the transpiled text without its wrapper line", async () => {
    const handler = String.raw`
const own = Module._extensions[".js"];
function handler(module, filename) {
  const compile = module._compile;
  module._compile = function (code, file) {
    globalThis.__seen.push({ code });
    module._compile = compile;
    return compile.call(this, code, file);
  };
  return own.call(this, module, filename);
}
Module._extensions[".js"] = handler;
`;
    const { cap, twin } = handlerCase({ file: "body.js", handler });
    const result = await run({ "body.js": CJS_BODY, ...DEP }, cap, twin);
    expectKeyedRequire(result.cap, result.twin);
    const code = (result.twin.seen as { code: string }[])[0].code;
    // The saved original's text goes to the replacement, not to the record, so only Bun's own `_compile` reports.
    expect(result.cap.compiled).toEqual([
      { fn: "compiled", key: result.cap.key, text: 1, source: code, reach: ["compile"] },
    ]);
    expect(result.cap.requireIs).toEqual([result.cap.key]);
  });

  test("an owned call on line 1 of the handler's content, where Bun's default wrapper start shifts its column", async () => {
    const content = `const M = process.getBuiltinModule("module"); ${OWNED_EXPORTS}`;
    const handler = String.raw`
const content = ${JSON.stringify(content)};
function handler(module, filename) {
  module._compile(content, filename);
}
Module._extensions[".js"] = handler;
`;
    const after = `extra = { isBound: exports.isBound, isBun: exports.isBun };\n`;
    const { cap, twin } = handlerCase({ file: "line1.js", handler, table: `{ owned: { 1: [1] } }`, after });
    const result = await run({ "line1.js": `module.exports = "file";\n` }, cap, twin);
    const [site] = result.twin.sites as { line: number; column: number }[];
    // The call's own column on line 1 of the content is 11, before Bun's 55-character wrapper start.
    expect(site.line).toBe(1);
    expect(site.column).toBeGreaterThan(55);
    expect(result.twin.extra).toEqual({ isBound: false, isBun: true });
    expect(result.cap.extra).toEqual({ isBound: true, isBun: false });
    expect(result.cap.builtin).toEqual([{ fn: "builtin", key: result.cap.key, text: 1, ...site }]);
  });

  test("makeModuleRecord for a key whose query no live table holds throws", async () => {
    const cap =
      CAP +
      String.raw`
const unheld = await h.attempt(() => loader.makeModuleRecord(h.at("x.js") + "?omp-probe=1", null));
const t = h.recordingTable(loader);
const held = await h.attempt(() => loader.makeModuleRecord(h.key("x.js"), null).id);
t.drop();
const dropped = await h.attempt(() => loader.makeModuleRecord(h.key("x.js"), null));
h.emit({ file: h.at("x.js"), held, unheld: "error" in unheld, dropped: "error" in dropped });
`;
    const twin = TWIN + `h.emit({ module: typeof Module });\n`;
    const result = await run({ "x.js": `module.exports = 1;\n` }, cap, twin);
    expect(result.twin).toEqual({ module: "function" });
    expect(result.cap.held).toEqual({ value: result.cap.file });
    expect({ unheld: result.cap.unheld, dropped: result.cap.dropped }).toEqual({ unheld: true, dropped: true });
  });

  test("makeModuleRecord with a parent, which Bun's own require sets as its parent", async () => {
    const snapshot = `({ id: record.id, filename: record.filename, path: record.path, loaded: record.loaded, parentIsParent: record.parent === parent, parentId: record.parent?.id ?? null })`;
    const cap =
      CAP +
      String.raw`
const t = h.recordingTable(loader);
const parent = h.nodeRequire(h.at("parent.cjs"));
const record = loader.makeModuleRecord(h.key("child.js"), parent);
h.emit({ snapshot: ${snapshot} });
`;
    const twin =
      TWIN +
      String.raw`
let snap = null;
const own = Module._extensions[".js"];
Module._extensions[".js"] = function (record, filename) {
  const parent = globalThis.__parent;
  snap = ${snapshot};
  return own.call(this, record, filename);
};
h.nodeRequire(h.at("twin-parent.cjs"));
h.emit({ snapshot: snap, parentFile: h.at("twin-parent.cjs") });
`;
    const files = {
      "parent.cjs": `module.exports = module;\n`,
      "twin-parent.cjs": `globalThis.__parent = module;\nrequire("./child.js");\n`,
      "child.js": `module.exports = "child";\n`,
    };
    const result = await run(files, cap, twin);
    const twinSnapshot = result.twin.snapshot as ChildRecord;
    expect(twinSnapshot.parentIsParent).toBe(true);
    expect(twinSnapshot.parentId).toBe(result.twin.parentFile);
    expect(result.cap.snapshot).toEqual({ ...twinSnapshot, parentId: (result.twin.parentFile as string).replace("twin-parent.cjs", "parent.cjs") });
  });

  test("a keyed CommonJS file required again after delete require.cache with changed content: owned and unowned calls in both records, old closures included, get the answer of their own text", async () => {
    const tag = (name: string) => `[${name} === globalThis.__bound, ${name} === globalThis.__bunModule]`;
    const later = `function later() { const m = process.getBuiltinModule("module"); return ${tag("m")}; }\n`;
    const v1 =
      `const a = process.getBuiltinModule("module");\n` +
      later +
      `const u = process.getBuiltinModule("module");\n` +
      `module.exports = { a: ${tag("a")}, u: ${tag("u")}, later };\n`;
    const v2 =
      `const c = process.getBuiltinModule("module");\n` +
      `const u = process.getBuiltinModule("module");\n` +
      later +
      `module.exports = { c: ${tag("c")}, u: ${tag("u")}, later };\n`;
    // Text 1 owns its lines 1 and 2, text 2 its lines 1 and 3; each record's later() is on a line that the
    // other text does not own. The old record's later() runs once before the edit, where a stack trace
    // maps its frame in its own text's coordinates, and once after it.
    const flow = String.raw`
const first = load();
const firstLaterBefore = first.later();
h.write(file, ${JSON.stringify(v2)});
const second = load();
const outcome = {
  first: { a: first.a, u: first.u },
  second: { c: second.c, u: second.u },
  firstLaterBefore,
  firstLaterAfter: first.later(),
  secondLater: second.later(),
};
`;
    const cap =
      CAP +
      String.raw`
const file = h.at("lib.js");
const key = h.key("lib.js");
const t = h.recordingTable(loader, { owned: { 1: [1, 2], 2: [1, 3] } });
globalThis.__bound = t.bound;
const own = Module._extensions[".js"];
const load = () => {
  const record = loader.makeModuleRecord(key, null);
  own(record, file);
  return record.exports;
};
` +
      flow +
      String.raw`
h.emit({ key, outcome, builtin: t.of("builtin"), compiled: t.of("compiled").map(({ text, reach }) => ({ text, reach })) });
`;
    const twin =
      TWIN +
      String.raw`
const file = h.at("lib.js");
const sites = h.watchBuiltinCalls(file);
const load = () => {
  delete h.nodeRequire.cache[file];
  return h.nodeRequire(file);
};
` +
      flow +
      String.raw`
h.emit({ outcome, sites });
`;
    // Both children rewrite lib.js, so the twin runs to its exit and lib.js holds v1 again before the capability child starts.
    using dir = tempDir("bun-loader-compile-commonjs", { "lib.js": v1, "h.mjs": HELPER, "cap.mjs": cap, "twin.mjs": twin });
    const twinResult = await child(String(dir), "twin.mjs", [], await officialTwinExe());
    await Bun.write(`${dir}/lib.js`, v1);
    const result = { twin: twinResult, cap: await child(String(dir), "cap.mjs", [], bunExe()) };
    const bun = [false, true];
    const bound = [true, false];
    expect(result.twin.outcome).toEqual({
      first: { a: bun, u: bun },
      second: { c: bun, u: bun },
      firstLaterBefore: bun,
      firstLaterAfter: bun,
      secondLater: bun,
    });
    expect(result.cap.outcome).toEqual({
      first: { a: bound, u: bun },
      second: { c: bound, u: bun },
      firstLaterBefore: bound,
      firstLaterAfter: bound,
      secondLater: bound,
    });
    // Calls in order: text 1's lines 1 and 3, its later() on line 2, text 2's lines 1 and 2, text 1's
    // later() again, text 2's later() on line 3. Each is asked about in its own text's coordinates.
    const sites = result.twin.sites as { line: number; column: number }[];
    expect([0, 1, 2, 3, 4, 6].map(i => sites[i].line)).toEqual([1, 3, 2, 1, 2, 3]);
    const asked = [0, 1, 2, 3, 4, 2, 6].map(i => sites[i]);
    expect(result.cap.builtin).toEqual(
      asked.map((site, i) => ({ fn: "builtin", key: result.cap.key, text: [1, 1, 1, 2, 2, 1, 2][i], ...site })),
    );
    expect(result.cap.compiled).toEqual([
      { text: 1, reach: ["require", "js"] },
      { text: 2, reach: ["require", "js"] },
    ]);
  });

  test("the module bound before a user onResolve for namespace bun still works after the hook", async () => {
    const capSetup = String.raw`
Bun.plugin({
  name: "user",
  setup(build) {
    build.onResolve({ filter: /.*/, namespace: "bun" }, args => ({ path: args.path, namespace: "user-bun" }));
    build.onLoad({ filter: /.*/, namespace: "user-bun" }, () => ({ exports: { compileCommonJS: () => null }, loader: "object" }));
  },
});
`;
    const { cap, twin } = compileCase({ file: "body.cjs", loader: "js", reach: "require", capSetup });
    const result = await run({ "body.cjs": loaderBody("js") }, cap, twin);
    expectFullRun(result.cap, result.twin);
    expectKeyedFrames(result.cap);
  });
});

describe("require-route saved builtin controls", () => {
  for (const wrapper of [false, true]) {
    for (const extension of [false, true]) {
      test(`${wrapper ? "custom" : "default"} Module.wrapper, ${extension ? "replaced" : "native"} Module._extensions: saved builtin compiles CommonJS with native wrapping and by require`, async () => {
        const { cap, twin } = handlerCase({
          file: "body.js",
          setup: wrapper
            ? `globalThis.__wrapped = 0; Module.wrapper = ["(function(exports,require,module,__filename,__dirname){globalThis.__wrapped++;\\n", "\\n})"];`
            : `globalThis.__wrapped = 0;`,
          handler: extension ? SAVED_JS : `const handler = Module._extensions[".js"];`,
          after: `extra = globalThis.__wrapped;`,
        });
        const result = await run({ "body.js": CJS_BODY, ...DEP }, cap, twin);
        expectKeyedRequire(result.cap, result.twin);
        expect(result.cap.extra).toBe(result.twin.extra);
        expect(result.cap.compiled).toEqual([
          { fn: "compiled", key: result.cap.key, text: 1, source: CJS_BODY, reach: ["require", "js"] },
        ]);
      });
    }
  }
});

require("./hook-answer-matrix").rfMatrixCells(["compile"]);
