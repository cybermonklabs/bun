// own-hooks: a load marks the Bun.plugin registrations it holds as its own, with ownHook for an onLoad or onResolve
// hook in any namespace, and with nativeOnlyResolveHook for an onResolve hook that the requests a load routes skip.
// While any Bun.plugin registration is held, Bun's own import compiles a file on the JS thread with the module type of
// its extension, so a .cjs or .cts file with no module syntax runs as CommonJS where with none it runs as an ES module.
// Bun leaves marked registrations out of that test, since Bun without the load holds none, and runs each ownHook-marked
// hook as any other for every request its filter matches, routed ones included. Each case runs a native twin, which
// holds only the registrations that user code makes, and the capability child, each in its own process, and compares
// what they print.
import { describe, expect, test } from "bun:test";
import { bunEnv, bunExe, tempDir } from "harness";
import { officialTwinExe } from "./hook-answer-matrix";

const Q = "omp-context=1";

// Shared by both children: prints one JSON line with the temporary directory replaced by "<dir>".
const observe = String.raw`
const dir = import.meta.dir;
export const at = name => dir + "/" + name;
export function report(record) {
  console.log(JSON.stringify(record, (_, v) => (typeof v === "string" ? v.replaceAll(dir, "<dir>") : v)));
}
export function thrown(error) {
  return { name: error?.name ?? null, message: error?.message ?? String(error) };
}
export async function outcome(fn) {
  try {
    return { value: await fn() };
  } catch (error) {
    return { error: thrown(error) };
  }
}
// Imports each file in turn: what its text pushed and its namespace's names, or what it threw.
export async function importEach(names, suffix = "") {
  const out = {};
  for (const name of names) {
    globalThis.ran = [];
    const result = await outcome(() => import(at(name) + suffix));
    out[name] = result.error ? result : { ran: globalThis.ran, names: Object.keys(result.value) };
  }
  return out;
}
`;

// No import, export, module, exports or require: the module type alone decides whether the text runs as CommonJS,
// where `arguments` is the wrapper's, or as an ES module.
const neutral = "globalThis.ran.push(typeof arguments);\n";

const subjectFiles: Record<string, string> = {};
for (const [dir, type] of [
  ["untyped", {}],
  ["module", { type: "module" }],
] as const) {
  subjectFiles[`${dir}/package.json`] = JSON.stringify({ name: dir, ...type });
  for (const ext of [".cjs", ".cts"]) subjectFiles[`${dir}/subject${ext}`] = neutral;
}
const subjects = Object.keys(subjectFiles).filter(name => !name.endsWith("/package.json"));

const esModule = { ran: ["undefined"], names: [] };
const commonJS = { ran: ["object"], names: ["default"] };

/** One JSON line a child printed; each test checks the fields it reads with the assertion that reads them. */
type Rec = { readonly [key: string]: unknown };
type Run = { record: Rec; stderr: string; exitCode: number | null };

