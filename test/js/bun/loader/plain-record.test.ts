// plain-record: a plain table that defines `record` names, for an unowned `import` or `require` of a path in its
// `paths`, the key of a registered load whose record the request binds, asked once Bun's own resolution gave the path
// and before any user `onLoad` hook runs for it; Bun never asks such a table `load`. Each case runs a native twin (the
// same reaches of the same files by Bun's own `import` and `require`, no load or table) and the capability child,
// each in its own process, and compares the records, evaluations and hook calls they print.
import { expect, test } from "bun:test";
import { bunEnv, bunExe, tempDir } from "harness";
import { officialTwinExe } from "./hook-answer-matrix";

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

// target.mjs counts its evaluations, and target.cjs, a CommonJS file, its own; its body throws once when a child sets
// globalThis.throwOnce. The user's file hooks and, in the capability child, the tables write one list of events, so a
// child shows which hook ran at each reach and where each table was asked. The capability child registers the load
// "omp-context=1", whose key K of target.mjs, or CK of target.cjs, a table's `record` may name.
const observe = String.raw`
import { readFileSync } from "node:fs";
const dir = import.meta.dir;
export const P = dir + "/target.mjs";
export const K = P + "?omp-context=1";
export const CP = dir + "/target.cjs";
export const CK = CP + "?omp-context=1";
export const NP = dir + "/neutral.cjs";
export const NK = NP + "?omp-context=1";
export const events = [];
export const evaluations = () => globalThis.targetEvaluations ?? 0;
export const cjsEvaluations = () => globalThis.cjsEvaluations ?? 0;
export function report(record) {
  console.log(JSON.stringify(record, (_, v) => (typeof v === "string" ? v.replaceAll(dir, "<dir>") : v)));
}
export async function failure(reach) {
  try {
    await reach();
    return null;
  } catch (error) {
    return { name: error?.name ?? null, message: String(error?.message ?? error) };
  }
}
export function userHooks() {
  Bun.plugin({
    name: "user file hooks",
    setup(build) {
      build.onResolve({ filter: /^\.\/target\.mjs$/ }, args => {
        events.push({ hook: "onResolve", path: args.path });
      });
      build.onLoad({ filter: /\/target\.mjs$/ }, args => {
        events.push({ hook: "onLoad", path: args.path });
        return { contents: readFileSync(args.path, "utf8"), loader: "js" };
      });
    },
  });
}
// The same hooks for a CommonJS file.
export function cjsHooks(file = "target.cjs") {
  const name = file.replaceAll(".", "\\.");
  Bun.plugin({
    name: "user file hooks of " + file,
    setup(build) {
      build.onResolve({ filter: new RegExp("^\\./" + name + "$") }, args => {
        events.push({ hook: "onResolve", path: args.path });
      });
      build.onLoad({ filter: new RegExp("/" + name + "$") }, args => {
        events.push({ hook: "onLoad", path: args.path });
        return { contents: readFileSync(args.path, "utf8"), loader: "js" };
      });
    },
  });
}
`;
const tables = String.raw`
import { registerLoad, setPlainTable } from "bun:loader";
import { createRequire } from "node:module";
import { P, events } from "./observe.mjs";
export function keyedLoad(query) {
  return registerLoad({
    queries: [query],
    boundModule: {},
    resolve(specifier, referrer, type, user, mode) {
      events.push({ table: query + " resolve", specifier, mode });
      return null;
    },
    load(key) {
      events.push({ table: query + " load", key });
      return null;
    },
    require: key => createRequire(key.slice(0, key.indexOf("?"))),
    compiled() {},
    keyOf: () => null,
    builtin: () => false,
  });
}
export function plainTable({ record, load = () => null, paths = [P] }) {
  const table = {
    paths: new Set(paths),
    load(path, user) {
      events.push({ table: "plain load", path });
      return load(path, user);
    },
    resolve: () => null,
  };
  if (record)
    table.record = (path, mode, type) => {
      events.push({ table: "record", path, mode, type });
      return record(path, mode, type);
    };
  return setPlainTable(table);
}
`;
const files = {
  "observe.mjs": observe,
  "tables.mjs": tables,
  "target.mjs": [
    "globalThis.duringEvaluation?.();",
    "export const evaluation = (globalThis.targetEvaluations = (globalThis.targetEvaluations ?? 0) + 1);\n",
  ].join("\n"),
  "owner.mjs": "export const load = specifier => import(specifier);\n",
  // A .cjs file with no import, export, module, exports or require: its contents make it no CommonJS module.
  "neutral.cjs": "globalThis.cjsEvaluations = (globalThis.cjsEvaluations ?? 0) + 1;\n",
  // Neutral .cjs files, empty and with one statement, in a package of type "module" and in one with no type: Bun's
  // require runs such a file as CommonJS and Bun's import as an ES module. Beside them, a .cjs file with CommonJS exports.
  "module/package.json": JSON.stringify({ name: "mixed-module", type: "module" }),
  "module/empty.cjs": "",
  "module/statement.cjs": "globalThis.mixedEvaluations = (globalThis.mixedEvaluations ?? 0) + 1;\n",
  "module/exports.cjs":
    'globalThis.mixedEvaluations = (globalThis.mixedEvaluations ?? 0) + 1;\nmodule.exports = { from: "disk" };\n',
  "untyped/package.json": JSON.stringify({ name: "mixed-untyped" }),
  "untyped/empty.cjs": "",
  "untyped/statement.cjs": "globalThis.mixedEvaluations = (globalThis.mixedEvaluations ?? 0) + 1;\n",
  "untyped/exports.cjs":
    'globalThis.mixedEvaluations = (globalThis.mixedEvaluations ?? 0) + 1;\nmodule.exports = { from: "disk" };\n',
  "target.cjs": [
    "globalThis.cjsEvaluations = (globalThis.cjsEvaluations ?? 0) + 1;",
    "if (globalThis.throwOnce) {",
    "  globalThis.throwOnce = false;",
    '  throw new Error("first evaluation");',
    "}",
    "module.exports = { evaluation: globalThis.cjsEvaluations };\n",
  ].join("\n"),
  "mixed.mjs": `import * as plain from "./target.mjs";\nimport * as text from "./target.mjs" with { type: "text" };\nexport { plain, text };\n`,
  // Host code, outside every load: it reaches target.mjs by its plain path while target.mjs evaluates.
  "host.cjs": [
    "exports.reach = () => {",
    "  globalThis.duringEvaluation = undefined;",
    '  globalThis.duringImport = import("./target.mjs");',
    '  globalThis.duringRequire = require("./target.mjs");',
    "};\n",
  ].join("\n"),
  // A plain record that reaches target.mjs by its absolute name and by ./hooked.mjs, which a case's user hook answers
  // with that name.
  "record.mjs": [
    'const target = import.meta.dir + "/target.mjs";',
    'export const byName = mode => (mode === "import" ? import(target) : require(target));',
    'export const byHook = mode => (mode === "import" ? import("./hooked.mjs") : require("./hooked.mjs"));\n',
  ].join("\n"),
};

