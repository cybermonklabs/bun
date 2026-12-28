// owned-load: keyed, owned and designated plain requests skip native-only resolve hooks.
// Each case compares a fresh native twin with a fresh capability child over the same physical files. Children import
// fixtures dynamically because hooks and tables must be installed before Bun resolves those modules.
import { describe, expect, test } from "bun:test";
import { bunEnv, bunExe, isDebug, tempDir } from "harness";
import { officialTwinExe } from "./hook-answer-matrix";

const QUERY = "owner=one";
const HELPER = String.raw`
import Module, { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
export { Module, createRequire };
export const at = name => join(import.meta.dir, name);
export const key = (name, query = "owner=one") => at(name) + "?" + query;
export const native = createRequire(at("entry.mjs"));
export const cache = require.cache;
export const hooks = [];
export const routes = [];
export const plain = [];
export const graph = [];
export const events = [];
export const namespaceLoads = [];
export function mark(loader, callback) {
  if (typeof loader.nativeOnlyResolveHook !== "function") throw new Error("owned-load requires nativeOnlyResolveHook");
  return loader.nativeOnlyResolveHook(callback);
}
export function own(loader, owner, handle, specifier, loadKey, ...options) {
  if (typeof loader.requireWithOwner !== "function") throw new Error("owned-load requires requireWithOwner");
  return loader.requireWithOwner(owner, handle, specifier, loadKey, ...options);
}
export function note(hook, args) {
  hooks.push({ hook, keys: Reflect.ownKeys(args).map(String), ...args });
  events.push(hook + " " + args.path);
}
export function install({ wrap = fn => fn, shim = true, filter = /alias\.mjs$|^neutral\.runtime\//, answer = () => undefined, shimAnswer = () => ({ path: at("shim.mjs") }) } = {}) {
  Bun.plugin({
    name: "resolution-order",
    setup(build) {
      if (shim) {
        build.onResolve({ filter }, wrap(args => { note("shim:first", args); }));
        build.onResolve({ filter }, wrap(args => { note("shim:answer", args); return shimAnswer(args); }));
      }
      build.onResolve({ filter }, args => { note("user:first", args); });
      build.onResolve({ filter }, args => { note("user:answer", args); return answer(args); });
      build.onLoad({ filter: /.*/, namespace: "virtual" }, args => {
        namespaceLoads.push(args.path);
        return { contents: 'export default globalThis.__virtual;', loader: "js" };
      });
    },
  });
}
export function table(loader, spec = {}) {
  const name = spec.name ?? "one";
  const object = {
    queries: spec.queries ?? ["owner=one"],
    boundModule: spec.boundModule ?? { default: { bound: true } },
    resolve(specifier, referrer, type, user, mode, ...site) {
      routes.push({ table: name, specifier, referrer, type, user });
      events.push("table:" + name + " " + specifier);
      return spec.resolve?.(specifier, referrer, type, user, mode, ...site) ?? null;
    },
    load(key, user) {
      return spec.load ? spec.load(key, user) : user;
    },
    require(key) { return spec.require ? spec.require(key) : createRequire(key.split("?")[0]); },
    compiled() {},
    builtin() { return false; },
    keyOf(path) { return spec.keyOf ? spec.keyOf(path) : null; },
  };
  return { drop: loader.registerLoad(object) };
}
export function plainTable(loader, paths, resolve) {
  return loader.setPlainTable({
    paths: new Set(paths),
    load(path, user) {
      plain.push({ fn: "load", path, user: user == null ? null : { contents: typeof user.contents === "string" ? user.contents : new TextDecoder().decode(user.contents), loader: user.loader ?? null } });
      return user;
    },
    resolve(specifier, referrer, type, user) {
      plain.push({ fn: "resolve", specifier, referrer, type, user });
      return resolve(specifier, referrer, type, user);
    },
  });
}
export function esGraph(loader) {
  return (key, load) => {
    graph.push({ key, nativePlaceholder: Object.hasOwn(cache, key) });
    events.push("graph " + key);
    return load.requireUnderKey(key, { loader: "js" });
  };
}
export function commonJSGraph(loader) {
  const records = new Map();
  const loadKey = key => {
    graph.push({ key, nativePlaceholder: Object.hasOwn(cache, key) });
    events.push("graph " + key);
    if (records.has(key)) return records.get(key).exports;
    const file = key.split("?")[0];
    const record = { exports: {}, filename: file, id: file, loaded: false, children: [] };
    records.set(key, record);
    const handle = createRequire(file);
    const require = (...args) => own(loader, key, handle, args[0], loadKey, ...args.slice(1));
    const compiled = loader.compileCommonJS({ key, source: readFileSync(file, "utf8"), loader: "js", reach: "require", wrapper: null });
    const args = [record.exports, require, record, file, dirname(file)];
    if (compiled.argumentCount === 6)
      args.push({ url: pathToFileURL(file).href, path: file, dir: dirname(file), file: basename(file), filename: file, dirname: dirname(file) });
    compiled.fn.apply(record, args);
    record.loaded = true;
    return record.exports;
  };
  return loadKey;
}
export function commonJSStep(loader, key) {
  return (type, referrer) => {
    const file = key.split("?")[0];
    const step = loader.requireStep(file, type, referrer);
    if (type !== undefined || "decision" in step || "handler" in step) return step;
    return {
      loader: step.loader,
      evaluate: module => {
        const compiled = loader.compileCommonJS({ key, source: readFileSync(file, "utf8"), loader: step.loader, reach: "require", wrapper: null });
        return compiled.fn.bind(module.exports, module.exports, createRequire(file), module, file, dirname(file));
      },
    };
  };
}
export function failure(error) {
  return { name: error?.name ?? typeof error, code: error?.code ?? null, message: String(error?.message ?? error) };
}
export function attempt(fn) {
  try { return { value: fn() }; } catch (error) { return { error: failure(error) }; }
}
export function emit(result, loader) {
  const capability = loader ? {
    name: "owned-load",
    advertised: loader.capabilities.includes("owned-load"),
    nativeOnlyResolveHook: typeof loader.nativeOnlyResolveHook,
    requireWithOwner: typeof loader.requireWithOwner,
  } : null;
  const root = import.meta.dir;
  const rootURL = pathToFileURL(root).href;
  console.log(JSON.stringify({ result, capability }, (_, value) => typeof value === "string"
    ? value.replaceAll(rootURL, "file://<dir>").replaceAll(root, "<dir>").replaceAll("\\", "/")
    : value));
}
globalThis.__createRequire = createRequire;
globalThis.__Module = Module;
globalThis.__virtual = { kind: "virtual" };
`;

const CAP = `import * as loader from "bun:loader";\nimport * as h from "./h.mjs";\n`;
const TWIN = `import * as h from "./h.mjs";\n`;
const FILES: Record<string, string> = {
  "entry.mjs": "export {};\n",
  "alias.mjs": 'export default { kind: "disk" };\n',
  "canonical.mjs": 'export default { kind: "canonical" };\n',
  "user.mjs": 'export default { kind: "user" };\n',
  "shim.mjs": 'export default { kind: "shim" }; export const jsx = () => ({ token: {}, runtime: "shim" }); export const jsxs = jsx; export const jsxDEV = jsx;\n',
  "shim.cjs": 'module.exports = { kind: "shim" };\n',
  "dep.cjs": 'module.exports = { kind: "native" };\n',
};

type RecordValue = Record<string, any>;
type Run = { result: RecordValue; capability: RecordValue | null; stdout: string; stderr: string; exitCode: number | null };