async function run(cwd: string, entry: string, exe = bunExe()): Promise<Run> {
  await using proc = Bun.spawn({ cmd: [exe, entry], cwd, env: bunEnv, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  const records = stdout.split("\n").filter(line => line.startsWith("{"));
  if (records.length === 0) throw new Error(`${entry} wrote no record (exit code ${exitCode}):\n${stderr}`);
  return { record: JSON.parse(records[records.length - 1]), stderr, exitCode };
}

/** Runs the twin and the capability child at once, each in its own copy of the files; each getter throws what its child threw. */
async function pair(files: Record<string, string>, twin: string, cap: string) {
  const all = { "observe.mjs": observe, ...subjectFiles, ...files };
  using twinDir = tempDir("own-hooks", { ...all, "twin.mjs": twin });
  using capDir = tempDir("own-hooks", { ...all, "cap.mjs": cap });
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

/** The capability child's values with the load's query taken off every key, to compare with the twin's plain paths. */
function unkeyed<T>(value: T): T {
  return JSON.parse(JSON.stringify(value).replaceAll("?" + Q, ""));
}

const observed = `import { at, importEach, outcome, report } from "./observe.mjs";\n`;
// The capability child of a case that marks a registration with ownHook.
const ownPrelude = `import * as loader from "bun:loader";
if (!loader.capabilities.includes("own-hooks")) throw new Error("this build does not list the capability own-hooks");
const { ownHook, nativeOnlyResolveHook, registerLoad } = loader;
${observed}`;
// The capability child of a case that marks a registration with nativeOnlyResolveHook alone.
const nativeOnlyPrelude = `import { nativeOnlyResolveHook } from "bun:loader";\n${observed}`;

const plugin = (name: string, setup: string) =>
  `Bun.plugin({ name: ${JSON.stringify(name)}, setup(build) { ${setup} } });\n`;
const userPlugin = plugin("user", "build.onLoad({ filter: /\\.never$/ }, () => undefined);");
const importSubjects = `report(await importEach(${JSON.stringify(subjects)}));\n`;
/** A load whose `load` answers null for every key, and whose `resolve` is `resolve`. */
const nullTable = (resolve = "() => null") => `import { createRequire } from "node:module";
registerLoad({
  queries: [${JSON.stringify(Q)}],
  boundModule: {},
  resolve: ${resolve},
  load: () => null,
  require: key => createRequire(key.split("?")[0]),
  compiled() {},
  builtin: () => false,
  keyOf: () => null,
});\n`;

describe.concurrent(
  "an import with only a load's own registrations held gets the module type of Bun's own import with no registration",
  () => {
    const cases: [label: string, prelude: string, setup: string][] = [
      [
        "ownHook onLoad registrations, in the file namespace and in another",
        ownPrelude,
        'build.onLoad({ filter: /\\.never$/ }, ownHook(() => undefined)); build.onLoad({ filter: /.*/, namespace: "never" }, ownHook(() => undefined));',
      ],
      [
        "an ownHook onResolve registration in a namespace other than file",
        ownPrelude,
        'build.onResolve({ filter: /.*/, namespace: "never" }, ownHook(() => undefined));',
      ],
      [
        "an ownHook onResolve registration in the file namespace",
        ownPrelude,
        "build.onResolve({ filter: /\\.never$/ }, ownHook(() => undefined));",
      ],
      [
        "a nativeOnlyResolveHook onResolve registration",
        nativeOnlyPrelude,
        "build.onResolve({ filter: /\\.never$/ }, nativeOnlyResolveHook(() => undefined));",
      ],
    ];
    for (const [label, prelude, setup] of cases) {
      test(`with only ${label} held, each neutral file gets the module type of Bun's own import with no registration, which runs a .cjs and .cts with no package type as ES modules`, async () => {
        const result = await pair(
          {},
          observed + importSubjects,
          prelude + plugin("the load's own", setup) + importSubjects,
        );
        const twin = result.twin();
        expect(twin.record).toMatchObject({ "untyped/subject.cjs": esModule, "untyped/subject.cts": esModule });
        const cap = result.cap();
        expect(cap.record).toEqual(twin.record);
        expect(cap.exitCode).toBe(0);
      });
    }

    test("a key whose load answers null, with only ownHook registrations held, gets the module type of Bun's own import with no registration", async () => {
      const result = await pair(
        {},
        observed + importSubjects,
        ownPrelude +
          plugin("the load's own", "build.onLoad({ filter: /\\.never$/ }, ownHook(() => undefined));") +
          nullTable() +
          `report(await importEach(${JSON.stringify(subjects)}, ${JSON.stringify("?" + Q)}));\n`,
      );
      const twin = result.twin();
      expect(twin.record).toMatchObject({ "untyped/subject.cjs": esModule, "untyped/subject.cts": esModule });
      const cap = result.cap();
      expect(unkeyed(cap.record)).toEqual(twin.record);
      expect(cap.exitCode).toBe(0);
    });
  },
);

describe.concurrent(
  "an import with a user registration held besides a load's own gets the module type of Bun's own import with that registration",
  () => {
    const cases: [label: string, prelude: string, setup: string][] = [
      [
        "a nativeOnlyResolveHook registration",
        nativeOnlyPrelude,
        "build.onResolve({ filter: /\\.never$/ }, nativeOnlyResolveHook(() => undefined));",
      ],
      [
        "ownHook registrations",
        ownPrelude,
        'build.onLoad({ filter: /\\.never$/ }, ownHook(() => undefined)); build.onResolve({ filter: /.*/, namespace: "never" }, ownHook(() => undefined));',
      ],
    ];
    for (const [label, prelude, setup] of cases) {
      test(`with a user registration and ${label} held, each neutral file gets the module type of Bun's own import with the user registration, which runs a .cjs and .cts as CommonJS`, async () => {
        const result = await pair(
          {},
          observed + userPlugin + importSubjects,
          prelude + userPlugin + plugin("the load's own", setup) + importSubjects,
        );
        const twin = result.twin();
        expect(twin.record).toMatchObject({ "untyped/subject.cjs": commonJS, "untyped/subject.cts": commonJS });
        const cap = result.cap();
        expect(cap.record).toEqual(twin.record);
        expect(cap.exitCode).toBe(0);
      });
    }
  },
);

describe.concurrent("ownHook", () => {
  test("a hook that ownHook marks runs as an unmarked one does for what its filter matches: an onLoad hook in the file namespace and in another, and an onResolve hook in another", async () => {
    const hooks = (wrap: string) => `
      const calls = [];
      ${plugin(
        "hooks",
        `
        build.onLoad({ filter: /hooked\\.cjs$/ }, ${wrap}(args => {
          calls.push(["load", args.path]);
          return { contents: "export default 'from the hook';", loader: "js" };
        }));
        build.onResolve({ filter: /^thing$/, namespace: "virtual" }, ${wrap}(args => {
          calls.push(["resolve", args.path]);
          return { path: at("target.mjs") };
        }));
        build.onLoad({ filter: /.*/, namespace: "virtual" }, ${wrap}(args => {
          calls.push(["load", args.path]);
          return { exports: { kind: "virtual" }, loader: "object" };
        }));`,
      )}
      const hooked = await outcome(async () => (await import(at("hooked.cjs"))).default);
      const resolved = await outcome(async () => (await import("virtual:thing")).default);
      const loaded = await outcome(async () => (await import("virtual:other")).kind);
      report({ hooked, resolved, loaded, calls });
    `;
    const result = await pair(
      { "hooked.cjs": neutral, "target.mjs": 'export default "target";\n' },
      observed + hooks(""),
      ownPrelude + hooks("ownHook"),
    );
    const twin = result.twin();
    expect(twin.record).toMatchObject({
      hooked: { value: "from the hook" },
      resolved: { value: "target" },
      loaded: { value: "virtual" },
    });
    const cap = result.cap();
    expect(cap.record).toEqual(twin.record);
    expect(cap.exitCode).toBe(0);
  });

  // An import in the text of a module under a load's key is a request that the load routes: Bun skips its
  // nativeOnlyResolveHook registrations there. The cap registers one ahead of the marked hook, answering a file that
  // does not exist, so the cap gives the twin's result only when the routed request skips it and the marked hook
  // serves the request. The twin imports the files of no module syntax before it registers its hook, and the cap
  // after it registers its own, so each gets them with no registration of user code held.
  test("a file-namespace onResolve hook that ownHook marks serves a request that a load routes, an import in the text of a module under the load's key, as an unmarked hook serves the twin's import, and leaves the module type of each neutral file as Bun's own import with no registration gives it", async () => {
    const hook = (wrap: string) => `build.onResolve({ filter: /own-target\\.mjs$/ }, ${wrap}(args => {
      calls.push(["hook", args.path, args.importer]);
      return { path: at("target.mjs") };
    }));`;
    const skipped = `build.onResolve({ filter: /own-target\\.mjs$/ }, nativeOnlyResolveHook(args => {
      calls.push(["native-only", args.path, args.importer]);
      return { path: at("missing.mjs") };
    }));`;
    const serve = (suffix: string) =>
      `const served = await outcome(async () => (await import(at("entry.mjs") + ${JSON.stringify(suffix)})).default);\n`;
    const kinds = `const kinds = await importEach(${JSON.stringify(subjects)});\n`;
    const result = await pair(
      { "entry.mjs": 'export { default } from "./own-target.mjs";\n', "target.mjs": 'export default "target";\n' },
      observed +
        "const calls = [];\n" +
        kinds +
        plugin("hooks", hook("")) +
        serve("") +
        "report({ kinds, served, calls });\n",
      ownPrelude +
        "const calls = [], routes = [];\n" +
        plugin("the load's own", skipped + hook("ownHook")) +
        nullTable("(specifier, referrer, type, user) => { routes.push({ specifier, user }); return null; }") +
        kinds +
        serve("?" + Q) +
        "report({ kinds, served, calls, routes });\n",
    );
    const twin = result.twin();
    expect(twin.record).toMatchObject({
      kinds: { "untyped/subject.cjs": esModule, "untyped/subject.cts": esModule },
      served: { value: "target" },
      calls: [["hook", "./own-target.mjs", "<dir>/entry.mjs"]],
    });
    const cap = result.cap();
    const { routes, ...rest } = cap.record;
    expect(unkeyed(rest)).toEqual(twin.record);
    expect(routes).toContainEqual({ specifier: "./own-target.mjs", user: expect.stringContaining("target.mjs") });
    expect(cap.exitCode).toBe(0);
  });

  test("ownHook gives a distinct wrapper that forwards its receiver and arguments to the callback and gives the callback's result or throw", async () => {
    const result = await pair(
      {},
      observed + "report({});\n",
      ownPrelude +
        `const callback = function (a, b) { return { self: this, args: [a, b] }; };
        const hook = ownHook(callback);
        const receiver = { receiver: true };
        const called = hook.call(receiver, 1, "two");
        const throwing = ownHook(() => { throw new RangeError("from the callback"); });
        report({
          type: typeof hook,
          functionPrototype: Object.getPrototypeOf(hook) === Function.prototype,
          distinct: hook !== callback && ownHook(callback) !== hook,
          receiver: called.self === receiver,
          args: called.args,
          thrown: (await outcome(() => throwing())).error,
        });\n`,
    );
    const cap = result.cap();
    expect(cap.record).toEqual({
      type: "function",
      functionPrototype: true,
      distinct: true,
      receiver: true,
      args: [1, "two"],
      thrown: { name: "RangeError", message: "from the callback" },
    });
    expect(cap.exitCode).toBe(0);
  });

  test("ownHook throws a TypeError for a value that is not a function", async () => {
    const result = await pair(
      {},
      observed + "report({});\n",
      ownPrelude +
        "report({ refused: await Promise.all([undefined, 1, {}, 'f'].map(value => outcome(() => ownHook(value)))) });\n",
    );
    const cap = result.cap();
    const refusal = { error: { name: "TypeError", message: "ownHook expects a function" } };
    expect(cap.record).toEqual({ refused: [refusal, refusal, refusal, refusal] });
    expect(cap.exitCode).toBe(0);
  });
});
