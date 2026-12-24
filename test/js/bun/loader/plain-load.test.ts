// plain-load: for a plain path in the installed plain table's `paths`, Bun's own load of the path, by
// `import` or `require`, runs the user's `file` hooks first and then asks the table with their decision.
// Each case runs a native twin (the same files loaded by Bun's own `import` or `require`, no table
// installed, with a user hook giving the text the table gives) and the capability child, each in its
// own process, and compares what they print.
import { describe, expect, test } from "bun:test";
import { bunEnv, bunExe, isDebug, tempDir } from "harness";
import { officialTwinExe, withoutDebugFrames, type StackFrame } from "./hook-answer-matrix";

// Shared by both children: records every question a plain table gets and every hook call, and prints
// one JSON line with the temporary directory replaced by "<dir>".
const observe = String.raw`
const dir = import.meta.dir;
export const asked = [];
export const hookCalls = [];
export const a = dir + "/a.mjs";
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
function frames(error) {
  const out = [];
  for (const line of String(error?.stack ?? "").split("\n")) {
    const match = /^\s*at (?:(.*) \()?(\/.*?):(\d+):(\d+)\)?$/.exec(line);
    if (match && match[2].startsWith(dir) && match[2] !== Bun.main)
      out.push({ fn: match[1] ?? null, file: match[2], line: +match[3], column: +match[4] });
  }
  return out;
}
async function capture(fn) {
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
      at: list[0]?.file ?? null,
      frames: list,
    };
  }
}
// What a module gives the code that reached it: its default and named exports, and where its boom() throws.
export async function outcome(ns) {
  return {
    value: ns.default ?? null,
    named: ns.named ?? null,
    error: typeof ns.boom === "function" ? await capture(() => ns.boom()) : null,
  };
}
export const reach = {
  import: async path => outcome(await import(path)),
  require: async path => outcome(require(path)),
};
export function plainTable(name, paths, answer) {
  return {
    paths: new Set(paths),
    load(path, user) {
      asked.push({ table: name, path, user: contents(user) });
      return answer(path, user);
    },
  };
}
export function hook(name, filter, answer) {
  Bun.plugin({
    name,
    setup(build) {
      build.onLoad({ filter }, args => {
        hookCalls.push({ hook: name, path: args.path });
        return answer;
      });
    },
  });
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

const fileA = `export default "file a";\nexport function boom() {\n  throw new Error("from the file text");\n}\n`;
const tableText = `export default "table";\nexport function boom() {\n  throw new Error("from the table text");\n}\n`;
const hookText = (name: string) =>
  `export default "hook ${name}";\nexport function boom() {\n  throw new Error("from the ${name} hook text");\n}\n`;
const files = {
  "observe.mjs": observe,
  "a.mjs": fileA,
  "b.mjs": `export default "file b";\n`,
  "c.cjs": `module.exports = { default: "file c" };\n`,
  "data.json": `{ "from": "data.json" }\n`,
  "typed.mjs": `import data from "./data.json" with { type: "json" };\nexport default data;\n`,
  "mode-record.mjs": [
    `import * as statically from "cond.pkg";`,
    `globalThis.modeReach = "require";`,
    `const required = require("cond.pkg");`,
    `globalThis.modeReach = "import()";`,
    `const dynamic = await import("cond.pkg");`,
    `export { statically, required, dynamic };\n`,
  ].join("\n"),
  "node_modules/cond.pkg/package.json": JSON.stringify({
    name: "cond.pkg",
    exports: { import: "./import.mjs", require: "./require.cjs", default: "./default.cjs" },
  }),
  "node_modules/cond.pkg/import.mjs": `export default { branch: "import" };\n`,
  "node_modules/cond.pkg/require.cjs": `module.exports = { branch: "require" };\n`,
  "node_modules/cond.pkg/default.cjs": `module.exports = { branch: "default" };\n`,
  // A plain record whose import and require of ./g.mjs a user hook answers with the absolute name of a build.module()
  // module, and the file at that name's plain path.
  "virtual-record.mjs": `import { marker as imported } from "./g.mjs";\nconst required = require("./g.mjs").marker;\nexport { imported, required };\n`,
  "v.mjs": `export const marker = "disk";\n`,
};

const DEBUG_FRAMES: StackFrame[] = [
  { fn: "capture", file: "<dir>/observe.mjs", line: 40, column: 5 },
  { fn: "outcome", file: "<dir>/observe.mjs", line: 49, column: 3 },
];

/**
 * Runs `twin` and `cap`, each after the common imports, at once, and checks the twin's record with
 * `twinShape` before it returns the capability child's run, so that a wrong twin fails as itself.
 */
async function pair(twin: string, cap: string, twinShape: Rec): Promise<{ twin: Rec; cap: Run }> {
  const head = `import { a, asked, hook, hookCalls, plainTable, reach, report } from "./observe.mjs";\n`;
  using dir = tempDir("plain-load", {
    ...files,
    "twin.mjs": head + twin,
    "cap.mjs": `import { setPlainTable } from "bun:loader";\n` + head + cap,
  });
  const [t, c] = await Promise.allSettled([
    run(String(dir), "twin.mjs", await officialTwinExe()),
    run(String(dir), "cap.mjs"),
  ]);
  if (t.status === "rejected") throw t.reason;
  expect(t.value.record).toMatchObject(twinShape);
  expect(t.value.exitCode).toBe(0);
  if (c.status === "rejected") throw c.reason;
  return {
    twin: t.value.record,
    cap: isDebug ? { ...c.value, record: withoutDebugFrames(c.value.record, DEBUG_FRAMES) } : c.value,
  };
}

const asText = (text: string) => `({ contents: ${JSON.stringify(text)}, loader: "js" })`;
const throwsInA = { error: { at: "<dir>/a.mjs" } };

describe.concurrent("a plain path in the installed table's paths", () => {
  for (const by of ["import", "require"] as const) {
    describe(`reached by ${by}`, () => {
      test("with no user hook, the table answering contents", async () => {
        const { twin, cap } = await pair(
          `hook("same text", /a\\.mjs$/, ${asText(tableText)});\nreport({ ...(await reach.${by}(a)) });`,
          `setPlainTable(plainTable("table", [a], () => ${asText(tableText)}));\nreport({ ...(await reach.${by}(a)), asked });`,
          { value: "table", ...throwsInA },
        );
        expect(cap.record).toEqual({ ...twin, asked: [{ table: "table", path: "<dir>/a.mjs", user: null }] });
        expect(cap.exitCode).toBe(0);
      });

      for (const order of ["before", "after"] as const) {
        test(`with a matching user file hook installed ${order} setPlainTable`, async () => {
          const install = [
            `hook("first", /a\\.mjs$/, ${asText(hookText("first"))});`,
            `setPlainTable(plainTable("table", [a], (path, user) => user));`,
          ];
          const { twin, cap } = await pair(
            `${install[0]}\nreport({ ...(await reach.${by}(a)), hookCalls });`,
            `${(order === "before" ? install : install.toReversed()).join("\n")}\nreport({ ...(await reach.${by}(a)), hookCalls, asked });`,
            { value: "hook first", hookCalls: [{ hook: "first", path: "<dir>/a.mjs" }] },
          );
          expect(cap.record).toEqual({
            ...twin,
            asked: [{ table: "table", path: "<dir>/a.mjs", user: { contents: hookText("first"), loader: "js" } }],
          });
          expect(cap.exitCode).toBe(0);
        });
      }

      test("with two matching hooks, the first deciding", async () => {
        const hooks = `hook("first", /a\\.mjs$/, ${asText(hookText("first"))});\nhook("second", /\\.mjs$/, ${asText(hookText("second"))});`;
        const { twin, cap } = await pair(
          `${hooks}\nreport({ ...(await reach.${by}(a)), hookCalls });`,
          `${hooks}\nsetPlainTable(plainTable("table", [a], (path, user) => user));\nreport({ ...(await reach.${by}(a)), hookCalls, asked });`,
          { value: "hook first", hookCalls: [{ hook: "first", path: "<dir>/a.mjs" }] },
        );
        expect(cap.record).toEqual({
          ...twin,
          asked: [{ table: "table", path: "<dir>/a.mjs", user: { contents: hookText("first"), loader: "js" } }],
        });
        expect(cap.exitCode).toBe(0);
      });

      test("the table answering exports gives a record of those exports", async () => {
        const answer = `({ exports: { default: "table exports", named: 1 }, loader: "object" })`;
        const { twin, cap } = await pair(
          `hook("same exports", /a\\.mjs$/, ${answer});\nreport({ ...(await reach.${by}(a)) });`,
          `setPlainTable(plainTable("table", [a], () => ${answer}));\nreport({ ...(await reach.${by}(a)), asked });`,
          { value: "table exports", named: 1, error: null },
        );
        expect(cap.record).toEqual({ ...twin, asked: [{ table: "table", path: "<dir>/a.mjs", user: null }] });
        expect(cap.exitCode).toBe(0);
      });

      test("the table answering null gives the native twin's outcome", async () => {
        const { twin, cap } = await pair(
          `report({ ...(await reach.${by}(a)) });`,
          `setPlainTable(plainTable("table", [a], () => null));\nreport({ ...(await reach.${by}(a)), asked });`,
          { value: "file a", ...throwsInA },
        );
        expect(cap.record).toEqual({ ...twin, asked: [{ table: "table", path: "<dir>/a.mjs", user: null }] });
        expect(cap.exitCode).toBe(0);
      });
    });
  }
});

test("a debug run leaves out only the frames that a debug build adds, and every other frame stays compared", () => {
  const twin: StackFrame[] = [
    { fn: "boom", file: "<dir>/a.mjs", line: 3, column: 13 },
    { fn: "capture", file: "<dir>/observe.mjs", line: 29, column: 11 },
    { fn: "outcome", file: "<dir>/observe.mjs", line: 48, column: 50 },
    { fn: "<anonymous>", file: "<dir>/observe.mjs", line: 52, column: 25 },
  ];
  const debugRun = (frames: StackFrame[]) => ({
    error: {
      frames: [...frames.slice(0, 2), DEBUG_FRAMES[0], ...frames.slice(2, 3), DEBUG_FRAMES[1], ...frames.slice(3)],
    },
  });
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

// A user hook whose answer Bun refuses fails an import of a path in the set as Bun's own import of the file fails, and
// the table is not asked: Bun's hook runner refuses a null or undefined that the hook returns, and Bun's own import
// gives a pending answer's value to its validator, which refuses null and undefined, or fails with its rejection.
for (const [answered, answer, refusal] of [
  ["null", "null", { name: "TypeError", message: "onLoad() expects an object returned" }],
  ["undefined", "undefined", { name: "TypeError", message: "onLoad() expects an object returned" }],
  [
    "a pending null",
    "(async () => { await null; return null; })()",
    { name: "Error", message: "Expected module mock to return an object" },
  ],
  [
    "a pending undefined",
    "(async () => { await null; return undefined; })()",
    { name: "Error", message: "Expected module mock to return an object" },
  ],
  [
    "a pending rejection",
    `(async () => { await null; throw new Error("hook rejected later"); })()`,
    { name: "Error", message: "hook rejected later" },
  ],
] as const) {
  test.concurrent(
    `a path in the set whose user file hook answers ${answered}: its import fails as Bun's own import of the file fails, and the table is not asked`,
    async () => {
      const refusing = [
        `Bun.plugin({ name: "refusing", setup(build) { build.onLoad({ filter: /a\\.mjs$/ }, args => {`,
        `  hookCalls.push({ hook: "refusing", path: args.path });`,
        `  return ${answer};`,
        `}); } });`,
        `let failed = null;`,
        `try { await import(a); } catch (error) { failed = { name: error.name, message: error.message }; }`,
      ].join("\n");
      const { twin, cap } = await pair(
        `${refusing}\nreport({ failed, hookCalls });`,
        `setPlainTable(plainTable("table", [a], () => null));\n${refusing}\nreport({ failed, hookCalls, asked });`,
        { failed: refusal, hookCalls: [{ hook: "refusing", path: "<dir>/a.mjs" }] },
      );
      expect(cap.record).toEqual({ ...twin, asked: [] });
      expect(cap.exitCode).toBe(0);
    },
  );
}