async function child(cwd: string, entry: string, exe = bunExe()): Promise<Run> {
  await using proc = Bun.spawn({
    cmd: [exe, entry],
    cwd,
    env: bunEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  let record;
  try {
    record = JSON.parse(stdout.trim());
  } catch {
    throw new Error(`${entry} wrote no JSON record (exit ${exitCode}):\n${stdout}\n${stderr}`);
  }
  return { ...record, stdout, stderr, exitCode };
}

async function pair(files: Record<string, string>, twin: string, cap: string) {
  using twinDir = tempDir("owned-load-twin", { ...FILES, ...files, "h.mjs": HELPER, "twin.mjs": TWIN + twin });
  using capDir = tempDir("owned-load-cap", { ...FILES, ...files, "h.mjs": HELPER, "cap.mjs": CAP + cap });
  const [t, c] = await Promise.all([
    child(String(twinDir), "twin.mjs", await officialTwinExe()),
    child(String(capDir), "cap.mjs"),
  ]);
  return { twin: t, cap: c };
}

function finish(twin: Run, cap: Run, native: RecordValue, owned: RecordValue) {
  expect({ result: twin.result, stderr: twin.stderr, exitCode: twin.exitCode }).toEqual({ result: native, stderr: "", exitCode: 0 });
  expect({ result: cap.result, stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ result: owned, stderr: "", exitCode: 0 });
  expect(cap.capability).toEqual({
    name: "owned-load",
    advertised: true,
    nativeOnlyResolveHook: "function",
    requireWithOwner: "function",
  });
}

function hook(hook: string, path: string, importer: string) {
  return { hook, keys: ["path", "importer"], path, importer };
}

function users(path: string, importer: string) {
  return [hook("user:first", path, importer), hook("user:answer", path, importer)];
}

function shims(path: string, importer: string) {
  return [hook("shim:first", path, importer), hook("shim:answer", path, importer)];
}

function route(specifier: string, referrer: string, user: string | null = null, table = "one") {
  return { table, specifier, referrer, type: null, user };
}

const jsxFiles: Record<string, string> = {
  "node_modules/neutral.runtime/package.json": JSON.stringify({
    name: "neutral.runtime",
    type: "module",
    exports: { "./jsx-runtime": "./jsx-runtime.mjs", "./jsx-dev-runtime": "./jsx-dev-runtime.mjs" },
  }),
};
for (const name of ["jsx-runtime", "jsx-dev-runtime"]) {
  jsxFiles[`node_modules/neutral.runtime/${name}.mjs`] = `export const jsx = () => ({ token: { kind: "disk" }, runtime: ${JSON.stringify(name)} }); export const jsxs = jsx; export const jsxDEV = jsx;\n`;
  jsxFiles[`canonical-${name}.mjs`] = `export const jsx = () => ({ token: globalThis.__canonical, runtime: ${JSON.stringify(name)} }); export const jsxs = jsx; export const jsxDEV = jsx;\n`;
}

describe.concurrent("keyed source skips only opted-in native shims", () => {
  test.each([
    ["host", "static import"],
    ["member", "static import"],
    ["host", "re-export"],
    ["member", "re-export"],
    ["host", "own-source import()"],
    ["member", "own-source import()"],
    ["host", "injected JSX runtime"],
    ["member", "injected JSX runtime"],
  ])("%s source: %s", async (origin, reach) => {
    const jsx = reach === "injected JSX runtime";
    const file = `${origin}-source.${jsx ? "jsx" : "mjs"}`;
    const source = jsx
      ? "/** @jsxImportSource neutral.runtime */\nexport const value = <label />;\n"
      : reach === "static import"
        ? 'import value from "./alias.mjs"; export { value };\n'
        : reach === "re-export"
          ? 'export { default as value } from "./alias.mjs";\n'
          : 'export const value = (await import(["./alias", ".mjs"].join(""))).default;\n';
    const { twin, cap } = await pair(
      { ...jsxFiles, [file]: source },
      `globalThis.__canonical = (await import(h.at("canonical.mjs"))).default;
       h.install({ shim: false });
       const { value } = await import(h.at(${JSON.stringify(file)}));
       h.emit({ kind: ${jsx ? "value.token.kind" : "value.kind"}, runtime: ${jsx ? "value.runtime" : "null"}, hooks: h.hooks });`,
      `globalThis.__canonical = (await import(h.at("canonical.mjs"))).default;
       ${origin === "member" ? `h.plainTable(loader, [h.at("member-source.${jsx ? "jsx" : "mjs"}")], () => { throw new Error("keyed source entered plain routing"); });` : ""}
       h.install({ wrap: callback => h.mark(loader, callback) });
       h.table(loader, { resolve(specifier) {
         if (specifier === "./alias.mjs") return { key: h.at("canonical.mjs") };
         if (specifier.startsWith("neutral.runtime/")) return { key: h.at("canonical-" + specifier.slice("neutral.runtime/".length) + ".mjs") };
         return null;
       } });
       const { value } = await import(h.key(${JSON.stringify(file)}));
       h.emit({ canonical: ${jsx ? "value.token" : "value"} === globalThis.__canonical, runtime: ${jsx ? "value.runtime" : "null"}, hooks: h.hooks, routes: h.routes, plain: h.plain }, loader);`,
    );
    const runtime = jsx ? twin.result.runtime : null;
    if (jsx) expect(["jsx-runtime", "jsx-dev-runtime"]).toContain(runtime);
    const specifier = jsx ? `neutral.runtime/${runtime}` : "./alias.mjs";
    const trace = users(specifier, `<dir>/${file}`);
    finish(twin, cap, { kind: "disk", runtime, hooks: trace }, {
      canonical: true,
      runtime,
      hooks: trace,
      routes: [route(specifier, `<dir>/${file}`)],
      plain: [],
    });
  });

  test.each(["null", "file", "namespace"])("user answer: %s", async answer => {
    const answerSource = answer === "null" ? "undefined" : answer === "file" ? '({ path: h.at("user.mjs") })' : '({ path: "record", namespace: "virtual" })';
    const setup = String.raw`h.install({ SHIM, answer: () => ${answerSource} });`;
    const { twin, cap } = await pair(
      { "source.mjs": 'export { default as value } from "./alias.mjs";\n' },
      `${setup.replace("SHIM", "shim: false")}
       const { value } = await import(h.at("source.mjs"));
       h.emit({ kind: value.kind, hooks: h.hooks, namespaceLoads: h.namespaceLoads });`,
      `${setup.replace("SHIM", "wrap: callback => h.mark(loader, callback)")}
       h.table(loader, { resolve: () => ({ key: h.at("canonical.mjs") }) });
       const { value } = await import(h.key("source.mjs"));
       h.emit({ kind: value.kind, hooks: h.hooks, namespaceLoads: h.namespaceLoads, routes: h.routes }, loader);`,
    );
    const trace = users("./alias.mjs", "<dir>/source.mjs");
    const namespaceLoads = answer === "namespace" ? ["record"] : [];
    finish(twin, cap, { kind: answer === "null" ? "disk" : answer === "file" ? "user" : "virtual", hooks: trace, namespaceLoads }, {
      kind: answer === "namespace" ? "virtual" : "canonical",
      hooks: trace,
      namespaceLoads,
      routes: answer === "namespace" ? [] : [route("./alias.mjs", "<dir>/source.mjs", answer === "file" ? "<dir>/user.mjs" : null)],
    });
  });
});

describe.concurrent("independent native host records", () => {
  test.each(["host-first", "keyed-first"])("same physical host file, %s", async order => {
    const body = `
      globalThis.__hostEvaluations = (globalThis.__hostEvaluations ?? 0) + 1;
      export const identity = {};
      export async function read(phase) { return (await import("./" + phase + ".mjs")).default; }
    `;
    const nativeFirst = order === "host-first";
    const setup = String.raw`
      const canonical = (await import(h.at("canonical.mjs"))).default;
      h.install({ WRAP, filter: /^\.\/(before|during|after)\.mjs$/, shimAnswer: () => ({ path: h.at("canonical.mjs") }) });
      const records = [];
      const phases = [];
      async function read(phase) {
        for (const [name, record] of records) {
          const start = h.hooks.length;
          const routeStart = h.routes.length;
          const value = await record.read(phase);
          phases.push({ name, phase, canonical: value === canonical, hooks: h.hooks.slice(start), routes: h.routes.slice(routeStart) });
        }
      }
      ${nativeFirst ? 'records.push(["native", await import(h.at("host.mjs"))]); await read("before");' : ""}
      REGISTER
      records.push(["keyed", await import(h.key("host.mjs"))]);
      ${nativeFirst ? "" : 'records.push(["native", await import(h.at("host.mjs"))]);'}
      await read("during");
      DROP
      await read("after");
      const [first, second] = records.map(([, record]) => record);
      h.emit({ distinct: first !== second && first.identity !== second.identity, evaluations: globalThis.__hostEvaluations, phases, plain: h.plain }, LOADER);
    `;
    const { twin, cap } = await pair(
      { "host.mjs": body, "before.mjs": "export default null;", "during.mjs": "export default null;", "after.mjs": "export default null;" },
      setup.replace("WRAP", "wrap: callback => callback").replace("REGISTER", "").replace("DROP", "").replace("LOADER", "undefined"),
      setup.replace("WRAP", "wrap: callback => h.mark(loader, callback)").replace("REGISTER", `h.plainTable(loader, [h.at("member.mjs")], () => { throw new Error("host entered plain routing"); }); const registration = h.table(loader, { resolve: () => ({ key: h.at("canonical.mjs") }) });`).replace("DROP", "registration.drop();").replace("LOADER", "loader"),
    );
    const names = nativeFirst ? ["native", "keyed"] : ["keyed", "native"];
    const nativePhases: RecordValue[] = [];
    const ownedPhases: RecordValue[] = [];
    for (const phase of nativeFirst ? ["before", "during", "after"] : ["during", "after"]) {
      for (const name of phase === "before" ? ["native"] : names) {
        const base = { name, phase, canonical: true };
        nativePhases.push({ ...base, hooks: shims(`./${phase}.mjs`, "<dir>/host.mjs"), routes: [] });
        ownedPhases.push(name === "keyed" && phase === "during"
          ? { ...base, hooks: users(`./${phase}.mjs`, "<dir>/host.mjs"), routes: [route(`./${phase}.mjs`, "<dir>/host.mjs")] }
          : { ...base, hooks: shims(`./${phase}.mjs`, "<dir>/host.mjs"), routes: [] });
      }
    }
    finish(twin, cap, { distinct: true, evaluations: 2, phases: nativePhases, plain: [] }, { distinct: true, evaluations: 2, phases: ownedPhases, plain: [] });
  });
});

describe.concurrent("designated non-host plain routing", () => {
  test.each(["static import", "import()", "require", "createRequire"])("%s", async reach => {
    const body = reach === "static import"
      ? 'import value from "./alias.mjs"; export { value };'
      : reach === "import()"
        ? 'export const value = (await import("./alias.mjs")).default;'
        : reach === "require"
          ? 'export const value = require("./alias.mjs").default;'
          : 'export const value = globalThis.__createRequire(import.meta.path)("./alias.mjs").default;';
    const { twin, cap } = await pair(
      { "plain.mjs": body },
      `h.install({ shim: false }); const { value } = await import(h.at("plain.mjs")); h.emit({ kind: value.kind, hooks: h.hooks });`,
      `const canonical = (await import(h.at("canonical.mjs"))).default;
       h.install({ wrap: callback => h.mark(loader, callback) });
       h.plainTable(loader, [h.at("plain.mjs")], () => ({ key: h.at("canonical.mjs") }));
       const { value } = await import(h.at("plain.mjs"));
       h.emit({ canonical: value === canonical, hooks: h.hooks, plain: h.plain }, loader);`,
    );
    const trace = users("./alias.mjs", "<dir>/plain.mjs");
    finish(twin, cap, { kind: "disk", hooks: trace }, {
      canonical: true,
      hooks: trace,
      plain: [
        { fn: "load", path: "<dir>/plain.mjs", user: null },
        { fn: "resolve", specifier: "./alias.mjs", referrer: "<dir>/plain.mjs", type: null, user: null },
      ],
    });
  });

  test("source serving does not enroll an unlisted host that also has a keyed record", async () => {
    const source = 'import value from "./alias.mjs"; export { value }; export const served = "user text";';
    const setup = String.raw`
      Bun.plugin({ name: "plain-source", setup(build) {
        build.onLoad({ filter: /plain\.mjs$/ }, () => ({ contents: ${JSON.stringify(source)}, loader: "js" }));
      } });
      h.install({ WRAP });
      REGISTER
      const plain = await import(h.at("plain.mjs"));
      const start = h.hooks.length;
      const host = await import(h.at("host.mjs"));
      h.emit({ served: plain.served, plainKind: plain.value.kind, hostKind: host.value.kind, hostHooks: h.hooks.slice(start), plainCalls: h.plain }, LOADER);
    `;
    const { twin, cap } = await pair(
      { "plain.mjs": 'throw new Error("disk source ran");', "host.mjs": 'export { default as value } from "./alias.mjs";' },
      setup.replace("WRAP", "wrap: callback => callback").replace("REGISTER", "").replace("LOADER", "undefined"),
      setup.replace("WRAP", "wrap: callback => h.mark(loader, callback)").replace("REGISTER", `h.table(loader); await import(h.key("host.mjs")); h.hooks.length = 0; h.plainTable(loader, [h.at("plain.mjs")], () => ({ key: h.at("canonical.mjs") }));`).replace("LOADER", "loader"),
    );
    finish(twin, cap, { served: "user text", plainKind: "shim", hostKind: "shim", hostHooks: shims("./alias.mjs", "<dir>/host.mjs"), plainCalls: [] }, {
      served: "user text",
      plainKind: "canonical",
      hostKind: "shim",
      hostHooks: shims("./alias.mjs", "<dir>/host.mjs"),
      plainCalls: [
        { fn: "load", path: "<dir>/plain.mjs", user: { contents: source, loader: "js" } },
        { fn: "resolve", specifier: "./alias.mjs", referrer: "<dir>/plain.mjs", type: null, user: null },
      ],
    });
  });
});

describe.concurrent("owned require keeps owner and effective base separate", () => {
  test.each(["normal", "borrowed", "foreign base"])("%s", async reach => {
    const base = reach === "foreign base" ? "two" : "one";
    const files = {
      "one/entry.mjs": 'export const free = require; export const meta = import.meta.require; export function run(specifier) { return require(specifier); }',
      "one/dep.mjs": 'export default { base: "one" };',
      "two/dep.mjs": 'export default { base: "two" };',
      "one/owned.mjs": 'export default { owner: "native-one" };',
      "two/owned.mjs": 'export default { owner: "native-two" };',
      "one/graph.mjs": 'globalThis.__graphEvals = (globalThis.__graphEvals ?? 0) + 1; export default { owner: "one" };',
    };
    const call = reach === "borrowed" ? 'entry.free.call({ filename: h.at("two/entry.mjs") }, specifier)' : "entry.run(specifier)";
    const { twin, cap } = await pair(
      files,
      String.raw`h.install({ shim: false, filter: /dep\.mjs$|owned\.mjs$/ });
       const handle = h.createRequire(h.at("${base}/entry.mjs"));
       const values = ["./dep.mjs", "./owned.mjs"].map(specifier => handle(specifier).default);
       h.emit({ values, hooks: h.hooks });`,
      String.raw`h.install({ wrap: callback => h.mark(loader, callback), filter: /dep\.mjs$|owned\.mjs$/ });
       const handle = h.createRequire(h.at("${base}/entry.mjs"));
       const loadKey = h.esGraph(loader);
       const owned = (...args) => h.own(loader, h.key("one/entry.mjs"), handle, args[0], loadKey, ...args.slice(1));
       h.table(loader, { require: () => owned, resolve: specifier => specifier === "./owned.mjs" ? { key: h.key("one/graph.mjs") } : null });
       h.table(loader, { name: "two", queries: ["owner=two"], resolve: () => { throw new Error("effective base selected another owner"); } });
       const entry = await import(h.key("one/entry.mjs"));
       const values = ["./dep.mjs", "./owned.mjs"].map(specifier => (${call}).default);
       h.emit({ values, hooks: h.hooks, exact: entry.free === owned && entry.meta === owned, routes: h.routes, graph: h.graph, evaluations: globalThis.__graphEvals, nativeGraphCache: Object.hasOwn(h.cache, h.at("one/graph.mjs")) }, loader);`,
    );
    const trace = [...users("./dep.mjs", `<dir>/${base}/entry.mjs`), ...users("./owned.mjs", `<dir>/${base}/entry.mjs`)];
    finish(twin, cap, { values: [{ base }, { owner: `native-${base}` }], hooks: trace }, {
      values: [{ base }, { owner: "one" }], hooks: trace, exact: true,
      routes: [route("./dep.mjs", `<dir>/${base}/entry.mjs`), route("./owned.mjs", `<dir>/${base}/entry.mjs`)],
      graph: [{ key: `<dir>/one/graph.mjs?${QUERY}`, nativePlaceholder: false }], evaluations: 1, nativeGraphCache: false,
    });
  });

  test.each(["normal", "borrowed", "foreign base"])("bound createRequire: %s", async reach => {
    const base = reach === "foreign base" ? "two" : "one";
    const call = reach === "borrowed" ? 'handle.call({ filename: h.at("two/entry.mjs") }, specifier)' : "handle(specifier)";
    const files = {
      "source.mjs": 'import { createRequire } from "node:module"; export { createRequire };',
      "one/dep.mjs": 'export default { base: "one" };',
      "two/dep.mjs": 'export default { base: "two" };',
      "one/owned.mjs": 'export default { owner: "native-one" };',
      "two/owned.mjs": 'export default { owner: "native-two" };',
      "graph.mjs": 'export default { owner: "one" };',
    };
    const { twin, cap } = await pair(files,
      String.raw`h.install({ shim: false, filter: /dep\.mjs$|owned\.mjs$/ });
       const entry = await import(h.at("source.mjs"));
       const handle = entry.createRequire(h.at("${base}/entry.mjs"));
       const values = ["./dep.mjs", "./owned.mjs"].map(specifier => (${call}).default);
       h.emit({ values, hooks: h.hooks });`,
      String.raw`h.install({ wrap: callback => h.mark(loader, callback), filter: /dep\.mjs$|owned\.mjs$/ });
       const loadKey = h.esGraph(loader);
       function createRequire(base) {
         const handle = h.createRequire(base);
         return (...args) => h.own(loader, h.key("source.mjs"), handle, args[0], loadKey, ...args.slice(1));
       }
       h.table(loader, {
         boundModule: { createRequire },
         resolve: specifier => specifier === "node:module" ? { boundModule: true } : specifier === "./owned.mjs" ? { key: h.key("graph.mjs") } : null,
       });
       h.table(loader, { name: "two", queries: ["owner=two"], resolve: () => { throw new Error("foreign base changed the owner"); } });
       const entry = await import(h.key("source.mjs"));
       const handle = entry.createRequire(h.at("${base}/entry.mjs"));
       const values = ["./dep.mjs", "./owned.mjs"].map(specifier => (${call}).default);
       h.emit({ values, hooks: h.hooks, exact: entry.createRequire === createRequire, routes: h.routes, graph: h.graph }, loader);`,
    );
    const trace = [...users("./dep.mjs", `<dir>/${base}/entry.mjs`), ...users("./owned.mjs", `<dir>/${base}/entry.mjs`)];
    finish(twin, cap, { values: [{ base }, { owner: `native-${base}` }], hooks: trace }, {
      values: [{ base }, { owner: "one" }], hooks: trace, exact: true,
      routes: [route("node:module", "<dir>/source.mjs"), route("./dep.mjs", `<dir>/${base}/entry.mjs`), route("./owned.mjs", `<dir>/${base}/entry.mjs`)],
      graph: [{ key: `<dir>/graph.mjs?${QUERY}`, nativePlaceholder: false }],
    });
  });

  test("an arbitrary exact table.require function remains an ordinary native require", async () => {
    const source = 'export const free = require; export const meta = import.meta.require; export const value = require("./dep.cjs");';
    const { twin, cap } = await pair(
      { "source.mjs": source },
      String.raw`h.install({ filter: /dep\.cjs$/, shimAnswer: () => ({ path: h.at("shim.cjs") }) });
       const entry = await import(h.at("source.mjs")); h.emit({ kind: entry.value.kind, hooks: h.hooks });`,
      String.raw`h.install({ wrap: callback => h.mark(loader, callback), filter: /dep\.cjs$/, shimAnswer: () => ({ path: h.at("shim.cjs") }) });
       const handle = h.createRequire(h.at("source.mjs"));
       h.table(loader, { require: () => handle, resolve: () => { throw new Error("arbitrary function acquired an owner"); } });
       const entry = await import(h.key("source.mjs"));
       h.emit({ kind: entry.value.kind, exact: entry.free === handle && entry.meta === handle, hooks: h.hooks, routes: h.routes, graph: h.graph }, loader);`,
    );
    const native = { kind: "shim", hooks: shims("./dep.cjs", "<dir>/source.mjs") };
    finish(twin, cap, native, { ...native, exact: true, routes: [], graph: [] });
  });

  test("missing-file errors keep the native effective base and error contract", async () => {
    const setup = String.raw`const handle = h.createRequire(h.at("foreign/entry.mjs")); h.install({ SHIM, filter: /missing\.cjs$/, shimAnswer: () => undefined });`;
    const { twin, cap } = await pair(
      { "foreign/entry.mjs": "export {};" },
      `${setup.replace("SHIM", "shim: false")} h.emit({ failure: h.attempt(() => handle("./missing.cjs")), hooks: h.hooks });`,
      `${setup.replace("SHIM", "wrap: callback => h.mark(loader, callback)")} h.table(loader);
       const failure = h.attempt(() => h.own(loader, h.key("entry.mjs"), handle, "./missing.cjs", h.esGraph(loader)));
       h.emit({ failure, hooks: h.hooks, routes: h.routes, graph: h.graph }, loader);`,
    );
    expect(twin.result.failure.error).toMatchObject({ code: "MODULE_NOT_FOUND" });
    expect(twin.result.failure.error.message).toContain("<dir>/foreign/entry.mjs");
    finish(twin, cap, { failure: twin.result.failure, hooks: users("./missing.cjs", "<dir>/foreign/entry.mjs") }, {
      ...twin.result, routes: [route("./missing.cjs", "<dir>/foreign/entry.mjs")], graph: [],
    });
  });
});

// An owned require whose `loadKey` throws, with owner.cjs's own require as nativeRequire and a table that answers a key
// of the request's file: owner.cjs's module gets no child edge, as Bun's own require of the file adds none when it
// finds no file or the body throws. A key whose plain path names no file fails as Bun's own require of what the request
// wrote fails, with the `paths` it gave: natively, ./same.cjs with paths that hold no same.cjs fails, though the base
// holds one. So it does when user code meanwhile answered the key for another request, or when the table's resolve
// dropped the load before it answered; an import of such a key fails as Bun's own import of what it wrote. Each failure
// compares its code and require stack.
describe.concurrent("an owned require that fails", () => {
  const files = {
    "owner.cjs": "module.exports = { require, module };\n",
    "throws.cjs": 'throw new Error("body");\n',
    "throws.mjs": 'throw new Error("body");\nexport {};\n',
    "same.cjs": 'module.exports = { kind: "base" };\n',
    "away/readme.txt": "",
    "first-importer.mjs": 'import * as ns from "./first.mjs";\nexport { ns };\n',
    "gone-importer.mjs": 'import * as ns from "./gone.mjs";\nexport { ns };\n',
    "served-importer.mjs": 'import * as ns from "./served.mjs";\nexport { ns };\n',
  };
  // h.attempt with the error's require stack, and its form for a promise.
  const SETUP = String.raw`const o = h.native("./owner.cjs");
       const failureOf = error => ({ ...h.failure(error), requireStack: error?.requireStack ?? null });
       const attempt = fn => { try { return { value: fn() }; } catch (error) { return { error: failureOf(error) }; } };
       const attemptAsync = async fn => { try { return { value: await fn() }; } catch (error) { return { error: failureOf(error) }; } };
       const unkeyed = value => JSON.parse(JSON.stringify(value).replaceAll("?${QUERY}", ""));
      `;
  const notFound = (specifier: string) => ({
    name: "ResolveMessage",
    code: "MODULE_NOT_FOUND",
    message: `Cannot find module '${specifier}'\nRequire stack:\n- <dir>/owner.cjs`,
    requireStack: ["<dir>/owner.cjs"],
  });
  const notImported = (specifier: string, importer: string) => ({
    name: "ResolveMessage",
    code: "ERR_MODULE_NOT_FOUND",
    message: `Cannot find module '${specifier}' imported from <dir>/${importer}`,
    requireStack: null,
  });
  const body = { name: "Error", code: null, message: "body", requireStack: null };
  const cases: Record<string, { specifier: string; key: string; loadKey: string; error: Record<string, unknown> }> = {
    "a file that is missing, whose loadKey runs requireUnderKey": { specifier: "./gone.cjs", key: "gone.cjs", loadKey: "h.esGraph(loader)", error: notFound("./gone.cjs") },
    "a CommonJS body that throws": { specifier: "./throws.cjs", key: "throws.cjs", loadKey: "h.commonJSGraph(loader)", error: body },
    "an ES body that throws": { specifier: "./throws.mjs", key: "throws.mjs", loadKey: "h.esGraph(loader)", error: body },
  };
  test.each(Object.keys(cases))("%s: the failure is Bun's own, and the requiring module gets no child edge", async name => {
    const { specifier, key, loadKey, error } = cases[name];
    const { twin, cap } = await pair(
      files,
      String.raw`${SETUP}
       const failure = attempt(() => o.require(${JSON.stringify(specifier)}));
       h.emit({ failure, children: o.module.children.map(child => child.id) });`,
      String.raw`${SETUP}
       h.table(loader, { resolve: specifier => specifier === ${JSON.stringify(specifier)} ? { key: h.key(${JSON.stringify(key)}) } : null });
       const failure = attempt(() => h.own(loader, h.key("entry.mjs"), o.require, ${JSON.stringify(specifier)}, ${loadKey}));
       h.emit({ failure, children: o.module.children.map(child => child.id), routes: h.routes }, loader);`,
    );
    const native = { failure: { error }, children: [] };
    finish(twin, cap, native, { ...native, routes: [route(specifier, "<dir>/owner.cjs")] });
  });

  test("a file that is missing, with paths that hold no file of the specifier: the failure is Bun's own require's with those paths", async () => {
    const { twin, cap } = await pair(
      files,
      String.raw`${SETUP}
       const failure = attempt(() => o.require("./same.cjs", { paths: [h.at("away")] }));
       h.emit({ failure, withoutPaths: o.require("./same.cjs").kind });`,
      String.raw`${SETUP}
       h.table(loader, { resolve: specifier => specifier === "./same.cjs" ? { key: h.key("gone.cjs") } : null });
       const failure = attempt(() => h.own(loader, h.key("entry.mjs"), o.require, "./same.cjs", h.esGraph(loader), { paths: [h.at("away")] }));
       h.emit({ failure, routes: h.routes, graph: h.graph }, loader);`,
    );
    const failure = { error: notFound("./same.cjs") };
    // Native resolution under the caller's paths fails before loadKey is called, so the graph stays empty.
    finish(twin, cap, { failure, withoutPaths: "base" }, { failure, routes: [route("./same.cjs", "<dir>/owner.cjs")], graph: [] });
  });

  // loadKey, or the table's load during the import's fetch of the key, first makes an owned require of ./second, which
  // the table answers with the same key, and catches its failure.
  const second = String.raw`attempt(() => h.own(loader, h.key("entry.mjs"), o.require, "./second.cjs", h.esGraph(loader)))`;
  const reentries: Record<string, { loadKey: string }> = {
    "requireUnderKey with the step that requireStep gave before it": {
      loadKey: `(key, load) => { const step = loader.requireStep(h.at("gone.cjs")); ${second}; return load.requireUnderKey(key, step); }`,
    },
  };
  test.each(Object.keys(reentries))("a file that is missing, whose loadKey answers the key for another request and then runs %s: the failure is Bun's own require's of the first request", async name => {
    const { twin, cap } = await pair(
      files,
      String.raw`${SETUP}
       h.emit({ failure: attempt(() => o.require("./first.cjs")) });`,
      String.raw`${SETUP}
       h.table(loader, { resolve: specifier => specifier === "./first.cjs" || specifier === "./second.cjs" ? { key: h.key("gone.cjs") } : null });
       const failure = attempt(() => h.own(loader, h.key("entry.mjs"), o.require, "./first.cjs", ${reentries[name].loadKey}));
       h.emit({ failure, routes: h.routes }, loader);`,
    );
    const failure = { error: notFound("./first.cjs") };
    // The request meets the three conditions for rejecting it at resolution, so loadKey, and the request of ./second.cjs it would make, never run.
    finish(twin, cap, { failure }, { failure, routes: [route("./first.cjs", "<dir>/owner.cjs")] });
  });

  test("an import of a file that is missing, whose key the table's load answers for another request before it answers null: the failure is Bun's own import's of the first request", async () => {
    const { twin, cap } = await pair(
      files,
      String.raw`${SETUP}
       h.emit({ failure: await attemptAsync(() => import(h.at("first-importer.mjs"))) });`,
      String.raw`${SETUP}
       h.table(loader, {
         resolve: specifier => specifier === "./first.mjs" || specifier === "./second.cjs" ? { key: h.key("gone.mjs") } : null,
         load: (key, user) => { if (key === h.key("gone.mjs")) ${second}; return user; },
       });
       const failure = unkeyed(await attemptAsync(() => import(h.key("first-importer.mjs"))));
       h.emit({ failure, routes: h.routes }, loader);`,
    );
    const failure = { error: notImported("./first.mjs", "first-importer.mjs") };
    // The request meets the three conditions for rejecting it at resolution, so table.load, and the request of ./second.cjs it would make, never run.
    finish(twin, cap, { failure }, { failure, routes: [route("./first.mjs", "<dir>/first-importer.mjs")] });
  });

  // The table's resolve drops its load, then answers a key of the load: the key is still made.
  const dropping = (specifier: string, key: string) =>
    String.raw`const t = h.table(loader, { resolve: specifier => specifier === ${JSON.stringify(specifier)} ? (t.drop(), { key: h.key(${JSON.stringify(key)}) }) : null });`;
  test("a file that is missing, whose key the table's resolve answers after it dropped its load: the failure is Bun's own require's", async () => {
    const { twin, cap } = await pair(
      files,
      String.raw`${SETUP}
       h.emit({ failure: attempt(() => o.require("./gone.cjs")) });`,
      String.raw`${SETUP}
       ${dropping("./gone.cjs", "gone.cjs")}
       const failure = attempt(() => h.own(loader, h.key("entry.mjs"), o.require, "./gone.cjs", h.esGraph(loader)));
       h.emit({ failure, routes: h.routes }, loader);`,
    );
    const failure = { error: notFound("./gone.cjs") };
    finish(twin, cap, { failure }, { failure, routes: [route("./gone.cjs", "<dir>/owner.cjs")] });
  });

  test("control: a file that exists, whose key the table's resolve answers after it dropped its load, loads as today", async () => {
    const { twin, cap } = await pair(
      files,
      String.raw`${SETUP}
       h.emit({ kind: o.require("./same.cjs").kind });`,
      String.raw`${SETUP}
       ${dropping("./same.cjs", "same.cjs")}
       const kind = h.own(loader, h.key("entry.mjs"), o.require, "./same.cjs", h.esGraph(loader)).kind;
       h.emit({ kind, routes: h.routes }, loader);`,
    );
    finish(twin, cap, { kind: "base" }, { kind: "base", routes: [route("./same.cjs", "<dir>/owner.cjs")] });
  });

  test("an import of a file that is missing, whose key the table's resolve answers after it dropped its load: the failure is Bun's own import's", async () => {
    const { twin, cap } = await pair(
      files,
      String.raw`${SETUP}
       h.emit({ failure: await attemptAsync(() => import(h.at("gone-importer.mjs"))) });`,
      String.raw`${SETUP}
       ${dropping("./gone.mjs", "gone.mjs")}
       const failure = unkeyed(await attemptAsync(() => import(h.key("gone-importer.mjs"))));
       h.emit({ failure, routes: h.routes }, loader);`,
    );
    const failure = { error: notImported("./gone.mjs", "gone-importer.mjs") };
    finish(twin, cap, { failure }, { failure, routes: [route("./gone.mjs", "<dir>/gone-importer.mjs")] });
  });

  test("control: an import of a missing file that a user onLoad hook serves, whose key the table's resolve answers after it dropped its load, loads as today", async () => {
    const plugin = String.raw`Bun.plugin({
         name: "served",
         setup(build) {
           build.onResolve({ filter: /served\.mjs$/ }, () => ({ path: h.at("served.mjs") }));
           build.onLoad({ filter: /served\.mjs/ }, () => ({ contents: 'export default "served";', loader: "js" }));
         },
       });`;
    const { twin, cap } = await pair(
      files,
      String.raw`${SETUP}
       ${plugin}
       h.emit({ value: (await import(h.at("served-importer.mjs"))).ns.default });`,
      String.raw`${SETUP}
       ${plugin}
       ${dropping("./served.mjs", "served.mjs")}
       const value = (await import(h.key("served-importer.mjs"))).ns.default;
       h.emit({ value, routes: h.routes }, loader);`,
    );
    finish(twin, cap, { value: "served" }, { value: "served", routes: [route("./served.mjs", "<dir>/served-importer.mjs", "<dir>/served.mjs")] });
  });
});

describe.concurrent("one resolution continues with the resolved target", () => {
  test.each(["native file", "namespace", "namespace query", "table namespace query"])("%s", async kind => {
    const namespace = kind !== "native file";
    const path = kind.endsWith("query") ? "record?owner=one" : "record";
    const setup = (owned: boolean) => String.raw`
      let count = 0;
      h.install({ SHIM, filter: /request\.cjs$|native\.cjs$/, shimAnswer: () => ({ path: h.at("shim.cjs") }), answer: () => {
        if (++count !== 1) throw new Error("request resolved twice");
        return ${kind === "table namespace query" && owned ? "undefined" : namespace ? `({ namespace: "virtual", path: ${JSON.stringify(path)} })` : '({ path: h.at("native.cjs") })'};
      } });
    `;
    const { twin, cap } = await pair(
      { "native.cjs": 'globalThis.__nativeEvaluations = (globalThis.__nativeEvaluations ?? 0) + 1; module.exports = { kind: "native" };' },
      `${setup(false).replace("SHIM", "shim: false")}
       const value = h.native("./request.cjs");
       h.emit({ kind: ${namespace ? "value.default.kind" : "value.kind"}, count, hooks: h.hooks, namespaceLoads: h.namespaceLoads, evaluations: globalThis.__nativeEvaluations ?? 0 });`,
      `${setup(true).replace("SHIM", "wrap: callback => h.mark(loader, callback)")}
       h.table(loader, { resolve: () => ${kind === "table namespace query" ? '({ key: "virtual:record?owner=one" })' : "null"} });
       const value = h.own(loader, h.key("entry.mjs"), h.native, "./request.cjs", h.esGraph(loader));
       h.emit({ kind: ${namespace ? "value.default.kind" : "value.kind"}, count, hooks: h.hooks, namespaceLoads: h.namespaceLoads, evaluations: globalThis.__nativeEvaluations ?? 0, routes: h.routes, graph: h.graph }, loader);`,
    );
    const native = { kind: namespace ? "virtual" : "native", count: 1, hooks: users("./request.cjs", "<dir>/entry.mjs"), namespaceLoads: namespace ? [path] : [], evaluations: namespace ? 0 : 1 };
    finish(twin, cap, native, { ...native, routes: kind === "table namespace query" ? [route("./request.cjs", "<dir>/entry.mjs")] : namespace ? [] : [route("./request.cjs", "<dir>/entry.mjs", "<dir>/native.cjs")], graph: [] });
  });

  test.each(["actual exports", "undefined exports"])("graph handoff: %s", async kind => {
    const undefinedExports = kind === "undefined exports";
    const source = `globalThis.__evaluations = (globalThis.__evaluations ?? 0) + 1; module.exports = ${undefinedExports ? "undefined" : '{ kind: "graph" }'};`;
    const setup = String.raw`h.install({ SHIM, filter: /request\.cjs$|graph\.cjs$/, shimAnswer: () => ({ path: h.at("shim.cjs") }), answer: args => args.path === "./request.cjs" ? ({ path: h.at("graph.cjs") }) : (() => { throw new Error("resolved key was resolved again"); })() });`;
    const { twin, cap } = await pair(
      { "graph.cjs": source },
      `${setup.replace("SHIM", "shim: false")}
       const first = h.native("./request.cjs"); const second = h.native("./request.cjs");
       h.emit({ isUndefined: first === undefined, kind: first?.kind ?? null, same: first === second, evaluations: globalThis.__evaluations, hooks: h.hooks });`,
      `${setup.replace("SHIM", "wrap: callback => h.mark(loader, callback)")}
       h.table(loader, { resolve: (_specifier, _referrer, _type, user) => ({ key: user + "?owner=one" }) });
       const loadKey = h.commonJSGraph(loader);
       const first = h.own(loader, h.key("entry.mjs"), h.native, "./request.cjs", loadKey);
       const second = h.own(loader, h.key("entry.mjs"), h.native, "./request.cjs", loadKey);
       h.emit({ isUndefined: first === undefined, kind: first?.kind ?? null, same: first === second, evaluations: globalThis.__evaluations, hooks: h.hooks, graph: h.graph, nativeCache: Object.hasOwn(h.cache, h.at("graph.cjs")) }, loader);`,
    );
    const native = { isUndefined: undefinedExports, kind: undefinedExports ? null : "graph", same: true, evaluations: 1, hooks: [...users("./request.cjs", "<dir>/entry.mjs"), ...users("./request.cjs", "<dir>/entry.mjs")] };
    finish(twin, cap, native, { ...native, graph: [{ key: `<dir>/graph.cjs?${QUERY}`, nativePlaceholder: false }], nativeCache: false });
  });

  test.each(["Require", "Esm"])("after-hook fallback preserves %s conditions and the changed-bare-name second offer", async mode => {
    const setup = String.raw`h.install({ SHIM, filter: /request\.cjs$|^mode\.pkg$/, shimAnswer: () => ({ path: h.at("shim.cjs") }), answer: args => args.path === "./request.cjs" ? ({ path: "mode.pkg" }) : undefined });`;
    const files = {
      "node_modules/mode.pkg/package.json": JSON.stringify({ name: "mode.pkg", exports: { import: "./import.mjs", require: "./require.cjs" } }),
      "node_modules/mode.pkg/import.mjs": 'export default { branch: "import" };',
      "node_modules/mode.pkg/require.cjs": 'module.exports = { branch: "require" };',
      "source.mjs": 'export { default as value } from "./request.cjs";',
    };
    const get = mode === "Require" ? 'h.native("./request.cjs")' : '(await import(h.at("source.mjs"))).value';
    const capGet = mode === "Require" ? 'h.own(loader, h.key("entry.mjs"), h.native, "./request.cjs", h.esGraph(loader))' : '(await import(h.key("source.mjs"))).value';
    const { twin, cap } = await pair(files,
      `${setup.replace("SHIM", "shim: false")} const value = ${get}; h.emit({ branch: value.branch, hooks: h.hooks });`,
      `${setup.replace("SHIM", "wrap: callback => h.mark(loader, callback)")} h.table(loader); const value = ${capGet}; h.emit({ branch: value.branch, hooks: h.hooks, routes: h.routes, graph: h.graph }, loader);`,
    );
    const referrer = mode === "Require" ? "<dir>/entry.mjs" : "<dir>/source.mjs";
    const native = { branch: mode === "Require" ? "require" : "import", hooks: [...users("./request.cjs", referrer), ...users("mode.pkg", referrer)] };
    finish(twin, cap, native, { ...native, routes: [route("./request.cjs", referrer, "mode.pkg")], graph: [] });
  });

  test("graph cycles use the consumer cache before any native placeholder or graph edge", async () => {
    const files = {
      "a.cjs": 'globalThis.__a = (globalThis.__a ?? 0) + 1; exports.state = "a-start"; const b = require("./b.cjs"); exports.observed = b.state; exports.state = "a-done";',
      "b.cjs": 'globalThis.__b = (globalThis.__b ?? 0) + 1; exports.state = "b-start"; const a = require("./a.cjs"); exports.observed = a.state; exports.state = "b-done";',
      "parent.cjs": "exports.handle = require; exports.record = module;",
    };
    const setup = String.raw`const parent = h.native("./parent.cjs"); h.install({ SHIM, filter: /[ab]\.cjs$/, shimAnswer: () => ({ path: h.at("shim.cjs") }) });`;
    const { twin, cap } = await pair(files,
      `${setup.replace("SHIM", "shim: false")}
       const first = parent.handle("./a.cjs"); const again = parent.handle("./a.cjs"); const b = parent.handle("./b.cjs");
       h.emit({ first, b, same: first === again, evaluations: [globalThis.__a, globalThis.__b] });`,
      `${setup.replace("SHIM", "wrap: callback => h.mark(loader, callback)")}
       h.table(loader, { resolve: specifier => ({ key: h.key(specifier.slice(2)) }) });
       const loadKey = h.commonJSGraph(loader);
       const before = parent.record.children.slice();
       const get = specifier => h.own(loader, h.key("parent.cjs"), parent.handle, specifier, loadKey);
       const first = get("./a.cjs"); const again = get("./a.cjs"); const b = get("./b.cjs");
       h.emit({ first, b, same: first === again, evaluations: [globalThis.__a, globalThis.__b], graph: h.graph, noNativeEdge: parent.record.children.length === before.length && parent.record.children.every((child, index) => child === before[index]), plainCache: [Object.hasOwn(h.cache, h.at("a.cjs")), Object.hasOwn(h.cache, h.at("b.cjs"))] }, loader);`,
    );
    const native = { first: { state: "a-done", observed: "b-done" }, b: { state: "b-done", observed: "a-start" }, same: true, evaluations: [1, 1] };
    finish(twin, cap, native, {
      ...native,
      graph: ["a", "b", "a"].map(name => ({ key: `<dir>/${name}.cjs?${QUERY}`, nativePlaceholder: false })),
      noNativeEdge: false,
      plainCache: [false, false],
    });
  });

  test.each(["require first", "import first"])("bound-module synthetic record: %s", async order => {
    const files = { "consumer.mjs": 'import * as record from "node:module"; export { record };' };
    const statements = (owned: boolean) => {
      const get = owned ? 'h.own(loader, h.key("entry.mjs"), h.native, name, h.esGraph(loader))' : "h.native(name)";
      const imported = owned ? 'h.key("consumer.mjs")' : 'h.at("consumer.mjs")';
      const requires = `const values = ["module", "node:module"].map(name => ${get});`;
      const imports = `const { record } = await import(${imported});`;
      return order === "require first" ? requires + imports : imports + requires;
    };
    const { twin, cap } = await pair(files,
      `${statements(false)} h.emit({ sameRequire: values[0] === values[1], sameDefault: values[0] === record.default });`,
      `const bound = { kind: "bound" }; h.table(loader, { boundModule: { default: bound, marker: bound }, resolve: specifier => specifier === "module" || specifier === "node:module" ? { boundModule: true } : null });
       ${statements(true)}
       h.emit({ sameRequire: values[0] === values[1], sameDefault: values[0].default === bound, sameNamespace: values[0] === record && record.marker === bound, graph: h.graph }, loader);`,
    );
    finish(twin, cap, { sameRequire: true, sameDefault: true }, { sameRequire: true, sameDefault: true, sameNamespace: true, graph: [] });
  });
});

describe.concurrent("native entry points never infer an owner", () => {
  test.each(["Module.prototype.require replacement", "Module._resolveFilename replacement", "Module._load"])("%s", async reach => {
    const source = reach === "Module._load"
      ? 'export function run() { return globalThis.__Module._load("./dep.cjs", { filename: import.meta.path }, false); }'
      : 'export function run() { return require("./dep.cjs"); }';
    const replacement = reach === "Module.prototype.require replacement"
      ? 'const saved = h.Module.prototype.require; h.Module.prototype.require = function(...args) { replacements.push(args[0]); return saved.apply(this, args); };'
      : reach === "Module._resolveFilename replacement"
        ? 'const saved = h.Module._resolveFilename; h.Module._resolveFilename = function(...args) { replacements.push(args[0]); return saved.apply(this, args); };'
        : "";
    const setup = String.raw`const replacements = []; const handle = h.createRequire(h.at("source.mjs")); h.install({ WRAP, filter: /dep\.cjs$/, shimAnswer: () => ({ path: h.at("shim.cjs") }) }); REGISTER const entry = await import(TARGET); ${replacement} const value = entry.run(); h.emit({ kind: value?.kind ?? null, isUndefined: value === undefined, replacements, hooks: h.hooks, routes: h.routes, graph: h.graph }, LOADER);`;
    const { twin, cap } = await pair({ "source.mjs": source },
      setup.replace("WRAP", "wrap: callback => callback").replace("REGISTER", "").replace("TARGET", 'h.at("source.mjs")').replace("LOADER", "undefined"),
      setup.replace("WRAP", "wrap: callback => h.mark(loader, callback)").replace("REGISTER", 'h.table(loader, { require: () => (...args) => h.own(loader, h.key("source.mjs"), handle, args[0], h.esGraph(loader), ...args.slice(1)), resolve: () => { throw new Error("native replacement acquired an owner"); } });').replace("TARGET", 'h.key("source.mjs")').replace("LOADER", "loader"),
    );
    const native = { kind: reach === "Module._load" ? null : "shim", isUndefined: reach === "Module._load", replacements: reach === "Module._load" ? [] : ["./dep.cjs"], hooks: reach === "Module._load" ? [] : shims("./dep.cjs", "<dir>/source.mjs"), routes: [], graph: [] };
    finish(twin, cap, native, native);
  });

  test.each(["require.resolve", "import.meta.resolve", "Bun.resolveSync"])("resolve-only %s", async api => {
    const expression = api === "require.resolve" ? 'require.resolve("native.pkg")' : api === "import.meta.resolve" ? 'import.meta.resolve("native.pkg")' : 'Bun.resolveSync("native.pkg", import.meta.dir)';
    const setup = String.raw`h.install({ WRAP, filter: /^native\.pkg$/, shimAnswer: () => ({ path: h.at("shim.cjs") }) }); REGISTER const entry = await import(TARGET); h.emit({ resolved: entry.run(), hooks: h.hooks, routes: h.routes, graph: h.graph }, LOADER);`;
    const { twin, cap } = await pair({ "source.mjs": `export function run() { return ${expression}; }` },
      setup.replace("WRAP", "wrap: callback => callback").replace("REGISTER", "").replace("TARGET", 'h.at("source.mjs")').replace("LOADER", "undefined"),
      setup.replace("WRAP", "wrap: callback => h.mark(loader, callback)").replace("REGISTER", 'h.table(loader, { resolve: () => { throw new Error("resolve-only request acquired an owner"); } });').replace("TARGET", 'h.key("source.mjs")').replace("LOADER", "loader"),
    );
    expect(twin.result.hooks).toHaveLength(2);
    const importer = api === "Bun.resolveSync" ? twin.result.hooks[0].importer : "<dir>/source.mjs";
    const native = { resolved: `${api === "import.meta.resolve" ? "file://" : ""}<dir>/shim.cjs`, hooks: shims("native.pkg", importer), routes: [], graph: [] };
    finish(twin, cap, native, native);
  });

  test.each(["eval", "new Function"])("generated import from %s", async kind => {
    const source = kind === "eval" ? 'export function run() { return eval("import(" + JSON.stringify(globalThis.__target) + ")"); }' : 'export function run() { return new Function("return import(" + JSON.stringify(globalThis.__target) + ")")(); }';
    const setup = String.raw`globalThis.__target = h.at("dep.mjs"); h.install({ WRAP, filter: /dep\.mjs$/ }); REGISTER const entry = await import(TARGET); const value = (await entry.run()).default; h.emit({ kind: value.kind, hooks: h.hooks, routes: h.routes, graph: h.graph }, LOADER);`;
    const { twin, cap } = await pair({ "source.mjs": source, "dep.mjs": 'export default { kind: "native" };' },
      setup.replace("WRAP", "wrap: callback => callback").replace("REGISTER", "").replace("TARGET", 'h.at("source.mjs")').replace("LOADER", "undefined"),
      setup.replace("WRAP", "wrap: callback => h.mark(loader, callback)").replace("REGISTER", 'h.table(loader, { resolve: () => { throw new Error("generated import acquired an owner"); } });').replace("TARGET", 'h.key("source.mjs")').replace("LOADER", "loader"),
    );
    expect(twin.result.hooks).toHaveLength(2);
    const native = { kind: "shim", hooks: shims("<dir>/dep.mjs", twin.result.hooks[0].importer), routes: [], graph: [] };
    finish(twin, cap, native, native);
  });
});

describe.concurrent("request-local origin and table lifetime", () => {
  test("nested native require and another owned request retain independent owners and bases", async () => {
    const files = {
      "one/outer.mjs": 'export default { owner: "one" };',
      "two/inner.mjs": 'export default { owner: "two" };',
      "two/native.cjs": 'module.exports = { kind: "native-two" };',
      "three/inner.mjs": 'export default { owner: "two" };',
      "one/entry.mjs": "export {};",
      "three/entry.mjs": "export {};",
    };
    const setup = String.raw`
      const one = h.createRequire(h.at("one/entry.mjs"));
      const two = h.createRequire(h.at("two/entry.mjs"));
      const three = h.createRequire(h.at("three/entry.mjs"));
      let nestedNative, nestedOwned;
      h.install({ SHIM, filter: /outer\.mjs$|inner\.mjs$|native\.cjs$/, shimAnswer: args => ({ path: h.at(args.path === "./native.cjs" ? "two/native.cjs" : "shim.mjs") }), answer(args) {
        if (args.path === "./outer.mjs") {
          nestedNative = two("./native.cjs").kind;
          nestedOwned = INNER.default.owner;
        }
      } });
      REGISTER
      const value = OUTER;
      h.emit({ owner: value.default.owner, nestedNative, nestedOwned, hooks: h.hooks, routes: h.routes, graph: h.graph, events: h.events }, LOADER);
    `;
    const { twin, cap } = await pair(files,
      setup.replace("SHIM", "shim: false").replace("INNER", 'three("./inner.mjs")').replace("REGISTER", "").replace("OUTER", 'one("./outer.mjs")').replace("LOADER", "undefined"),
      setup.replace("SHIM", "wrap: callback => h.mark(loader, callback)").replace("INNER", 'h.own(loader, h.key("two/entry.mjs", "owner=two"), three, "./inner.mjs", loadKey)').replace("REGISTER", `const loadKey = h.esGraph(loader); h.table(loader, { resolve: () => ({ key: h.key("one/outer.mjs") }) }); h.table(loader, { name: "two", queries: ["owner=two"], resolve: () => ({ key: h.key("two/inner.mjs", "owner=two") }) });`).replace("OUTER", 'h.own(loader, h.key("one/entry.mjs"), one, "./outer.mjs", loadKey)').replace("LOADER", "loader"),
    );
    const nativeHooks = [...users("./outer.mjs", "<dir>/one/entry.mjs"), ...users("./native.cjs", "<dir>/two/entry.mjs"), ...users("./inner.mjs", "<dir>/three/entry.mjs")];
    const capHooks = [...users("./outer.mjs", "<dir>/one/entry.mjs"), ...shims("./native.cjs", "<dir>/two/entry.mjs"), ...users("./inner.mjs", "<dir>/three/entry.mjs")];
    finish(twin, cap, {
      owner: "one", nestedNative: "native-two", nestedOwned: "two", hooks: nativeHooks, routes: [], graph: [],
      events: nativeHooks.map(entry => entry.hook + " " + entry.path),
    }, {
      owner: "one", nestedNative: "native-two", nestedOwned: "two", hooks: capHooks,
      routes: [route("./inner.mjs", "<dir>/three/entry.mjs", null, "two"), route("./outer.mjs", "<dir>/one/entry.mjs")],
      graph: [{ key: "<dir>/two/inner.mjs?owner=two", nativePlaceholder: false }, { key: "<dir>/one/outer.mjs?owner=one", nativePlaceholder: false }],
      events: [...capHooks.map(entry => entry.hook + " " + entry.path), "table:two ./inner.mjs", "graph <dir>/two/inner.mjs?owner=two", "table:one ./outer.mjs", "graph <dir>/one/outer.mjs?owner=one"],
    });
  });

  test("a user hook's nested owned require and a keyed import each resolve conditional exports in their own mode", async () => {
    const files = {
      "node_modules/cond.pkg/package.json": JSON.stringify({
        name: "cond.pkg",
        exports: { import: "./import.mjs", require: "./require.cjs", default: "./default.cjs" },
      }),
      "node_modules/cond.pkg/import.mjs": 'export default { branch: "import" };',
      "node_modules/cond.pkg/require.cjs": 'module.exports = { branch: "require" };',
      "node_modules/cond.pkg/default.cjs": 'module.exports = { branch: "default" };',
      "keyed.mjs": 'import value from "cond.pkg"; export { value };',
    };
    // Bun runs a request's hooks before its table, so the hook's two owned requests, and the keyed import that the
    // second one reaches, each ask the table before the outer request does.
    const setup = String.raw`
      const branch = value => (value.default ?? value).branch;
      let started = false, nested = null, keyed = null;
      h.install({ SHIM, filter: /^cond\.pkg$/, answer() {
        if (started) return;
        started = true;
        nested = branch(get("cond.pkg"));
        keyed = get("./keyed.mjs").value.branch;
      } });
    `;
    const { twin, cap } = await pair(files,
      `const get = specifier => h.native(specifier);
       ${setup.replace("SHIM", "shim: false")}
       const outer = branch(get("cond.pkg"));
       h.emit({ outer, nested, keyed, hooks: h.hooks });`,
      `const conditions = JSON.parse(await Bun.file(h.at("node_modules/cond.pkg/package.json")).text()).exports;
       const modes = [];
       const loadKey = h.esGraph(loader);
       const get = specifier => h.own(loader, h.key("entry.mjs"), h.native, specifier, loadKey);
       ${setup.replace("SHIM", "wrap: callback => h.mark(loader, callback)")}
       h.table(loader, { resolve(specifier, referrer, _type, _user, mode) {
         const condition = conditions[mode] ?? conditions.default;
         const key = specifier === "./keyed.mjs" ? h.key("keyed.mjs") : h.at("node_modules/cond.pkg/" + condition);
         modes.push({ specifier, referrer, mode: mode ?? null, key });
         return { key };
       } });
       const outer = branch(get("cond.pkg"));
       h.emit({ outer, nested, keyed, hooks: h.hooks, modes, graph: h.graph }, loader);`,
    );
    const pkg = "<dir>/node_modules/cond.pkg";
    const native = {
      outer: "require",
      nested: "require",
      keyed: "import",
      hooks: [
        ...users("cond.pkg", "<dir>/entry.mjs"),
        ...users("cond.pkg", "<dir>/entry.mjs"),
        ...users("cond.pkg", "<dir>/keyed.mjs"),
      ],
    };
    const modes = [
      { specifier: "cond.pkg", referrer: "<dir>/entry.mjs", mode: "require", key: `${pkg}/require.cjs` },
      { specifier: "./keyed.mjs", referrer: "<dir>/entry.mjs", mode: "require", key: `<dir>/keyed.mjs?${QUERY}` },
      { specifier: "cond.pkg", referrer: "<dir>/keyed.mjs", mode: "import", key: `${pkg}/import.mjs` },
      { specifier: "cond.pkg", referrer: "<dir>/entry.mjs", mode: "require", key: `${pkg}/require.cjs` },
    ];
    const request = ({ specifier, referrer, mode }: RecordValue) => ({ specifier, referrer, mode });
    expect(cap.result.modes?.map(request)).toEqual(modes.map(request));
    finish(twin, cap, native, {
      ...native,
      modes,
      graph: [{ key: `<dir>/keyed.mjs?${QUERY}`, nativePlaceholder: false }],
    });
  });

  test("a requireWithOwner request asks table.resolve in mode require with a null site", async () => {
    const { twin, cap } = await pair({},
      `const value = h.native("./dep.cjs");
       h.emit({ kind: value.kind, hooks: h.hooks });`,
      `const asked = [];
       h.table(loader, { resolve(_specifier, _referrer, _type, _user, mode, ...site) {
         asked.push({ mode, site: site.length ? site[0] : "absent" });
         return null;
       } });
       const value = h.own(loader, h.key("entry.mjs"), h.native, "./dep.cjs", h.esGraph(loader));
       h.emit({ kind: value.kind, hooks: h.hooks, routes: h.routes, asked, graph: h.graph }, loader);`,
    );
    finish(twin, cap, { kind: "native", hooks: [] }, {
      kind: "native",
      hooks: [],
      routes: [route("./dep.cjs", "<dir>/entry.mjs")],
      asked: [{ mode: "require", site: null }],
      graph: [],
    });
  });

  // resolve answers the key of the file at the hook's answer, which loadKey would compile. A name that ends in the
  // owner's query is that key itself.
  for (const [answer, name] of [
    ["the absolute path of a build.module() module, beside a file at that path", `h.at("v.cjs")`],
    [
      "the absolute path of a build.module() module whose name ends in its owner's query, beside a file at its plain path",
      `h.key("v.cjs")`,
    ],
  ] as const) {
    test(`an owned require whose user hook answers ${answer}, gets the module, and resolve is not asked`, async () => {
      const setup = String.raw`Bun.plugin({ name: "virtual", setup(build) {
        build.module(${name}, () => ({ exports: { kind: "virtual" }, loader: "object" }));
        build.onResolve({ filter: /request\.cjs$/ }, args => { h.note("virtual", args); return { path: ${name} }; });
      } });`;
      const { twin, cap } = await pair(
        { "v.cjs": 'module.exports = { kind: "disk" };', "request.cjs": 'module.exports = { kind: "native" };' },
        `${setup}
         const value = h.native("./request.cjs");
         h.emit({ kind: value.kind, hooks: h.hooks });`,
        `${setup}
         h.table(loader, { resolve: () => ({ key: h.key("v.cjs") }) });
         const value = h.own(loader, h.key("entry.mjs"), h.native, "./request.cjs", h.commonJSGraph(loader));
         h.emit({ kind: value.kind, hooks: h.hooks, routes: h.routes, graph: h.graph }, loader);`,
      );
      const hooks = [hook("virtual", "./request.cjs", "<dir>/entry.mjs")];
      finish(twin, cap, { kind: "virtual", hooks }, { kind: "virtual", hooks, routes: [], graph: [] });
    });
  }

  // An owned require reaches the owner's key of v.mjs first, a pre-registered build.module() name that a user hook
  // answers, and then the host imports that key. Neither keyOf nor load is asked; both requests get the virtual module.
  for (const [owned, keyOf] of [
    ["which the owner's load gives no file of its graph", "() => null"],
    ["which the owner's load gives a file of its graph", 'path => (path === h.at("v.mjs") ? h.key("v.mjs") : null)'],
  ] as const) {
    test(`an owned require that reaches the owner's key of a build.module() name first, ${owned}, and then an import of that key get the virtual module, one object, without asking keyOf`, async () => {
      const setup = String.raw`Bun.plugin({ name: "virtual", setup(build) {
        build.module(h.key("v.mjs"), () => ({ exports: { default: { from: "virtual" } }, loader: "object" }));
        build.onResolve({ filter: /request\.cjs$/ }, args => { h.note("virtual", args); return { path: h.key("v.mjs") }; });
      } });`;
      const report = `h.emit({ required: required.from, imported: imported.from, url: required.url ?? null, same: required === imported, hooks: h.hooks`;
      const { twin, cap } = await pair(
        { "v.mjs": 'export default { from: "file", url: import.meta.url };' },
        `${setup}
         const required = h.native("./request.cjs").default;
         const imported = (await import(h.key("v.mjs"))).default;
         ${report} });`,
        `${setup}
         const loads = [];
         const keyOfs = [];
         const chooseKey = ${keyOf};
         h.table(loader, { load: (key, user) => (loads.push(key), user), keyOf: path => (keyOfs.push(path), chooseKey(path)) });
         const required = h.own(loader, h.key("entry.mjs"), h.native, "./request.cjs", h.esGraph(loader)).default;
         const imported = (await import(h.key("v.mjs"))).default;
         ${report}, routes: h.routes, graph: h.graph, loads, keyOfs }, loader);`,
      );
      const hooks = [hook("virtual", "./request.cjs", "<dir>/entry.mjs")];
      const native = { required: "virtual", imported: "virtual", url: null, same: true, hooks };
      finish(twin, cap, native, { ...native, routes: [], graph: [], loads: [], keyOfs: [] });
    });
  }

  test.each(["throw", "rejected promise", "pending promise"])("a %s leaves the next request native", async kind => {
    const answer = kind === "throw" ? 'throw new Error("user refusal");' : kind === "rejected promise" ? 'const rejected = Promise.reject(new Error("user refusal")); rejected.catch(() => {}); return rejected;' : "return new Promise(() => {});";
    const setup = String.raw`
      h.install({ WRAP, filter: /after\.cjs$/, shimAnswer: () => ({ path: h.at("shim.cjs") }) });
      Bun.plugin({ name: "refusal", setup(build) { build.onResolve({ filter: /fail\.cjs$/ }, args => { h.note("refusal", args); ${answer} }); } });
      REGISTER
      const failure = h.attempt(() => REQUEST);
      const after = h.native("./after.cjs");
      h.emit({ failure, after: after.kind, hooks: h.hooks, graph: h.graph }, LOADER);
    `;
    const { twin, cap } = await pair({ "fail.cjs": 'module.exports = { kind: "native" };' },
      setup.replace("WRAP", "wrap: callback => callback").replace("REGISTER", "").replace("REQUEST", 'h.native("./fail.cjs")').replace("LOADER", "undefined"),
      setup.replace("WRAP", "wrap: callback => h.mark(loader, callback)").replace("REGISTER", "h.table(loader);").replace("REQUEST", 'h.own(loader, h.key("entry.mjs"), h.native, "./fail.cjs", h.esGraph(loader))').replace("LOADER", "loader"),
    );
    if (kind === "pending promise") expect(twin.result.failure).toEqual({ error: { name: "TypeError", code: null, message: "onResolve() doesn't support pending promises yet" } });
    if (kind === "throw") expect(twin.result.failure).toEqual({ error: { name: "Error", code: null, message: "user refusal" } });
    if (kind === "rejected promise") expect(twin.result.failure).toEqual({ value: { kind: "native" } });
    const native = { failure: twin.result.failure, after: "shim", hooks: [hook("refusal", "./fail.cjs", "<dir>/entry.mjs"), ...shims("./after.cjs", "<dir>/entry.mjs")], graph: [] };
    finish(twin, cap, native, native);
  });

  test.each(["drop", "replace query"])("an in-flight request survives table %s", async change => {
    const setup = String.raw`let changed = false;
      h.install({ SHIM, filter: /request\.cjs$/, shimAnswer: () => ({ path: h.at("shim.cjs") }), answer() {
        if (!changed) { changed = true; CHANGE }
      } });
      REGISTER
      const first = REQUEST;
      const second = REQUEST;
      h.emit({ first: first.kind, second: second.kind, hooks: h.hooks, routes: h.routes, graph: h.graph }, LOADER);`;
    const files = { "old.cjs": 'module.exports = { kind: "old" };', "new.cjs": 'module.exports = { kind: "new" };', "request.cjs": 'module.exports = { kind: "native" };' };
    const { twin, cap } = await pair(files,
      setup.replace("SHIM", "shim: false").replace("CHANGE", "").replace("REGISTER", "").replaceAll("REQUEST", 'h.native("./request.cjs")').replace("LOADER", "undefined"),
      setup.replace("SHIM", "wrap: callback => h.mark(loader, callback)").replace("CHANGE", `old.drop(); ${change === "replace query" ? 'h.table(loader, { name: "new", resolve: () => ({ key: h.key("new.cjs") }) });' : ""}`).replace("REGISTER", 'const old = h.table(loader, { name: "old", resolve: () => ({ key: h.key("old.cjs") }) }); const loadKey = h.commonJSGraph(loader);').replaceAll("REQUEST", 'h.own(loader, h.key("entry.mjs"), h.native, "./request.cjs", loadKey)').replace("LOADER", "loader"),
    );
    finish(twin, cap, { first: "native", second: "native", hooks: [...users("./request.cjs", "<dir>/entry.mjs"), ...users("./request.cjs", "<dir>/entry.mjs")], routes: [], graph: [] }, {
      first: "old", second: change === "drop" ? "shim" : "new",
      hooks: [...users("./request.cjs", "<dir>/entry.mjs"), ...(change === "drop" ? shims("./request.cjs", "<dir>/entry.mjs") : users("./request.cjs", "<dir>/entry.mjs"))],
      routes: [route("./request.cjs", "<dir>/entry.mjs", null, "old"), ...(change === "drop" ? [] : [route("./request.cjs", "<dir>/entry.mjs", null, "new")])],
      graph: [{ key: "<dir>/old.cjs?owner=one", nativePlaceholder: false }, ...(change === "drop" ? [] : [{ key: "<dir>/new.cjs?owner=one", nativePlaceholder: false }])],
    });
  });

  // The host's own require, which Bun resolves with no table, meets a user hook that answers the owner's key of v.cjs,
  // a build.module() name that the owner's load gives no file of its graph. An owned require with that key as its owner
  // is then the module's own require.
  test("an owned require whose owner key a user hook answered as a build.module() module is the plain native require, and resolve is not asked", async () => {
    const setup = String.raw`Bun.plugin({ name: "virtual", setup(build) {
      build.module(h.key("v.cjs"), () => ({ exports: { kind: "virtual" }, loader: "object" }));
      build.onResolve({ filter: /virtual\.cjs$/ }, args => { h.note("virtual", args); return { path: h.key("v.cjs") }; });
    } });`;
    const { twin, cap } = await pair(
      { "v.cjs": 'module.exports = { kind: "disk" };' },
      `${setup}
       const value = h.native("./virtual.cjs");
       const dep = h.native("./dep.cjs");
       h.emit({ kind: value.kind, dep: dep.kind, hooks: h.hooks });`,
      `${setup}
       h.table(loader, { resolve: () => ({ key: h.key("v.cjs") }) });
       const value = h.native("./virtual.cjs");
       const dep = h.own(loader, h.key("v.cjs"), h.native, "./dep.cjs", h.commonJSGraph(loader));
       h.emit({ kind: value.kind, dep: dep.kind, hooks: h.hooks, routes: h.routes, graph: h.graph }, loader);`,
    );
    const hooks = [hook("virtual", "./virtual.cjs", "<dir>/entry.mjs")];
    finish(
      twin,
      cap,
      { kind: "virtual", dep: "native", hooks },
      { kind: "virtual", dep: "native", hooks, routes: [], graph: [] },
    );
  });
});

describe.concurrent("native-only callback wrappers", () => {
  test("direct calls preserve receiver, arguments, return and thrown object", async () => {
    const body = `
      const receiver = {};
      const first = {}, second = {}, returned = {}, thrown = {};
      const seen = [];
      function callback(...args) { seen.push({ receiver: this === receiver, args: args[0] === first && args[1] === second && args.length === 2 }); return returned; }
      const wrapped = WRAP(callback);
      const another = WRAP(callback);
      const value = wrapped.call(receiver, first, second);
      const throwing = WRAP(function() { throw thrown; });
      let sameThrow = false;
      try { throwing(); } catch (error) { sameThrow = error === thrown; }
      h.emit({ distinct: wrapped !== callback && another !== callback && wrapped !== another, seen, sameReturn: value === returned, sameThrow }, LOADER);
    `;
    const { twin, cap } = await pair({}, body.replaceAll("WRAP", "(callback => function(...args) { return callback.apply(this, args); })").replace("LOADER", "undefined"), body.replaceAll("WRAP", "(callback => h.mark(loader, callback))").replace("LOADER", "loader"));
    const native = { distinct: true, seen: [{ receiver: true, args: true }], sameReturn: true, sameThrow: true };
    finish(twin, cap, native, native);
  });

  test("one wrapper is reused across filters, namespaces and clearAll without marking its original", async () => {
    const setup = String.raw`
      const callback = args => { h.note("callback", args); };
      const wrapped = WRAP;
      function install() { Bun.plugin({ name: "reused-wrapper", setup(build) {
        build.onResolve({ filter: /^\.\/one\.mjs$/ }, wrapped);
        build.onResolve({ filter: /^\.\/one\.mjs$/ }, callback);
        build.onResolve({ filter: /^\.\/two\.mjs$/ }, wrapped);
        build.onResolve({ namespace: "virtual", filter: /^record$/ }, wrapped);
        build.onResolve({ namespace: "virtual", filter: /^record$/ }, callback);
        build.onLoad({ namespace: "virtual", filter: /^record$/ }, () => ({ contents: 'export default globalThis.__virtual;', loader: "js" }));
      } }); }
      REGISTER
      const rounds = [];
      for (let round = 0; round < 2; round++) {
        install(); const start = h.hooks.length;
        const values = [];
        for (const specifier of ["./one.mjs", "./two.mjs", "virtual:record"]) values.push((REQUEST).default.kind);
        rounds.push({ values, hooks: h.hooks.slice(start) });
        Bun.plugin.clearAll();
      }
      h.emit({ rounds }, LOADER);
    `;
    const { twin, cap } = await pair({ "one.mjs": 'export default { kind: "disk" };', "two.mjs": 'export default { kind: "disk" };' },
      setup.replace("WRAP", "callback").replace("REGISTER", "").replace("REQUEST", "h.native(specifier)").replace("LOADER", "undefined"),
      setup.replace("WRAP", "h.mark(loader, callback)").replace("REGISTER", 'h.table(loader, { resolve: specifier => ({ key: specifier === "virtual:record" ? specifier : h.at("canonical.mjs") }) }); const loadKey = h.esGraph(loader);').replace("REQUEST", 'h.own(loader, h.key("entry.mjs"), h.native, specifier, loadKey)').replace("LOADER", "loader"),
    );
    const nativeHooks = [hook("callback", "./one.mjs", "<dir>/entry.mjs"), hook("callback", "./one.mjs", "<dir>/entry.mjs"), hook("callback", "./two.mjs", "<dir>/entry.mjs"), hook("callback", "record", "<dir>/entry.mjs"), hook("callback", "record", "<dir>/entry.mjs")];
    const ownedHooks = [hook("callback", "./one.mjs", "<dir>/entry.mjs"), hook("callback", "record", "<dir>/entry.mjs")];
    finish(twin, cap, { rounds: [0, 1].map(() => ({ values: ["disk", "disk", "virtual"], hooks: nativeHooks })) }, { rounds: [0, 1].map(() => ({ values: ["canonical", "canonical", "virtual"], hooks: ownedHooks })) });
  });

  test("non-callable wrapper inputs are refused without coercion", async () => {
    const body = `
      const coercions = [];
      const object = { [Symbol.toPrimitive]() { coercions.push("coerce"); return "callback"; } };
      const errors = [undefined, null, 1, object].map(value => {
        try { h.mark(loader, value); return null; } catch (error) { return error.name; }
      });
      h.emit({ errors, coercions }, loader);
    `;
    const { twin, cap } = await pair({}, 'const value = h.native("./dep.cjs"); h.emit({ kind: value.kind });', body);
    finish(twin, cap, { kind: "native" }, { errors: ["TypeError", "TypeError", "TypeError", "TypeError"], coercions: [] });
  });
});

describe.concurrent("owned require input boundaries", () => {
  test.each(["proxy", "arbitrary function", "bound replacement", "resolve function", "prebound argument", "missing handle", "dropped-owner proxy", "absent-owner proxy"])("invalid native handle: %s", async kind => {
    const setup = String.raw`
      const reads = [], traps = [];
      let calls = 0;
      const parent = h.native("./handle.cjs");
      Object.defineProperty(parent.record, "filename", { get() { reads.push("filename"); return h.at("entry.mjs"); } });
      const handle = parent.handle;
      const arbitrary = function() { calls++; return { kind: "arbitrary" }; };
      const proxy = new Proxy(handle, {
        get(_target, property) { traps.push("get " + String(property)); return undefined; },
        apply() { traps.push("apply"); return { kind: "proxy" }; },
        getPrototypeOf() { traps.push("getPrototypeOf"); return null; },
        ownKeys() { traps.push("ownKeys"); return []; },
        getOwnPropertyDescriptor() { traps.push("getOwnPropertyDescriptor"); return undefined; },
      });
      const invalid = ${kind.includes("proxy") ? "proxy" : kind === "arbitrary function" ? "arbitrary" : kind === "bound replacement" ? "arbitrary.bind({})" : kind === "resolve function" ? "handle.resolve" : kind === "missing handle" ? "undefined" : 'handle.bind(null, "./dep.cjs")'};
      const options = { get paths() { reads.push("paths"); return undefined; }, get type() { reads.push("type"); return undefined; } };
      const registration = h.table(loader);
      ${kind === "dropped-owner proxy" ? "registration.drop();" : ""}
      const result = h.attempt(() => h.own(loader, ${kind === "absent-owner proxy" ? 'h.key("entry.mjs", "owner=absent")' : 'h.key("entry.mjs")'}, invalid, "./dep.cjs", h.esGraph(loader), options));
      const recovery = h.native("./dep.cjs");
      h.emit({ errorName: result.error?.name ?? null, reads, traps, calls, routes: h.routes, graph: h.graph, recovery: recovery.kind }, loader);
    `;
    const { twin, cap } = await pair({ "handle.cjs": "exports.handle = require; exports.record = module;" }, 'h.emit({ recovery: h.native("./dep.cjs").kind });', setup);
    finish(twin, cap, { recovery: "native" }, { errorName: "TypeError", reads: [], traps: [], calls: 0, routes: [], graph: [], recovery: "native" });
  });

  test.each(["absent", "unregistered query", "dropped"])("%s owner uses the authenticated native operation", async state => {
    const setup = String.raw`
      h.install({ WRAP, filter: /dep\.cjs$/, shimAnswer: () => ({ path: h.at("shim.cjs") }) });
      REGISTER
      const reads = [];
      const options = { get paths() { reads.push("paths"); return undefined; }, get type() { reads.push("type"); return undefined; } };
      const value = REQUEST;
      h.emit({ kind: value.kind, reads, hooks: h.hooks, routes: h.routes, graph: h.graph }, LOADER);
    `;
    const owner = state === "absent" ? 'h.at("entry.mjs")' : state === "unregistered query" ? 'h.key("entry.mjs", "owner=absent")' : 'h.key("entry.mjs")';
    const { twin, cap } = await pair({},
      setup.replace("WRAP", "wrap: callback => callback").replace("REGISTER", "").replace("REQUEST", 'h.native("./dep.cjs", options)').replace("LOADER", "undefined"),
      setup.replace("WRAP", "wrap: callback => h.mark(loader, callback)").replace("REGISTER", `const registration = h.table(loader); ${state === "dropped" ? "registration.drop();" : ""}`).replace("REQUEST", `h.own(loader, ${owner}, h.native, "./dep.cjs", h.esGraph(loader), options)`).replace("LOADER", "loader"),
    );
    const native = { kind: "shim", reads: twin.result.reads, hooks: shims("./dep.cjs", "<dir>/entry.mjs"), routes: [], graph: [] };
    expect(twin.result.reads[0]).toBe("paths");
    finish(twin, cap, native, native);
  });

  test.each(["missing", "null", "number", "coercible object"])("a %s owner is refused without coercion or native reads", async kind => {
    const owner = kind === "missing" ? "undefined" : kind === "null" ? "null" : kind === "number" ? "1" : '({ [Symbol.toPrimitive]() { reads.push("owner coercion"); return h.key("entry.mjs"); } })';
    const { twin, cap } = await pair({ "handle.cjs": "exports.handle = require; exports.record = module;" },
      'h.emit({ recovery: h.native("./dep.cjs").kind });',
      `const reads = []; const parent = h.native("./handle.cjs");
       Object.defineProperty(parent.record, "filename", { get() { reads.push("filename"); return h.at("entry.mjs"); } });
       h.table(loader);
       const options = { get paths() { reads.push("paths"); }, get type() { reads.push("type"); } };
       const result = h.attempt(() => h.own(loader, ${owner}, parent.handle, "./dep.cjs", h.esGraph(loader), options));
       h.emit({ errorName: result.error?.name ?? null, reads, graph: h.graph, recovery: h.native("./dep.cjs").kind }, loader);`,
    );
    finish(twin, cap, { recovery: "native" }, { errorName: "TypeError", reads: [], graph: [], recovery: "native" });
  });

  test.each(["active owner", "absent owner"])("a non-callable loadKey is refused with an %s", async state => {
    const { twin, cap } = await pair({}, 'h.emit({ recovery: h.native("./dep.cjs").kind });',
      `h.table(loader); const result = h.attempt(() => h.own(loader, h.key("entry.mjs", ${JSON.stringify(state === "active owner" ? QUERY : "owner=absent")}), h.native, "./dep.cjs", null));
       h.emit({ errorName: result.error?.name ?? null, graph: h.graph, recovery: h.native("./dep.cjs").kind }, loader);`,
    );
    finish(twin, cap, { recovery: "native" }, { errorName: "TypeError", graph: [], recovery: "native" });
  });

  test("a genuine handle reads its effective filename once without reading function properties", async () => {
    const setup = String.raw`
      const parent = h.native("./handle.cjs");
      const propertyReads = [];
      let filenameReads = 0;
      Object.defineProperty(parent.record, "filename", { get() { h.events.push("filename"); return h.at(++filenameReads === 1 ? "one/entry.mjs" : "two/entry.mjs"); } });
      for (const name of ["name", "resolve", "main"])
        Object.defineProperty(parent.handle, name, { configurable: true, get() { propertyReads.push(name); return undefined; } });
      h.install({ SHIM, filter: /dep\.cjs$/, shimAnswer: () => undefined });
      REGISTER
      const options = { get paths() { h.events.push("paths"); return undefined; }, get type() { h.events.push("type"); return undefined; } };
      const value = REQUEST;
      h.emit({ base: value.base, filenameReads, propertyReads, events: h.events.filter(event => !event.startsWith("table:")), routes: h.routes }, LOADER);
    `;
    const { twin, cap } = await pair({ "handle.cjs": "exports.handle = require; exports.record = module;", "one/dep.cjs": 'module.exports = { base: "one" };', "two/dep.cjs": 'module.exports = { base: "two" };' },
      setup.replace("SHIM", "shim: false").replace("REGISTER", "").replace("REQUEST", 'parent.handle("./dep.cjs", options)').replace("LOADER", "undefined"),
      setup.replace("SHIM", "wrap: callback => h.mark(loader, callback)").replace("REGISTER", "h.table(loader);").replace("REQUEST", 'h.own(loader, h.key("entry.mjs"), parent.handle, "./dep.cjs", h.esGraph(loader), options)').replace("LOADER", "loader"),
    );
    expect(twin.result.events.slice(0, 4)).toEqual(["filename", "paths", "user:first ./dep.cjs", "user:answer ./dep.cjs"]);
    const native = { base: "one", filenameReads: 1, propertyReads: [], events: twin.result.events, routes: [] };
    finish(twin, cap, native, { ...native, routes: [route("./dep.cjs", "<dir>/one/entry.mjs")] });
  });
});

describe.concurrent("native options cache and fetch ordering", () => {
  test.each(["cold", "cached", "invalid paths", "throwing type", "omitted", "builtin", "null", "boolean", "number", "string", "paths redirect"])("%s", async kind => {
    const options = kind === "null" ? "null" : kind === "boolean" ? "true" : kind === "number" ? "7" : kind === "string" ? '"options"' : "options";
    const setup = String.raw`
      const reads = [];
      const sentinel = new Error("type getter");
      const options = { get paths() { reads.push("paths"); return ${kind === "invalid paths" || kind === "builtin" ? "[0]" : kind === "paths redirect" ? '[h.at("search")]' : "undefined"}; }, get type() { reads.push("type"); ${kind === "throwing type" ? "throw sentinel;" : "return undefined;"} } };
      ${kind === "cached" ? 'h.native("./dep.cjs");' : ""}
      REGISTER
      let sameThrow = null;
      let result;
      try { result = { value: REQUEST }; } catch (error) { sameThrow = error === sentinel; result = { error: h.failure(error) }; }
      const value = result.value;
      h.emit({ outcome: result.error ? { error: result.error } : { kind: ${kind === "builtin" ? 'typeof value.join === "function" ? "builtin" : null' : "value.kind"} }, reads, routes: h.routes, graph: h.graph, sameThrow, cachedAfterError: result.error ? Object.hasOwn(h.cache, h.at("dep.cjs")) : null }, LOADER);
    `;
    const specifier = kind === "builtin" ? "node:path" : kind === "paths redirect" ? "option.pkg" : "./dep.cjs";
    const nativeRequest = `h.native(${JSON.stringify(specifier)}${kind === "omitted" ? "" : ", " + options})`;
    const ownedRequest = `h.own(loader, h.key("entry.mjs"), h.native, ${JSON.stringify(specifier)}, h.esGraph(loader)${kind === "omitted" ? "" : ", " + options})`;
    const { twin, cap } = await pair({
      "search/node_modules/option.pkg/package.json": JSON.stringify({ name: "option.pkg", main: "index.cjs" }),
      "search/node_modules/option.pkg/index.cjs": 'module.exports = { kind: "redirected" };',
    },
      setup.replace("REGISTER", "").replace("REQUEST", nativeRequest).replace("LOADER", "undefined"),
      setup.replace("REGISTER", "h.table(loader);").replace("REQUEST", ownedRequest).replace("LOADER", "loader"),
    );
    if (kind === "cached") expect(twin.result.reads).toEqual(["paths"]);
    if (kind === "invalid paths") {
      expect(twin.result.reads).toEqual(["paths"]);
      expect(twin.result.outcome.error).toMatchObject({ name: "TypeError", code: "ERR_INVALID_ARG_TYPE" });
    } else if (kind === "throwing type") {
      expect(twin.result.reads).toEqual(["paths", "type"]);
      expect(twin.result.outcome).toEqual({ error: { name: "Error", code: null, message: "type getter" } });
      expect(twin.result.sameThrow).toBe(true);
      expect(twin.result.cachedAfterError).toBe(false);
    } else {
      expect(twin.result.outcome).toEqual({ kind: kind === "builtin" ? "builtin" : kind === "paths redirect" ? "redirected" : "native" });
    }
    const native = { ...twin.result, routes: [], graph: [] };
    finish(twin, cap, native, { ...native, routes: kind === "invalid paths" ? [] : [route(specifier, "<dir>/entry.mjs")] });
  });
});

// Each specifier sits at one boundary of Bun's plugin eligibility. The native twin's trace decides whether Bun offers
// it to the hooks; a routed request offers exactly what the twin offered, without the marked registrations, then asks
// its table, then falls back to Bun's own resolution in its own mode.
describe.concurrent("native eligibility decides the hooks a routed request offers", () => {
  const boundaries: Record<string, string> = {
    "a dot followed by a digit": "./alias.1",
    "a trailing dot": "./alias.",
    "a directory-only dot": "./dir.d/alias",
    "the colon arm": "colon:alias",
    "an absolute dotted path": "<absolute>",
    "a byte above 127": "./alias.\u00e9",
  };
  const files: Record<string, string> = {
    "alias.1.js": 'export default { kind: "dot-digit" };\n',
    "alias..js": 'export default { kind: "trailing-dot" };\n',
    "dir.d/alias.js": 'export default { kind: "directory-dot" };\n',
    "alias.\u00e9.js": 'export default { kind: "non-ascii" };\n',
    "abs-alias.js": 'export default { kind: "absolute" };\n',
    "colon-alias.js": 'export default { kind: "colon" };\n',
    "source.mjs": "export const value = (await import(globalThis.__specifier)).default;\n",
  };
  const routes = ["keyed own-source import()", "owned require"];
  test.each(routes.flatMap(reach => Object.keys(boundaries).map(boundary => [reach, boundary])))("%s: %s", async (reach, boundary) => {
    const specifier = boundaries[boundary];
    const colon = specifier.startsWith("colon:");
    const setup = String.raw`
      globalThis.__specifier = ${specifier === "<absolute>" ? 'h.at("abs-alias.js")' : JSON.stringify(specifier)};
      const wrap = WRAP;
      Bun.plugin({ name: "eligibility", setup(build) {
        for (const namespace of ["file", "colon"]) {
          build.onResolve({ filter: /alias/, namespace }, wrap(args => { h.note("shim:first", args); }));
          build.onResolve({ filter: /alias/, namespace }, wrap(args => { h.note("shim:answer", args); }));
          build.onResolve({ filter: /alias/, namespace }, args => { h.note("user:first", args); });
          build.onResolve({ filter: /alias/, namespace }, args => { h.note("user:answer", args); return namespace === "colon" ? { path: h.at("colon-alias.js") } : undefined; });
        }
      } });
    `;
    const keyed = reach === "keyed own-source import()";
    const { twin, cap } = await pair(files,
      `${setup.replace("WRAP", "callback => callback")}
       const value = ${keyed ? '(await import(h.at("source.mjs"))).value' : "h.native(globalThis.__specifier)"};
       h.emit({ kind: (value?.default ?? value)?.kind ?? null, hooks: h.hooks });`,
      `${setup.replace("WRAP", "callback => h.mark(loader, callback)")}
       h.table(loader);
       const value = ${keyed ? '(await import(h.key("source.mjs"))).value' : 'h.own(loader, h.key("entry.mjs"), h.native, globalThis.__specifier, h.esGraph(loader))'};
       h.emit({ kind: (value?.default ?? value)?.kind ?? null, hooks: h.hooks, routes: h.routes, graph: h.graph }, loader);`,
    );
    const base = keyed ? "<dir>/source.mjs" : "<dir>/entry.mjs";
    const offered = twin.result.hooks;
    // The twin either offers the specifier to all four registrations, in order, or to none.
    expect(offered.map((entry: RecordValue) => entry.hook)).toEqual(offered.length ? ["shim:first", "shim:answer", "user:first", "user:answer"] : []);
    const written = specifier === "<absolute>" ? "<dir>/abs-alias.js" : specifier;
    finish(twin, cap, twin.result, {
      kind: twin.result.kind,
      hooks: offered.filter((entry: RecordValue) => !entry.hook.startsWith("shim:")),
      routes: [route(written, base, colon ? "<dir>/colon-alias.js" : null)],
      graph: [],
    });
  });
});

describe.concurrent("owned-load explicit selection, supplier, flags, namespace and addon boundary", () => {
  test("explicit selection, handler identity, synthetic default precedence, state refusal and noChild", async () => {
    using dir = tempDir("owned-load-controls", {
      "owner.cjs": "exports.require = require; exports.module = module;\n",
      "a.cjs": "module.exports = { v: 1 };\n",
      "b.cjs": "module.exports = { v: 2 };\n",
      "es.mjs": "export const v = 3;\n",
      "h.ext": "handled\n",
      "run.mjs": `
        import * as loader from "bun:loader";
        import Module, { createRequire } from "node:module";
        import { join } from "node:path";
        const at = name => join(import.meta.dir, name);
        const Q = "owner=one";
        const key = name => at(name) + "?" + Q;
        const native = createRequire(at("entry.mjs"));
        const o = native("./owner.cjs");
        loader.registerLoad({
          queries: [Q],
          boundModule: { default: {} },
          resolve: spec => spec.startsWith("./") ? { key: key(spec.slice(2)) } : null,
          load: () => null,
          require: k => createRequire(k.split("?")[0]),
          compiled() {},
          builtin: () => false,
          keyOf: () => null,
        });
        const out = {};
        Module._extensions[".ext"] = function (mod, filename) {
          out.handlerIdIsKey = mod.id === key("h.ext");
          out.handlerFilenameIsPath = mod.filename === at("h.ext") && filename === at("h.ext");
          out.handlerCacheSame = require.cache[key("h.ext")] === mod;
          mod.exports = { from: "ext" };
        };
        const ext1 = loader.requireWithOwner(key("owner.cjs"), o.require, "./h.ext", (k, load) =>
          load.requireUnderKey(k, (type, referrer) => loader.requireStep(at("h.ext"), type, referrer)),
        );
        const ext2 = loader.requireWithOwner(key("owner.cjs"), o.require, "./h.ext", (k, load) =>
          load.requireUnderKey(k, (type, referrer) => loader.requireStep(at("h.ext"), type, referrer)),
        );
        out.extSame = ext1 === ext2 && ext1.from === "ext";
        out.extChildrenCount = o.module.children.filter(c => c.id === key("h.ext")).length;
        out.extChildIsCache = o.module.children.find(c => c.id === key("h.ext")) === require.cache[key("h.ext")];

        const beforeNoChild = o.module.children.length;
        const nc = loader.requireWithOwner(key("owner.cjs"), o.require, "./a.cjs", (k, load) => {
          load.noChild();
          return { plain: true };
        });
        out.noChildVal = nc;
        out.noChildAdded = o.module.children.length - beforeNoChild;

        // Dynamic import exercises runtime keyed ES registration after registerLoad.
        await import(key("es.mjs"));
        const beforeEs = o.module.children.length;
        const esVal = loader.requireWithOwner(key("owner.cjs"), o.require, "./es.mjs", () => ({ syn: true }));
        out.esSynSame = esVal.syn === true && o.module.children.length === beforeEs + 1 && o.module.children.at(-1) === require.cache[key("es.mjs")];

        let leaked;
        let doubleErr = null;
        loader.requireWithOwner(key("owner.cjs"), o.require, "./b.cjs", (k, load) => {
          leaked = load;
          load.noChild();
          try { load.noChild(); } catch (e) { doubleErr = e.message; }
          return 1;
        });
        let closedErr = null;
        try { leaked.noChild(); } catch (e) { closedErr = e.message; }
        out.doubleErr = doubleErr;
        out.closedErr = closedErr;
        out.ownedLoadMethods = Object.getOwnPropertyNames(Object.getPrototypeOf(leaked)).sort();
        console.log(JSON.stringify(out));
      `,
    });
    const run = await child(String(dir), "run.mjs");
    expect(run.stderr).toBe("");
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout.trim())).toEqual({
      handlerIdIsKey: true,
      handlerFilenameIsPath: true,
      handlerCacheSame: true,
      extSame: true,
      extChildrenCount: 1,
      extChildIsCache: true,
      noChildVal: { plain: true },
      noChildAdded: 0,
      esSynSame: true,
      doubleErr: "owned load already selected",
      closedErr: "owned load is closed",
      ownedLoadMethods: ["cachedCommonJS", "noChild", "requireUnderKey"],
    });
  });

  test("a requireUnderKey of the request's own key that throws, then noChild: the marked synthetic entry is still written", async () => {
    using dir = tempDir("owned-load-throw-then-no-child", {
      "owner.cjs": "exports.require = require; exports.module = module;\n",
      "t.cjs": "module.exports = { v: 1 };\n",
      "run.mjs": `
        import * as loader from "bun:loader";
        import { createRequire } from "node:module";
        import { join } from "node:path";
        const at = name => join(import.meta.dir, name);
        const Q = "owner=one";
        const key = name => at(name) + "?" + Q;
        const o = createRequire(at("entry.mjs"))("./owner.cjs");
        loader.registerLoad({
          queries: [Q],
          boundModule: { default: {} },
          resolve: spec => spec.startsWith("./") ? { key: key(spec.slice(2)) } : null,
          load: () => null,
          require: k => createRequire(k.split("?")[0]),
          compiled() {},
          builtin: () => false,
          keyOf: () => null,
        });
        const out = {};
        const fallback = { fallback: true };
        const before = o.module.children.length;
        const got = loader.requireWithOwner(key("owner.cjs"), o.require, "./t.cjs", (k, load) => {
          try {
            load.requireUnderKey(k, () => { throw new Error("supplier"); });
          } catch (e) {
            out.err = e.message;
            out.emptyAfterThrow = !Object.hasOwn(require.cache, k);
          }
          load.noChild();
          return fallback;
        });
        out.got = got === fallback;
        out.written = require.cache[key("t.cjs")]?.exports === fallback;
        out.childAdded = o.module.children.length - before;
        console.log(JSON.stringify(out));
      `,
    });
    const run = await child(String(dir), "run.mjs");
    expect(run.stderr).toBe("");
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout.trim())).toEqual({
      err: "supplier",
      emptyAfterThrow: true,
      got: true,
      written: true,
      childAdded: 0,
    });
  });

  test("a requireUnderKey of the request's own key whose body deletes its entry: the entry stays empty and the next require runs the body again", async () => {
    const setup = String.raw`
      const o = h.native("./owner.cjs");
      const observed = request => {
        const first = request();
        const entryAfter = Object.hasOwn(h.cache, globalThis.__selfKey);
        const second = request();
        return { first: first.run, entryAfter, second: second.run, runs: globalThis.__runs };
      };
    `;
    const { twin, cap } = await pair(
      {
        "owner.cjs": "exports.require = require; exports.module = module;",
        "self.cjs":
          "globalThis.__runs = (globalThis.__runs ?? 0) + 1;\nmodule.exports = { run: globalThis.__runs };\nif (globalThis.__runs === 1) delete require.cache[globalThis.__selfKey];\n",
      },
      `${setup}
       globalThis.__selfKey = h.at("self.cjs");
       h.emit(observed(() => o.require("./self.cjs")));`,
      `${setup}
       globalThis.__selfKey = h.key("self.cjs");
       h.table(loader, { resolve: specifier => (specifier === "./self.cjs" ? { key: h.key("self.cjs") } : null) });
       h.emit(observed(() => h.own(loader, h.key("owner.cjs"), o.require, "./self.cjs", (k, load) => load.requireUnderKey(k, h.commonJSStep(loader, k)))), loader);`,
    );
    const native = { first: 1, entryAfter: false, second: 2, runs: 2 };
    finish(twin, cap, native, native);
  });

  test("a requireUnderKey of another key, and cachedCommonJS, leave the request's own empty key to the marked synthetic entry", async () => {
    using dir = tempDir("owned-load-cap", {
      ...FILES,
      "h.mjs": HELPER,
      "owner.cjs": "exports.require = require; exports.module = module;",
      "a.cjs": "module.exports = { v: 1 };\n",
      "b.cjs": "module.exports = { v: 2 };\n",
      "c.cjs": "module.exports = { v: 3 };\n",
      "cap.mjs":
        CAP +
        String.raw`
        const o = h.native("./owner.cjs");
        h.table(loader, { resolve: specifier => (specifier === "./a.cjs" || specifier === "./c.cjs" ? { key: h.key(specifier.slice(2)) } : null) });
        const other = h.own(loader, h.key("owner.cjs"), o.require, "./a.cjs", (_k, load) =>
          load.requireUnderKey(h.key("b.cjs"), h.commonJSStep(loader, h.key("b.cjs"))));
        const cached = h.own(loader, h.key("owner.cjs"), o.require, "./c.cjs", (_k, load) => load.cachedCommonJS(h.cache[h.key("b.cjs")]));
        h.emit({
          other: other.v,
          otherWritten: h.cache[h.key("a.cjs")]?.exports === other,
          cached: cached.v,
          cachedWritten: h.cache[h.key("c.cjs")]?.exports === cached,
        }, loader);`,
    });
    const cap = await child(String(dir), "cap.mjs");
    expect({ result: cap.result, stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({
      result: { other: 2, otherWritten: true, cached: 2, cachedWritten: true },
      stderr: "",
      exitCode: 0,
    });
  });

  test("graph supplier prelude order, paired flags, typed Fetched decision and recorded .node boundary", async () => {
    using dir = tempDir("owned-load-graph-controls", {
      "owner.cjs": "exports.require = require; exports.module = module;\n",
      "g.cjs": "module.exports = { ok: true };\n",
      "es-typed.mjs": "export const x = 1;\n",
      "run.mjs": `
        import * as loader from "bun:loader";
        import { writeFileSync } from "node:fs";
        import { createRequire } from "node:module";
        import { join } from "node:path";
        const at = name => join(import.meta.dir, name);
        const Q = "owner=one";
        const key = name => at(name) + "?" + Q;
        const native = createRequire(at("entry.mjs"));
        const o = native("./owner.cjs");
        loader.registerLoad({
          queries: [Q],
          boundModule: { default: {} },
          resolve: spec => spec.startsWith("./") ? { key: key(spec.slice(2)) } : null,
          load: () => null,
          require: k => createRequire(k.split("?")[0]),
          compiled() {},
          builtin: () => false,
          keyOf: () => null,
        });
        const out = {};
        let badEvalErr = null;
        try {
          loader.requireWithOwner(key("owner.cjs"), o.require, "./g.cjs", (k, load) =>
            load.requireUnderKey(k, { loader: "js", evaluate: () => 42 }),
          );
        } catch (e) {
          badEvalErr = e.name;
        }
        out.badEvalErr = badEvalErr;
        out.removedAfterBadEval = !Object.hasOwn(require.cache, key("g.cjs"));

        // Dynamic import exercises runtime keyed ES registration before typed decision.
        await import(key("es-typed.mjs"));
        const typedObj = loader.requireWithOwner(
          key("owner.cjs"),
          o.require,
          "./es-typed.mjs",
          (k, load) => load.requireUnderKey(k, () => ({ decision: { exports: { __esModule: true, default: { typed: 9 } }, loader: "object" } })),
          { type: "json" },
        );
        out.typedObj = typedObj;

        if (process.platform !== "win32") {
          writeFileSync(at("addon.node?b"), "module.exports = { notAddon: true };\\n");
          let sawAddonLookalike = false;
          const notAddon = loader.requireWithOwner(key("owner.cjs"), o.require, "./addon.node?b", (k, load) => {
            sawAddonLookalike = k === key("addon.node?b");
            load.noChild();
            return { bypassed: false };
          });
          out.sawAddonLookalike = sawAddonLookalike;
          out.notAddon = notAddon;
        } else {
          out.sawAddonLookalike = true;
          out.notAddon = { bypassed: false };
        }
        console.log(JSON.stringify(out));
      `,
    });
    const run = await child(String(dir), "run.mjs");
    expect(run.stderr).toBe("");
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout.trim())).toEqual({
      badEvalErr: "TypeError",
      removedAfterBadEval: true,
      typedObj: { typed: 9 },
      sawAddonLookalike: true,
      notAddon: { bypassed: false },
    });
  });
});