/**
 * Runs a case's twin, when it has one, and its capability child, each after the common imports and, unless `hooks` is
 * false, with the user's file hooks registered.
 */
async function children(twin: string | null, cap: string, hooks = true): Promise<{ twin: Rec | null; cap: Run }> {
  const head =
    `import { CK, CP, K, NK, NP, P, cjsEvaluations, cjsHooks, events, evaluations, failure, report, userHooks } from "./observe.mjs";\n` +
    `import { createRequire } from "node:module";\n` +
    (hooks ? "userHooks();\n" : "");
  using dir = tempDir("plain-record", {
    ...files,
    ...(twin === null ? {} : { "twin.mjs": head + twin + "\n" }),
    "cap.mjs":
      head +
      `import { keyedLoad, plainTable } from "./tables.mjs";\nimport { requireWithOwner } from "bun:loader";\n` +
      cap +
      "\n",
  });
  const [t, c] = await Promise.allSettled([
    twin === null ? Promise.resolve(null) : run(String(dir), "twin.mjs", await officialTwinExe()),
    run(String(dir), "cap.mjs"),
  ]);
  if (t.status === "rejected") throw t.reason;
  if (c.status === "rejected") throw c.reason;
  if (t.value) expect(t.value.exitCode).toBe(0);
  return { twin: t.value?.record ?? null, cap: c.value };
}

const onLoad = { hook: "onLoad", path: "<dir>/target.mjs" };
const onResolve = { hook: "onResolve", path: "./target.mjs" };
const loadOfK = { table: "omp-context=1 load", key: "<dir>/target.mjs?omp-context=1" };
const plainLoad = { table: "plain load", path: "<dir>/target.mjs" };
const recordOf = (mode: "import" | "require", type: string | null = null) => ({
  table: "record",
  path: "<dir>/target.mjs",
  mode,
  type,
});
const hooksOf = (events: unknown) => (events as Rec[]).filter(event => "hook" in event);
const withoutHooks = (events: readonly Rec[]) => events.filter(event => !("hook" in event));

const reached = { import: "imported", require: "required" } as const;
/**
 * A twin and a capability child that reach target.mjs by `reaches`, in order, from code outside every load, with the
 * own record imported before or after them: the plain path's in the twin, K's in the capability child, whose table's
 * `record`, when it defines one, names K.
 */
function inOrder(reaches: readonly ("import" | "require")[], own: "before" | "after", record: boolean) {
  const body = (ownImport: string) =>
    [
      ...(own === "before" ? [ownImport] : []),
      ...reaches.map(
        by => `const ${reached[by]} = ${by === "import" ? `await import("./target.mjs")` : `require("./target.mjs")`};`,
      ),
      ...(own === "after" ? [ownImport] : []),
      `report({ ${reaches.map(by => `${reached[by]}IsOwn: ${reached[by]} === own`).join(", ")}, evaluations: evaluations(), events });`,
    ].join("\n");
  return {
    twin: body(`const own = await import(P);`),
    cap:
      `keyedLoad("omp-context=1");\nplainTable(${record ? "{ record: () => ({ key: K }) }" : "{}"});\n` +
      body(`const own = await import(K);`),
  };
}

// Each order with the user's file hooks: the native twin's hook calls, the capability child's events when the table's
// `record` names K, and, for a table with no `record`, the records, evaluations and events of today's load, which the
// run on the member head 05f2f82b records. With no user hook, the events are the same without the hook calls.
const orders = [
  {
    order: "import(K) then import(P)",
    outcome: "give K's one record, with the native twin's hook calls",
    reaches: ["import"],
    own: "before",
    twin: [onLoad, onResolve],
    record: [onLoad, loadOfK, onResolve, recordOf("import")],
    today: { isOwn: false, evaluations: 2, events: [onLoad, loadOfK, onResolve, onLoad, plainLoad] },
  },
  {
    order: "K present: import(P) then require(P)",
    outcome: "give K's one record, with the native twin's hook calls",
    reaches: ["import", "require"],
    own: "before",
    twin: [onLoad, onResolve, onResolve, onLoad],
    record: [onLoad, loadOfK, onResolve, recordOf("import"), onResolve, recordOf("require"), onLoad],
    today: {
      isOwn: false,
      evaluations: 2,
      events: [onLoad, loadOfK, onResolve, onLoad, plainLoad, onResolve, onLoad, plainLoad],
    },
  },
  {
    order: "K present: require(P) then import(P)",
    outcome: "give K's one record, with the native twin's hook calls",
    reaches: ["require", "import"],
    own: "before",
    twin: [onLoad, onResolve, onLoad, onResolve],
    record: [onLoad, loadOfK, onResolve, recordOf("require"), onLoad, onResolve, recordOf("import")],
    today: { isOwn: false, evaluations: 2, events: [onLoad, loadOfK, onResolve, onLoad, plainLoad, onResolve] },
  },
  {
    order: "K absent: import(P) then require(P)",
    outcome: "make K's record once through its load's table, with the native twin's hook calls",
    reaches: ["import", "require"],
    own: "after",
    twin: [onResolve, onLoad, onResolve, onLoad],
    record: [onResolve, recordOf("import"), onLoad, loadOfK, onResolve, recordOf("require"), onLoad],
    today: {
      isOwn: false,
      evaluations: 2,
      events: [onResolve, onLoad, plainLoad, onResolve, onLoad, plainLoad, onLoad, loadOfK],
    },
  },
  {
    order: "K absent: require(P) then import(P)",
    outcome: "make K's record once through its load's table, with the native twin's hook calls",
    reaches: ["require", "import"],
    own: "after",
    twin: [onResolve, onLoad, onResolve],
    record: [onResolve, recordOf("require"), onLoad, loadOfK, onResolve, recordOf("import")],
    today: { isOwn: false, evaluations: 2, events: [onResolve, onLoad, plainLoad, onResolve, onLoad, loadOfK] },
  },
] as const;

for (const row of orders) {
  for (const hooks of [true, false]) {
    const hookLabel = hooks ? "with a matching user file hook" : "with no user hook";
    const twinEvents = hooks ? row.twin : [];
    const isOwn = (value: boolean) => Object.fromEntries(row.reaches.map(by => [`${reached[by]}IsOwn`, value]));

    test.concurrent(`record naming K, ${row.order}, ${hookLabel}: ${row.outcome}`, async () => {
      const order = inOrder(row.reaches, row.own, true);
      const { twin, cap } = await children(order.twin, order.cap, hooks);
      expect(twin).toEqual({ ...isOwn(true), evaluations: 1, events: twinEvents });
      expect(cap.record).toEqual({
        ...isOwn(true),
        evaluations: 1,
        events: hooks ? row.record : withoutHooks(row.record),
      });
      expect(hooksOf(cap.record.events)).toEqual(twinEvents);
      expect(cap.exitCode).toBe(0);
    });

    test.concurrent(
      `a table with no record, ${row.order}, ${hookLabel}: today's records, evaluations and hook calls`,
      async () => {
        const order = inOrder(row.reaches, row.own, false);
        const { twin, cap } = await children(order.twin, order.cap, hooks);
        expect(twin).toEqual({ ...isOwn(true), evaluations: 1, events: twinEvents });
        expect(cap.record).toEqual({
          ...isOwn(row.today.isOwn),
          evaluations: row.today.evaluations,
          events: hooks ? row.today.events : withoutHooks(row.today.events),
        });
        expect(cap.exitCode).toBe(0);
      },
    );
  }
}