test.concurrent("a path outside the set is never asked about", async () => {
  const outside = `const b = await reach.import(import.meta.dir + "/b.mjs");\nconst c = await reach.require(import.meta.dir + "/c.cjs");`;
  const { twin, cap } = await pair(
    `${outside}\nreport({ b: b.value, c: c.value });`,
    `setPlainTable(plainTable("table", [a], () => ${asText(tableText)}));\n${outside}\nconst inSet = await reach.import(a);\nreport({ b: b.value, c: c.value, inSet: inSet.value, asked });`,
    { b: "file b", c: "file c" },
  );
  expect(cap.record).toEqual({
    ...twin,
    inSet: "table",
    asked: [{ table: "table", path: "<dir>/a.mjs", user: null }],
  });
  expect(cap.exitCode).toBe(0);
});

test.concurrent("an import of a path in the set with a type attribute gets what the table answers", async () => {
  // An `exports` answer: Bun's own load of a hook's `json` text answer for an import throws a SyntaxError.
  const answer = `({ exports: { default: { from: "table" } }, loader: "object" })`;
  const { twin, cap } = await pair(
    `hook("same exports", /data\\.json$/, ${answer});\nreport({ data: (await import(import.meta.dir + "/typed.mjs")).default });`,
    `setPlainTable(plainTable("table", [import.meta.dir + "/data.json"], () => ${answer}));\nreport({ data: (await import(import.meta.dir + "/typed.mjs")).default, asked });`,
    { data: { from: "table" } },
  );
  expect(cap.record).toEqual({ ...twin, asked: [{ table: "table", path: "<dir>/data.json", user: null }] });
  expect(cap.exitCode).toBe(0);
});