// A pending answer that the supplier's requireStep refuses inside an owned requireUnderKey is compiled under the
// request's key with the default loader of the file that the hook was asked about, as Bun's own require of the file
// compiles it; the refusal's message names that file's plain path once, as requireStep alone names it, also under a
// directory whose name holds `?`.
describe.concurrent("an owned requireUnderKey whose supplier's requireStep meets a pending answer", () => {
  const PENDING = String.raw`
    const answers = [];
    Bun.plugin({
      name: "pending",
      setup(build) {
        build.onLoad({ filter: /\/v\.ts$/ }, () => {
          const answer = (async () => { await null; return { contents: ${JSON.stringify(`const from: string = "hook";\nmodule.exports = { from };\n`)} }; })();
          answers.push(answer);
          return answer;
        });
      },
    });
  `;
  const refused = (path: string) => ({
    error: {
      name: "TypeError",
      code: null,
      message: `require() async module "${path}" is unsupported. use "await import()" instead.`,
    },
  });

  test("an owned requireUnderKey whose supplier's requireStep of a .ts file meets a pending answer with TypeScript contents and no loader: the process reports what Bun's own require of the file leaves", async () => {
    const { twin, cap } = await pair(
      { "v.ts": 'export default { from: "disk" };\n' },
      String.raw`${PENDING}
       const failure = h.attempt(() => h.native("./v.ts"));
       await Promise.allSettled(answers);
       h.emit({ failure });`,
      String.raw`${PENDING}
       h.table(loader, { resolve: specifier => (specifier === "./v.ts" ? { key: h.key("v.ts") } : null) });
       const failure = h.attempt(() => h.own(loader, h.key("entry.mjs"), h.native, "./v.ts", (key, load) =>
         load.requireUnderKey(key, (type, referrer) => loader.requireStep(h.at("v.ts"), type, referrer))));
       await Promise.allSettled(answers);
       h.emit({ failure }, loader);`,
    );
    const native = { failure: refused("<dir>/v.ts") };
    finish(twin, cap, native, native);
  });

  test("an owned requireUnderKey whose supplier's requireStep meets a pending answer for a .ts file under a ? directory: the refusal names the plain path once, as requireStep alone does", async () => {
    using dir = tempDir("owned-load-pending-question", {
      ...FILES,
      "h.mjs": HELPER,
      "q?x/v.ts": 'export default { from: "disk" };\n',
      "run.mjs":
        CAP +
        String.raw`${PENDING}
          const path = h.at("q?x/v.ts");
          h.table(loader, { resolve: specifier => (specifier === "./target" ? { key: h.key("q?x/v.ts") } : null) });
          const owned = h.attempt(() => h.own(loader, h.key("entry.mjs"), h.native, "./target", (key, load) =>
            load.requireUnderKey(key, (type, referrer) => loader.requireStep(path, type, referrer))));
          const alone = h.attempt(() => loader.requireStep(path));
          await Promise.allSettled(answers);
          h.emit({ owned, alone }, loader);`,
    });
    const run = await child(String(dir), "run.mjs");
    expect({ result: run.result, stderr: run.stderr, exitCode: run.exitCode }).toEqual({
      result: { owned: refused("<dir>/q?x/v.ts"), alone: refused("<dir>/q?x/v.ts") },
      stderr: "",
      exitCode: 0,
    });
  });
});