test.concurrent(
  "record naming K during K's load: an unowned import(P) and require(P) by a host function that a file of K's graph calls as it evaluates get K's one record, with the native twin's hook calls",
  async () => {
    const reach = (ownImport: string) =>
      [
        `globalThis.duringEvaluation = require("./host.cjs").reach;`,
        ownImport,
        `const imported = await globalThis.duringImport;`,
        `report({ importedIsOwn: imported === own, requiredIsOwn: globalThis.duringRequire === own, evaluations: evaluations(), events });`,
      ].join("\n");
    const { twin, cap } = await children(
      reach(`const own = await import(P);`),
      `keyedLoad("omp-context=1");\nplainTable({ record: () => ({ key: K }) });\n` +
        reach(`const own = await import(K);`),
    );
    const twinEvents = [onLoad, onResolve, onResolve, onLoad];
    expect(twin).toEqual({ importedIsOwn: true, requiredIsOwn: true, evaluations: 1, events: twinEvents });
    expect(cap.record).toEqual({
      importedIsOwn: true,
      requiredIsOwn: true,
      evaluations: 1,
      events: [onLoad, loadOfK, onResolve, recordOf("import"), onResolve, recordOf("require"), onLoad],
    });
    expect(hooksOf(cap.record.events)).toEqual(twinEvents);
    expect(cap.exitCode).toBe(0);
  },
);

for (const row of [
  {
    order: "import(P) then require(P)",
    reaches: [`const imported = await import("./target.mjs");`, `const required = require("./target.mjs");`],
    twin: [onResolve, onLoad, onResolve, onLoad],
    cap: [onResolve, recordOf("import"), onLoad, onResolve, recordOf("require"), onLoad],
  },
  {
    order: "require(P) then import(P)",
    reaches: [`const required = require("./target.mjs");`, `const imported = await import("./target.mjs");`],
    twin: [onResolve, onLoad, onResolve],
    cap: [onResolve, recordOf("require"), onLoad, onResolve, recordOf("import")],
  },
]) {
  test.concurrent(
    `record answering null: ${row.order} get Bun's own record with one evaluation and the native twin's hook calls, and load is not asked`,
    async () => {
      const reaches = [
        ...row.reaches,
        `report({ requiredIsImported: required === imported, evaluation: imported.evaluation ?? null, evaluations: evaluations(), events });`,
      ].join("\n");
      // `load` would answer a record of other exports, so an answer of it shows.
      const { twin, cap } = await children(
        reaches,
        [
          `keyedLoad("omp-context=1");`,
          `plainTable({ record: () => null, load: () => ({ exports: { fromLoad: true }, loader: "object" }) });`,
          reaches,
        ].join("\n"),
      );
      expect(twin).toEqual({ requiredIsImported: true, evaluation: 1, evaluations: 1, events: row.twin });
      expect(cap.record).toEqual({ requiredIsImported: true, evaluation: 1, evaluations: 1, events: row.cap });
      expect(hooksOf(cap.record.events)).toEqual(row.twin);
      expect(cap.exitCode).toBe(0);
    },
  );
}