test.concurrent("a table replaced is no longer asked, and its replacement answers for its own paths", async () => {
  const both = `const first = await reach.import(a);\nconst second = await reach.import(import.meta.dir + "/b.mjs");`;
  const { twin, cap } = await pair(
    `${both}\nreport({ a: first.value, b: second.value });`,
    [
      `setPlainTable(plainTable("one", [a], () => ${asText(`export default "one";`)}));`,
      `setPlainTable(plainTable("two", [import.meta.dir + "/b.mjs"], () => ${asText(`export default "two";`)}));`,
      both,
      `report({ a: first.value, b: second.value, asked });`,
    ].join("\n"),
    { a: "file a", b: "file b" },
  );
  expect(cap.record).toEqual({ a: twin.a, b: "two", asked: [{ table: "two", path: "<dir>/b.mjs", user: null }] });
  expect(cap.exitCode).toBe(0);
});

test.concurrent("a table dropped by its returned function is no longer asked", async () => {
  const { twin, cap } = await pair(
    `report({ a: (await reach.import(a)).value });`,
    `const drop = setPlainTable(plainTable("table", [a], () => ${asText(tableText)}));\ndrop();\nreport({ a: (await reach.import(a)).value, asked });`,
    { a: "file a" },
  );
  expect(cap.record).toEqual({ ...twin, asked: [] });
  expect(cap.exitCode).toBe(0);
});

