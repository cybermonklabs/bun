// key-split: a key that a load made splits at the load query at its end, so a file whose real path holds `?` keeps
// that path under its key, also after the load is dropped: in loading, resolution, `import.meta`, `require.cache`,
// stack traces and messages. A load makes a key when its table answers it or when a `bun:loader` function is given
// it, and the text after the key's final `?` is a query that a load of the realm registered. Every other string
// splits at its first `?`, as Bun's own loading splits it: a specifier that a source writes, a key that no load made,
// a table's answer whose final query no load registered, and every key of a realm where no load registered a query.
// A specifier that a source writes and that equals a key a load made names that key's file. `registerLoad` refuses a
// query that holds `?`.
//
// Native Bun cannot load a file whose real path holds `?`, so a native twin runs the same files under a directory
// whose name holds no `?` (`qx` for `q?x`), with no table registered, and the capability child reaches `q?x`; each
// runs in its own process. An entry module with no `?` in its path reaches the files of either tree through a `?`-free
// link, as the loader reaches them. A `bun:loader` function has no native reach: its case makes the same call on `qx`
// as its control.
import { describe, expect, test } from "bun:test";
import { bunEnv, bunExe, tempDir } from "harness";
import { officialTwinExe } from "./hook-answer-matrix";
import { symlinkSync } from "node:fs";
import { join } from "node:path";

const Q = "mtime=1";

