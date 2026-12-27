// mixed-form: a module under a load's key that imports one specifier in two or more forms, with and without a type
// attribute or with two types, gets one module for every request of it. JavaScriptCore does not tell Bun which request
// it resolves, so the load's `resolve` is asked once, with no type. Its answer serves when it is a key of the file that
// Bun's own resolution of the specifier finds, symlinks resolved, or a key of a file when that resolution fails; Bun's
// own resolution serves otherwise. A user onResolve hook whose answer is another namespace or names a build.module()
// module decides alone, and `resolve` is not asked. A request of a key with a type attribute gets the file's own asset,
// as Bun's own import of the key's plain path with that type gives it, and `load` is not asked about it. When the text
// that such a request runs is JavaScript, a user hook's code or the file read with the type's loader, it runs under the
// key as a text of the load: Bun numbers it and tells `compiled` of it, so each of its `import()` calls carries a site.
// Each case runs a native twin (the same files loaded by Bun's own `import`, no table registered) and the capability
// child, each in its own process, and compares what they print.
import { describe, expect, test } from "bun:test";
import { bunEnv, bunExe, tempDir } from "harness";
import { officialTwinExe } from "./hook-answer-matrix";

const Q = "omp-context=1";

// Shared by both children: records every call a table receives and prints one JSON line with the temporary directory
// replaced by "<dir>".
const observe = String.raw`
import { createRequire } from "node:module";
const dir = import.meta.dir;
export const calls = [];
export const plainOf = key => key.split("?")[0];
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
export async function capture(fn) {
  try {
    await fn();
    return null;
  } catch (error) {
    return { name: error?.name ?? null, message: error?.message ?? String(error) };
  }
}
export function topFrame(stack) {
  for (const line of String(stack).split("\n")) {
    const match = /^\s*at (?:.* \()?(\/.*?):(\d+):(\d+)\)?$/.exec(line);
    if (match && match[1].startsWith(dir)) return { file: match[1], line: +match[2], column: +match[3] };
  }
  return null;
}
export function callsOf(fn) {
  return calls.filter(call => call.fn === fn).map(({ fn: _fn, ...rest }) => rest);
}
export function makeTable(spec = {}) {
  const note = call => calls.push(call);
  return {
    queries: spec.queries ?? ["omp-context=1"],
    boundModule: { default: { bound: true } },
    resolve(specifier, referrer, type, user, mode, site) {
      note({ fn: "resolve", specifier, referrer, type, user });
      note({ fn: "site", specifier, site: site ?? null });
      return spec.resolve ? spec.resolve(specifier, referrer, type, user) : null;
    },
    load(key, user, text) {
      note({ fn: "load", key, user: contents(user), text });
      return spec.load ? spec.load(key, user, text) : null;
    },
    require: key => createRequire(plainOf(key)),
    compiled(key, text, source, ...reach) {
      note({ fn: "compiled", key, text, source, reach });
    },
    builtin: () => false,
    keyOf: () => null,
  };
}
`;

/** One JSON line a child printed; each test checks the fields it reads with the assertion that reads them. */
type Rec = { readonly [key: string]: unknown };
type Run = { record: Rec; stderr: string; exitCode: number | null };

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

/**
 * Runs twin.mjs and cap.mjs at once, each in its own copy of the files so that neither reads what the other writes;
 * each getter throws what its child threw.
 */
async function pair(files: Record<string, string>) {
  using twinDir = tempDir("mixed-form", { "observe.mjs": observe, ...files });
  using capDir = tempDir("mixed-form", { "observe.mjs": observe, ...files });
  const [t, c] = await Promise.allSettled([
    run(String(twinDir), "twin.mjs", await officialTwinExe()),
    run(String(capDir), "cap.mjs"),
  ]);
  const settled = (result: PromiseSettledResult<Run>) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  };
  return { twin: () => settled(t), cap: () => settled(c) };
}

const capPrelude = `import { registerLoad } from "bun:loader";\n`;