test.concurrent("a plain record's import and require reach the plain table each in its own mode", async () => {
  // Run-time imports, so that the capability child's table is installed before Bun resolves mode-record.mjs's
  // imports. Each reach names itself in globalThis.modeReach before its request, so the table's log says which reach
  // asked.
  const reachAll = [
    `import { createRequire } from "node:module";`,
    `const branch = value => (value.default ?? value).branch;`,
    `const record = import.meta.dir + "/mode-record.mjs";`,
    `globalThis.modeReach = "static import";`,
    `const loaded = await import(record);`,
    `globalThis.modeReach = "createRequire";`,
    `const created = createRequire(record)("cond.pkg");`,
    `const reached = {`,
    `  "static import": branch(loaded.statically),`,
    `  "import()": branch(loaded.dynamic),`,
    `  require: branch(loaded.required),`,
    `  createRequire: branch(created),`,
    `};`,
  ].join("\n");
  const { twin, cap } = await pair(
    `${reachAll}\nreport(reached);`,
    [
      `const pkg = import.meta.dir + "/node_modules/cond.pkg/";`,
      `const conditions = JSON.parse(await Bun.file(pkg + "package.json").text()).exports;`,
      `setPlainTable({`,
      `  paths: new Set([import.meta.dir + "/mode-record.mjs"]),`,
      `  load: () => null,`,
      `  resolve(specifier, referrer, type, user, mode) {`,
      `    const key = pkg + (conditions[mode] ?? conditions.default).slice("./".length);`,
      `    asked.push({ reach: globalThis.modeReach, specifier, referrer, type, user, mode: mode ?? null, key });`,
      `    return { key };`,
      `  },`,
      `});`,
      reachAll,
      `report({ ...reached, asked });`,
    ].join("\n"),
    { "static import": "import", "import()": "import", require: "require", createRequire: "require" },
  );
  const modes = [
    { reach: "static import", mode: "import" },
    { reach: "require", mode: "require" },
    { reach: "import()", mode: "import" },
    { reach: "createRequire", mode: "require" },
  ] as const;
  const asked = cap.record.asked as readonly Rec[] | undefined;
  expect(asked?.map(({ reach, mode }) => ({ reach, mode }))).toEqual(modes);
  const request = { specifier: "cond.pkg", referrer: "<dir>/mode-record.mjs", type: null, user: null };
  const target = { import: "import.mjs", require: "require.cjs" };
  expect(cap.record).toEqual({
    ...twin,
    asked: modes.map(({ reach, mode }) => ({
      reach,
      ...request,
      mode,
      key: `<dir>/node_modules/cond.pkg/${target[mode]}`,
    })),
  });
  expect(cap.exitCode).toBe(0);
});