// An owned require that passes `paths` gets the file that Bun's own require with those paths gets. The table answers
// the key of <dir>/sub/m.mjs for every request; Bun's own resolution under the caller's paths decides whether that key
// loads, whether the request fails, or whether another file loads: under the key that keyOf gives it, or by Bun's own
// require where keyOf gives none. loadKey ignores its selector, so the same program runs against a build without one.
describe.concurrent("caller paths decide which file an owned require loads", () => {
  test.each(["absent", "empty", "lacking", "holding", "other graph", "other native"])("paths %s", async paths => {
    const other = paths.startsWith("other");
    const rejected = paths === "empty" || paths === "lacking";
    const options = paths === "absent"
      ? ""
      : `, { paths: ${paths === "empty" ? "[]" : paths === "lacking" ? '[h.at("away")]' : other ? '[h.at("other")]' : '[h.at(".")]'} }`;
    const setup = String.raw`
      const o = h.native("./owner.cjs");
      h.install({ shim: false, filter: /^\.\/sub\/m\.mjs$/ });
      const capture = fn => {
        try { return { value: fn().default.from }; }
        catch (error) { return { error: { ...h.failure(error), requireStack: error.requireStack ?? null } }; }
      };
    `;
    const observe = String.raw`
      const bodies = globalThis.__pathBodies ?? [];
      const ids = Object.keys(h.cache).filter(id => id.includes("/sub/m.mjs")).map(id => h.cache[id].id).sort();
    `;
    const { twin, cap } = await pair(
      {
        "owner.cjs": "exports.require = require; exports.module = module;",
        "sub/m.mjs": 'globalThis.__pathBodies ??= []; globalThis.__pathBodies.push("dir"); export default { from: "dir" };',
        "other/sub/m.mjs": 'globalThis.__pathBodies ??= []; globalThis.__pathBodies.push("other"); export default { from: "other" };',
        "away/readme.txt": "",
      },
      `${setup}
       const outcome = capture(() => o.require("./sub/m.mjs"${options}));
       ${observe}
       h.emit({ outcome, bodies, ids, hooks: h.hooks });`,
      `${setup}
       const keys = [];
       const graph = [];
       h.table(loader, {
         resolve: specifier => specifier === "./sub/m.mjs" ? { key: h.key("sub/m.mjs") } : null,
         keyOf: path => { keys.push(path); return ${paths === "other graph" ? 'path === h.at("other/sub/m.mjs") ? h.key("other/sub/m.mjs") : null' : "null"}; },
       });
       const loadKey = key => {
         graph.push(key);
         return loader.requireUnderKey(key, { loader: "js" });
       };
       const outcome = capture(() => h.own(loader, h.key("owner.cjs"), o.require, "./sub/m.mjs", loadKey${options}));
       ${observe}
       h.emit({ outcome, bodies, ids, hooks: h.hooks, graph, keys, routes: h.routes }, loader);`,
    );
    const file = other ? "other/sub/m.mjs" : "sub/m.mjs";
    const native = {
      outcome: rejected ? {
        error: {
          name: "ResolveMessage",
          code: "MODULE_NOT_FOUND",
          message: "Cannot find module './sub/m.mjs'\nRequire stack:\n- <dir>/owner.cjs",
          requireStack: ["<dir>/owner.cjs"],
        },
      } : { value: other ? "other" : "dir" },
      bodies: rejected ? [] : [other ? "other" : "dir"],
      ids: rejected ? [] : [`<dir>/${file}`],
      hooks: users("./sub/m.mjs", "<dir>/owner.cjs"),
    };
    const keyed = !rejected && paths !== "other native";
    finish(twin, cap, native, {
      ...native,
      ids: rejected ? [] : [`<dir>/${file}${keyed ? "?" + QUERY : ""}`],
      graph: keyed ? [`<dir>/${file}?${QUERY}`] : [],
      keys: other ? ["<dir>/other/sub/m.mjs"] : [],
      routes: [route("./sub/m.mjs", "<dir>/owner.cjs")],
    });
  });

  test.each(["wrong type", "wrong query", "wrong file"])("a keyOf answer of the %s for the other file is refused before loading", async invalid => {
    const answer = invalid === "wrong type" ? "42" : invalid === "wrong query" ? 'h.key("other/sub/m.mjs", "owner=foreign")' : 'h.key("sub/m.mjs")';
    const { twin, cap } = await pair(
      {
        "sub/m.mjs": 'export default { from: "dir" };',
        "other/sub/m.mjs": 'globalThis.__pathBodies = (globalThis.__pathBodies ?? 0) + 1; export default { from: "other" };',
      },
      `h.emit({ from: h.native("./sub/m.mjs", { paths: [h.at("other")] }).default.from });`,
      `let loads = 0;
       h.table(loader, { resolve: () => ({ key: h.key("sub/m.mjs") }), keyOf: () => ${answer} });
       const outcome = h.attempt(() => h.own(loader, h.key("entry.mjs"), h.native, "./sub/m.mjs", () => { loads++; }, { paths: [h.at("other")] }));
       h.emit({ outcome, loads, bodies: globalThis.__pathBodies ?? 0 }, loader);`,
    );
    finish(twin, cap, { from: "other" }, {
      outcome: { error: { name: "TypeError", code: null, message: "table.keyOf must return null or a key of its own load for <dir>/other/sub/m.mjs" } },
      loads: 0,
      bodies: 0,
    });
  });

  // A refused keyOf answer is not recorded as a key that a load made. Recorded, its path would end at its final `?`
  // for the realm, also once the load is dropped, so Bun would read `odd.mjs?b=1`, which is missing, for a later
  // require of the same string. Unrecorded, that require is Bun's own and reads `odd.mjs`.
  test("a refused keyOf answer that a load would make records nothing", async () => {
    const odd = 'h.at("odd.mjs") + "?b=1?" + "owner=one"';
    const { twin, cap } = await pair(
      {
        "sub/m.mjs": 'export default { from: "dir" };',
        "other/sub/m.mjs": 'export default { from: "other" };',
        "odd.mjs": 'export default { from: "odd" };',
      },
      `h.emit({
         from: h.native("./sub/m.mjs", { paths: [h.at("other")] }).default.from,
         later: h.attempt(() => h.native(${odd}).default.from),
       });`,
      `const t = h.table(loader, { resolve: () => ({ key: h.key("sub/m.mjs") }), keyOf: () => ${odd} });
       const outcome = h.attempt(() => h.own(loader, h.key("entry.mjs"), h.native, "./sub/m.mjs", () => {}, { paths: [h.at("other")] }));
       t.drop();
       h.emit({ outcome, later: h.attempt(() => h.native(${odd}).default.from) }, loader);`,
    );
    finish(twin, cap, { from: "other", later: { value: "odd" } }, {
      outcome: { error: { name: "TypeError", code: null, message: "table.keyOf must return null or a key of its own load for <dir>/other/sub/m.mjs" } },
      later: { value: "odd" },
    });
  });

  test("the user's onResolve hook runs once, and its answer is the file that the caller's paths resolve", async () => {
    const setup = String.raw`
      const calls = [];
      Bun.plugin({
        name: "captured-paths",
        setup(build) {
          build.onResolve({ filter: /^\.\/alias\.mjs$/ }, args => {
            calls.push(args.path);
            if (calls.length !== 1) throw new Error("onResolve repeated");
            return { path: h.at("other/sub/m.mjs") };
          });
        },
      });
    `;
    const { twin, cap } = await pair(
      {
        "sub/m.mjs": 'export default { from: "dir" };',
        "other/sub/m.mjs": 'export default { from: "other" };',
      },
      `${setup}
       h.emit({ from: h.native("./alias.mjs", { paths: [] }).default.from, calls });`,
      `${setup}
       h.table(loader, { resolve: () => ({ key: h.key("sub/m.mjs") }), keyOf: path => path === h.at("other/sub/m.mjs") ? h.key("other/sub/m.mjs") : null });
       const value = h.own(loader, h.key("entry.mjs"), h.native, "./alias.mjs", key => loader.requireUnderKey(key, { loader: "js" }), { paths: [] });
       h.emit({ from: value.default.from, calls, plain: Object.hasOwn(h.cache, h.at("other/sub/m.mjs")) }, loader);`,
    );
    finish(twin, cap, { from: "other", calls: ["./alias.mjs"] }, { from: "other", calls: ["./alias.mjs"], plain: false });
  });
});