test.concurrent(
  "record gets an import's type attribute, and its null answer is Bun's own load of the path, with no load question",
  async () => {
    const typed = [
      `const typed = await import("./target.mjs", { with: { type: "text" } });`,
      `report({ typedIsOwn: typed === own, typedDefault: typeof typed.default, evaluations: evaluations(), events });`,
    ].join("\n");
    const { twin, cap } = await children(
      `const own = await import(P);\n${typed}`,
      [
        `keyedLoad("omp-context=1");`,
        `plainTable({ record: (path, mode, type) => (type === null ? { key: K } : null) });`,
        `const own = await import(K);`,
        typed,
      ].join("\n"),
    );
    // The user's hook answers the file's JavaScript text for the text import too, so natively that import is a second
    // JavaScript record, which Bun's own load gives the capability child as well.
    expect(twin).toEqual({
      typedIsOwn: false,
      typedDefault: "undefined",
      evaluations: 2,
      events: [onLoad, onResolve, onLoad],
    });
    expect(cap.record).toEqual({ ...twin!, events: [onLoad, loadOfK, onResolve, recordOf("import", "text"), onLoad] });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "a typed import of a path that the plain table holds, with no user hook, gets the file's own asset, as Bun's own import gives it",
  async () => {
    const typed = [
      `const typed = await import("./target.mjs", { with: { type: "text" } });`,
      `report({ text: typed.default, evaluations: evaluations(), events });`,
    ].join("\n");
    const { twin, cap } = await children(
      typed,
      [`keyedLoad("omp-context=1");`, `plainTable({ record: () => null });`, typed].join("\n"),
      false,
    );
    expect(twin).toEqual({ text: files["target.mjs"], evaluations: 0, events: [] });
    expect(cap.record).toEqual({ ...twin!, events: [recordOf("import", "text")] });
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "record is asked with no type when an importer requests the path with two type attributes, and its untyped request gets K's record",
  async () => {
    const reach = [
      `const { plain, text } = await import(import.meta.dir + "/mixed.mjs");`,
      `report({ plainIsOwn: plain === own, textDefault: typeof text.default, textEvaluation: text.evaluation ?? null, evaluations: evaluations(), events });`,
    ].join("\n");
    const { twin, cap } = await children(
      `const own = await import(P);\n${reach}`,
      `keyedLoad("omp-context=1");\nplainTable({ record: () => ({ key: K }) });\nconst own = await import(K);\n${reach}`,
    );
    // The user's hook answers the file's JavaScript text for the text request too, so natively that request is a second
    // JavaScript record.
    const typed = { plainIsOwn: true, textDefault: "undefined", textEvaluation: 2, evaluations: 2 };
    expect(twin).toMatchObject(typed);
    expect(cap.record).toMatchObject(typed);
    // The typed request resolves to K as well, since Bun cannot tell it from the untyped one. It gets what Bun's own
    // import of the path with its type gives, and K's load is asked only for the untyped request.
    const asked = (cap.record.events as Rec[]).filter(
      event => event.table === "record" || event.table === "plain load",
    );
    expect(asked).toEqual([recordOf("import"), recordOf("import")]);
    expect((cap.record.events as Rec[]).filter(event => event.table === loadOfK.table)).toEqual([loadOfK]);
    expect(cap.exitCode).toBe(0);
  },
);

test.concurrent(
  "record answering null, asked with no type when an importer requests the path with two type attributes: each request gets what Bun's own import gives it, and no load is asked",
  async () => {
    const reach = [
      `const { plain, text } = await import(import.meta.dir + "/mixed.mjs");`,
      `const own = await import(P);`,
      `report({ plainIsOwn: plain === own, text: text.default, evaluations: evaluations(), events });`,
    ].join("\n");
    const { twin, cap } = await children(
      reach,
      `keyedLoad("omp-context=1");\nplainTable({ record: () => null });\n${reach}`,
      false,
    );
    expect(twin).toEqual({ plainIsOwn: true, text: files["target.mjs"], evaluations: 1, events: [] });
    // Each request of mixed.mjs reaches record after Bun's own resolution, and so does the import of P.
    expect(cap.record).toEqual({ ...twin!, events: [recordOf("import"), recordOf("import"), recordOf("import")] });
    expect(cap.exitCode).toBe(0);
  },
);

for (const [title, record, message] of [
  [
    "record naming a key that no registered load holds throws a TypeError by import and by require, with no evaluation",
    `() => ({ key: P + "?nobody=1" })`,
    'table.record must name a key of a registered load, not "<dir>/target.mjs?nobody=1"',
  ],
  [
    "record answering other than { key: string } or null throws a TypeError by import and by require, with no evaluation",
    `(path, mode) => (mode === "import" ? { key: 1 } : K)`,
    "table.record must return { key: string } or null",
  ],
] as const) {
  test.concurrent(title, async () => {
    const { cap } = await children(
      null,
      [
        `keyedLoad("omp-context=1");`,
        `plainTable({ record: ${record} });`,
        `const imported = await failure(() => import("./target.mjs"));`,
        `const required = await failure(() => require("./target.mjs"));`,
        `report({ imported, required, evaluations: evaluations(), events });`,
      ].join("\n"),
    );
    const error = { name: "TypeError", message };
    expect(cap.record).toEqual({
      imported: error,
      required: error,
      evaluations: 0,
      events: [onResolve, recordOf("import"), onResolve, recordOf("require")],
    });
    expect(cap.exitCode).toBe(0);
  });
}

for (const by of ["require", "computed import()"] as const) {
  test.concurrent(
    `an owned ${by} of a path in another load's plain table gets Bun's own record, and the plain table is not asked`,
    async () => {
      // The load "owner=two" owns the request and its table answers null; the plain table holds target.mjs for the
      // load "omp-context=1", and would answer that load's record by `record` and by `load`.
      const setup = [
        `keyedLoad("omp-context=1");`,
        `keyedLoad("owner=two");`,
        `const own = await import(K);`,
        ...(by === "require" ? [] : [`const owner = await import(import.meta.dir + "/owner.mjs?owner=two");`]),
        `plainTable({ record: () => ({ key: K }), load: () => ({ exports: own, loader: "object" }) });`,
        `events.length = 0;`,
      ];
      const reach =
        by === "require"
          ? [
              `const got = requireWithOwner(import.meta.dir + "/owner.mjs?owner=two", createRequire(import.meta.dir + "/owner.mjs"), "./target.mjs", key => {`,
              `  throw new Error("not a file of a load: " + key);`,
              `});`,
            ]
          : [`const got = await owner.load("./target.mjs");`];
      const nativeReach =
        by === "require"
          ? [`const got = createRequire(import.meta.dir + "/owner.mjs")("./target.mjs");`]
          : [
              `const owner = await import(import.meta.dir + "/owner.mjs");`,
              `const got = await owner.load("./target.mjs");`,
            ];
      const { twin, cap } = await children(
        [...nativeReach, `report({ evaluation: got.evaluation, evaluations: evaluations(), events });`].join("\n"),
        [
          ...setup,
          ...reach,
          `report({ fromLoad: got === own, evaluation: got.evaluation, evaluations: evaluations(), events });`,
        ].join("\n"),
      );
      expect(twin).toEqual({ evaluation: 1, evaluations: 1, events: [onResolve, onLoad] });
      const ownerResolve = {
        table: "owner=two resolve",
        specifier: "./target.mjs",
        mode: by === "require" ? "require" : "import",
      };
      expect(cap.record).toEqual({
        fromLoad: false,
        evaluation: 2,
        evaluations: 2,
        events: [onResolve, ownerResolve, onLoad],
      });
      expect(hooksOf(cap.record.events)).toEqual(twin!.events);
      expect(cap.exitCode).toBe(0);
    },
  );
}

// A require that reaches target.cjs first, by its key CK or by record naming CK, evaluates the load's text into the
// record that Bun's require placed, as Bun's own require evaluates the file, and an import then gets that record. By
// CK, which host code reaches by its own string, the import reads CK through its load again, as Bun's own import of a
// CommonJS file that a require loaded reads the file again. By record naming CK, which makes CK a key of the load, no
// table is asked about CK while that record lives.
const loadOfCK = { table: "omp-context=1 load", key: "<dir>/target.cjs?omp-context=1" };
type Reach = { require: string; import: string };

for (const route of ["by K", "by record naming K"] as const) {
  const byKey = route === "by K";
  const setup = byKey
    ? `keyedLoad("omp-context=1");`
    : `keyedLoad("omp-context=1");\nplainTable({ paths: [CP], record: () => ({ key: CK }) });`;
  // The twin reaches the plain path; the capability child reaches CK, or the plain path that record names CK for.
  const child = (twin: boolean, body: (reach: Reach) => string[]) =>
    [
      ...(twin ? [] : [setup]),
      ...body(
        byKey
          ? { require: `require(${twin ? "CP" : "CK"})`, import: `import(${twin ? "CP" : "CK"})` }
          : { require: `require("./target.cjs")`, import: `import("./target.cjs")` },
      ),
    ].join("\n");
  /** What the capability child's tables are asked for each reach, in order. */
  const asked = (...modes: ("import" | "require")[]) =>
    modes.flatMap(mode =>
      byKey
        ? [loadOfCK]
        : [{ table: "record", path: "<dir>/target.cjs", mode, type: null }, ...(mode === "require" ? [loadOfCK] : [])],
    );

  test.concurrent(
    `CommonJS file, require first ${route}: require then import give one record, its exports and one evaluation, as Bun's own require and import of the file`,
    async () => {
      const body = (reach: Reach) => [
        `const required = ${reach.require};`,
        `const imported = await ${reach.import};`,
        `report({ exports: required, requiredIsDefault: required === imported.default, names: Object.keys(imported).sort(), evaluations: cjsEvaluations(), events });`,
      ];
      const { twin, cap } = await children(child(true, body), child(false, body), false);
      const native = {
        exports: { evaluation: 1 },
        requiredIsDefault: true,
        names: ["default", "evaluation"],
        evaluations: 1,
      };
      expect(twin).toEqual({ ...native, events: [] });
      expect(cap.record).toEqual({ ...native, events: asked("require", "import") });
      expect(cap.exitCode).toBe(0);
    },
  );

  test.concurrent(
    `CommonJS file, require first ${route}, a body that throws once: the failed require keeps no record, so the next require evaluates the file again, and an import then gets that record`,
    async () => {
      const body = (reach: Reach) => [
        `globalThis.throwOnce = true;`,
        `const first = await failure(() => ${reach.require});`,
        `const required = ${reach.require};`,
        `const imported = await ${reach.import};`,
        `report({ first, exports: required, requiredIsDefault: required === imported.default, evaluations: cjsEvaluations(), events });`,
      ];
      const { twin, cap } = await children(child(true, body), child(false, body), false);
      const native = {
        first: { name: "Error", message: "first evaluation" },
        exports: { evaluation: 2 },
        requiredIsDefault: true,
        evaluations: 2,
      };
      expect(twin).toEqual({ ...native, events: [] });
      expect(cap.record).toEqual({ ...native, events: asked("require", "require", "import") });
      expect(cap.exitCode).toBe(0);
    },
  );

  test.concurrent(
    `CommonJS file, require first ${route}, with a matching user file hook that answers its text: as natively, the module loader runs that text as an ES module, so the body never runs, require gives an empty namespace, and require then import make the native twin's hook calls`,
    async () => {
      const body = (reach: Reach) => [
        `cjsHooks();`,
        `const required = ${reach.require};`,
        `const imported = await ${reach.import};`,
        `report({ evaluations: cjsEvaluations(), required, keys: Object.keys(imported), requiredIsDefault: required === imported.default, events });`,
      ];
      const { twin, cap } = await children(child(true, body), child(false, body), false);
      const onLoadCJS = { hook: "onLoad", path: "<dir>/target.cjs" };
      const onResolveCJS = { hook: "onResolve", path: "./target.cjs" };
      // Natively the module loader runs the hook's CommonJS text as an ES module, which never calls its wrapper.
      const native = { evaluations: 0, required: {}, keys: [], requiredIsDefault: false };
      const twinEvents = byKey ? [onLoadCJS] : [onResolveCJS, onLoadCJS, onResolveCJS];
      expect(twin).toEqual({ ...native, events: twinEvents });
      expect(cap.record).toEqual({
        ...native,
        events: byKey
          ? [onLoadCJS, loadOfCK]
          : [
              onResolveCJS,
              { table: "record", path: "<dir>/target.cjs", mode: "require", type: null },
              onLoadCJS,
              loadOfCK,
              onResolveCJS,
              { table: "record", path: "<dir>/target.cjs", mode: "import", type: null },
            ],
      });
      expect(hooksOf(cap.record.events)).toEqual(twinEvents);
      expect(cap.exitCode).toBe(0);
    },
  );

  test.concurrent(
    `neutral .cjs file, require first ${route}, with a matching user file hook that answers its text: as natively, the module loader runs that text as an ES module whose body runs once, require gives an empty namespace, and require then import make the native twin's hook calls`,
    async () => {
      const reach = (twin: boolean): Reach =>
        byKey
          ? { require: `require(${twin ? "NP" : "NK"})`, import: `import(${twin ? "NP" : "NK"})` }
          : { require: `require("./neutral.cjs")`, import: `import("./neutral.cjs")` };
      const body = (twin: boolean) =>
        [
          `cjsHooks("neutral.cjs");`,
          `const required = ${reach(twin).require};`,
          `const imported = await ${reach(twin).import};`,
          `report({ evaluations: cjsEvaluations(), required, keys: Object.keys(imported), requiredIsDefault: required === imported.default, events });`,
        ].join("\n");
      const capSetup = byKey
        ? `keyedLoad("omp-context=1");`
        : `keyedLoad("omp-context=1");\nplainTable({ paths: [NP], record: () => ({ key: NK }) });`;
      const { twin, cap } = await children(body(true), `${capSetup}\n${body(false)}`, false);
      const onLoadNeutral = { hook: "onLoad", path: "<dir>/neutral.cjs" };
      const onResolveNeutral = { hook: "onResolve", path: "./neutral.cjs" };
      const loadOfNK = { table: "omp-context=1 load", key: "<dir>/neutral.cjs?omp-context=1" };
      const recordOfNK = (mode: "import" | "require") => ({
        table: "record",
        path: "<dir>/neutral.cjs",
        mode,
        type: null,
      });
      // Natively the module loader runs the hook's text, which its contents make an ES module.
      const native = { evaluations: 1, required: {}, keys: [], requiredIsDefault: false };
      const twinEvents = byKey ? [onLoadNeutral] : [onResolveNeutral, onLoadNeutral, onResolveNeutral];
      expect(twin).toEqual({ ...native, events: twinEvents });
      expect(cap.record).toEqual({
        ...native,
        events: byKey
          ? [onLoadNeutral, loadOfNK]
          : [onResolveNeutral, recordOfNK("require"), onLoadNeutral, loadOfNK, onResolveNeutral, recordOfNK("import")],
      });
      expect(hooksOf(cap.record.events)).toEqual(twinEvents);
      expect(cap.exitCode).toBe(0);
    },
  );
}

// P is also the name of a build.module() module. Its unowned requests ask `record` first, as for any path of the
// table: from code outside every load by P's name and by ./target.mjs, and from record.mjs, a path of the table too,
// by P's name and by ./hooked.mjs, which a user hook answers with P. Where record names K, each gets K's one record;
// where it answers null, each gets the module, as Bun's own resolution gives it to the twin, which has no table.
const virtualP = String.raw`Bun.plugin({
  name: "virtual P",
  setup(build) {
    build.module(P, () => ({ exports: { evaluation: "virtual" }, loader: "object" }));
    build.onResolve({ filter: /^\.\/hooked\.mjs$/ }, () => ({ path: P }));
  },
});`;
const recordOfR = { table: "record", path: "<dir>/record.mjs", mode: "import", type: null };

for (const mode of ["import", "require"] as const) {
  for (const named of [true, false]) {
    test.concurrent(
      `record ${named ? "naming K" : "answering null"} for a path that is also a build.module() name: an unowned ${mode} of it by that name, by a relative specifier, from a plain record by that name and through a user hook's answer gets ${named ? "K's one record" : "the module, as Bun's own resolution gives it"}, and record is asked for each`,
      async () => {
        const call = mode === "import" ? "await import" : "require";
        const body = (own: string) =>
          [
            virtualP,
            `const plainRecord = await import("./record.mjs");`,
            `const got = [${call}(P), ${call}("./target.mjs"), await plainRecord.byName("${mode}"), await plainRecord.byHook("${mode}")];`,
            `const own = await import(${own});`,
            `report({ same: got.map(value => value === own), evaluation: got[0].evaluation, evaluations: evaluations(), events });`,
          ].join("\n");
        const { twin, cap } = await children(
          body("P"),
          [
            `keyedLoad("omp-context=1");`,
            `plainTable({ paths: [P, import.meta.dir + "/record.mjs"], record: path => (path === P ? ${named ? "{ key: K }" : "null"} : null) });`,
            body(named ? "K" : "P"),
          ].join("\n"),
          false,
        );
        const module = { same: [true, true, true, true], evaluation: "virtual", evaluations: 0 };
        expect(twin).toEqual({ ...module, events: [] });
        // What each request gets comes before record's asks, so that where record is not asked a case whose answer is
        // the module fails at the asks.
        const { events, ...got } = cap.record;
        expect(got).toEqual(named ? { same: [true, true, true, true], evaluation: 1, evaluations: 1 } : module);
        const asked = recordOf(mode);
        expect(events).toEqual(
          named
            ? [recordOfR, asked, loadOfK, asked, asked, asked]
            : [recordOfR, asked, asked, asked, asked, recordOf("import")],
        );
        expect(cap.exitCode).toBe(0);
      },
    );
  }
}

// A require and an import, in each order, of a neutral .cjs file from code outside every load, each by its key K or by
// its plain path, which the table's `record` answers with K, whose load answers null: each reach gets what Bun's own
// require and import of the plain path give. A require first makes a CommonJS record, and the import then an ES module
// of its own with no names, so the file runs twice; an import first makes the ES module, which the require then gets,
// so the file runs once. The import that follows a require reads the file again: by K, which no load made, through K's
// load; once record named K, which makes K a key of the load, by Bun's own read of the file, asking no table. The require
// that follows an import binds the import's record and asks no table.
const loadOfKey = "omp-context=1 load";
const mixedRoutes = [
  { name: "by K", require: "key", import: "key" },
  { name: "by record naming K", require: "path", import: "path" },
  { name: "require by record naming K, import by K", require: "path", import: "key" },
  { name: "require by K, import by record naming K", require: "key", import: "path" },
] as const;
for (const route of mixedRoutes) {
  for (const pkg of ["module", "untyped"] as const) {
    for (const body of ["empty", "statement"] as const) {
      for (const first of ["require", "import"] as const) {
        const file = `${pkg}/${body}.cjs`;
        const label = `${body === "empty" ? "an empty" : "a statement-only"} .cjs file in a package ${pkg === "module" ? 'of type "module"' : "with no type"}`;
        const outcome =
          first === "require"
            ? "require then import give a CommonJS record and an ES module of its own with no names"
            : "import then require both give one ES module with no names";
        test.concurrent(
          `${label}, ${first} first, ${route.name}, whose load answers null: ${outcome}, as natively`,
          async () => {
            // `required` and `importedFrom` name the child's variable that each reach takes: `path` or `key`.
            const reaches = (required: string, importedFrom: string) =>
              [
                ...(first === "require"
                  ? [`const got = require(${required});`, `const imported = await import(${importedFrom});`]
                  : [`const imported = await import(${importedFrom});`, `const got = require(${required});`]),
                `report({ required: Object.prototype.toString.call(got), keys: Object.keys(imported), namespaceIsRequired: imported === got, defaultIsRequired: imported.default === got, evaluations: globalThis.mixedEvaluations ?? 0, asked: events.map(event => event.table === "record" ? event.mode : event.table) });`,
              ].join("\n");
            const path = `const path = import.meta.dir + ${JSON.stringify("/" + file)};\nconst key = path + "?omp-context=1";`;
            const { twin, cap } = await children(
              `${path}\n${reaches("path", "path")}`,
              `${path}\nkeyedLoad("omp-context=1");\nplainTable({ paths: [path], record: () => ({ key }) });\n${reaches(route.require, route.import)}`,
              false,
            );
            const native =
              first === "require"
                ? {
                    required: "[object Object]",
                    keys: [],
                    namespaceIsRequired: false,
                    defaultIsRequired: false,
                    evaluations: body === "statement" ? 2 : 0,
                  }
                : {
                    required: "[object Module]",
                    keys: [],
                    namespaceIsRequired: true,
                    defaultIsRequired: false,
                    evaluations: body === "statement" ? 1 : 0,
                  };
            const recordAsked = (mode: "require" | "import") => (route[mode] === "path" ? [mode] : []);
            const keyUnmade = route.require === "key" && route.import === "key";
            const asked =
              first === "require"
                ? [...recordAsked("require"), loadOfKey, ...recordAsked("import"), ...(keyUnmade ? [loadOfKey] : [])]
                : [...recordAsked("import"), loadOfKey, ...recordAsked("require")];
            expect(twin).toEqual({ ...native, asked: [] });
            expect(cap.record).toEqual({ ...native, asked });
            expect(cap.exitCode).toBe(0);
          },
        );
      }
    }
  }
}

// A require of a neutral .cjs file, then a user onLoad hook of the file whose answer, its text, is still pending when an
// import reaches the file. Natively the import gets the answer's own ES module, as the twin shows. Once record named K,
// which makes K a key of the load, the import gets the require's one record wherever it reaches K from, and the answer
// gets Bun's own handling with its value replaced by that record, as route 3's hook cells of the hook-answer matrix have
// it (M3-import-live-record/hook/pending). By K, which no load made, the import is served the answer, as natively.
for (const route of mixedRoutes.filter(route => route.require === route.import || route.require === "path")) {
  const made = route.require === "path";
  for (const pkg of ["module", "untyped"] as const) {
    for (const body of ["empty", "statement"] as const) {
      const file = `${pkg}/${body}.cjs`;
      const label = `${body === "empty" ? "an empty" : "a statement-only"} .cjs file in a package ${pkg === "module" ? 'of type "module"' : "with no type"}`;
      const outcome = made
        ? "the import gets the require's one record, the answer set aside"
        : "the import gets the answer's own ES module, as natively";
      test.concurrent(
        `${label}, require first, ${route.name}, then a user onLoad hook whose answer is pending at the import: ${outcome}`,
        async () => {
          const hook = `Bun.plugin({ name: "pending hook", setup(build) { build.onLoad({ filter: /\\/(empty|statement)\\.cjs$/ }, args => { events.push({ hook: "onLoad", path: args.path }); return (async () => { await null; return { contents: require("node:fs").readFileSync(args.path, "utf8"), loader: "js" }; })(); }); } });`;
          const reaches = (required: string, importedFrom: string) =>
            [
              `const got = require(${required});`,
              hook,
              `const imported = await import(${importedFrom});`,
              `report({ required: Object.prototype.toString.call(got), keys: Object.keys(imported), namespaceIsRequired: imported === got, defaultIsRequired: imported.default === got, evaluations: globalThis.mixedEvaluations ?? 0, asked: events.map(event => event.hook ?? (event.table === "record" ? event.mode : event.table)) });`,
            ].join("\n");
          const path = `const path = import.meta.dir + ${JSON.stringify("/" + file)};\nconst key = path + "?omp-context=1";`;
          const { twin, cap } = await children(
            `${path}\n${reaches("path", "path")}`,
            `${path}\nkeyedLoad("omp-context=1");\nplainTable({ paths: [path], record: () => ({ key }) });\n${reaches(route.require, route.import)}`,
            false,
          );
          const native = {
            required: "[object Object]",
            keys: [],
            namespaceIsRequired: false,
            defaultIsRequired: false,
            evaluations: body === "statement" ? 2 : 0,
          };
          expect(twin).toEqual({ ...native, asked: ["onLoad"] });
          expect(cap.record).toEqual(
            made
              ? {
                  required: "[object Object]",
                  keys: ["default"],
                  namespaceIsRequired: false,
                  defaultIsRequired: true,
                  evaluations: body === "statement" ? 1 : 0,
                  asked: ["require", loadOfKey, ...(route.import === "path" ? ["import"] : []), "onLoad"],
                }
              : { ...native, asked: [loadOfKey, "onLoad", loadOfKey] },
          );
          expect(cap.exitCode).toBe(0);
        },
      );
    }
  }
}

// After a require of a key that a load made, who gave the key's CommonJS record its text decides what a later import
// with no hook deciding it gets. Bun's own read with nothing answering, the load's null answer or Bun's own require once
// no live load holds the key's query, leaves the import to read the file for itself, as natively: a neutral file is its
// own ES module, one with CommonJS exports the require's record. A require that a hook or a load answered, and every
// later writer of the record, leave the import the record, as record reuse has it. mock.module() of the key also
// registers a module, which serves the import as it serves Bun's own import of the key.
const recordTable = `const drop = keyedLoad("omp-context=1");\nplainTable({ paths: [path], record: () => ({ key }) });`;
const answerTable = (answer: string) =>
  `import { registerLoad } from "bun:loader";\nregisterLoad({ queries: ["omp-context=1"], boundModule: {}, resolve: () => null, load(k) { events.push({ table: "answer load", key: k }); return ${answer}; }, require: k => createRequire(k.slice(0, k.indexOf("?"))), compiled() {}, keyOf: () => null, builtin: () => false });\nplainTable({ paths: [path], record: () => ({ key }) });`;
const objectHook = `Bun.plugin({ name: "object hook", setup(build) { build.onLoad({ filter: /\\/(empty|statement|exports)\\.cjs/ }, args => { events.push({ hook: "onLoad", path: args.path }); return { loader: "object", exports: { __esModule: true, default: { from: "hook" } } }; }); } });`;
const writers = [
  {
    writer: "the table dropped and the record deleted, then a require of the key that nothing answers",
    bodies: ["empty", "statement", "exports"],
    twin: `require(path);\ndelete require.cache[path];\nconst got = require(path);\nconst imported = await import(path);`,
    cap: `${recordTable}\nrequire(path);\ndelete require.cache[key];\ndrop();\nconst got = require(key);\nconst imported = await import(key);`,
    asked: ["require", loadOfKey],
  },
  {
    writer: "the table dropped and the record deleted, then a require of the key that a user onLoad hook answers",
    bodies: ["empty", "statement", "exports"],
    twin: `require(path);\ndelete require.cache[path];\n${objectHook}\nconst got = require(path);\nBun.plugin.clearAll();\nconst imported = await import(path);`,
    cap: `${recordTable}\nrequire(path);\ndelete require.cache[key];\ndrop();\n${objectHook}\nconst got = require(key);\nBun.plugin.clearAll();\nconst imported = await import(key);`,
    record: { from: "hook", gotIsExports: true, evaluations: 1 },
    asked: ["require", loadOfKey, "onLoad"],
  },
  {
    writer: "mock.module() of the key",
    bodies: ["statement"],
    twin: `import { mock } from "bun:test";\nconst got = require(path);\nmock.module(path, () => ({ from: "mock" }));\nconst imported = await import(path);`,
    cap: `import { mock } from "bun:test";\n${recordTable}\nconst got = require(path);\nmock.module(key, () => ({ from: "mock" }));\nconst imported = await import(path);`,
    outcome: "an import that no hook decides gets the mock's own namespace, as natively",
    asked: ["require", loadOfKey, "import"],
  },
  {
    writer: "a load's commonjs answer to the require",
    bodies: ["statement"],
    twin: `const got = require(path);\nconst imported = await import(path);`,
    cap: `${answerTable('{ loader: "commonjs", exports: { from: "answer" } }')}\nconst got = require(path);\nconst imported = await import(path);`,
    record: { from: "answer", gotIsExports: true, evaluations: 0 },
    asked: ["require", "answer load", "import"],
  },
  {
    writer: "a load's CommonJS text answer to the require",
    bodies: ["statement"],
    twin: `const got = require(path);\nconst imported = await import(path);`,
    cap: `${answerTable(`{ contents: 'module.exports = { from: "text" };', loader: "js" }`)}\nconst got = require(path);\nconst imported = await import(path);`,
    record: { from: "text", gotIsExports: true, evaluations: 0 },
    asked: ["require", "answer load", "import"],
  },
  {
    writer: "module._compile() of the record by user code",
    bodies: ["statement"],
    twin: `const got = require(path);\nrequire.cache[path]._compile('module.exports = { from: "compiled" };', path);\nconst imported = await import(path);`,
    cap: `${recordTable}\nconst got = require(path);\nrequire.cache[key]._compile('module.exports = { from: "compiled" };', path);\nconst imported = await import(path);`,
    record: { from: "compiled", gotIsExports: false, evaluations: 1 },
    asked: ["require", loadOfKey, "import"],
  },
] as const;
for (const { writer, bodies, twin: twinReaches, cap: capReaches, asked, ...rest } of writers) {
  const record = "record" in rest ? rest.record : null;
  for (const pkg of ["module", "untyped"] as const) {
    for (const body of bodies) {
      const file = `${pkg}/${body}.cjs`;
      const label = `${{ empty: "an empty", statement: "a statement-only", exports: "a CommonJS exports" }[body]} .cjs file in a package ${pkg === "module" ? 'of type "module"' : "with no type"}`;
      const outcome =
        "outcome" in rest
          ? rest.outcome
          : record
            ? "an import that no hook decides gets the require's one record"
            : "an import that no hook decides reads the file for itself, as natively";
      test.concurrent(`${label}, record naming K, ${writer}: ${outcome}`, async () => {
        const report = `report({ required: Object.prototype.toString.call(got), keys: Object.keys(imported).sort(), namespaceIsRequired: imported === got, defaultIsRequired: imported.default === got, default: JSON.stringify(imported.default) ?? null, evaluations: globalThis.mixedEvaluations ?? 0, asked: events.map(event => event.hook ?? (event.table === "record" ? event.mode : event.table)) });`;
        const path = `const path = import.meta.dir + ${JSON.stringify("/" + file)};\nconst key = path + "?omp-context=1";`;
        const { twin, cap } = await children(
          `${path}\n${twinReaches}\n${report}`,
          `${path}\n${capReaches}\n${report}`,
          false,
        );
        const { asked: capAsked, ...got } = cap.record;
        expect(capAsked).toEqual(asked);
        if (!record) {
          const { asked: _, ...native } = twin!;
          expect(got).toEqual(native);
        } else {
          expect(got).toEqual({
            required: "[object Object]",
            keys: ["default", "from"],
            namespaceIsRequired: false,
            defaultIsRequired: record.gotIsExports,
            default: JSON.stringify({ from: record.from }),
            evaluations: body === "empty" ? 0 : record.evaluations,
          });
        }
        expect(cap.exitCode).toBe(0);
      });
    }
  }
}

for (const state of ["fresh", "imported", "typed-imported"] as const) {
  for (const operand of ["plain", "key"] as const) {
    test.concurrent(`pending require diagnostics retain the written ${operand} operand with a ${state} entry`, async () => {
      const setup =
        state === "imported"
          ? `await import(P);`
          : state === "typed-imported"
            ? `await import(P, { with: { type: "text" } });`
            : "";
      const hook = `
        const hooked = [];
        const answers = [];
        Bun.plugin({ name: "pending operand", setup(build) {
          build.onLoad({ filter: /target\\.mjs(?:\\?.*)?$/ }, args => {
            hooked.push(args.path);
            const answer = (async () => { await null; return { contents: 'export default "hook";', loader: "js" }; })();
            answers.push(answer);
            return answer;
          });
        } });
      `;
      const request = `
        const failed = await failure(() => require(${operand === "key" ? "K" : "P"}));
        await Promise.allSettled(answers);
        report({ failed, hooked });
      `;
      const { twin, cap } = await children(
        setup + hook + request,
        `keyedLoad("omp-context=1"); plainTable({ record: () => ({ key: K }) });` + setup + hook + request,
        false,
      );
      const path = `<dir>/target.mjs${operand === "key" ? "?omp-context=1" : ""}`;
      const failed = {
        name: "TypeError",
        message: `require() async module "${path}" is unsupported. use "await import()" instead.`,
      };
      expect(twin).toEqual({ failed, hooked: [path] });
      expect(cap.record).toEqual({ failed, hooked: ["<dir>/target.mjs"] });
      expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
    });
  }
}

for (const form of ["relative", "file-url"] as const) {
  for (const query of ["", "?omp-context=1"] as const) {
    test.concurrent(`pending require diagnostics preserve a ${form} operand ${query ? "with a query" : "without a query"}: ${query && form === "relative" ? "its written query" : "the native plain path"}`, async () => {
      const source = `
        import { pathToFileURL } from "node:url";
        const specifier = ${form === "relative" ? '"./target.mjs"' : "pathToFileURL(P).href"} + ${JSON.stringify(query)};
        const answers = [];
        Bun.plugin({ name: "written query", setup(build) {
          build.onLoad({ filter: /target\\.mjs(?:\\?.*)?$/ }, () => {
            const answer = (async () => { await null; return { contents: 'export default "hook";', loader: "js" }; })();
            answers.push(answer);
            return answer;
          });
        } });
        const failed = await failure(() => require(specifier));
        await Promise.allSettled(answers);
        report({ failed });
      `;
      const { twin, cap } = await children(
        source,
        `keyedLoad("omp-context=1"); plainTable({ record: () => ({ key: K }) });` + source,
        false,
      );
      const expected = {
        failed: { name: "TypeError", message: `require() async module "<dir>/target.mjs${form === "relative" ? query : ""}" is unsupported. use "await import()" instead.` },
      };
      expect(twin).toEqual(expected);
      expect(cap.record).toEqual(expected);
      expect({ stderr: cap.stderr, exitCode: cap.exitCode }).toEqual({ stderr: "", exitCode: 0 });
    });
  }
}

test.concurrent("a plain table's own code answer for a require of a path whose ES module the loader already fetched: the require binds that module, as Bun's own require does, and the answer is not compiled", async () => {
  const valid = 'export default { from: "table" };\n';
  const malformed = "export default {\n";
  const first = (cap: boolean) => `
    import { createRequire } from "node:module";
    import { writeFileSync } from "node:fs";
    const id = import.meta.dir + "/v.mjs";
    ${cap ? "" : `writeFileSync(id, ${JSON.stringify(malformed)});`}
    try {
      globalThis.stale = { value: createRequire(import.meta.url)(id) };
    } catch (error) {
      globalThis.stale = { error: { name: error?.name ?? null, message: error?.message ?? String(error) } };
    }
  `;
  const child = (cap: boolean) => `
    ${cap ? 'import { setPlainTable } from "bun:loader";' : ""}
    const dir = import.meta.dir;
    const loads = [];
    ${
      cap
        ? `setPlainTable({
      paths: new Set([dir + "/v.mjs"]),
      load(path, user) {
        loads.push({ path: path.replaceAll(dir, "<dir>"), user });
        return { contents: loads.length === 1 ? ${JSON.stringify(valid)} : ${JSON.stringify(malformed)}, loader: "js" };
      },
      resolve: () => null,
    });`
        : ""
    }
    const { ns } = await import("./parent.mjs");
    const stale = globalThis.stale;
    console.log(JSON.stringify({
      imported: ns.default,
      required: "error" in stale ? stale : { value: { default: stale.value.default } },
      namespaceIsRequired: stale.value === ns,
      loads,
    }));
  `;
  const files = (cap: boolean) => ({
    "v.mjs": valid,
    "first.mjs": first(cap),
    "parent.mjs": `import "./first.mjs";\nimport * as ns from "./v.mjs";\nexport { ns };\n`,
    "child.mjs": child(cap),
  });
  using twinDir = tempDir("plain-record-stale-code", files(false));
  using capDir = tempDir("plain-record-stale-code", files(true));
  const [twin, cap] = await Promise.all([
    run(String(twinDir), "child.mjs", await officialTwinExe()),
    run(String(capDir), "child.mjs"),
  ]);
  expect(twin.record).toEqual({
    imported: { from: "table" },
    required: { value: { default: { from: "table" } } },
    namespaceIsRequired: true,
    loads: [],
  });
  expect(cap.record).toEqual({
    ...twin.record,
    loads: [
      { path: "<dir>/v.mjs", user: null },
      { path: "<dir>/v.mjs", user: null },
    ],
  });
  expect(twin.exitCode).toBe(0);
  expect(cap.exitCode).toBe(0);
});

require("./hook-answer-matrix").hookAnswerCells("plain-record");
require("./hook-answer-matrix").staleDataCells();