// The second name ends in the query of a load that the capability child registers, which gives no file of its graph
// that key; the load notes every key it is asked to load and every path keyOf is asked about.
const liveLoad = String.raw`import { registerLoad } from "bun:loader";
const loads = [];
const keyOfs = [];
const unasked = fn => () => {
  throw new Error("the load's " + fn + " was asked");
};
registerLoad({
  queries: ["omp-context=1"],
  boundModule: {},
  resolve: unasked("resolve"),
  load: key => (loads.push(key), null),
  require: () => require,
  compiled: () => {},
  builtin: unasked("builtin"),
  keyOf: path => (keyOfs.push(path), null),
});`;

for (const [answer, name, load] of [
  ["the absolute path of a build.module() module, beside a file at that path", `import.meta.dir + "/v.mjs"`, null],
  [
    "the absolute path of a build.module() module whose name ends in a live load's query, beside a file at its plain path",
    `import.meta.dir + "/v.mjs?omp-context=1"`,
    liveLoad,
  ],
] as const) {
  test.concurrent(
    `a plain record's import and require whose user hook answers ${answer}, get the module, and the plain table's resolve is not asked`,
    async () => {
      // Run-time imports, so that the hook and the capability child's table are in place before Bun resolves the
      // record's requests. The table answers the file at the hook's answer, under a query, as a host copy.
      const setup = [
        `const offered = [];`,
        `Bun.plugin({`,
        `  name: "virtual",`,
        `  setup(build) {`,
        `    build.module(${name}, () => ({ exports: { marker: "virtual" }, loader: "object" }));`,
        `    build.onResolve({ filter: /^\\.\\/g\\.mjs$/ }, args => {`,
        `      offered.push(args.path);`,
        `      return { path: ${name} };`,
        `    });`,
        `  },`,
        `});`,
      ].join("\n");
      const reachRecord = `const { imported, required } = await import(import.meta.dir + "/virtual-record.mjs");`;
      const { twin, cap } = await pair(
        `${setup}\n${reachRecord}\nreport({ imported, required, offered });`,
        [
          setup,
          ...(load ? [load] : []),
          `setPlainTable({`,
          `  paths: new Set([import.meta.dir + "/virtual-record.mjs"]),`,
          `  load: () => null,`,
          `  resolve(specifier, referrer, type, user, mode) {`,
          `    asked.push({ specifier, user, mode });`,
          `    return { key: import.meta.dir + "/v.mjs?plain=1" };`,
          `  },`,
          `});`,
          reachRecord,
          `report({ imported, required, offered, asked${load ? ", loads, keyOfs" : ""} });`,
        ].join("\n"),
        { imported: "virtual", required: "virtual" },
      );
      expect(cap.record).toEqual({ ...twin, asked: [], ...(load ? { loads: [], keyOfs: ["<dir>/v.mjs"] } : {}) });
      expect(cap.exitCode).toBe(0);
    },
  );
}