const observe = String.raw`
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
const dir = import.meta.dir;
export const Q = "mtime=1";
export const calls = [];
export const callsOf = fn => calls.filter(call => call.fn === fn);
export function rel(value) {
  return JSON.parse(JSON.stringify(value ?? null, (_, v) => (typeof v === "string" ? v.replaceAll(dir, "<dir>") : v)));
}
export function report(record) {
  console.log(JSON.stringify(rel(record)));
}
// The file of each frame of the stack of error that runs a file of either tree.
export function frames(error) {
  const out = [];
  for (const line of String(error?.stack ?? "").split("\n")) {
    const match = /^\s*at (?:.* \()?(\/.*?):\d+:\d+\)?$/.exec(line);
    if (match && (match[1].includes("/qx/") || match[1].includes("/q?x/"))) out.push(match[1]);
  }
  return out;
}
export function thrown(error) {
  return { name: error?.name ?? null, message: String(error?.message ?? error), at: frames(error)[0] ?? null };
}
export async function capture(fn) {
  try {
    await fn();
    return null;
  } catch (error) {
    return thrown(error);
  }
}
// resolve answers each relative or bare request whose specifier holds no "?", but a builtin's, this file's and a
// missing file's, with the key, under the table's first query, of its file: for a relative request the real path of
// the file beside the referrer, read without Bun's resolution, which would run the user's resolve hooks a time that
// native Bun does not; for a bare request what Bun's own resolution gives from the referrer. It leaves every other
// request to Bun. load leaves every key to Bun's own read.
export function makeTable(spec = {}) {
  const queries = spec.queries ?? [Q];
  const own = specifier =>
    specifier.startsWith("node:") ||
    specifier.startsWith("/") ||
    specifier.includes("?") ||
    specifier === "./observe.mjs" ||
    specifier.includes("missing");
  return {
    queries,
    boundModule: {},
    resolve(specifier, referrer, type, user, mode) {
      calls.push({ fn: "resolve", specifier, referrer, mode });
      if (own(specifier)) return null;
      const file = specifier.startsWith(".")
        ? realpathSync(resolve(dirname(referrer), specifier))
        : createRequire(referrer).resolve(specifier);
      return { key: file + "?" + queries[0] };
    },
    load(key) {
      calls.push({ fn: "load", key });
      return null;
    },
    require(key) {
      calls.push({ fn: "require", key });
      return createRequire(key.slice(0, key.lastIndexOf("?")));
    },
    compiled(key) {
      calls.push({ fn: "compiled", key });
    },
    keyOf(path) {
      calls.push({ fn: "keyOf", path });
      return null;
    },
    builtin: () => false,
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

/** The `?` directory `q?x`, its `?`-free twin `qx`, and a `?`-free link to each. */
const LINKS = { link: "q?x", linkx: "qx" };

/** `tree` under `q?x` and under `qx`. */
function trees(tree: Record<string, string>): Record<string, string> {
  const files: Record<string, string> = {};
  for (const [name, text] of Object.entries(tree)) {
    files[`q?x/${name}`] = text;
    files[`qx/${name}`] = text;
  }
  return files;
}

/** The entry module `<name>-twin.mjs`, which reaches `qx` through `linkx`, and `<name>-cap.mjs`, which reaches `q?x`. */
function entries(name: string, text: (link: string) => string): Record<string, string> {
  return { [`${name}-twin.mjs`]: text("linkx"), [`${name}-cap.mjs`]: text("link") };
}

/** Runs twin.mjs and cap.mjs at once, or cap.mjs alone; each getter throws what its child threw. */
async function children(files: Record<string, string>, links: Record<string, string> = {}, twin = true) {
  using dir = tempDir("key-split", { "observe.mjs": observe, ...files });
  for (const [link, target] of Object.entries(links)) symlinkSync(join(String(dir), target), join(String(dir), link));
  const [t, c] = await Promise.allSettled([
    twin ? run(String(dir), "twin.mjs", await officialTwinExe()) : Promise.resolve(undefined),
    run(String(dir), "cap.mjs"),
  ]);
  const settled = <T>(result: PromiseSettledResult<T>) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  };
  return { twin: () => settled(t)!, cap: () => settled(c), dir: String(dir) };
}

function once<T>(fn: () => Promise<T>): () => Promise<T> {
  let promise: Promise<T> | undefined;
  return () => (promise ??= fn());
}

/** A twin's value with `qx` read as `q?x`: a path's `?` as it is, a file URL's as `%3F`. */
function asQuestion<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value).replaceAll("file://<dir>/qx/", "file://<dir>/q%3Fx/").replaceAll("<dir>/qx/", "<dir>/q?x/"),
  );
}

const key = (path: string, query = Q) => `${path}?${query}`;

describe.concurrent(
  "a file under a ? directory, reached through a ?-free link and by its real path, under the keys its load made",
  () => {
    const tree: Record<string, string> = {
      "deep/a.mjs": [
        `import { createRequire } from "node:module";`,
        `import { fileURLToPath } from "node:url";`,
        `import sibling from "./b.mjs";`,
        `import pkg from "pkg";`,
        `globalThis.evaluations = (globalThis.evaluations ?? 0) + 1;`,
        `export const meta = {`,
        `  url: import.meta.url,`,
        `  path: import.meta.path,`,
        `  dir: import.meta.dir,`,
        `  file: import.meta.file,`,
        `  fromURL: fileURLToPath(import.meta.url),`,
        `};`,
        `export const resolved = { relative: import.meta.resolve("./b.mjs"), bare: import.meta.resolve("pkg") };`,
        `const created = createRequire(import.meta.url);`,
        `export const required = { resolved: created.resolve("./req.cjs"), outside: created("../../outside.cjs") };`,
        `export const imports = {`,
        `  sibling,`,
        `  pkg,`,
        `  literal: (await import("./b.mjs")).default,`,
        `  computed: (await import(["./b", "mjs"].join("."))).default,`,
        `  evaluated: (await eval('import("../../outside.mjs")')).default,`,
        `};`,
        `export function boom() {`,
        `  throw new Error("boom");`,
        `}`,
        `export async function missing() {`,
        `  await import("./missing.mjs");`,
        `}`,
        ``,
      ].join("\n"),
      // Reaches a.mjs by its real path: a relative import from a file under the same `?` directory.
      "deep/g.mjs": `import * as a from "./a.mjs";\nexport { a };\n`,
      "deep/b.mjs": `export default import.meta.path;\n`,
      "deep/req.cjs": `module.exports = "req";\n`,
      "deep/c.cjs": [
        `globalThis.commonJSEvaluations = (globalThis.commonJSEvaluations ?? 0) + 1;`,
        `let error;`,
        `try {`,
        `  throw new Error("in c");`,
        `} catch (e) {`,
        `  error = e;`,
        `}`,
        `module.exports = { filename: __filename, dirname: __dirname, error };`,
        ``,
      ].join("\n"),
      "deep/data.json": `{ "marker": "data" }\n`,
      // Graph files that import and require a string they are given, from the load's own texts.
      "deep/again.mjs": `export const importAgain = async key => (await import(key)).default;\n`,
      "deep/again.cjs": `module.exports = key => require(key);\n`,
      "typed/package.json": `{ "name": "typed", "type": "commonjs" }\n`,
      "typed/n.js": `globalThis.neutral = typeof arguments;\n`,
      "node_modules/pkg/package.json": `{ "name": "pkg", "main": "index.mjs" }\n`,
      "node_modules/pkg/index.mjs": `export default import.meta.path;\n`,
    };
    const entry = (link: string) => `
    import { createRequire } from "node:module";
    import { capture, frames } from "./observe.mjs";
    const viaLink = await import("./${link}/deep/a.mjs");
    const fromSibling = (await import("./${link}/deep/g.mjs")).a;
    export const commonJS = (await import("./${link}/deep/c.cjs")).default;
    const data = (await import("./${link}/deep/data.json")).default;
    await import("./${link}/typed/n.js");
    export const importAgain = (await import("./${link}/deep/again.mjs")).importAgain;
    export const requireAgain = (await import("./${link}/deep/again.cjs")).default;
    const missing = await capture(() => viaLink.missing());
    export const reached = {
      same: viaLink === fromSibling,
      evaluations: globalThis.evaluations,
      meta: viaLink.meta,
      resolved: viaLink.resolved,
      required: viaLink.required,
      imports: viaLink.imports,
      error: await capture(() => viaLink.boom()),
      missingName: missing?.name ?? null,
      missingMessage: missing?.message ?? null,
      commonJS: {
        cacheKeys: Object.keys(createRequire(import.meta.url).cache).filter(key => key.includes("/c.cjs")),
        filename: commonJS.filename,
        dirname: commonJS.dirname,
        at: frames(commonJS.error)[0] ?? null,
      },
      data,
      neutral: globalThis.neutral,
    };
  `;
    // Host code and graph files of the load import again and require the key of c.cjs that its load made, whose first-`?`
    // cut names the existing file q; then host code imports and requires the same string under the query mtime=2, which
    // a live load holds but under which no load made that key.
    const host = (entryFile: string) => `
    const { reached, commonJS, importAgain, requireAgain } = await import(import.meta.dir + "/${entryFile}");
    const requireHere = createRequire(import.meta.url);
    const madeKey = reached.commonJS.cacheKeys[0];
    const again = {
      imported: (await import(madeKey)).default === commonJS,
      required: requireHere(madeKey) === commonJS,
      importedByGraph: (await importAgain(madeKey)) === commonJS,
      requiredByGraph: requireAgain(madeKey) === commonJS,
      evaluations: globalThis.commonJSEvaluations,
    };
    const unmadeKey = import.meta.dir + "/q?x/deep/c.cjs?mtime=2";
    const unmade = { imported: (await import(unmadeKey)).default, required: requireHere(unmadeKey).default };
  `;
    const shared = once(() =>
      children(
        {
          ...trees(tree),
          ...entries("entry", entry),
          "q": `export default "q file";\n`,
          "outside.cjs": `module.exports = "outside cjs";\n`,
          "outside.mjs": `export default "outside mjs";\n`,
          "twin.mjs": `
          import { createRequire } from "node:module";
          import { report } from "./observe.mjs";
          ${host("entry-twin.mjs")}
          // The string that the capability child's load makes, which native Bun cuts at its first "?".
          const madeString = (await import(import.meta.dir + "/q?x/deep/c.cjs?mtime=1")).default;
          report({ ...reached, again, unmade, madeString });
        `,
          "cap.mjs": `
          import { registerLoad } from "bun:loader";
          import { createRequire } from "node:module";
          import { Q, callsOf, makeTable, report } from "./observe.mjs";
          registerLoad(makeTable({ queries: [Q, "mtime=2"] }));
          ${host("entry-cap.mjs?" + Q)}
          const underQuestion = callsOf("load").map(call => call.key).filter(key => key.includes("/q?x/"));
          const requests = callsOf("resolve")
            .filter(call => call.referrer.endsWith("/q?x/deep/a.mjs") || call.referrer.endsWith("/q?x/deep/g.mjs"))
            .map(call => call.specifier + " from " + call.referrer);
          report({
            ...reached,
            again,
            unmade,
            loadsOfA: underQuestion.filter(load => load.endsWith("/a.mjs?" + Q)),
            loads: [...new Set(underQuestion)].toSorted(),
            requests: [...new Set(requests)].toSorted(),
          });
        `,
        },
        LINKS,
      ),
    );

    test("an import through a ?-free link and a relative import by its real path, both answered by table.resolve, get one record, one evaluation and one load of its real path's key", async () => {
      const result = await shared();
      expect(result.twin().record).toMatchObject({ same: true, evaluations: 1 });
      const cap = result.cap();
      expect(cap.record).toMatchObject({ same: true, evaluations: 1 });
      expect(cap.record.loadsOfA).toEqual([key("<dir>/q?x/deep/a.mjs")]);
      expect(cap.record.loads).toEqual(
        [
          "<dir>/q?x/deep/a.mjs",
          "<dir>/q?x/deep/again.cjs",
          "<dir>/q?x/deep/again.mjs",
          "<dir>/q?x/deep/b.mjs",
          "<dir>/q?x/deep/c.cjs",
          "<dir>/q?x/deep/data.json",
          "<dir>/q?x/deep/g.mjs",
          "<dir>/q?x/node_modules/pkg/index.mjs",
          "<dir>/q?x/typed/n.js",
        ].map(path => key(path)),
      );
      expect(cap.exitCode).toBe(0);
    });

    test("import.meta.url, with the path's ? written as %3F, import.meta.path, import.meta.dir, import.meta.file and fileURLToPath(import.meta.url) give its real path", async () => {
      const result = await shared();
      expect(result.twin().record.meta).toEqual({
        url: "file://<dir>/qx/deep/a.mjs",
        path: "<dir>/qx/deep/a.mjs",
        dir: "<dir>/qx/deep",
        file: "a.mjs",
        fromURL: "<dir>/qx/deep/a.mjs",
      });
      const cap = result.cap();
      expect(cap.record.meta).toEqual({
        url: key("file://<dir>/q%3Fx/deep/a.mjs"),
        path: "<dir>/q?x/deep/a.mjs",
        dir: "<dir>/q?x/deep",
        file: "a.mjs",
        fromURL: "<dir>/q?x/deep/a.mjs",
      });
      expect(cap.exitCode).toBe(0);
    });

    test("import.meta.resolve and createRequire(import.meta.url) resolve from its real path", async () => {
      const result = await shared();
      const twin = result.twin();
      expect({ resolved: twin.record.resolved, required: twin.record.required }).toEqual({
        resolved: { relative: "file://<dir>/qx/deep/b.mjs", bare: "file://<dir>/qx/node_modules/pkg/index.mjs" },
        required: { resolved: "<dir>/qx/deep/req.cjs", outside: "outside cjs" },
      });
      const cap = result.cap();
      expect({ resolved: cap.record.resolved, required: cap.record.required }).toEqual(
        asQuestion({ resolved: twin.record.resolved, required: twin.record.required }),
      );
      expect(cap.exitCode).toBe(0);
    });

    test("a relative static import, an import() with a literal and with a computed specifier, and the sibling's import of it go through table.resolve with the importer's real path; an import() from eval resolves from its real path", async () => {
      const result = await shared();
      const twin = result.twin();
      expect(twin.record.imports).toMatchObject({
        sibling: "<dir>/qx/deep/b.mjs",
        literal: "<dir>/qx/deep/b.mjs",
        computed: "<dir>/qx/deep/b.mjs",
        evaluated: "outside mjs",
      });
      const cap = result.cap();
      expect(cap.record.imports).toEqual(asQuestion(twin.record.imports));
      expect(cap.record.requests).toEqual([
        "./a.mjs from <dir>/q?x/deep/g.mjs",
        "./b.mjs from <dir>/q?x/deep/a.mjs",
        "./missing.mjs from <dir>/q?x/deep/a.mjs",
        "node:module from <dir>/q?x/deep/a.mjs",
        "node:url from <dir>/q?x/deep/a.mjs",
        "pkg from <dir>/q?x/deep/a.mjs",
      ]);
      expect(cap.exitCode).toBe(0);
    });

    test("a bare import into the ? directory's own node_modules", async () => {
      const result = await shared();
      expect(result.twin().record.imports).toMatchObject({ pkg: "<dir>/qx/node_modules/pkg/index.mjs" });
      const cap = result.cap();
      expect(cap.record.imports).toMatchObject({ pkg: "<dir>/q?x/node_modules/pkg/index.mjs" });
      expect(cap.record.requests).toContain("pkg from <dir>/q?x/deep/a.mjs");
      expect(cap.exitCode).toBe(0);
    });

    test("the stack and message of an error thrown in it, and Bun's message for a missing import from it, name its key", async () => {
      const result = await shared();
      const twin = result.twin();
      expect(twin.record.error).toEqual({ name: "Error", message: "boom", at: "<dir>/qx/deep/a.mjs" });
      expect(twin.record.missingName).toEqual(expect.any(String));
      expect(twin.record.missingMessage).toEqual(expect.stringContaining("<dir>/qx/deep/a.mjs"));
      const cap = result.cap();
      expect(cap.record.error).toEqual({ name: "Error", message: "boom", at: key("<dir>/q?x/deep/a.mjs") });
      expect(cap.record.missingName).toBe(twin.record.missingName);
      expect(cap.record.missingMessage).toEqual(expect.stringContaining(key("<dir>/q?x/deep/a.mjs")));
      expect(cap.exitCode).toBe(0);
    });

    test("a keyed CommonJS module under it: its require.cache key, __filename, __dirname and the stack of an error thrown in it", async () => {
      const result = await shared();
      expect(result.twin().record.commonJS).toEqual({
        cacheKeys: ["<dir>/qx/deep/c.cjs"],
        filename: "<dir>/qx/deep/c.cjs",
        dirname: "<dir>/qx/deep",
        at: "<dir>/qx/deep/c.cjs",
      });
      const cap = result.cap();
      expect(cap.record.commonJS).toEqual({
        cacheKeys: [key("<dir>/q?x/deep/c.cjs")],
        filename: "<dir>/q?x/deep/c.cjs",
        dirname: "<dir>/q?x/deep",
        at: key("<dir>/q?x/deep/c.cjs"),
      });
      expect(cap.exitCode).toBe(0);
    });

    test("a keyed JSON file and a neutral .js under it load from their real paths, the .js with its real path's package type", async () => {
      const result = await shared();
      const twin = result.twin();
      expect(twin.record.data).toEqual({ marker: "data" });
      expect(twin.record.neutral).toEqual(expect.any(String));
      const cap = result.cap();
      expect({ data: cap.record.data, neutral: cap.record.neutral }).toEqual({
        data: twin.record.data,
        neutral: twin.record.neutral,
      });
      expect(cap.exitCode).toBe(0);
    });

    test("host code's and graph files' import() and require() of the require.cache key that its load made get the load's one record, where native Bun's first-? cut of that string names another existing file", async () => {
      const result = await shared();
      const again = { imported: true, required: true, importedByGraph: true, requiredByGraph: true, evaluations: 1 };
      const twin = result.twin();
      expect(twin.record.again).toEqual(again);
      expect(twin.record.madeString).toBe("q file");
      const cap = result.cap();
      expect(cap.record.again).toEqual(again);
      expect(cap.exitCode).toBe(0);
    });

    test("the same string under a query that a live load holds but under which no load made that key splits at its first ?, as native", async () => {
      const result = await shared();
      const unmade = { imported: "q file", required: "q file" };
      expect(result.twin().record.unmade).toEqual(unmade);
      const cap = result.cap();
      expect(cap.record.unmade).toEqual(unmade);
      expect(cap.exitCode).toBe(0);
    });
  },
);

// A file named `q` beside the directory `q?x`: what a string cut at its first `?` reads.
const GUARD: Record<string, string> = {
  "q": `export default "q file";\nexport const path = import.meta.path;\nexport const url = import.meta.url;\n`,
  "q?x/a.ts": `export default "a.ts file";\nexport const path = import.meta.path;\nexport const url = import.meta.url;\n`,
};
const readOf = (specifier: string) =>
  `const read = await (async () => {\n  const ns = await import(${specifier});\n  return { value: ns.default, path: ns.path, url: ns.url };\n})();\n`;
const direct = `import.meta.dir + "/q?x/a.ts?" + Q`;
const readsQ = { value: "q file", path: "<dir>/q", url: key("file://<dir>/q?x/a.ts") };

test.concurrent(
  "with no load query registered in the realm, import() of /abs/q?x/a.ts?mtime=1 reads /abs/q as official Bun does",
  async () => {
    const result = await children({
      ...GUARD,
      "twin.mjs": `import { Q, report } from "./observe.mjs";\n${readOf(direct)}report(read);\n`,
      "cap.mjs": `import { capabilities } from "bun:loader";\nimport { Q, report } from "./observe.mjs";\n${readOf(direct)}report({ ...read, keyedLoad: capabilities.includes("keyed-load") });\n`,
    });
    expect(result.twin().record).toEqual(readsQ);
    const cap = result.cap();
    expect(cap.record).toEqual({ ...readsQ, keyedLoad: true });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "with only another load query registered, import() of /abs/q?x/a.ts?mtime=1 reads /abs/q as official Bun does",
  async () => {
    const result = await children({
      ...GUARD,
      "twin.mjs": `import { Q, report } from "./observe.mjs";\n${readOf(direct)}report(read);\n`,
      "cap.mjs": [
        `import { registerLoad } from "bun:loader";`,
        `import { Q, callsOf, makeTable, report } from "./observe.mjs";`,
        `registerLoad(makeTable({ queries: ["omp-context=1"] }));`,
        `${readOf(direct)}report({ ...read, loads: callsOf("load") });`,
      ].join("\n"),
    });
    expect(result.twin().record).toEqual(readsQ);
    const cap = result.cap();
    expect(cap.record).toEqual({ ...readsQ, loads: [] });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "a key that table.resolve answers whose final query no load registered, /abs/q?x/a.ts?omp-probe=1, reads /abs/q as official Bun does for that string, while a key under ? that ends in its load query reads its own file",
  async () => {
    const probe = `import.meta.dir + "/q?x/a.ts?omp-probe=1"`;
    const reads = `const read = ns => ({ value: ns.default, path: ns.path, url: ns.url });`;
    const result = await children({
      ...GUARD,
      "qx/a.ts": GUARD["q?x/a.ts"],
      // A file whose name is the whole key: what Bun would read if it kept that key as all path.
      "q?x/a.ts?omp-probe=1": `export default "whole-key file";\nexport const path = import.meta.path;\nexport const url = import.meta.url;\n`,
      // In turn, so that the realm holds the record of the key of ./keyed when Bun splits the key of ./probe.
      "p-entry.mjs": `export const keyed = await import("./keyed");\nexport const probe = await import("./probe");\n`,
      "twin.mjs": [
        `import { report } from "./observe.mjs";`,
        reads,
        `report({ keyed: read(await import(import.meta.dir + "/qx/a.ts")), probe: read(await import(${probe})) });`,
      ].join("\n"),
      "cap.mjs": [
        `import { registerLoad } from "bun:loader";`,
        `import { Q, callsOf, makeTable, report } from "./observe.mjs";`,
        reads,
        `const answers = { "./keyed": import.meta.dir + "/q?x/a.ts?" + Q, "./probe": ${probe} };`,
        `registerLoad({ ...makeTable(), resolve: specifier => (answers[specifier] ? { key: answers[specifier] } : null) });`,
        `const { keyed, probe } = await import(import.meta.dir + "/p-entry.mjs?" + Q);`,
        `report({ keyed: read(keyed), probe: read(probe), loads: callsOf("load").map(call => call.key) });`,
      ].join("\n"),
    });
    const probeRead = { value: "q file", path: "<dir>/q", url: "file://<dir>/q?x/a.ts?omp-probe=1" };
    expect(result.twin().record).toEqual({
      keyed: { value: "a.ts file", path: "<dir>/qx/a.ts", url: "file://<dir>/qx/a.ts" },
      probe: probeRead,
    });
    const cap = result.cap();
    expect(cap.record).toEqual({
      keyed: { value: "a.ts file", path: "<dir>/q?x/a.ts", url: key("file://<dir>/q%3Fx/a.ts") },
      probe: probeRead,
      loads: [key("<dir>/p-entry.mjs"), key("<dir>/q?x/a.ts")],
    });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "a key that a load made in a Worker's realm splits only there: the main realm reads the same string as native",
  async () => {
    const worker = (register: boolean) => `
    ${register ? `import { registerLoad } from "bun:loader";` : ""}
    import { Q, callsOf, makeTable, rel } from "./observe.mjs";
    ${register ? "registerLoad(makeTable());" : ""}
    const ns = await import(import.meta.dir + "/w-entry.mjs" + ${register ? '"?" + Q' : '""'});
    postMessage(rel({ value: ns.default, path: ns.path, url: ns.url, loads: callsOf("load").map(call => call.key) }));
  `;
    const main = (workerFile: string) => `
    import { Q, report } from "./observe.mjs";
    const worker = new Worker(import.meta.dir + "/${workerFile}");
    const { promise, resolve, reject } = Promise.withResolvers();
    worker.onmessage = event => resolve(event.data);
    worker.onerror = event => reject(event.error ?? new Error(event.message));
    const fromWorker = await promise;
    worker.terminate();
    ${readOf(direct)}
    report({ worker: fromWorker, main: read });
  `;
    const result = await children(
      {
        ...GUARD,
        "w-entry.mjs": `export { default, path, url } from "./linkq/a.ts";\n`,
        "twin-worker.mjs": worker(false),
        "cap-worker.mjs": worker(true),
        "twin.mjs": main("twin-worker.mjs"),
        "cap.mjs": main("cap-worker.mjs"),
      },
      { linkq: "q?x" },
    );
    expect(result.twin().record).toEqual({
      worker: { value: "q file", path: "<dir>/q", url: "file://<dir>/q?x/a.ts", loads: [] },
      main: readsQ,
    });
    const cap = result.cap();
    expect(cap.record).toEqual({
      worker: {
        value: "a.ts file",
        path: "<dir>/q?x/a.ts",
        url: key("file://<dir>/q%3Fx/a.ts"),
        loads: [key("<dir>/w-entry.mjs"), key("<dir>/q?x/a.ts")],
      },
      main: readsQ,
    });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "after its load is dropped, a key that the load made still splits at its load query, and host code's import() of it names its file",
  async () => {
    const reachD = (tree: string) => `
    const ns = await import(import.meta.dir + "/${tree}/deep/d.mjs?" + Q);
    const reached = { meta: ns.meta, resolved: ns.resolved, error: await capture(() => ns.boom()) };
  `;
    const result = await children({
      ...trees({
        "deep/d.mjs": [
          `export const meta = { url: import.meta.url, path: import.meta.path, dir: import.meta.dir };`,
          `export const resolved = import.meta.resolve("./b.mjs");`,
          `export function boom() {`,
          `  throw new Error("dropped");`,
          `}`,
          ``,
        ].join("\n"),
        "deep/b.mjs": `export default "b";\n`,
      }),
      "twin.mjs": `import { Q, capture, report } from "./observe.mjs";\n${reachD("qx")}\nreport(reached);\n`,
      "cap.mjs": [
        `import { makeModuleRecord, registerLoad } from "bun:loader";`,
        `import { Q, callsOf, capture, makeTable, report } from "./observe.mjs";`,
        `const drop = registerLoad(makeTable());`,
        `makeModuleRecord(import.meta.dir + "/q?x/deep/d.mjs?" + Q, null);`,
        `drop();`,
        reachD("q?x"),
        `report({ ...reached, loads: callsOf("load") });`,
      ].join("\n"),
    });
    const twin = result.twin();
    expect(twin.record).toMatchObject({
      meta: { url: key("file://<dir>/qx/deep/d.mjs"), path: "<dir>/qx/deep/d.mjs", dir: "<dir>/qx/deep" },
      resolved: "file://<dir>/qx/deep/b.mjs",
      error: { name: "Error", message: "dropped" },
    });
    const cap = result.cap();
    expect(cap.record).toEqual({ ...asQuestion(twin.record), loads: [] });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "after its table is dropped, a graph file's import() and require() and host code's require() of the require.cache key that its load made get the load's one record, and host code's require() of the same path under another query splits at its first ?, as native",
  async () => {
    const tree = {
      "deep/c.cjs": `globalThis.commonJSEvaluations = (globalThis.commonJSEvaluations ?? 0) + 1;\nmodule.exports = { filename: __filename };\n`,
      "deep/again.mjs": `export const importAgain = async key => (await import(key)).default;\n`,
      "deep/again.cjs": `module.exports = key => require(key);\n`,
    };
    const entry = (link: string) => `
    export const commonJS = (await import("./${link}/deep/c.cjs")).default;
    export const importAgain = (await import("./${link}/deep/again.mjs")).importAgain;
    export const requireAgain = (await import("./${link}/deep/again.cjs")).default;
  `;
    // `dropping` runs once the load has made the key of c.cjs and before anything reads it again. mtime=2 is a query
    // that the capability child's load registered but under which it made no key.
    const host = (entryFile: string, dropping: string) => `
    const { commonJS, importAgain, requireAgain } = await import(import.meta.dir + "/${entryFile}");
    const requireHere = createRequire(import.meta.url);
    const madeKey = Object.keys(requireHere.cache).find(key => key.includes("/c.cjs"));
    ${dropping}
    const again = {
      importedByGraph: (await importAgain(madeKey)) === commonJS,
      requiredByGraph: requireAgain(madeKey) === commonJS,
      required: requireHere(madeKey) === commonJS,
      evaluations: globalThis.commonJSEvaluations,
    };
    const unmade = requireHere(import.meta.dir + "/q?x/deep/c.cjs?mtime=2").default;
  `;
    const result = await children(
      {
        ...trees(tree),
        ...entries("d-entry", entry),
        "q": `export default "q file";\n`,
        "twin.mjs": [
          `import { createRequire } from "node:module";`,
          `import { report } from "./observe.mjs";`,
          host("d-entry-twin.mjs", ""),
          `report({ madeKey, again, unmade });`,
        ].join("\n"),
        "cap.mjs": [
          `import { registerLoad } from "bun:loader";`,
          `import { createRequire } from "node:module";`,
          `import { Q, calls, makeTable, report } from "./observe.mjs";`,
          `const drop = registerLoad(makeTable({ queries: [Q, "mtime=2"] }));`,
          host("d-entry-cap.mjs?" + Q, "drop();\nconst dropped = calls.length;"),
          `report({ madeKey, again, unmade, afterDrop: calls.slice(dropped) });`,
        ].join("\n"),
      },
      LINKS,
    );
    const again = { importedByGraph: true, requiredByGraph: true, required: true, evaluations: 1 };
    expect(result.twin().record).toEqual({ madeKey: "<dir>/qx/deep/c.cjs", again, unmade: "q file" });
    const cap = result.cap();
    expect(cap.record).toEqual({ madeKey: key("<dir>/q?x/deep/c.cjs"), again, unmade: "q file", afterDrop: [] });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "registerLoad with a query that holds ? throws a TypeError and registers none of its queries",
  async () => {
    const result = await children({
      "plain.mjs": `export default "plain";\n`,
      "twin.mjs": `import { Q, report } from "./observe.mjs";\nreport({ value: (await import(import.meta.dir + "/plain.mjs?" + Q)).default });\n`,
      "cap.mjs": [
        `import { registerLoad } from "bun:loader";`,
        `import { Q, callsOf, makeTable, report } from "./observe.mjs";`,
        `let error = null;`,
        `try {`,
        `  registerLoad(makeTable({ queries: [Q, "x?y"] }));`,
        `} catch (e) {`,
        `  error = { isTypeError: e instanceof TypeError, message: e.message };`,
        `}`,
        `const value = (await import(import.meta.dir + "/plain.mjs?" + Q)).default;`,
        `report({ error, value, loads: callsOf("load") });`,
      ].join("\n"),
    });
    expect(result.twin().record).toEqual({ value: "plain" });
    const cap = result.cap();
    expect(cap.record).toEqual({
      error: { isTypeError: true, message: expect.stringContaining('"x?y"') },
      value: "plain",
      loads: [],
    });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "a key of a query of another form that its load made splits as one of mtime: its import.meta, and host code's import() and require() of it",
  async () => {
    const entry = (link: string) => `import * as e from "./${link}/deep/e.mjs";\nexport { e };\n`;
    const host = (entryFile: string, made: string) => `
    const { e } = await import(import.meta.dir + "/${entryFile}");
    const made = import.meta.dir + "/${made}";
    const required = createRequire(import.meta.url)(made);
    const reached = { path: e.path, url: e.url, imported: (await import(made)) === e, required: required === e };
  `;
    const result = await children(
      {
        ...trees({ "deep/e.mjs": `export const path = import.meta.path;\nexport const url = import.meta.url;\n` }),
        ...entries("e-entry", entry),
        "twin.mjs": [
          `import { createRequire } from "node:module";`,
          `import { report } from "./observe.mjs";`,
          host("e-entry-twin.mjs", "qx/deep/e.mjs"),
          `report(reached);`,
        ].join("\n"),
        "cap.mjs": [
          `import { registerLoad } from "bun:loader";`,
          `import { createRequire } from "node:module";`,
          `import { callsOf, makeTable, report } from "./observe.mjs";`,
          `registerLoad(makeTable({ queries: ["owner=one"] }));`,
          host("e-entry-cap.mjs?owner=one", "q?x/deep/e.mjs?owner=one"),
          `report({ ...reached, loads: callsOf("load").map(call => call.key) });`,
        ].join("\n"),
      },
      LINKS,
    );
    const twin = result.twin();
    expect(twin.record).toEqual({
      path: "<dir>/qx/deep/e.mjs",
      url: "file://<dir>/qx/deep/e.mjs",
      imported: true,
      required: twin.record.required,
    });
    const cap = result.cap();
    expect(cap.record).toEqual({
      path: "<dir>/q?x/deep/e.mjs",
      url: "file://<dir>/q%3Fx/deep/e.mjs?owner=one",
      imported: true,
      required: twin.record.required,
      loads: ["<dir>/e-entry-cap.mjs?owner=one", "<dir>/q?x/deep/e.mjs?owner=one"],
    });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "a specifier that a source writes, ./a.mjs?v=1?mtime=1 or ./a.mjs?v=1?omp-context=1, loads a.mjs as official Bun does, from host code before the load starts, while it runs and after its table is dropped, and from a graph file of the load while it runs and after its table is dropped",
  async () => {
    // Each phase writes its own v, so that each import fetches anew.
    const read = `
    const forms = ["mtime=1", "omp-context=1"];
    const readAll = async (phase, load) => {
      const out = {};
      for (const form of forms) {
        const ns = await load("./a.mjs?v=" + phase + "?" + form);
        out[form] = { path: ns.path, url: ns.url };
      }
      return out;
    };
    const fromHost = phase => readAll(phase, specifier => import(specifier));
  `;
    const result = await children({
      "a.mjs": `export const path = import.meta.path;\nexport const url = import.meta.url;\n`,
      "graph.mjs": `export const load = specifier => import(specifier);\n`,
      "twin.mjs": [
        `import { report } from "./observe.mjs";`,
        read,
        `const before = await fromHost("before");`,
        `const graph = await import(import.meta.dir + "/graph.mjs");`,
        `const during = { host: await fromHost("during"), graph: await readAll("graph-during", graph.load) };`,
        `const after = { host: await fromHost("after"), graph: await readAll("graph-after", graph.load) };`,
        `report({ before, during, after });`,
      ].join("\n"),
      "cap.mjs": [
        `import { registerLoad } from "bun:loader";`,
        `import { Q, callsOf, makeTable, report } from "./observe.mjs";`,
        read,
        `const before = await fromHost("before");`,
        `const drop = registerLoad(makeTable({ queries: forms }));`,
        `const graph = await import(import.meta.dir + "/graph.mjs?" + Q);`,
        `const during = { host: await fromHost("during"), graph: await readAll("graph-during", graph.load) };`,
        `drop();`,
        `const after = { host: await fromHost("after"), graph: await readAll("graph-after", graph.load) };`,
        `report({ before, during, after, loads: callsOf("load").map(call => call.key) });`,
      ].join("\n"),
    });
    const official = (phase: string) =>
      Object.fromEntries(
        ["mtime=1", "omp-context=1"].map(form => [
          form,
          { path: "<dir>/a.mjs", url: `file://<dir>/a.mjs?v=${phase}?${form}` },
        ]),
      );
    const phases = {
      before: official("before"),
      during: { host: official("during"), graph: official("graph-during") },
      after: { host: official("after"), graph: official("graph-after") },
    };
    expect(result.twin().record).toEqual(phases);
    const cap = result.cap();
    expect(cap.record).toEqual({ ...phases, loads: [key("<dir>/graph.mjs")] });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "a graph CommonJS require of ./a.cjs?v=1?mtime=1 loads a.cjs as official Bun does, by the body's require while the load runs and after its table is dropped, and by requireWithOwner",
  async () => {
    const result = await children({
      "a.cjs": `module.exports = { filename: __filename };\n`,
      "g.cjs": `const load = v => require("./a.cjs?v=" + v + "?mtime=1");\nmodule.exports = { load, during: load("during") };\n`,
      "twin.mjs": [
        `import { createRequire } from "node:module";`,
        `import { report } from "./observe.mjs";`,
        `const g = (await import(import.meta.dir + "/g.cjs")).default;`,
        `const owned = createRequire(import.meta.dir + "/g.cjs")("./a.cjs?v=owned?mtime=1");`,
        `report({ during: g.during, owned, after: g.load("after") });`,
      ].join("\n"),
      "cap.mjs": [
        `import { registerLoad, requireWithOwner } from "bun:loader";`,
        `import { createRequire } from "node:module";`,
        `import { Q, callsOf, makeTable, report } from "./observe.mjs";`,
        `const drop = registerLoad(makeTable());`,
        `const g = (await import(import.meta.dir + "/g.cjs?" + Q)).default;`,
        `const given = [];`,
        `const owned = requireWithOwner(import.meta.dir + "/g.cjs?" + Q, createRequire(import.meta.dir + "/g.cjs"), "./a.cjs?v=owned?mtime=1", key => {`,
        `  given.push(key);`,
        `  return "from loadKey";`,
        `});`,
        `drop();`,
        `report({ during: g.during, owned, after: g.load("after"), given, loads: callsOf("load").map(call => call.key) });`,
      ].join("\n"),
    });
    const official = {
      during: { filename: "<dir>/a.cjs?v=during?mtime=1" },
      owned: { filename: "<dir>/a.cjs?v=owned?mtime=1" },
      after: { filename: "<dir>/a.cjs?v=after?mtime=1" },
    };
    expect(result.twin().record).toEqual(official);
    const cap = result.cap();
    expect(cap.record).toEqual({ ...official, given: [], loads: [key("<dir>/g.cjs")] });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "makeModuleRecord on a key under a ? directory: __filename and __dirname of the keyed CommonJS module, and Bun's own .js handler runs it under the key",
  async () => {
    const body = `let error;\ntry {\n  throw new Error("in r");\n} catch (e) {\n  error = e;\n}\nmodule.exports = { filename: __filename, dirname: __dirname, error };\n`;
    const result = await children({
      ...trees({ "deep/r.js": body }),
      "twin.mjs": [
        `import { createRequire } from "node:module";`,
        `import { frames, report } from "./observe.mjs";`,
        `const exports = createRequire(import.meta.url)(import.meta.dir + "/qx/deep/r.js");`,
        `report({ filename: exports.filename, dirname: exports.dirname, at: frames(exports.error)[0] ?? null });`,
      ].join("\n"),
      "cap.mjs": [
        `import Module from "node:module";`,
        `import { makeModuleRecord, registerLoad } from "bun:loader";`,
        `import { Q, callsOf, frames, makeTable, report } from "./observe.mjs";`,
        `registerLoad(makeTable());`,
        `const handler = Module._extensions[".js"];`,
        `const under = tree => {`,
        `  const record = makeModuleRecord(import.meta.dir + "/" + tree + "/deep/r.js?" + Q, null);`,
        `  handler(record, record.filename);`,
        `  const { filename, dirname, error } = record.exports;`,
        `  return { id: record.id, recordFilename: record.filename, filename, dirname, at: frames(error)[0] ?? null };`,
        `};`,
        `const control = under("qx");`,
        `const question = under("q?x");`,
        `report({ control, question, keyOf: callsOf("keyOf"), compiled: callsOf("compiled").map(call => call.key) });`,
      ].join("\n"),
    });
    expect(result.twin().record).toEqual({
      filename: "<dir>/qx/deep/r.js",
      dirname: "<dir>/qx/deep",
      at: "<dir>/qx/deep/r.js",
    });
    const cap = result.cap();
    const under = (tree: string) => ({
      id: `<dir>/${tree}/deep/r.js`,
      recordFilename: `<dir>/${tree}/deep/r.js`,
      filename: `<dir>/${tree}/deep/r.js`,
      dirname: `<dir>/${tree}/deep`,
      at: key(`<dir>/${tree}/deep/r.js`),
    });
    expect(cap.record).toEqual({
      control: under("qx"),
      question: under("q?x"),
      keyOf: [],
      compiled: [key("<dir>/qx/deep/r.js"), key("<dir>/q?x/deep/r.js")],
    });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "compileCommonJS with a null loader takes the loader of the real path of a key under a ? directory",
  async () => {
    // A type assertion compiles with the ts loader only: tsx reads it as JSX, js as a syntax error.
    const source = "module.exports = <number>(1);\n";
    const result = await children(
      {
        ...trees({ "deep/s.ts": source }),
        "cap.mjs": [
          `import { compileCommonJS, registerLoad } from "bun:loader";`,
          `import { Q, makeTable, report, thrown } from "./observe.mjs";`,
          `registerLoad(makeTable());`,
          `const compile = tree => {`,
          `  try {`,
          `    const key = import.meta.dir + "/" + tree + "/deep/s.ts?" + Q;`,
          `    const result = compileCommonJS({ key, source: ${JSON.stringify(source)}, loader: null, reach: "require", wrapper: null });`,
          `    const module = { exports: {} };`,
          `    result.fn.call(module, module.exports, () => {}, module, "", "");`,
          `    return { exports: module.exports };`,
          `  } catch (error) {`,
          `    return { error: thrown(error) };`,
          `  }`,
          `};`,
          `report({ control: compile("qx"), question: compile("q?x") });`,
        ].join("\n"),
      },
      {},
      false,
    );
    const cap = result.cap();
    expect(cap.record).toEqual({ control: { exports: 1 }, question: { exports: 1 } });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "requireStep of a plain path under a ? directory and requireUnderKey of a key under it read the real path",
  async () => {
    const result = await children(
      {
        ...trees({ "deep/u.ts": "export {};\n", "deep/v.js": `export const value = "v";\n` }),
        "cap.mjs": [
          `import { registerLoad, requireStep, requireUnderKey } from "bun:loader";`,
          `import { Q, callsOf, makeTable, report } from "./observe.mjs";`,
          `registerLoad(makeTable());`,
          `const steps = tree => {`,
          `  const at = name => import.meta.dir + "/" + tree + "/deep/" + name;`,
          `  return {`,
          `    ts: requireStep(at("u.ts")),`,
          `    addon: requireStep(at("addon.node")),`,
          `    underKey: requireUnderKey(at("v.js") + "?" + Q, { loader: "js" }).value,`,
          `  };`,
          `};`,
          `const control = steps("qx");`,
          `const question = steps("q?x");`,
          `report({ control, question, compiled: callsOf("compiled").map(call => call.key) });`,
        ].join("\n"),
      },
      {},
      false,
    );
    const steps = { ts: { loader: "ts" }, addon: { loader: "napi" }, underKey: "v" };
    const cap = result.cap();
    expect(cap.record).toEqual({
      control: steps,
      question: steps,
      compiled: [key("<dir>/qx/deep/v.js"), key("<dir>/q?x/deep/v.js")],
    });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "requireStep with a path that holds ? picks that file's own loader: a .ts gets ts, not tsx, and requireUnderKey compiles it so",
  async () => {
    // A type assertion compiles with the ts loader only: tsx reads it as JSX.
    const source = "export const value = <number>(1);\n";
    const result = await children({
      ...trees({ "deep/w.ts": source }),
      "twin.mjs": [
        `import { createRequire } from "node:module";`,
        `import { report } from "./observe.mjs";`,
        `report({ value: createRequire(import.meta.url)(import.meta.dir + "/qx/deep/w.ts").value });`,
      ].join("\n"),
      "cap.mjs": [
        `import { registerLoad, requireStep, requireUnderKey } from "bun:loader";`,
        `import { Q, makeTable, report } from "./observe.mjs";`,
        `registerLoad(makeTable());`,
        `const path = import.meta.dir + "/q?x/deep/w.ts";`,
        `const step = requireStep(path);`,
        `report({ control: requireStep(import.meta.dir + "/qx/deep/w.ts"), step, value: requireUnderKey(path + "?" + Q, step).value });`,
      ].join("\n"),
    });
    expect(result.twin().record).toEqual({ value: 1 });
    const cap = result.cap();
    expect(cap.record).toEqual({ control: { loader: "ts" }, step: { loader: "ts" }, value: 1 });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "with no load registered, requireStep of /abs/q?x/a.ts records nothing: a later import() of that string reads /abs/q as official Bun does",
  async () => {
    const path = `import.meta.dir + "/q?x/a.ts"`;
    const result = await children({
      ...GUARD,
      "twin.mjs": `import { report } from "./observe.mjs";\n${readOf(path)}report(read);\n`,
      "cap.mjs": [
        `import { requireStep } from "bun:loader";`,
        `import { report } from "./observe.mjs";`,
        `const step = requireStep(${path});`,
        `${readOf(path)}report({ step, ...read });`,
      ].join("\n"),
    });
    const official = { value: "q file", path: "<dir>/q", url: "file://<dir>/q?x/a.ts" };
    expect(result.twin().record).toEqual(official);
    const cap = result.cap();
    // In its own call the path is all path, so the .ts file gets the ts loader.
    expect(cap.record).toEqual({ step: { loader: "ts" }, ...official });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "a key that its load made, given to requireStep as a path, keeps its split at its load query: a later import() of the key gets the load's one record",
  async () => {
    const reads = `const read = ns => ({ value: ns.default, path: ns.path, url: ns.url });`;
    const result = await children({
      ...GUARD,
      "qx/a.ts": GUARD["q?x/a.ts"],
      "k-entry.mjs": `import * as keyed from "./keyed";\nexport { keyed };\n`,
      "twin.mjs": [
        `import { capture, report } from "./observe.mjs";`,
        reads,
        `const keyed = await import(import.meta.dir + "/qx/a.ts");`,
        `let again;`,
        `const error = await capture(async () => (again = await import(import.meta.dir + "/qx/a.ts")));`,
        `report({ ...read(keyed), same: again === keyed, error });`,
      ].join("\n"),
      "cap.mjs": [
        `import { registerLoad, requireStep } from "bun:loader";`,
        `import { Q, callsOf, capture, makeTable, report } from "./observe.mjs";`,
        reads,
        `const made = import.meta.dir + "/q?x/a.ts?" + Q;`,
        `registerLoad({ ...makeTable(), resolve: specifier => (specifier === "./keyed" ? { key: made } : null) });`,
        `const { keyed } = await import(import.meta.dir + "/k-entry.mjs?" + Q);`,
        `requireStep(made);`,
        `let again;`,
        `const error = await capture(async () => (again = await import(made)));`,
        `report({ ...read(keyed), same: again === keyed, error, loads: callsOf("load").map(call => call.key) });`,
      ].join("\n"),
    });
    expect(result.twin().record).toEqual({
      value: "a.ts file",
      path: "<dir>/qx/a.ts",
      url: "file://<dir>/qx/a.ts",
      same: true,
      error: null,
    });
    const cap = result.cap();
    expect(cap.record).toEqual({
      value: "a.ts file",
      path: "<dir>/q?x/a.ts",
      url: key("file://<dir>/q%3Fx/a.ts"),
      same: true,
      error: null,
      loads: [key("<dir>/k-entry.mjs"), key("<dir>/q?x/a.ts")],
    });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "requireWithOwner from an owner under a ? directory gives loadKey the key of a file of its load",
  async () => {
    const result = await children(
      {
        ...trees({ "deep/a.mjs": "export {};\n", "deep/r2.cjs": `module.exports = "r2";\n` }),
        "cap.mjs": [
          `import { registerLoad, requireWithOwner } from "bun:loader";`,
          `import { createRequire } from "node:module";`,
          `import { Q, callsOf, makeTable, report, thrown } from "./observe.mjs";`,
          `registerLoad(makeTable());`,
          `const owned = tree => {`,
          `  const base = import.meta.dir + "/" + tree + "/deep/a.mjs";`,
          `  const given = [];`,
          `  try {`,
          `    const result = requireWithOwner(base + "?" + Q, createRequire(base), "./r2.cjs", key => {`,
          `      given.push(key);`,
          `      return "from loadKey";`,
          `    });`,
          `    return { result, given };`,
          `  } catch (error) {`,
          `    return { error: thrown(error), given };`,
          `  }`,
          `};`,
          `const control = owned("qx");`,
          `const question = owned("q?x");`,
          `report({ control, question, referrers: callsOf("resolve").map(call => call.referrer) });`,
        ].join("\n"),
      },
      {},
      false,
    );
    const cap = result.cap();
    expect(cap.record).toEqual({
      control: { result: "from loadKey", given: [key("<dir>/qx/deep/r2.cjs")] },
      question: { result: "from loadKey", given: [key("<dir>/q?x/deep/r2.cjs")] },
      referrers: ["<dir>/qx/deep/a.mjs", "<dir>/q?x/deep/a.mjs"],
    });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "a user Bun.plugin's onLoad and onResolve hooks are given the real path of a keyed file under a ? directory, by import and by host code's require of its key",
  async () => {
    const hooks = String.raw`
    import { readFileSync } from "node:fs";
    export const seen = [];
    Bun.plugin({
      name: "seen",
      setup(build) {
        build.onResolve({ filter: /^\.\/i\.mjs$/ }, args => {
          seen.push("onResolve " + args.importer);
        });
        build.onLoad({ filter: /\/[hi]\.mjs$/ }, args => {
          seen.push("onLoad " + args.path);
          return { contents: readFileSync(args.path, "utf8"), loader: "js" };
        });
      },
    });
  `;
    const host = (entryFile: string, made: string) => `
    const { h } = await import(import.meta.dir + "/${entryFile}");
    const required = createRequire(import.meta.url)(import.meta.dir + "/${made}");
    const reached = { seen, value: h.default, same: required === h };
  `;
    const result = await children(
      {
        ...trees({
          "deep/h.mjs": `import i from "./i.mjs";\nexport default i;\n`,
          "deep/i.mjs": `export default import.meta.path;\n`,
        }),
        ...entries("h-entry", link => `import * as h from "./${link}/deep/h.mjs";\nexport { h };\n`),
        "hooks.mjs": hooks,
        "twin.mjs": [
          `import { seen } from "./hooks.mjs";`,
          `import { createRequire } from "node:module";`,
          `import { report } from "./observe.mjs";`,
          host("h-entry-twin.mjs", "qx/deep/h.mjs"),
          `report(reached);`,
        ].join("\n"),
        "cap.mjs": [
          `import { seen } from "./hooks.mjs";`,
          `import { registerLoad } from "bun:loader";`,
          `import { createRequire } from "node:module";`,
          `import { Q, makeTable, report } from "./observe.mjs";`,
          `registerLoad(makeTable());`,
          host("h-entry-cap.mjs?" + Q, "q?x/deep/h.mjs?" + Q),
          `report(reached);`,
        ].join("\n"),
      },
      LINKS,
    );
    const twin = result.twin();
    expect(twin.record.value).toBe("<dir>/qx/deep/i.mjs");
    expect(twin.record.seen).toEqual(
      expect.arrayContaining([
        "onLoad <dir>/qx/deep/h.mjs",
        "onResolve <dir>/qx/deep/h.mjs",
        "onLoad <dir>/qx/deep/i.mjs",
      ]),
    );
    const cap = result.cap();
    expect(cap.record).toEqual(asQuestion(twin.record));
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "an uncaught error in a keyed .ts file under a ? directory prints the line of its real path's source",
  async () => {
    // Bun prints the source line of a transpiled file's frame from the file it reads again; the text it ran has no
    // type assertion.
    const line = `throw new Error("uncaught" as string);`;
    const result = await children(
      {
        ...trees({ "deep/u.ts": `${line}\n` }),
        ...entries("u-entry", link => `import "./${link}/deep/u.ts";\n`),
        "twin.mjs": `import { report } from "./observe.mjs";\nreport({ started: true });\nawait import(import.meta.dir + "/u-entry-twin.mjs");\n`,
        "cap.mjs": [
          `import { registerLoad } from "bun:loader";`,
          `import { Q, makeTable, report } from "./observe.mjs";`,
          `registerLoad(makeTable());`,
          `report({ started: true });`,
          `await import(import.meta.dir + "/u-entry-cap.mjs?" + Q);`,
        ].join("\n"),
      },
      LINKS,
    );
    const twin = result.twin();
    expect(twin.stderr).toContain(line);
    expect(twin.stderr).toContain(`${result.dir}/qx/deep/u.ts`);
    const cap = result.cap();
    expect(cap.stderr).toContain(line);
    expect(cap.stderr).toContain(key(`${result.dir}/q?x/deep/u.ts`));
    expect(cap.exitCode).toBe(twin.exitCode);
    expect(cap.exitCode).not.toBe(0);
  },
);

for (const route of ["none", "vanish", "in-hook", "canonical"] as const) {
  test.concurrent(`a saved JSON reader keeps the resolved ? path for an owned require (${route})`, async () => {
    const from = route === "canonical" ? "canonical" : "file";
    const program = (cap: boolean) => `
      import Module, { createRequire } from "node:module";
      import { existsSync, rmSync, writeFileSync } from "node:fs";
      import { Q, callsOf, makeTable, report, thrown } from "./observe.mjs";
      ${cap ? `import * as L from "bun:loader";` : ""}
      const dir = import.meta.dir;
      const path = dir + "/${cap ? "q?x" : "qx"}/d.json";
      const link = dir + "/${cap ? "cap-sub" : "twin-sub"}/d.json";
      const owner = dir + "/${cap ? "cap-owner" : "twin-owner"}.cjs";
      const written = ${route === "vanish" ? '"./alias/d.json"' : `"./${cap ? "cap-sub" : "twin-sub"}/d.json"`};
      const native = createRequire(owner);
      const parent = native(owner);
      const handlers = [];
      const hooks = [];
      const changes = [];
      ${cap || route === "canonical" ? `
        const saved = Module._extensions[".json"];
        Module._extensions[".json"] = function(module, filename) {
          handlers.push(filename);
          return saved.call(this, module, filename);
        };
      ` : ""}
      ${route === "vanish" ? `
        Bun.resolveSync(link, dir);
        rmSync(link);
      ` : ""}
      ${route === "in-hook" ? `
        let changing = false;
        Bun.plugin({
          name: "resolve before removing the JSON link",
          setup(build) {
            build.onResolve({ filter: /(?:cap-sub|twin-sub)\\/d\\.json$/ }, args => {
              hooks.push(args.path === written ? "written" : args.path === link ? "absolute" : args.path);
              if (changing) return;
              changing = true;
              try {
                Bun.resolveSync(link, dir);
                if (existsSync(link)) {
                  rmSync(link);
                  changes.push("deleted");
                } else {
                  writeFileSync(link, '{"from":"file"}');
                  changes.push("created");
                }
                return { path: link };
              } finally {
                changing = false;
              }
            });
          },
        });
      ` : ""}
      ${cap ? `
        const key = ${route === "canonical" ? "path" : "link"} + "?" + Q;
        L.registerLoad({
          ...makeTable(),
          resolve: specifier => specifier === written ? { key } : null,
        });
      ` : ""}
      let value = null;
      let error = null;
      ${!cap && route !== "canonical" ? `parent.require.resolve(${route === "vanish" ? "link" : "written"});` : ""}
      try {
        value = ${cap
          ? `L.requireWithOwner(owner + "?" + Q, parent.require, written, (key, load) => ${
              route === "canonical"
                ? `load.requireUnderKey(key, () => L.requireStep(path))`
                : `load.requireUnderKey(key, (type, referrer) => L.requireStep(link, type, referrer))`
            })`
          : route === "canonical"
            ? "parent.require(path)"
            : `parent.require(link + "?" + Q)`};
      } catch (caught) {
        error = thrown(caught);
      }
      report({
        value, error, hooks, changes,
        ${cap ? `handlers, compiled: callsOf("compiled"),` : ""}
        children: parent.module.children.filter(child => child.id.includes("d.json")).map(child => child.id),
      });
    `;
    const result = await children(
      {
        ...trees({ "d.json": JSON.stringify({ from }) + "\n" }),
        "cap-sub/package.json": "{}",
        "twin-sub/package.json": "{}",
        "cap-owner.cjs": "module.exports = { require, module };\n",
        "twin-owner.cjs": "module.exports = { require, module };\n",
        "twin.mjs": program(false),
        "cap.mjs": program(true),
      },
      { "cap-sub/d.json": "q?x/d.json", "twin-sub/d.json": "qx/d.json" },
    );
    const twin = result.twin();
    expect(twin.record).toEqual({
      value: { from },
      error: null,
      hooks: route === "in-hook" ? ["written", "absolute"] : [],
      changes: route === "in-hook" ? ["deleted"] : [],
      children: [`<dir>/qx/d.json${route === "canonical" ? "" : "?" + Q}`],
    });
    expect(twin.stderr).toBe("");
    expect(twin.exitCode).toBe(0);
    const cap = result.cap();
    expect(cap.record).toEqual({
      ...twin.record,
      handlers: ["<dir>/q?x/d.json"],
      compiled: [],
      children: [key(route === "canonical" ? "<dir>/q?x/d.json" : "<dir>/cap-sub/d.json")],
    });
    expect(cap.stderr).toBe("");
    expect(cap.exitCode).toBe(0);
  });
}

test.concurrent("a keyed JSON builtin keeps native parsing and keyOf rules without recording a physical filename", async () => {
  const program = (cap: boolean) => `
    import Module, { createRequire } from "node:module";
    import { Q, callsOf, makeTable, report, thrown } from "./observe.mjs";
    ${cap ? `import * as L from "bun:loader";` : ""}
    const dir = import.meta.dir;
    const tree = dir + "/${cap ? "q?x" : "qx"}";
    const keys = [];
    ${cap ? `
      L.registerLoad({
        ...makeTable(),
        keyOf(path) {
          keys.push(path);
          return path.startsWith(tree + "/") ? path + "?" + Q : null;
        },
      });
    ` : ""}
    const outside = dir + "/outside.json";
    const saved = Module._extensions[".json"];
    const outcomes = {};
    for (const mode of ["own", "redirected", "outside"]) {
      for (const file of mode === "outside" ? ["outside.json"] : ["ok.json", "bom.json", "bad.json"]) {
        const path = mode === "outside" ? outside : tree + "/" + file;
        const record = ${cap
          ? `L.makeModuleRecord((mode === "own" ? path : tree + "/record.json") + "?" + Q, null)`
          : `new Module(mode === "own" ? path : tree + "/record.json")`};
        try {
          const result = saved.call(record, record, path);
          outcomes[mode + "/" + file] = { value: record.exports, returned: typeof result };
        } catch (error) {
          outcomes[mode + "/" + file] = { error: thrown(error) };
        }
      }
    }
    const guard = createRequire(import.meta.url)(dir + "/q?x/ok.json").default;
    report({ outcomes, guard, ${cap ? `keys, compiled: callsOf("compiled"),` : ""} });
  `;
  const result = await children({
    ...trees({ "ok.json": '{"from":"file"}\n', "bom.json": '\uFEFF{"from":"BOM"}\n', "bad.json": '{"from":' }),
    "outside.json": '{"from":"outside"}\n',
    q: 'export default "first question mark";\n',
    "twin.mjs": program(false),
    "cap.mjs": program(true),
  });
  const twin = result.twin();
  expect(twin.record).toMatchObject({
    outcomes: {
      "own/ok.json": { value: { from: "file" }, returned: "undefined" },
      "redirected/ok.json": { value: { from: "file" }, returned: "undefined" },
      "own/bad.json": { error: { name: "SyntaxError" } },
      "redirected/bad.json": { error: { name: "SyntaxError" } },
    },
    guard: "first question mark",
  });
  expect(twin.stderr).toBe("");
  expect(twin.exitCode).toBe(0);
  const cap = result.cap();
  expect(cap.record).toEqual({
    ...asQuestion(twin.record),
    keys: ["<dir>/q?x/ok.json", "<dir>/q?x/bom.json", "<dir>/q?x/bad.json", "<dir>/outside.json"],
    compiled: [],
  });
  expect(cap.stderr).toBe("");
  expect(cap.exitCode).toBe(0);
});