// An owned request whose table is dropped inside loadKey makes two operations: its own resolution of what it wrote,
// then requireUnderKey of the key. Their native twin is the owner's `require.resolve` of the written specifier, then
// the owner's `require` of the key: official Bun runs the onResolve hook in both, and the second loads the file, or
// fails to read a file removed after the first, as Bun's own require of the key does. A written specifier that no file
// answers fails the first operation, with no second. The step is neither read nor called.
describe.concurrent("an owned requireUnderKey once its table is dropped", () => {
  test.each([
    ["present", "supplier"],
    ["present", "step"],
    ["absent", "supplier"],
    ["removed after resolution", "supplier"],
  ] as const)("file %s, with a %s that would throw: the owner's own require of the key, with its own resolution", async (file, step) => {
    const setup = String.raw`
      import { unlinkSync } from "node:fs";
      const o = h.native("./owner.cjs");
      const key = h.key("sub/m.js");
      const hooks = [];
      Bun.plugin({
        name: "two-phase",
        setup(build) {
          build.onResolve({ filter: /m\.js/ }, args => { hooks.push({ path: args.path, importer: args.importer }); });
        },
      });
      const run = fn => {
        try { return { value: JSON.parse(JSON.stringify(fn())) }; }
        catch (error) { return { error: { name: error.name, code: error.code ?? null, message: error.message, requireStack: error.requireStack ?? null } }; }
      };
      const remove = () => { ${file === "removed after resolution" ? 'unlinkSync(h.at("sub/m.js"));' : ""} };
      const observed = () => ({ hooks, bodies: globalThis.__dropBodies ?? 0, children: o.module.children.map(child => child.id) });
    `;
    const { twin, cap } = await pair(
      {
        "owner.cjs": "exports.require = require; exports.module = module;",
        ...(file === "absent" ? {} : { "sub/m.js": 'globalThis.__dropBodies = (globalThis.__dropBodies ?? 0) + 1; export default { from: "file" };' }),
      },
      `${setup}
       const first = run(() => o.require.resolve("./sub/m.js"));
       remove();
       const second = "value" in first ? run(() => o.require(key)) : null;
       h.emit({ first, second, ...observed() });`,
      `${setup}
       const t = h.table(loader, { resolve: specifier => (specifier === "./sub/m.js" ? { key } : null) });
       let reads = 0;
       const ignored = ${step === "supplier" ? '() => { reads++; throw new Error("supplier called"); }' : '{ get decision() { reads++; throw new Error("step read"); }, get loader() { reads++; throw new Error("step read"); } }'};
       let resolved = null;
       const outcome = run(() => h.own(loader, h.key("owner.cjs"), o.require, "./sub/m.js", (answered, load) => {
         resolved = answered;
         remove();
         t.drop();
         return load.requireUnderKey(answered, ignored);
       }));
       const first = resolved === null ? outcome : { value: resolved.slice(0, resolved.lastIndexOf("?")) };
       const second = resolved === null ? null : outcome;
       h.emit({ first, second, ...observed(), reads, routes: h.routes }, loader);`,
    );
    const written = { path: "./sub/m.js", importer: "<dir>/owner.cjs" };
    const requested = { path: `<dir>/sub/m.js?${QUERY}`, importer: "<dir>/owner.cjs" };
    const native =
      file === "absent"
        ? {
            first: {
              error: {
                name: "ResolveMessage",
                code: "MODULE_NOT_FOUND",
                message: "Cannot find module './sub/m.js'\nRequire stack:\n- <dir>/owner.cjs",
                requireStack: ["<dir>/owner.cjs"],
              },
            },
            second: null,
            hooks: [written],
            bodies: 0,
            children: [],
          }
        : {
            first: { value: "<dir>/sub/m.js" },
            second:
              file === "present"
                ? { value: { default: { from: "file" } } }
                : { error: { name: "BuildMessage", code: null, message: 'ENOENT reading "<dir>/sub/m.js"', requireStack: null } },
            hooks: [written, requested],
            bodies: file === "present" ? 1 : 0,
            children: [],
          };
    finish(twin, cap, native, { ...native, reads: 0, routes: [route("./sub/m.js", "<dir>/owner.cjs")] });
  });

  // The owner's own require of the key is a second operation, which reads the request's `options.paths` again, then its
  // `type`, as Bun's own `require(K, options)` does. A paths getter whose second read gives an invalid list fails it.
  test.each(["same paths", "changed paths"] as const)("%s on the second read: the owner's own require of the key reads the request's options", async reads => {
    const setup = String.raw`
      const o = h.native("./owner.cjs");
      const key = h.key("sub/m.js");
      const log = [];
      let pathsReads = 0;
      const options = {
        get paths() {
          log.push("paths");
          return ++pathsReads === 1 || ${reads === "same paths"} ? [h.at(".")] : [0];
        },
        get type() {
          log.push("type");
          return undefined;
        },
      };
      const run = fn => {
        try { return { value: JSON.parse(JSON.stringify(fn())) }; }
        catch (error) { return { error: { name: error.name, code: error.code ?? null, message: error.message } }; }
      };
    `;
    const { twin, cap } = await pair(
      {
        "owner.cjs": "exports.require = require; exports.module = module;",
        "sub/m.js": 'export default { from: "file" };',
      },
      `${setup}
       const first = run(() => o.require.resolve("./sub/m.js", options));
       const second = run(() => o.require(key, options));
       h.emit({ first, second, log });`,
      `${setup}
       const t = h.table(loader, { resolve: specifier => (specifier === "./sub/m.js" ? { key } : null) });
       let resolved = null;
       const outcome = run(() => h.own(loader, h.key("owner.cjs"), o.require, "./sub/m.js", (answered, load) => {
         resolved = answered;
         t.drop();
         return load.requireUnderKey(answered, { loader: "js" });
       }, options));
       const first = resolved === null ? outcome : { value: resolved.slice(0, resolved.lastIndexOf("?")) };
       const second = resolved === null ? null : outcome;
       h.emit({ first, second, log }, loader);`,
    );
    const native =
      reads === "same paths"
        ? { first: { value: "<dir>/sub/m.js" }, second: { value: { default: { from: "file" } } }, log: ["paths", "paths", "type"] }
        : {
            first: { value: "<dir>/sub/m.js" },
            second: {
              error: {
                name: "TypeError",
                code: "ERR_INVALID_ARG_TYPE",
                message: 'The "paths[0]" argument must be of type string. Received type number (0)',
              },
            },
            log: ["paths", "paths"],
          };
    finish(twin, cap, native, native);
  });

  // The second operation reads the parent's `filename` again, then the request's `options.paths`, then its `type`, as
  // Bun's own `require(K, options)` does; a `filename` getter that throws on that read stops it before `paths`. Only
  // the second operation's reads are compared: the first is `require.resolve` in the twin and the owned request in the
  // cap, whose orders differ.
  test.each(["value", "throw"] as const)("a parent filename getter that gives a %s on its second read: the owner's own require of the key reads it before options.paths", async mode => {
    const setup = String.raw`
      const o = h.native("./owner.cjs");
      const key = h.key("sub/m.js");
      const log = [];
      let filenameReads = 0;
      Object.defineProperty(o.module, "filename", {
        get() {
          log.push("filename");
          if (++filenameReads === 2 && ${mode === "throw"}) throw new Error("filename second read");
          return h.at("owner.cjs");
        },
      });
      const options = {
        get paths() { log.push("paths"); return [h.at(".")]; },
        get type() { log.push("type"); return undefined; },
      };
      const run = fn => {
        try { return { value: JSON.parse(JSON.stringify(fn())) }; }
        catch (error) { return { error: { name: error.name, code: error.code ?? null, message: error.message } }; }
      };
    `;
    const { twin, cap } = await pair(
      {
        "owner.cjs": "exports.require = require; exports.module = module;",
        "sub/m.js": 'export default { from: "file" };',
      },
      `${setup}
       const first = run(() => o.require.resolve("./sub/m.js", options));
       log.length = 0;
       const second = run(() => o.require(key, options));
       h.emit({ first, second, log });`,
      `${setup}
       const t = h.table(loader, { resolve: specifier => (specifier === "./sub/m.js" ? { key } : null) });
       let resolved = null;
       const outcome = run(() => h.own(loader, h.key("owner.cjs"), o.require, "./sub/m.js", (answered, load) => {
         resolved = answered;
         log.length = 0;
         t.drop();
         return load.requireUnderKey(answered, { loader: "js" });
       }, options));
       const first = resolved === null ? outcome : { value: resolved.slice(0, resolved.lastIndexOf("?")) };
       const second = resolved === null ? null : outcome;
       h.emit({ first, second, log }, loader);`,
    );
    const native =
      mode === "value"
        ? { first: { value: "<dir>/sub/m.js" }, second: { value: { default: { from: "file" } } }, log: ["filename", "paths", "type"] }
        : { first: { value: "<dir>/sub/m.js" }, second: { error: { name: "Error", code: null, message: "filename second read" } }, log: ["filename"] };
    finish(twin, cap, native, native);
  });

  test.each([
    ["Bun's own resolution gives another id", "before requireUnderKey"],
    ["Bun's own resolution gives another id", "while requireUnderKey reads its step"],
    ["the key is Bun's id and the body deletes its entry", "before requireUnderKey"],
    ["the key is Bun's id and the body deletes its entry", "while requireUnderKey reads its step"],
  ] as const)(
    "%s, the table dropped %s: requireWithOwner writes nothing under the key, as Bun's own require of the key leaves it",
    async (state, stage) => {
      const redirect = state === "Bun's own resolution gives another id";
      const early = stage === "before requireUnderKey";
      const setup = String.raw`
      const o = h.native("./owner.cjs");
      const key = h.key("sub/m.cjs");
      globalThis.__selfDelete = ${!redirect};
      ${redirect ? 'Bun.plugin({ name: "redirect", setup(build) { build.onResolve({ filter: /m\\.cjs\\?/ }, () => ({ path: h.at("sub/other.cjs") })); } });' : ""}
      const run = fn => {
        try { return { value: JSON.parse(JSON.stringify(fn())) }; }
        catch (error) { return { error: { name: error.name, message: error.message } }; }
      };
      const observed = first => ({
        first,
        entryAfter: Object.hasOwn(h.cache, key),
        otherEntry: Object.hasOwn(h.cache, h.at("sub/other.cjs")),
        second: run(() => o.require(key)),
        runs: globalThis.__runs ?? 0,
      });
    `;
      const { twin, cap } = await pair(
        {
          "owner.cjs": "exports.require = require; exports.module = module;",
          "sub/m.cjs":
            "globalThis.__runs = (globalThis.__runs ?? 0) + 1;\nmodule.exports = { run: globalThis.__runs };\nif (globalThis.__runs === 1 && globalThis.__selfDelete) delete require.cache[module.id];\n",
          "sub/other.cjs": 'module.exports = { from: "other" };\n',
        },
        `${setup}
       h.emit(observed(run(() => o.require(key))));`,
        `${setup}
       const t = h.table(loader, { resolve: specifier => (specifier === "./sub/m.cjs" ? { key } : null) });
       const step = ${early} ? { loader: "js" } : { get loader() { t.drop(); return "js"; } };
       const first = run(() => h.own(loader, h.key("owner.cjs"), o.require, "./sub/m.cjs", (answered, load) => {
         if (${early}) t.drop();
         return load.requireUnderKey(answered, step);
       }));
       h.emit(observed(first), loader);`,
      );
      const native = redirect
        ? {
            first: { value: { from: "other" } },
            entryAfter: false,
            otherEntry: true,
            second: { value: { from: "other" } },
            runs: 0,
          }
        : {
            first: { value: { run: 1 } },
            entryAfter: false,
            otherEntry: false,
            second: { value: { run: 2 } },
            runs: 2,
          };
      finish(twin, cap, native, native);
    },
  );
});