test.concurrent(
  "resolves a host-served import from a plain path through the plain table after user hooks",
  async () => {
    const reaches = ["static", "dynamic", "esm-require", "cjs-require", "create-require"] as const;
    const cases = [
      { name: "bare-host", specifier: "plain-host", native: "disk host", host: "namespace", hooks: [] },
      {
        name: "eligible-host",
        specifier: "./host-request.mjs",
        native: "native request",
        host: "file",
        hooks: ["first", "second", "third"],
      },
      {
        name: "file-host",
        specifier: "./file-request.mjs",
        native: "user answer",
        host: "namespace",
        hooks: ["first", "second"],
        user: "<dir>/user-answer.mjs",
      },
      { name: "numeric-host", specifier: "plain-host.a.1", native: "numeric package", host: "file", hooks: [] },
      {
        name: "unicode-host",
        specifier: "plain-host.é",
        native: "unicode package",
        host: "namespace",
        hooks: ["first", "second", "third"],
      },
      { name: "null-native", specifier: "plain-mode", native: "mode", host: null, hooks: [] },
      {
        name: "null-file",
        specifier: "./mode-request.mjs",
        native: "mode",
        host: null,
        hooks: ["first", "second"],
        user: "plain-mode.pkg",
        after: ["first", "second", "third"],
      },
      {
        name: "other-namespace",
        specifier: "./other-request.mjs",
        native: "other namespace",
        host: null,
        hooks: ["first", "second"],
        other: true,
      },
    ] as const;
    const moduleText = (label: string, commonJS = false) => {
      const body = `
      const counts = (globalThis.plainResolverEvaluations ??= {});
      const label = ${JSON.stringify(label)};
      const evaluation = counts[label] = (counts[label] ?? 0) + 1;
    `;
      return body + (commonJS ? `module.exports = { label, evaluation };` : `export { label, evaluation };`);
    };
    const fixtureFiles: Record<string, string> = {
      "observe.mjs": observe,
      "canonical-host.mjs": moduleText("canonical file"),
      "canonical-namespace.mjs": moduleText("canonical namespace"),
      "other-namespace.mjs": moduleText("other namespace"),
      "host-request.mjs": moduleText("native request"),
      "user-answer.mjs": moduleText("user answer"),
      "host-outside.mjs": `import * as value from "plain-host"; export { value };`,
      "boundaries.mjs": `
      export const generated = () => eval('import("plain-host")');
      export const resolved = () => [import.meta.resolve("plain-mode"), require.resolve("plain-mode")];
    `,
    };
    for (const [name, label] of [
      ["plain-host", "disk host"],
      ["plain-host.a.1", "numeric package"],
      ["plain-host.é", "unicode package"],
    ]) {
      fixtureFiles[`node_modules/${name}/package.json`] = JSON.stringify({ name, exports: "./index.mjs" });
      fixtureFiles[`node_modules/${name}/index.mjs`] = moduleText(label);
    }
    for (const name of ["plain-mode", "plain-mode.pkg"]) {
      fixtureFiles[`node_modules/${name}/package.json`] = JSON.stringify({
        name,
        exports: { import: "./import.mjs", require: "./require.cjs" },
      });
      fixtureFiles[`node_modules/${name}/import.mjs`] = moduleText(`${name} import`);
      fixtureFiles[`node_modules/${name}/require.cjs`] = moduleText(`${name} require`, true);
    }
    for (const reach of reaches) {
      for (const row of cases) {
        const specifier = JSON.stringify(row.specifier);
        const path = `${reach}-${row.name}.${reach === "cjs-require" ? "cjs" : "mjs"}`;
        fixtureFiles[path] =
          reach === "static"
            ? `import * as value from ${specifier}; export { value };`
            : reach === "cjs-require"
              ? `module.exports = { load: () => require(${specifier}) };`
              : `export const load = () => ${reach === "dynamic" ? "import" : "require"}(${specifier});`;
      }
    }
    // Runtime imports keep hook and table installation ahead of the resolver reach under test.
    const driver = String.raw`
    import { createRequire } from "node:module";
    import { readFileSync } from "node:fs";
    import { report } from "./observe.mjs";
    const dir = import.meta.dir;
    const cases = ${JSON.stringify(cases)};
    const reaches = ${JSON.stringify(reaches)};
    export async function main(api, order) {
      const trace = [], loads = [], rows = [];
      Bun.plugin({
        name: "canonical plain resolver namespaces",
        setup(build) {
          for (const [namespace, file] of [
            ["plain-canonical", "canonical-namespace.mjs"],
            ["plain-other", "other-namespace.mjs"],
          ]) {
            build.onResolve({ filter: /.*/, namespace }, args => ({ path: args.path, namespace }));
            build.onLoad({ filter: /.*/, namespace }, () => ({
              contents: readFileSync(dir + "/" + file, "utf8"),
              loader: "js",
            }));
          }
        },
      });
      const fileHost = await import(dir + "/canonical-host.mjs");
      const namespaceHost = await import("plain-canonical:shared");
      const nativeRequire = createRequire(import.meta.url);
      const native = {
        "bare-host": await import("plain-host"),
        "eligible-host": await import(dir + "/host-request.mjs"),
        "file-host": await import(dir + "/user-answer.mjs"),
        "numeric-host": await import("plain-host.a.1"),
        "unicode-host": await import("plain-host.é"),
      };
      const modes = {
        "null-native": [await import("plain-mode"), nativeRequire("plain-mode")],
        "null-file": [await import("plain-mode.pkg"), nativeRequire("plain-mode.pkg")],
      };
      const pathOf = (reach, name) => dir + "/" + reach + "-" + name + (reach === "cjs-require" ? ".cjs" : ".mjs");
      const paths = new Set(reaches.flatMap(reach => cases.map(row => pathOf(reach, row.name))));
      paths.add(dir + "/boundaries.mjs");
      const table = {
        paths,
        load(path, user) {
          loads.push({ path, user });
          return null;
        },
        resolve(specifier, referrer, type, user) {
          trace.push({ fn: "resolve", specifier, referrer, type, user });
          const row = cases.find(row => row.specifier === specifier);
          if (!row) throw new Error("unexpected plain resolution: " + specifier);
          return row.host ? { key: row.host === "file" ? dir + "/canonical-host.mjs" : "plain-canonical:shared" } : null;
        },
      };
      const installHooks = () => Bun.plugin({
        name: "plain resolver user order",
        setup(build) {
          for (const name of ["first", "second", "third"]) {
            build.onResolve({
              filter: /^(?:\.\/(?:host|file|mode|other)-request\.mjs|plain-(?:host(?:\.a\.1|\.é)?|mode(?:\.pkg)?))$/,
              namespace: "file",
            }, args => {
              trace.push({ fn: "hook", name, args: { ...args } });
              if (name !== "second") return;
              if (args.path === "./file-request.mjs") return { path: dir + "/user-answer.mjs", namespace: "file" };
              if (args.path === "./mode-request.mjs") return { path: "plain-mode.pkg", namespace: "file" };
              if (args.path === "./other-request.mjs")
                return { path: "shared?plain-resolver=owned", namespace: "plain-other" };
            });
          }
        },
      });
      let dropPlain, dropKeyed;
      try {
        if (api) {
          const unexpected = () => { throw new Error("a native namespace acquired a keyed owner"); };
          dropKeyed = api.registerLoad({
            queries: ["plain-resolver=owned"], boundModule: {},
            resolve: unexpected, load: unexpected, require: unexpected,
            compiled: unexpected, builtin: unexpected, keyOf: unexpected,
          });
        }
        if (api && order === "before") dropPlain = api.setPlainTable(table);
        installHooks();
        if (api && order === "after") dropPlain = api.setPlainTable(table);
        for (const reach of reaches) {
          for (const row of cases) {
            trace.length = loads.length = 0;
            const path = pathOf(reach, row.name);
            let value;
            if (reach === "create-require") value = createRequire(path)(row.specifier);
            else if (reach === "cjs-require") value = nativeRequire(path).load();
            else {
              const source = await import(path);
              value = reach === "static" ? source.value : await source.load();
            }
            const other = row.name === "other-namespace" ? await import("plain-other:shared?plain-resolver=owned") : null;
            const nativeValue =
              row.native === "mode"
                ? modes[row.name][reach === "static" || reach === "dynamic" ? 0 : 1]
                : other ?? native[row.name];
            rows.push({
              reach, answer: row.name, label: value.label, evaluation: value.evaluation,
              sameNative: value === nativeValue,
              sameFileHost: value === fileHost, sameNamespaceHost: value === namespaceHost,
              sameOther: other !== null && value === other, trace: [...trace], loads: [...loads],
            });
          }
        }
        trace.length = loads.length = 0;
        const outsider = (await import(dir + "/host-outside.mjs")).value;
        const outside = { sameNative: outsider === native["bare-host"], label: outsider.label, trace: [...trace], loads: [...loads] };
        trace.length = loads.length = 0;
        const boundaries = await import(dir + "/boundaries.mjs");
        const generated = await boundaries.generated();
        const boundary = {
          sameNative: generated === native["bare-host"], resolved: boundaries.resolved(),
          trace: [...trace], loads: [...loads],
        };
        report({ rows, outside, boundary, evaluations: globalThis.plainResolverEvaluations });
      } finally {
        dropPlain?.();
        dropKeyed?.();
      }
    }
  `;
    using dir = tempDir("plain-resolver", {
      ...fixtureFiles,
      "resolver-driver.mjs": driver,
      "twin.mjs": `import { main } from "./resolver-driver.mjs"; await main(null, "before");`,
      "cap-before.mjs": `
      import { registerLoad, setPlainTable } from "bun:loader";
      import { main } from "./resolver-driver.mjs";
      await main({ registerLoad, setPlainTable }, "before");
    `,
      "cap-after.mjs": `
      import { registerLoad, setPlainTable } from "bun:loader";
      import { main } from "./resolver-driver.mjs";
      await main({ registerLoad, setPlainTable }, "after");
    `,
    });
    const expected = (capability: boolean) => ({
      rows: reaches.flatMap(reach =>
        cases.map(row => {
          const referrer = `<dir>/${reach}-${row.name}.${reach === "cjs-require" ? "cjs" : "mjs"}`;
          const hooks = (names: readonly string[], path: string) =>
            names.map(name => ({ fn: "hook", name, args: { path, importer: referrer } }));
          const mode = reach === "static" || reach === "dynamic" ? "import" : "require";
          const label =
            row.native === "mode"
              ? `${row.name === "null-native" ? "plain-mode" : "plain-mode.pkg"} ${mode}`
              : row.native;
          const host = capability ? row.host : null;
          return {
            reach,
            answer: row.name,
            label: host ? `canonical ${host}` : label,
            evaluation: 1,
            sameNative: !host,
            sameFileHost: host === "file",
            sameNamespaceHost: host === "namespace",
            sameOther: row.name === "other-namespace",
            trace: [
              ...hooks(row.hooks, row.specifier),
              ...(capability && !("other" in row)
                ? [
                    {
                      fn: "resolve",
                      specifier: row.specifier,
                      referrer,
                      type: null,
                      user: "user" in row ? row.user : null,
                    },
                  ]
                : []),
              ...("after" in row ? hooks(row.after, "plain-mode.pkg") : []),
            ],
            loads: capability && reach !== "create-require" ? [{ path: referrer, user: null }] : [],
          };
        }),
      ),
      outside: {
        sameNative: true,
        label: "disk host",
        trace: [],
        loads: [],
      },
      boundary: {
        sameNative: true,
        resolved: ["file://<dir>/node_modules/plain-mode/import.mjs", "<dir>/node_modules/plain-mode/require.cjs"],
        trace: [],
        loads: capability ? [{ path: "<dir>/boundaries.mjs", user: null }] : [],
      },
      evaluations: {
        "canonical file": 1,
        "canonical namespace": 1,
        "other namespace": 1,
        "disk host": 1,
        "native request": 1,
        "user answer": 1,
        "numeric package": 1,
        "unicode package": 1,
        "plain-mode import": 1,
        "plain-mode require": 1,
        "plain-mode.pkg import": 1,
        "plain-mode.pkg require": 1,
      },
    });
    const twin = await run(String(dir), "twin.mjs", await officialTwinExe());
    expect(twin).toEqual({ record: expected(false), stderr: "", exitCode: 0 });
    for (const order of ["before", "after"]) {
      const cap = await run(String(dir), `cap-${order}.mjs`);
      expect(cap).toEqual({ record: expected(true), stderr: "", exitCode: 0 });
    }
  },
);