test.concurrent(
  "a source file that one module under the key imports as text and another as text and untyped gets one text module in the load, as Bun's own import gives one",
  async () => {
    const source = `export const url: string = import.meta.url;\n`;
    const result = await pair({
      "g.ts": source,
      "single.mjs": `import * as text from "./g.ts" with { type: "text" };\nexport { text };\n`,
      "mixed.mjs": `import * as text from "./g.ts" with { type: "text" };\nimport { url } from "./g.ts";\nexport { text, url };\n`,
      "twin.mjs": `
        import { report } from "./observe.mjs";
        const single = await import(import.meta.dir + "/single.mjs");
        const mixed = await import(import.meta.dir + "/mixed.mjs");
        report({ text: mixed.text.default, url: mixed.url, sameText: single.text === mixed.text });
      `,
      "cap.mjs": `${capPrelude}
        import { callsOf, makeTable, report } from "./observe.mjs";
        const dir = import.meta.dir;
        registerLoad(makeTable({ resolve: specifier => (specifier === "./g.ts" ? { key: dir + "/g.ts?omp-context=1" } : null) }));
        const single = await import(dir + "/single.mjs?omp-context=1");
        const mixed = await import(dir + "/mixed.mjs?omp-context=1");
        report({
          text: mixed.text.default,
          url: mixed.url,
          sameText: single.text === mixed.text,
          resolves: callsOf("resolve"),
          loads: callsOf("load").map(call => call.key),
        });
      `,
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ text: source, url: "file://<dir>/g.ts", sameText: true });
    const cap = result.cap();
    expect(cap.record).toEqual({
      ...twin.record,
      url: `file://<dir>/g.ts?${Q}`,
      resolves: [
        { specifier: "./g.ts", referrer: "<dir>/single.mjs", type: "text", user: null },
        { specifier: "./g.ts", referrer: "<dir>/mixed.mjs", type: null, user: null },
      ],
      loads: [`<dir>/single.mjs?${Q}`, `<dir>/mixed.mjs?${Q}`, `<dir>/g.ts?${Q}`],
    });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "with a table whose resolve answers a JSON file's key for every type, a module under the key that imports it as json and another that imports it as text and json get one object",
  async () => {
    const result = await pair({
      "data.json": `{ "from": "data.json" }\n`,
      "single.mjs": `import j from "./data.json" with { type: "json" };\nexport { j };\n`,
      "two.mjs": `import t from "./data.json" with { type: "text" };\nimport j from "./data.json" with { type: "json" };\nexport { t, j };\n`,
      "twin.mjs": `
        import { report } from "./observe.mjs";
        const single = await import(import.meta.dir + "/single.mjs");
        const two = await import(import.meta.dir + "/two.mjs");
        report({ j: two.j, t: two.t, sameObject: single.j === two.j });
      `,
      "cap.mjs": `${capPrelude}
        import { callsOf, makeTable, report } from "./observe.mjs";
        const dir = import.meta.dir;
        registerLoad(makeTable({ resolve: specifier => (specifier === "./data.json" ? { key: dir + "/data.json?omp-context=1" } : null) }));
        const single = await import(dir + "/single.mjs?omp-context=1");
        const two = await import(dir + "/two.mjs?omp-context=1");
        report({ j: two.j, t: two.t, sameObject: single.j === two.j, resolves: callsOf("resolve"), loads: callsOf("load").map(call => call.key) });
      `,
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ j: { from: "data.json" }, t: '{ "from": "data.json" }\n', sameObject: true });
    const cap = result.cap();
    expect(cap.record).toEqual({
      ...twin.record,
      resolves: [
        { specifier: "./data.json", referrer: "<dir>/single.mjs", type: "json", user: null },
        { specifier: "./data.json", referrer: "<dir>/two.mjs", type: null, user: null },
      ],
      loads: [`<dir>/single.mjs?${Q}`, `<dir>/two.mjs?${Q}`],
    });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "a single typed import of a file under a load's key, with type text and with type json, gets the file's own asset, as Bun's own import gives it, and resolve is asked once with that type",
  async () => {
    const source = `export const url: string = import.meta.url;\n`;
    const result = await pair({
      "g.ts": source,
      "data.json": `{ "from": "data.json" }\n`,
      "text.mjs": `import text from "./g.ts" with { type: "text" };\nexport { text };\n`,
      "json.mjs": `import data from "./data.json" with { type: "json" };\nexport { data };\n`,
      "twin.mjs": `
        import { report } from "./observe.mjs";
        const { text } = await import(import.meta.dir + "/text.mjs");
        const { data } = await import(import.meta.dir + "/json.mjs");
        report({ text, data });
      `,
      "cap.mjs": `${capPrelude}
        import { callsOf, makeTable, report } from "./observe.mjs";
        const dir = import.meta.dir;
        const keys = { "./g.ts": dir + "/g.ts?omp-context=1", "./data.json": dir + "/data.json?omp-context=1" };
        registerLoad(makeTable({ resolve: specifier => (specifier in keys ? { key: keys[specifier] } : null) }));
        const { text } = await import(dir + "/text.mjs?omp-context=1");
        const { data } = await import(dir + "/json.mjs?omp-context=1");
        report({ text, data, resolves: callsOf("resolve") });
      `,
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ text: source, data: { from: "data.json" } });
    const cap = result.cap();
    expect(cap.record).toEqual({
      ...twin.record,
      resolves: [
        { specifier: "./g.ts", referrer: "<dir>/text.mjs", type: "text", user: null },
        { specifier: "./data.json", referrer: "<dir>/json.mjs", type: "json", user: null },
      ],
    });
    expect(cap.exitCode).toBe(0);
  },
);

const G = `export const url = import.meta.url;\n`;
const mixedForms = {
  "typed import first": `import text from "./g.js" with { type: "text" };\nimport { url } from "./g.js";\nexport { text, url };\n`,
  "untyped import first": `import { url } from "./g.js";\nimport text from "./g.js" with { type: "text" };\nexport { text, url };\n`,
  // Bun's printer drops the attributes of `export … from`, as for Bun's own import.
  "untyped export … from beside a typed import": `import text from "./g.js" with { type: "text" };\nexport { url } from "./g.js";\nexport { text };\n`,
  "untyped export … from first, beside a typed import": `export { url } from "./g.js";\nimport text from "./g.js" with { type: "text" };\nexport { text };\n`,
};

/**
 * The twin imports m.mjs; the capability child registers a table with `resolve` and imports m.mjs under the key. Each
 * prints m.mjs's `text` and `url`, what the import threw and `fields`, and the capability child also every `resolve`
 * call and the key of every `load` call. `setup` runs first in both children, `capSetup` in the capability child.
 */
type MixedOptions = { files?: Record<string, string>; setup?: string; capSetup?: string; fields?: string };

function mixedPair(module: string, resolve: string, options: MixedOptions = {}) {
  const { files = {}, setup = "", capSetup = "", fields = "" } = options;
  return pair({
    "g.js": G,
    ...files,
    "m.mjs": module,
    "twin.mjs": `
      import { capture, report } from "./observe.mjs";
      ${setup}
      let ns;
      const error = await capture(async () => (ns = await import(import.meta.dir + "/m.mjs")));
      report({ text: ns?.text ?? null, url: ns?.url ?? null, error${fields} });
    `,
    "cap.mjs": `${capPrelude}
      import { callsOf, capture, makeTable, report } from "./observe.mjs";
      const dir = import.meta.dir;
      ${setup}
      ${capSetup}
      registerLoad(makeTable({ resolve: ${resolve} }));
      let ns;
      const error = await capture(async () => (ns = await import(dir + "/m.mjs?omp-context=1")));
      report({ text: ns?.text ?? null, url: ns?.url ?? null, error${fields}, resolves: callsOf("resolve"), loads: callsOf("load").map(call => call.key) });
    `,
  });
}

describe.concurrent("a specifier that a module under the key requests with and without a type attribute", () => {
  const asked = (specifier: string, user: string | null = null) => [
    { specifier, referrer: "<dir>/m.mjs", type: null, user },
  ];
  const keyOfG = `specifier => (specifier === "./g.js" ? { key: dir + "/g.js?omp-context=1" } : null)`;
  const native = { text: G, url: "file://<dir>/g.js", error: null };

  for (const [form, module] of Object.entries(mixedForms)) {
    test(`${form}: the untyped request gets the load's record and the typed request the file's own text, as Bun's own import gives it`, async () => {
      const result = await mixedPair(module, keyOfG);
      expect(result.twin().record).toEqual(native);
      const cap = result.cap();
      expect(cap.record).toEqual({
        ...native,
        url: `file://<dir>/g.js?${Q}`,
        resolves: asked("./g.js"),
        loads: [`<dir>/m.mjs?${Q}`, `<dir>/g.js?${Q}`],
      });
      expect(cap.exitCode).toBe(0);
    });
  }

  test("a key of the same file reached through a symlink counts as that file and loads under the key of its real path, as a require of it does", async () => {
    const result = await mixedPair(
      mixedForms["typed import first"],
      `specifier => (specifier === "./g.js" ? { key: dir + "/link.js?omp-context=1" } : null)`,
      { capSetup: `import { symlinkSync } from "node:fs";\nsymlinkSync(dir + "/g.js", dir + "/link.js");` },
    );
    expect(result.twin().record).toEqual(native);
    const cap = result.cap();
    expect(cap.record).toEqual({
      ...native,
      url: `file://<dir>/g.js?${Q}`,
      resolves: asked("./g.js"),
      loads: [`<dir>/m.mjs?${Q}`, `<dir>/g.js?${Q}`],
    });
    expect(cap.exitCode).toBe(0);
  });

  test("an extensionless key of the file counts as that file and loads under the file's own key", async () => {
    const result = await mixedPair(
      mixedForms["typed import first"],
      `specifier => (specifier === "./g.js" ? { key: dir + "/g?omp-context=1" } : null)`,
    );
    expect(result.twin().record).toEqual(native);
    const cap = result.cap();
    expect(cap.record).toEqual({
      ...native,
      url: `file://<dir>/g.js?${Q}`,
      resolves: asked("./g.js"),
      loads: [`<dir>/m.mjs?${Q}`, `<dir>/g.js?${Q}`],
    });
    expect(cap.exitCode).toBe(0);
  });

  for (const [answer, resolve] of [
    ["a host copy of the file", `specifier => (specifier === "./g.js" ? { key: dir + "/host/g.js" } : null)`],
    ["{ boundModule: true }", `specifier => (specifier === "./g.js" ? { boundModule: true } : null)`],
  ] as const) {
    test(`resolve answering ${answer}: every request gets Bun's own resolution, since the typed request would get another file's asset`, async () => {
      const result = await mixedPair(mixedForms["typed import first"], resolve, {
        files: { "host/g.js": `export const url = "host copy";\n` },
      });
      expect(result.twin().record).toEqual(native);
      const cap = result.cap();
      // What Bun's own resolution gives comes before the table's asks, so that where the table is not asked the case
      // fails at its asks.
      const { resolves, loads, ...imports } = cap.record;
      expect(imports).toEqual(native);
      expect({ resolves, loads }).toEqual({ resolves: asked("./g.js"), loads: [`<dir>/m.mjs?${Q}`] });
      expect(cap.exitCode).toBe(0);
    });
  }

  // The table answers the bare specifier of an installed package with another host file, as the fork answers TypeBox
  // with its shim, so the typed request would get that file's asset.
  test("resolve answering the TypeBox shim for a bare specifier of an installed package: every request gets Bun's own resolution, since the typed request would get another file's asset", async () => {
    const result = await mixedPair(
      `import text from "@sinclair/typebox" with { type: "text" };\nimport { url } from "@sinclair/typebox";\nexport { text, url };\n`,
      `specifier => (specifier === "@sinclair/typebox" ? { key: dir + "/shim/typebox.mjs" } : null)`,
      {
        files: {
          "node_modules/@sinclair/typebox/package.json": JSON.stringify({
            name: "@sinclair/typebox",
            type: "module",
            main: "index.js",
          }),
          "node_modules/@sinclair/typebox/index.js": G,
          "shim/typebox.mjs": `export const url = "TypeBox shim";\n`,
        },
      },
    );
    const typebox = { text: G, url: "file://<dir>/node_modules/@sinclair/typebox/index.js", error: null };
    expect(result.twin().record).toEqual(typebox);
    const cap = result.cap();
    const { resolves, loads, ...imports } = cap.record;
    expect(imports).toEqual(typebox);
    expect({ resolves, loads }).toEqual({ resolves: asked("@sinclair/typebox"), loads: [`<dir>/m.mjs?${Q}`] });
    expect(cap.exitCode).toBe(0);
  });

  // The table answers ./g.js with the key of a module that a user plugin serves in its own namespace, and no user hook
  // answers the specifier, so the typed request would get that module's asset.
  test("resolve answering the key of a plugin namespace's module, where no user hook answers first: every request gets Bun's own resolution, since the typed request would get another module's asset", async () => {
    const result = await mixedPair(
      mixedForms["typed import first"],
      `specifier => (specifier === "./g.js" ? { key: "plugin-ns:g" } : null)`,
      {
        setup: `Bun.plugin({
          name: "plugin namespace",
          setup(build) {
            build.onResolve({ filter: /.*/, namespace: "plugin-ns" }, args => ({ path: args.path, namespace: "plugin-ns" }));
            build.onLoad({ filter: /.*/, namespace: "plugin-ns" }, () => ({
              contents: 'export const url = "plugin namespace";\\nexport default "plugin namespace text";\\n',
              loader: "js",
            }));
          },
        });`,
      },
    );
    expect(result.twin().record).toEqual(native);
    const cap = result.cap();
    const { resolves, loads, ...imports } = cap.record;
    expect(imports).toEqual(native);
    expect({ resolves, loads }).toEqual({ resolves: asked("./g.js"), loads: [`<dir>/m.mjs?${Q}`] });
    expect(cap.exitCode).toBe(0);
  });

  const onlyTable = `import text from "virt-pkg" with { type: "text" };\nimport { url } from "virt-pkg";\nexport { text, url };\n`;
  // A node_modules directory turns auto-install off, so Bun's own resolution of virt-pkg fails without the network.
  const onlyTableFiles = { "virt.js": G, "node_modules/.keep": "" };

  test("a bare specifier that only resolve answers: every request gets its answer, where Bun's own import fails", async () => {
    const result = await mixedPair(
      onlyTable,
      `specifier => (specifier === "virt-pkg" ? { key: dir + "/virt.js?omp-context=1" } : null)`,
      { files: onlyTableFiles },
    );
    expect(result.twin().record).toMatchObject({ text: null, url: null, error: { name: "ResolveMessage" } });
    const cap = result.cap();
    expect(cap.record).toEqual({
      text: G,
      url: `file://<dir>/virt.js?${Q}`,
      error: null,
      resolves: asked("virt-pkg"),
      loads: [`<dir>/m.mjs?${Q}`, `<dir>/virt.js?${Q}`],
    });
    expect(cap.exitCode).toBe(0);
  });

  test("a bare specifier that only resolve answers, with { boundModule: true }: every request gets Bun's own resolution, which fails as before", async () => {
    const result = await mixedPair(
      onlyTable,
      `specifier => (specifier === "virt-pkg" ? { boundModule: true } : null)`,
      { files: onlyTableFiles },
    );
    const failed = { text: null, url: null, error: { name: "ResolveMessage" } };
    expect(result.twin().record).toMatchObject(failed);
    const cap = result.cap();
    expect(cap.record).toMatchObject({ ...failed, resolves: asked("virt-pkg"), loads: [`<dir>/m.mjs?${Q}`] });
    expect(cap.exitCode).toBe(0);
  });

  test("a load after the file changed gets the new file for both requests", async () => {
    const edited = `export const url = "edited " + import.meta.url;\n`;
    const result = await pair({
      "g.js": G,
      "m.mjs": mixedForms["typed import first"],
      "twin.mjs": `
        import { report } from "./observe.mjs";
        const { text, url } = await import(import.meta.dir + "/m.mjs");
        report({ text, url });
      `,
      "cap.mjs": `${capPrelude}
        import { writeFileSync } from "node:fs";
        import { makeTable, report } from "./observe.mjs";
        const dir = import.meta.dir;
        async function load(query) {
          const drop = registerLoad(makeTable({ queries: [query], resolve: specifier => (specifier === "./g.js" ? { key: dir + "/g.js?" + query } : null) }));
          const { text, url } = await import(dir + "/m.mjs?" + query);
          drop();
          return { text, url };
        }
        const first = await load("omp-context=1");
        writeFileSync(dir + "/g.js", ${JSON.stringify(edited)});
        const second = await load("omp-context=2");
        report({ first, second });
      `,
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ text: G, url: "file://<dir>/g.js" });
    const cap = result.cap();
    expect(cap.record).toEqual({
      first: { text: G, url: `file://<dir>/g.js?${Q}` },
      second: { text: edited, url: "edited file://<dir>/g.js?omp-context=2" },
    });
    expect(cap.exitCode).toBe(0);
  });

  test("three loads of one module, each with its own query, each get their own record of a path that the module imports in two forms", async () => {
    const counted = `globalThis.evaluations = (globalThis.evaluations ?? 0) + 1;\nexport const url = import.meta.url;\n`;
    const result = await pair({
      "g.js": counted,
      "m.mjs": mixedForms["typed import first"],
      "twin.mjs": `
        import { report } from "./observe.mjs";
        const { text, url } = await import(import.meta.dir + "/m.mjs");
        report({ text, url, evaluations: globalThis.evaluations });
      `,
      "cap.mjs": `${capPrelude}
        import { callsOf, makeTable, report } from "./observe.mjs";
        const dir = import.meta.dir;
        const queries = ["omp-context=1", "omp-context=2", "omp-context=3"];
        for (const query of queries)
          registerLoad(makeTable({ queries: [query], resolve: specifier => (specifier === "./g.js" ? { key: dir + "/g.js?" + query } : null) }));
        const got = [];
        for (const query of queries) {
          const { text, url } = await import(dir + "/m.mjs?" + query);
          got.push({ text, url });
        }
        report({ texts: got.map(load => load.text), urls: got.map(load => load.url), evaluations: globalThis.evaluations, resolves: callsOf("resolve") });
      `,
    });
    expect(result.twin().record).toEqual({ text: counted, url: "file://<dir>/g.js", evaluations: 1 });
    const cap = result.cap();
    const { texts, ...records } = cap.record;
    expect(texts).toEqual([counted, counted, counted]);
    expect(records).toEqual({
      urls: [1, 2, 3].map(rank => `file://<dir>/g.js?omp-context=${rank}`),
      evaluations: 3,
      resolves: [1, 2, 3].flatMap(() => asked("./g.js")),
    });
    expect(cap.exitCode).toBe(0);
  });

  const aliased = `import text from "alias.pkg" with { type: "text" };\nimport { url } from "alias.pkg";\nexport { text, url };\n`;
  const keyOfRealPkg = `specifier => (specifier === "alias.pkg" ? { key: dir + "/node_modules/real.pkg/index.js?omp-context=1" } : null)`;
  const realPkg = {
    "node_modules/real.pkg/package.json": JSON.stringify({ name: "real.pkg", type: "module", main: "index.js" }),
    "node_modules/real.pkg/index.js": G,
  };
  // A user onResolve hook that answers alias.pkg with the bare name real.pkg, which Bun offers to the hooks again,
  // where `onReal` runs.
  const aliasHook = (onReal: string) => `
    const hookCalls = [];
    Bun.plugin({
      name: "alias",
      setup(build) {
        build.onResolve({ filter: /^(alias|real)\\.pkg$/ }, args => {
          hookCalls.push(args.path);
          if (args.path === "alias.pkg") return { path: "real.pkg" };
          ${onReal}
        });
      },
    });
  `;

  test("a user onResolve hook that answers a changed bare name: resolve gets that name, and the hooks are called as on Bun's own import", async () => {
    const result = await mixedPair(aliased, keyOfRealPkg, {
      files: realPkg,
      setup: aliasHook(""),
      fields: ", hookCalls",
    });
    const twin = result.twin();
    expect(twin.record).toMatchObject({ text: G, url: "file://<dir>/node_modules/real.pkg/index.js", error: null });
    // Bun offers the changed name to the hooks again on each resolution.
    expect((twin.record.hookCalls as string[]).slice(0, 2)).toEqual(["alias.pkg", "real.pkg"]);
    const cap = result.cap();
    // The hook calls and what Bun gives come before the table's asks and the key that the table's answer gives.
    const { text, error, hookCalls, ...answered } = cap.record;
    expect({ text, error, hookCalls }).toEqual({ text: G, error: null, hookCalls: twin.record.hookCalls });
    expect(answered).toEqual({
      url: `file://<dir>/node_modules/real.pkg/index.js?${Q}`,
      resolves: asked("alias.pkg", "real.pkg"),
      loads: [`<dir>/m.mjs?${Q}`, `<dir>/node_modules/real.pkg/index.js?${Q}`],
    });
    expect(cap.exitCode).toBe(0);
  });

  // What the hook does when it is offered real.pkg, and what the import rejects with.
  for (const [title, onReal, rejection] of [
    [
      "throws when it is offered that name: the import rejects with its error",
      `throw new Error("the hook throws for " + args.path);`,
      "the hook throws for real.pkg",
    ],
    [
      "answers that name with { path: 1 }, which Bun refuses: the import rejects with Bun's error",
      `return { path: 1 };`,
      'Expected "path" to be a string',
    ],
  ] as const) {
    test(`a user onResolve hook that answers a changed bare name and ${title}, as Bun's own import does`, async () => {
      const result = await mixedPair(aliased, keyOfRealPkg, {
        files: realPkg,
        setup: aliasHook(onReal),
        fields: ", hookCalls",
      });
      const twin = result.twin();
      expect(twin.record).toMatchObject({
        text: null,
        url: null,
        error: { message: expect.stringContaining(rejection) },
      });
      expect((twin.record.hookCalls as string[]).slice(0, 2)).toEqual(["alias.pkg", "real.pkg"]);
      const { name, message } = twin.record.error as Rec;
      const cap = result.cap();
      expect(cap.record).toMatchObject({
        text: null,
        url: null,
        error: { name, message },
        hookCalls: twin.record.hookCalls,
      });
      expect({ resolves: cap.record.resolves, loads: cap.record.loads }).toEqual({
        resolves: asked("alias.pkg", "real.pkg"),
        loads: [`<dir>/m.mjs?${Q}`],
      });
      expect(cap.exitCode).toBe(0);
    });
  }

  test("a user onResolve hook that throws: the import rejects with its error, as Bun's own import does, and resolve is not asked", async () => {
    const hook = `
      const hookCalls = [];
      Bun.plugin({
        name: "thrower",
        setup(build) {
          build.onResolve({ filter: /^\\.\\/g\\.js$/ }, args => {
            hookCalls.push(args.path);
            throw new Error("the hook throws for " + args.path);
          });
        },
      });
    `;
    const result = await mixedPair(mixedForms["typed import first"], keyOfG, { setup: hook, fields: ", hookCalls" });
    const twin = result.twin();
    expect(twin.record).toMatchObject({
      text: null,
      url: null,
      error: { message: expect.stringContaining("the hook throws for ./g.js") },
    });
    const { name, message } = twin.record.error as Rec;
    const cap = result.cap();
    expect(cap.record).toMatchObject({
      text: null,
      url: null,
      error: { name, message },
      hookCalls: twin.record.hookCalls,
      resolves: [],
      loads: [`<dir>/m.mjs?${Q}`],
    });
    expect(cap.exitCode).toBe(0);
  });

  test("a user onResolve hook that answers another namespace: resolve is not asked, and every request gets the hook's module, as on Bun's own import", async () => {
    const hook = `
      const hookCalls = [];
      Bun.plugin({
        name: "namespace",
        setup(build) {
          build.onResolve({ filter: /^\\.\\/g\\.js$/ }, args => {
            hookCalls.push(args.path);
            return { path: "g", namespace: "virtual" };
          });
          build.onLoad({ filter: /.*/, namespace: "virtual" }, () => ({
            contents: 'export const url = "virtual";\\nexport default "virtual text";\\n',
            loader: "js",
          }));
        },
      });
    `;
    const result = await mixedPair(mixedForms["typed import first"], keyOfG, { setup: hook, fields: ", hookCalls" });
    const twin = result.twin();
    expect(twin.record).toMatchObject({ url: "virtual", error: null });
    const cap = result.cap();
    expect(cap.record).toEqual({ ...twin.record, resolves: [], loads: [`<dir>/m.mjs?${Q}`] });
    expect(cap.exitCode).toBe(0);
  });

  // The hook answers ./g.js with the name of a build.module() module, whose url is "virtual". resolve answers the key
  // of a file for it; at an absolute name that is the key of the file v.js at that name's plain path, whose url is
  // "disk", and a name that ends in the load's query is that key itself.
  for (const [answer, name, resolve] of [
    ["a build.module() name", `"virtual-g"`, keyOfG],
    [
      "the absolute path of a build.module() module, beside a file at that path",
      `import.meta.dir + "/v.js"`,
      `specifier => (specifier === "./g.js" ? { key: dir + "/v.js?omp-context=1" } : null)`,
    ],
    [
      "the absolute path of a build.module() module whose name ends in the load's query, beside a file at its plain path",
      `import.meta.dir + "/v.js?omp-context=1"`,
      `specifier => (specifier === "./g.js" ? { key: dir + "/v.js?omp-context=1" } : null)`,
    ],
  ] as const) {
    test(`a user onResolve hook that answers ${answer}: resolve is not asked, and every request gets the virtual module, as on Bun's own import`, async () => {
      const hook = `
        const hookCalls = [];
        Bun.plugin({
          name: "virtual",
          setup(build) {
            build.module(${name}, () => ({ exports: { default: "virtual text", url: "virtual" }, loader: "object" }));
            build.onResolve({ filter: /^\\.\\/g\\.js$/ }, args => {
              hookCalls.push(args.path);
              return { path: ${name} };
            });
          },
        });
      `;
      const result = await mixedPair(mixedForms["typed import first"], resolve, {
        files: { "v.js": `export const url = "disk";\n` },
        setup: hook,
        fields: ", hookCalls",
      });
      const twin = result.twin();
      expect(twin.record).toMatchObject({ text: "virtual text", url: "virtual", error: null });
      const cap = result.cap();
      expect(cap.record).toEqual({ ...twin.record, resolves: [], loads: [`<dir>/m.mjs?${Q}`] });
      expect(cap.exitCode).toBe(0);
    });
  }

  test("resolve throwing: every request gets Bun's own resolution, and resolve is asked once and leaves no failure", async () => {
    // Its first call throws and any later one answers g.js's key: a second call about m.mjs would show it, and the
    // later import of g.js by later.mjs, which is asked about on its own, gets it.
    const resolve = `(() => {
      let calls = 0;
      return specifier => {
        if (specifier !== "./g.js") return null;
        if (calls++ === 0) throw new Error("resolve throws");
        return { key: dir + "/g.js?omp-context=1" };
      };
    })()`;
    const result = await mixedPair(mixedForms["typed import first"], resolve, {
      files: { "later.mjs": `import { url } from "./g.js";\nexport { url };\n` },
      setup: `let later = () => import(import.meta.dir + "/later.mjs");`,
      capSetup: `later = () => import(dir + "/later.mjs?omp-context=1");`,
      fields: ", later: await later().then(ns => ns.url, error => ({ error: String(error?.message ?? error) }))",
    });
    expect(result.twin().record).toEqual({ ...native, later: "file://<dir>/g.js" });
    const cap = result.cap();
    expect(cap.record).toEqual({
      ...native,
      later: `file://<dir>/g.js?${Q}`,
      resolves: [...asked("./g.js"), { specifier: "./g.js", referrer: "<dir>/later.mjs", type: null, user: null }],
      loads: [`<dir>/m.mjs?${Q}`, `<dir>/later.mjs?${Q}`, `<dir>/g.js?${Q}`],
    });
    expect(cap.exitCode).toBe(0);
  });

  test("a single-type import whose resolve throws fails with the table's error, with no fallback", async () => {
    const result = await mixedPair(
      `import text from "./g.js" with { type: "text" };\nexport { text };\n`,
      `specifier => {\n        if (specifier === "./g.js") throw new Error("resolve throws");\n        return null;\n      }`,
    );
    expect(result.twin().record).toEqual({ text: G, url: null, error: null });
    const cap = result.cap();
    expect(cap.record).toEqual({
      text: null,
      url: null,
      error: { name: "Error", message: "resolve throws" },
      resolves: [{ specifier: "./g.js", referrer: "<dir>/m.mjs", type: "text", user: null }],
      loads: [`<dir>/m.mjs?${Q}`],
    });
    expect(cap.exitCode).toBe(0);
  });

  test("resolve answering { key: 42 }, which Bun refuses: every request gets Bun's own resolution, and resolve is asked once and leaves no failure", async () => {
    const result = await mixedPair(
      mixedForms["typed import first"],
      `specifier => (specifier === "./g.js" ? { key: 42 } : null)`,
    );
    expect(result.twin().record).toEqual(native);
    const cap = result.cap();
    expect(cap.record).toEqual({ ...native, resolves: asked("./g.js"), loads: [`<dir>/m.mjs?${Q}`] });
    expect(cap.exitCode).toBe(0);
  });

  const marked = (marker: string) => `export const url = import.meta.url;\nexport const marker = "${marker}";\n`;

  test("resolve answering the key of a file whose path holds ?, for a specifier whose first-? cut names another file: every request gets that other file, as Bun's own import does", async () => {
    const result = await mixedPair(
      `import text from "./g.js?v/n.js" with { type: "text" };\nimport { url, marker } from "./g.js?v/n.js";\nexport { text, url, marker };\n`,
      `specifier => (specifier === "./g.js?v/n.js" ? { key: dir + "/g.js?v/n.js?omp-context=1" } : null)`,
      {
        files: { "g.js": marked("g.js"), "g.js?v/n.js": marked("g.js?v/n.js") },
        fields: ", marker: ns?.marker ?? null",
      },
    );
    const twin = result.twin();
    expect(twin.record).toEqual({ text: marked("g.js"), url: "file://<dir>/g.js?v/n.js", error: null, marker: "g.js" });
    const cap = result.cap();
    // Bun's own file serves these imports whether or not the table is asked, so its asks are not compared.
    const { resolves: _resolves, ...imports } = cap.record;
    expect(imports).toEqual({ ...twin.record, loads: [`<dir>/m.mjs?${Q}`] });
    expect(cap.exitCode).toBe(0);
  });

  test("resolve answering the module file of a package root whose main names another file: every request gets the main file, as Bun's own import does", async () => {
    const result = await mixedPair(
      `import text from "dual" with { type: "text" };\nimport { url, marker } from "dual";\nexport { text, url, marker };\n`,
      `specifier => (specifier === "dual" ? { key: dir + "/node_modules/dual/module.js?omp-context=1" } : null)`,
      {
        files: {
          "node_modules/dual/package.json": JSON.stringify({ name: "dual", main: "main.js", module: "module.js" }),
          "node_modules/dual/main.js": marked("main.js"),
          "node_modules/dual/module.js": marked("module.js"),
        },
        fields: ", marker: ns?.marker ?? null",
      },
    );
    const twin = result.twin();
    expect(twin.record).toEqual({
      text: marked("main.js"),
      url: "file://<dir>/node_modules/dual/main.js",
      error: null,
      marker: "main.js",
    });
    const cap = result.cap();
    const { resolves: _resolves, ...imports } = cap.record;
    expect(imports).toEqual({ ...twin.record, loads: [`<dir>/m.mjs?${Q}`] });
    expect(cap.exitCode).toBe(0);
  });

  // A new error on each call, so that each rejection shows which call made it.
  const throwingHook = `
    const hookCalls = [];
    Bun.plugin({
      name: "thrower",
      setup(build) {
        build.onResolve({ filter: /^\\.\\/fails\\.js$/ }, () => {
          hookCalls.push(hookCalls.length + 1);
          throw new Error("the hook throws, call " + hookCalls.length);
        });
      },
    });
  `;
  const rejections = `first: first?.message ?? null, second: second?.message ?? null, same: first !== undefined && first === second`;

  for (const [order, module] of Object.entries({
    "typed request first": `import text from "./fails.js" with { type: "text" };\nimport * as ns from "./fails.js";\nexport { text, ns };\n`,
    "untyped request first": `import * as ns from "./fails.js";\nimport text from "./fails.js" with { type: "text" };\nexport { text, ns };\n`,
  })) {
    test(`a path whose resolution fails, which a module under the key requests in two forms, ${order}: two imports of the module started together get one hook call and one rejection, as on Bun's own import`, async () => {
      const result = await pair({
        "fails.js": G,
        "m.mjs": module,
        "twin.mjs": `
          import { report } from "./observe.mjs";
          ${throwingHook}
          const [first, second] = (await Promise.allSettled([import(import.meta.dir + "/m.mjs"), import(import.meta.dir + "/m.mjs")])).map(settled => settled.reason);
          report({ ${rejections}, hookCalls: hookCalls.length });
        `,
        "cap.mjs": `${capPrelude}
          import { callsOf, makeTable, report } from "./observe.mjs";
          ${throwingHook}
          registerLoad(makeTable());
          const [first, second] = (await Promise.allSettled([import(import.meta.dir + "/m.mjs?omp-context=1"), import(import.meta.dir + "/m.mjs?omp-context=1")])).map(settled => settled.reason);
          report({ ${rejections}, hookCalls: hookCalls.length, resolves: callsOf("resolve"), loaded: [...new Set(callsOf("load").map(call => call.key))] });
        `,
      });
      const twin = result.twin();
      expect(twin.record).toEqual({
        first: "the hook throws, call 1",
        second: "the hook throws, call 1",
        same: true,
        hookCalls: 1,
      });
      const cap = result.cap();
      // Each of the two imports may fetch the module, so its load is not counted.
      expect(cap.record).toEqual({ ...twin.record, resolves: [], loaded: [`<dir>/m.mjs?${Q}`] });
      expect(cap.exitCode).toBe(0);
    });
  }

  for (const [order, [firstForm, secondForm]] of Object.entries({
    "untyped import first": [`import("./fails.js")`, `import("./fails.js", { with: { type: "text" } })`],
    "typed import first": [`import("./fails.js", { with: { type: "text" } })`, `import("./fails.js")`],
  })) {
    test(`a path whose resolution fails, which a module under the key imports by import() in two forms one after the other, ${order}: each import calls the hook and rejects with its own error, as Bun's own import does`, async () => {
      const result = await pair({
        "fails.js": G,
        "m.mjs": `let first, second;\ntry {\n  await ${firstForm};\n} catch (error) {\n  first = error;\n}\ntry {\n  await ${secondForm};\n} catch (error) {\n  second = error;\n}\nexport const out = { ${rejections} };\n`,
        "twin.mjs": `
          import { report } from "./observe.mjs";
          ${throwingHook}
          const { out } = await import(import.meta.dir + "/m.mjs");
          report({ ...out, hookCalls: hookCalls.length });
        `,
        "cap.mjs": `${capPrelude}
          import { callsOf, makeTable, report } from "./observe.mjs";
          ${throwingHook}
          registerLoad(makeTable());
          const { out } = await import(import.meta.dir + "/m.mjs?omp-context=1");
          report({ ...out, hookCalls: hookCalls.length, resolves: callsOf("resolve"), loads: callsOf("load").map(call => call.key) });
        `,
      });
      const twin = result.twin();
      expect(twin.record).toEqual({
        first: "the hook throws, call 1",
        second: "the hook throws, call 2",
        same: false,
        hookCalls: 2,
      });
      const cap = result.cap();
      expect(cap.record).toEqual({ ...twin.record, resolves: [], loads: [`<dir>/m.mjs?${Q}`] });
      expect(cap.exitCode).toBe(0);
    });
  }
});

const X = `export default import.meta.url;\n`;

test.concurrent(
  "a typed request of a key whose user hook answers JavaScript code: the code runs under the key as a numbered text that table.compiled gets, and its import() asks resolve with a site of that number",
  async () => {
    const code = `export const url = import.meta.url;\nexport const later = () => import("./x.mjs");\n`;
    const hook = `
      Bun.plugin({
        name: "typed code",
        setup(build) {
          build.onLoad({ filter: /\\/g\\.mjs$/ }, () => ({ contents: ${JSON.stringify(code)}, loader: "js" }));
        },
      });
    `;
    const result = await pair({
      "g.mjs": `export const url = "disk";\nexport const later = () => null;\n`,
      "x.mjs": X,
      "twin.mjs": `
        import { report } from "./observe.mjs";
        ${hook}
        const ns = await import(import.meta.dir + "/g.mjs", { with: { type: "js" } });
        report({ url: ns.url, later: (await ns.later()).default });
      `,
      "cap.mjs": `${capPrelude}
        import { callsOf, makeTable, report } from "./observe.mjs";
        ${hook}
        registerLoad(makeTable());
        const ns = await import(import.meta.dir + "/g.mjs?omp-context=1", { with: { type: "js" } });
        report({ url: ns.url, later: (await ns.later()).default, sites: callsOf("site"), compiled: callsOf("compiled"), loads: callsOf("load") });
      `,
    });
    const twin = result.twin();
    expect(twin.record).toEqual({ url: "file://<dir>/g.mjs", later: "file://<dir>/x.mjs" });
    const cap = result.cap();
    expect(cap.record).toEqual({
      url: `file://<dir>/g.mjs?${Q}`,
      later: "file://<dir>/x.mjs",
      sites: [{ specifier: "./x.mjs", site: { text: 1, line: 2, column: 28 } }],
      compiled: [{ key: `<dir>/g.mjs?${Q}`, text: 1, source: code, reach: ["import", "js"] }],
      loads: [],
    });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "a typed request of a key with type js and no hook decision runs the file under the key: import.meta.url and a stack trace show the key, table.compiled gets its text, and its import() asks resolve with a site of that text's number",
  async () => {
    const source = `export const url = import.meta.url;\nexport const stack = new Error().stack;\nexport const later = () => import("./x.mjs");\n`;
    const result = await pair({
      "g.mjs": source,
      "x.mjs": X,
      "twin.mjs": `
        import { report, topFrame } from "./observe.mjs";
        const ns = await import(import.meta.dir + "/g.mjs", { with: { type: "js" } });
        report({ url: ns.url, at: topFrame(ns.stack), later: (await ns.later()).default });
      `,
      "cap.mjs": `${capPrelude}
        import { callsOf, makeTable, report, topFrame } from "./observe.mjs";
        registerLoad(makeTable());
        const ns = await import(import.meta.dir + "/g.mjs?omp-context=1", { with: { type: "js" } });
        report({ url: ns.url, at: topFrame(ns.stack), later: (await ns.later()).default, sites: callsOf("site"), compiled: callsOf("compiled"), loads: callsOf("load") });
      `,
    });
    const twin = result.twin();
    expect(twin.record).toMatchObject({
      url: "file://<dir>/g.mjs",
      at: { file: "<dir>/g.mjs", line: 2 },
      later: "file://<dir>/x.mjs",
    });
    const cap = result.cap();
    expect(cap.record).toEqual({
      url: `file://<dir>/g.mjs?${Q}`,
      at: { ...(twin.record.at as Rec), file: `<dir>/g.mjs?${Q}` },
      later: "file://<dir>/x.mjs",
      sites: [{ specifier: "./x.mjs", site: { text: 1, line: 3, column: 28 } }],
      compiled: [{ key: `<dir>/g.mjs?${Q}`, text: 1, source, reach: ["import", "js"] }],
      loads: [],
    });
    expect(cap.exitCode).toBe(0);
  },
);

// The hook answers a.mjs and b.mjs with JavaScript code in place of the file's bytes, and the capability child's table
// answers `load` with the user decision it is given, as the fork's loadForLoad does: a null answer would read the file
// and drop the hook's content. The content and the hook calls are asserted before the count of `load` calls.
test.concurrent(
  "a user onLoad hook that supplies content other than the file's bytes runs for each keyed typed import, which gets the hook's content with the native twin's value and hook calls, and the table's load is not asked",
  async () => {
    const hook = `
      const hookCalls = [];
      Bun.plugin({
        name: "typed content",
        setup(build) {
          build.onLoad({ filter: /\\/[ab]\\.mjs$/ }, args => {
            hookCalls.push(args.path);
            const name = args.path.endsWith("/a.mjs") ? "a" : "b";
            return { contents: 'export default { from: "hook ' + name + '" };', loader: "js" };
          });
        },
      });
    `;
    const imports = JSON.stringify([
      ["a.mjs", "text"],
      ["b.mjs", "json"],
    ]);
    const result = await pair({
      "a.mjs": `export default { from: "file a" };\n`,
      "b.mjs": `export default { from: "file b" };\n`,
      "twin.mjs": `
        import { report } from "./observe.mjs";
        ${hook}
        const got = [];
        for (const [file, type] of ${imports}) got.push((await import(import.meta.dir + "/" + file, { with: { type } })).default);
        report({ got, hookCalls });
      `,
      "cap.mjs": `${capPrelude}
        import { callsOf, makeTable, report } from "./observe.mjs";
        ${hook}
        registerLoad(makeTable({ load: (key, user) => user }));
        const got = [];
        for (const [file, type] of ${imports}) got.push((await import(import.meta.dir + "/" + file + "?omp-context=1", { with: { type } })).default);
        report({ got, hookCalls, loads: callsOf("load").map(call => call.key) });
      `,
    });
    const twin = result.twin();
    expect(twin.record).toEqual({
      got: [{ from: "hook a" }, { from: "hook b" }],
      hookCalls: ["<dir>/a.mjs", "<dir>/b.mjs"],
    });
    const cap = result.cap();
    const { loads, ...served } = cap.record;
    expect(served).toEqual(twin.record);
    expect(loads).toEqual([]);
    expect(cap.exitCode).toBe(0);
  },
);

function once<T>(fn: () => Promise<T>): () => Promise<T> {
  let promise: Promise<T> | undefined;
  return () => (promise ??= fn());
}

// No import, export, module, exports or require: the module type alone decides whether the text runs as CommonJS,
// where `arguments` is the wrapper's, or as an ES module.
const neutral = "globalThis.ran.push(typeof arguments);\n";

describe.concurrent("a typed request of a key with a JavaScript type and no hook decision", () => {
  const packages: [string, string, Record<string, string>][] = [
    ["untyped", "with no type", {}],
    ["module", "of type module", { type: "module" }],
    ["commonjs", "of type commonjs", { type: "commonjs" }],
  ];
  // Each file's extension and the type attribute that imports it, which names the loader Bun compiles it with. A .txt
  // has no JavaScript loader of its own, so only the type makes Bun read its package's type for it.
  const subjects: [string, string][] = [
    [".js", "js"],
    [".cjs", "js"],
    [".ts", "ts"],
    [".tsx", "tsx"],
    [".txt", "js"],
  ];
  const files: Record<string, string> = {};
  const requests: [string, string][] = [];
  for (const [dir, , type] of packages) {
    files[`${dir}/package.json`] = JSON.stringify({ name: dir, ...type });
    for (const [ext, attribute] of subjects) {
      files[`${dir}/subject${ext}`] = neutral;
      requests.push([`${dir}/subject${ext}`, attribute]);
    }
  }
  /** A child's code that imports each file with its type in turn: what its text pushed and its namespace's names, or what it threw. */
  const importEach = (suffix: string) => `
    const out = {};
    for (const [name, type] of ${JSON.stringify(requests)}) {
      globalThis.ran = [];
      const error = await capture(async () => {
        const ns = await import(import.meta.dir + "/" + name + ${JSON.stringify(suffix)}, { with: { type } });
        out[name] = { ran: globalThis.ran, names: Object.keys(ns) };
      });
      if (error) out[name] = { error };
    }
  `;
  const types = once(() =>
    pair({
      ...files,
      "twin.mjs": `
        import { capture, report } from "./observe.mjs";
        ${importEach("")}
        report(out);
      `,
      "cap.mjs": `${capPrelude}
        import { callsOf, capture, makeTable, report } from "./observe.mjs";
        registerLoad(makeTable());
        ${importEach("?" + Q)}
        report({ out, compiled: callsOf("compiled") });
      `,
    }),
  );

  for (const [dir, label] of packages) {
    for (const [ext, attribute] of subjects) {
      test(`a typed import with type ${attribute} of a neutral ${ext} in a package ${label} runs under the key with the module type of Bun's own import with that type, and table.compiled gets its text`, async () => {
        const name = `${dir}/subject${ext}`;
        const key = `<dir>/${name}?${Q}`;
        const result = await types();
        const twin = result.twin();
        expect(twin.record[name]).toMatchObject({ ran: [expect.any(String)] });
        const cap = result.cap();
        expect((cap.record.out as Rec)[name]).toEqual(twin.record[name]);
        expect((cap.record.compiled as Rec[]).filter(call => call.key === key)).toEqual([
          { key, text: 1, source: neutral, reach: ["import", attribute] },
        ]);
        expect(cap.exitCode).toBe(0);
      });
    }
  }
});

describe("require-route typed native continuation", () => {
  for (const route of ["no hook", "hook ES text", "hook CommonJS text"] as const) {
    for (const reach of ["require", "import"] as const) {
      for (const wrapper of [false, true]) {
        for (const extension of [false, true]) {
          for (const loader of ["js", "jsx", "ts", "tsx"] as const) {
            test(`${route}, ${reach}, type ${loader}, ${wrapper ? "custom" : "default"} Module.wrapper, ${extension ? "replaced" : "native"} Module._extensions: native body, identity, compiled by and invalid text`, async () => {
              const body =
                route === "hook ES text"
                  ? `globalThis.__typedBodies++;\nexport default globalThis.__typedValue;\n`
                  : `globalThis.__typedBodies++;\nmodule.exports = globalThis.__typedValue;\n`;
              const broken = `module.exports = (;\n`;
              const scripts = (cap: boolean) => `
                import Module, { createRequire } from "node:module";
                import { callsOf, makeTable, report } from "./observe.mjs";
                const require = createRequire(import.meta.url);
                const file = import.meta.dir + "/subject.js";
                const bad = import.meta.dir + "/broken.js";
                const handled = [];
                const hooks = [];
                globalThis.__typedBodies = 0;
                globalThis.__typedWrappers = 0;
                globalThis.__typedValue = { nested: { x: 1 } };
                ${wrapper ? `Module.wrapper = ["(function(exports,require,module,__filename,__dirname){globalThis.__typedWrappers++;\\n", "\\n})"];` : ""}
                ${extension ? `Module._extensions[".js"] = function(module, filename) { handled.push(filename); module.exports = globalThis.__typedValue; };` : ""}
                ${
                  route === "no hook"
                    ? ""
                    : `
                  Bun.plugin({
                    name: "typed-route",
                    setup(build) {
                      build.onLoad({ filter: /(?:subject|broken)\\.js$/ }, args => {
                        hooks.push(args.path);
                        return { contents: args.path === bad ? ${JSON.stringify(broken)} : ${JSON.stringify(body)}, loader: ${JSON.stringify(loader)} };
                      });
                    },
                  });
                `
                }
                ${cap ? "registerLoad(makeTable());" : ""}
                const id = file + ${JSON.stringify(cap ? "?" + Q : "")};
                const badId = bad + ${JSON.stringify(cap ? "?" + Q : "")};
                const load = async path => ${
                  reach === "require"
                    ? `require(path, { type: ${JSON.stringify(loader)} })`
                    : `(await import(path, { with: { type: ${JSON.stringify(loader)} } })).default`
                };
                const first = await load(id);
                const second = await load(id);
                let wrong;
                try { const value = await load(badId); wrong = { accepted: value === globalThis.__typedValue }; }
                catch (error) { wrong = { name: error.name }; }
                const outcome = {
                  value: first ?? null,
                  token: first === globalThis.__typedValue,
                  nested: first?.nested === globalThis.__typedValue.nested,
                  same: first === second,
                  bodies: globalThis.__typedBodies,
                  wrappers: globalThis.__typedWrappers,
                  handled,
                  hooks,
                  wrong,
                };
                report({ outcome${cap ? ', loads: callsOf("load"), compiled: callsOf("compiled").map(({ source, reach }) => ({ source, reach }))' : ""} });
              `;
              const result = await pair({
                "package.json": `{"type":"commonjs"}`,
                "subject.js": body,
                "broken.js": broken,
                "twin.mjs": scripts(false),
                "cap.mjs": capPrelude + scripts(true),
              });
              const twin = result.twin();
              expect(twin.exitCode).toBe(0);
              const cap = result.cap();
              expect(cap.record.outcome).toEqual(twin.record.outcome);
              expect(cap.record.loads).toEqual([]);
              expect(cap.record.compiled).toEqual(
                route === "no hook" && reach === "require" && extension
                  ? []
                  : [{ source: body, reach: [reach, loader] }],
              );
              expect(cap.exitCode).toBe(0);
            });
          }
        }
      }
    }
  }
});

require("./hook-answer-matrix").hookAnswerCells("mixed-form");