// An owned request whose table answers a written specifier that Bun's own resolution finds with the key of a file that
// Bun finds no file for is admitted. requireUnderKey of that key is then the owner's own require of it, resolved by Bun
// alone, as official Bun resolves it with no table; requireUnderKey of any other key keeps the table's route.
describe.concurrent("an owned requireUnderKey after its key was admitted with no file", () => {
  const run = String.raw`
    const run = fn => {
      try { return { value: JSON.parse(JSON.stringify(fn())) }; }
      catch (error) { return { error: { name: error.name, code: error.code ?? null, message: error.message, requireStack: error.requireStack ?? null } }; }
    };
  `;
  test("from a base the plain table holds: Bun's own resolution error, with no plain resolve and no load of the key", async () => {
    const setup = String.raw`${run}
      const key = h.key("sub/m.js");
      const base = h.createRequire(h.at("e.mjs"));
    `;
    const { twin, cap } = await pair(
      { "e.mjs": "export {};\n", "other.cjs": 'module.exports = { from: "other" };\n' },
      `${setup}
       const first = run(() => base.resolve("./other.cjs"));
       const second = run(() => base(key));
       h.emit({ first, second });`,
      `${setup}
       const loads = [];
       h.table(loader, {
         resolve: specifier => (specifier === "./other.cjs" ? { key } : null),
         load: (answered, user) => { loads.push(answered); return user; },
       });
       h.plainTable(loader, [h.at("e.mjs")], (specifier, referrer, type, user) => (user === null && specifier === key ? { key: specifier } : null));
       let supplied = 0;
       const second = run(() => h.own(loader, h.key("e.mjs"), base, "./other.cjs", (answered, load) =>
         load.requireUnderKey(answered, (type, referrer) => { supplied++; return loader.requireStep(answered.split("?")[0], type, referrer); })));
       h.emit({ second, loads, supplied, plain: h.plain.filter(call => call.specifier === key) }, loader);`,
    );
    const failure = {
      error: {
        name: "ResolveMessage",
        code: "MODULE_NOT_FOUND",
        message: `Cannot find module '<dir>/sub/m.js?${QUERY}'\nRequire stack:\n- <dir>/e.mjs`,
        requireStack: ["<dir>/e.mjs"],
      },
    };
    const native = { first: { value: "<dir>/other.cjs" }, second: failure };
    finish(twin, cap, native, { second: failure, loads: [], supplied: 0, plain: [] });
  });

  test("of another key of its load: that key keeps the table's route, its supplier runs and no onResolve hook sees it", async () => {
    using dir = tempDir("owned-load-cap", {
      ...FILES,
      "h.mjs": HELPER,
      "owner.cjs": "exports.require = require; exports.module = module;",
      "other.cjs": 'module.exports = { from: "other" };\n',
      "sub/n.js": 'export default { from: "n" };\n',
      "cap.mjs":
        CAP +
        String.raw`${run}
        const o = h.native("./owner.cjs");
        const hooks = [];
        Bun.plugin({
          name: "offers",
          setup(build) {
            build.onResolve({ filter: /n\.js/ }, args => { hooks.push(args.path); });
          },
        });
        h.table(loader, { resolve: specifier => (specifier === "./other.cjs" ? { key: h.key("sub/m.js") } : null) });
        const other = h.key("sub/n.js");
        let supplied = 0;
        const outcome = run(() => h.own(loader, h.key("owner.cjs"), o.require, "./other.cjs", (_answered, load) =>
          load.requireUnderKey(other, (type, referrer) => { supplied++; return loader.requireStep(h.at("sub/n.js"), type, referrer); })));
        h.emit({ outcome, supplied, hooks }, loader);`,
    });
    const cap = await child(String(dir), "cap.mjs");
    expect({ result: cap.result, stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({
      result: { outcome: { value: { default: { from: "n" } } }, supplied: 1, hooks: [] },
      stderr: "",
      exitCode: 0,
    });
  });
});

const DEBUG_PRIVATE_LOADER_FRAMES = ["requireWithOwner", "requireUnderKey"];

test.concurrent(
  "private visibility keeps requireWithOwner, requireUnderKey and OwnedLoad methods out of thrown stacks",
  async () => {
    const { twin, cap } = await pair(
      {
        "owner.cjs": "exports.require = require;",
        "boom.cjs": 'throw new Error("owned-hop-boom");',
        "boom.mjs": 'export {}; throw new Error("direct-hop-boom");',
      },
      `const o = h.native("./owner.cjs");
       let stack = "";
       try { o.require("./boom.cjs"); } catch (error) { stack = String(error.stack ?? ""); }
       h.emit({ hasBoom: stack.includes("owned-hop-boom") && stack.includes("boom.cjs"), loaderFrames: [] });`,
      `const o = h.native("./owner.cjs");
       const cjsKey = h.key("boom.cjs");
       const esKey = h.key("boom.mjs");
       h.table(loader, {
         resolve: specifier => (specifier === "./boom.cjs" ? { key: cjsKey } : specifier === "./boom.mjs" ? { key: esKey } : null),
       });
       const meta = {
         withOwner: [loader.requireWithOwner.name, loader.requireWithOwner.length],
         underKey: [loader.requireUnderKey.name, loader.requireUnderKey.length],
       };
       const runCase = fn => {
         try { fn(); return ""; } catch (error) { return String(error.stack ?? ""); }
       };
       const compileBody = (key, source, mod) => {
         const compiled = loader.compileCommonJS({
           key,
           source,
           loader: "js",
           reach: "require",
           wrapper: loader.moduleWrapper(),
         });
         return Function.prototype.bind.call(compiled.fn, mod.exports, mod.exports, o.require, mod, h.at("boom.cjs"), h.at("."));
       };
       let ownedMethods = [];
       const ownedStack = runCase(() =>
         h.own(loader, h.key("owner.cjs"), o.require, "./boom.cjs", (answered, load) => {
           ownedMethods = Object.getOwnPropertyNames(Object.getPrototypeOf(load));
           return load.requireUnderKey(answered, () => ({
             loader: "js",
             evaluate: mod => compileBody(answered, 'throw new Error("owned-hop-boom");', mod),
           }));
         }),
       );
       const directStack = runCase(() =>
         loader.requireUnderKey(esKey, loader.requireStep(h.at("boom.mjs"))),
       );
       const loaderNames = new Set([...Object.keys(loader).filter(name => typeof loader[name] === "function"), ...ownedMethods]);
       const loaderFrames = [...new Set([ownedStack, directStack].flatMap(s =>
         s.split("\\n").slice(1).flatMap(line => {
           const name = /^\\s+at (\\S+) \\(/.exec(line)?.[1];
           return name && loaderNames.has(name) ? [name] : [];
         }),
       ))].sort();
       h.emit({
         meta,
         hasBoom:
           ownedStack.includes("owned-hop-boom") && ownedStack.includes("boom.cjs") &&
           directStack.includes("direct-hop-boom") && directStack.includes("boom.mjs"),
         loaderFrames,
       }, loader);`,
    );
    finish(
      twin,
      cap,
      { hasBoom: true, loaderFrames: [] },
      {
        meta: { withOwner: ["requireWithOwner", 4], underKey: ["requireUnderKey", 2] },
        hasBoom: true,
        loaderFrames: isDebug ? [...DEBUG_PRIVATE_LOADER_FRAMES].sort() : [],
      },
    );
  },
);

require("./hook-answer-matrix").hookAnswerCells("owned-load");