describe("require-route plain controls", () => {
  for (const answer of ["null", "CommonJS text"] as const) {
    for (const reach of ["require", "import"] as const) {
      for (const wrapper of [false, true]) {
        for (const extension of [false, true]) {
          test(`${answer}, ${reach}, ${wrapper ? "custom" : "default"} Module.wrapper, ${extension ? "replaced" : "native"} Module._extensions: plain load preserves native value and identity`, async () => {
            const source = `globalThis.__plainBodies++;\nmodule.exports = globalThis.__plainValue;\n`;
            const setup = `
              import Module, { createRequire } from "node:module";
              globalThis.__plainBodies = 0;
              globalThis.__plainWrappers = 0;
              globalThis.__plainValue = { x: 1 };
              const require = createRequire(import.meta.url);
              const path = import.meta.dir + "/c.cjs";
              const handled = [];
              ${wrapper ? `Module.wrapper = ["(function(exports,require,module,__filename,__dirname){globalThis.__plainWrappers++;\\n", "\\n})"];` : ""}
              ${extension ? `Module._extensions[".cjs"] = function(module, filename) { handled.push(filename); module.exports = globalThis.__plainValue; };` : ""}
            `;
            const use = `
              const first = ${reach === "require" ? "require(path)" : "(await import(path)).default"};
              const second = ${reach === "require" ? "require(path)" : "(await import(path)).default"};
              report({
                value: first ?? null,
                token: first === globalThis.__plainValue,
                same: first === second,
                bodies: globalThis.__plainBodies,
                wrappers: globalThis.__plainWrappers,
                handled,
              });
            `;
            const tempFiles = {
              ...files,
              "c.cjs": source,
              "twin.mjs":
                `import { hook, report } from "./observe.mjs";\n` +
                setup +
                (answer === "null"
                  ? ""
                  : `hook("plain-twin", /c\\.cjs$/, { contents: ${JSON.stringify(source)}, loader: "js" });\n`) +
                use,
              "cap.mjs":
                `import { setPlainTable } from "bun:loader";\nimport { plainTable, report } from "./observe.mjs";\n` +
                setup +
                `setPlainTable(plainTable("route", [path], () => (${answer === "null" ? "null" : `{ contents: ${JSON.stringify(source)}, loader: "js" }`})));\n` +
                use,
            };
            using dir = tempDir("plain-require-route", tempFiles);
            const [twin, cap] = await Promise.all([
              run(String(dir), "twin.mjs", await officialTwinExe()),
              run(String(dir), "cap.mjs"),
            ]);
            expect(twin.exitCode).toBe(0);
            expect(cap).toEqual(twin);
          });
        }
      }
    }
  }
});

require("./hook-answer-matrix").hookAnswerCells("plain-load");
