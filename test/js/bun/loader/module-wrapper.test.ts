// module-wrapper: `moduleWrapper()` gives the strings user code assigned to `Module.wrapper`, or null
// while no assignment overrides it; passed to `compileCommonJS`, that value gives what Bun's own loading
// gives with the same assignments.
//
// Each case runs two children over the same files in one directory: `cap.mjs`, which makes the
// assignments and compiles the file with `bun:loader`, and `twin.mjs`, its native twin, which makes the
// same assignments and loads the file with Bun's own `require` or `import`. Each child prints one JSON
// record; the test compares the two records.
import { describe, expect, test } from "bun:test";
import { bunEnv, bunExe, tempDir } from "harness";
import { officialTwinExe } from "./hook-answer-matrix";

const HELPER = String.raw`
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

export const QUERY = "omp-context=1";
export const at = name => join(import.meta.dir, name);
export const key = name => at(name) + "?" + QUERY;
export const read = path => readFileSync(path, "utf8");
export const nodeRequire = createRequire(at("h.mjs"));

export function emit(record) {
  process.stdout.write("\n" + JSON.stringify(record) + "\n");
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

// A JSON view of a value, with a "stack" string as the positions of file's frames.
export function view(value, file) {
  return JSON.parse(
    JSON.stringify(value === undefined ? null : value, (k, v) => {
      if (typeof v === "string" && k === "stack") return frames(v, file).map(({ name, line, column }) => ({ name, line, column }));
      return v === undefined ? null : v;
    }),
  );
}

// Calls a module function as Bun's own loading calls it: this is the record, then exports, require,
// module, __filename and __dirname.
export function callModule(result, file) {
  const module = { exports: {}, id: file, filename: file, loaded: false, children: [] };
  result.fn.apply(module, [module.exports, createRequire(file), module, file, dirname(file)]);
  return module.exports;
}
`;

type ChildRecord = Record<string, unknown>;

async function child(dir: string, entry: string, exe = bunExe()): Promise<ChildRecord> {
  await using proc = Bun.spawn({
    cmd: [exe, entry],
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

// Runs the twin and the capability child over the same files; a failure of the twin is reported first.
async function run(cap: string, twin: string) {
  using dir = tempDir("bun-loader-module-wrapper", { "body.cjs": BODY, "h.mjs": HELPER, "cap.mjs": cap, "twin.mjs": twin });
  const [t, c] = await Promise.allSettled([
    child(String(dir), "twin.mjs", await officialTwinExe()),
    child(String(dir), "cap.mjs"),
  ]);
  if (t.status === "rejected") throw t.reason;
  if (c.status === "rejected") throw c.reason;
  return { twin: t.value, cap: c.value };
}

const BODY =
  `globalThis.__log.push("body");\n` +
  `globalThis.__argc = arguments.length;\n` +
  `function where() {\n  return new Error("here").stack;\n}\n` +
  `module.exports = { value: 42, stack: where() };\n`;

const BUN_PAIR = ["(function(exports,require,module,__filename,__dirname){", "})"] as const;
// The first user pair's start holds line breaks, which move the body's lines.
const USER_PAIR = [
  "(function (exports, require, module, __filename, __dirname) {\nglobalThis.__log.push('wrapper 1:' + arguments.length);\n",
  "\n})",
] as const;
const SECOND_USER_PAIR = [
  "(globalThis.__log.push('outer 2'), function (exports, require, module, __filename, __dirname) { globalThis.__log.push('wrapper 2'); ",
  "\n})",
] as const;

// Each state is the assignments to Module.wrapper made before the file is reached, and the value
// moduleWrapper() gives after them.
const STATES = [
  ["no assignment", [], null],
  ["a user pair", [USER_PAIR], USER_PAIR],
  ["Bun's own pair written back after a user pair", [USER_PAIR, BUN_PAIR], null],
  ["a second user pair after Bun's own pair was written back", [USER_PAIR, BUN_PAIR, SECOND_USER_PAIR], SECOND_USER_PAIR],
] as const;

function scripts(writes: readonly (readonly [string, string])[], reach: "require" | "import") {
  const assign = writes.map(pair => `Module.wrapper = ${JSON.stringify(pair)};\n`).join("");
  const cap =
    String.raw`import * as loader from "bun:loader";
import Module from "node:module";
import * as h from "./h.mjs";
const before = loader.moduleWrapper();
` +
    assign +
    String.raw`
const wrapper = loader.moduleWrapper();
const getter = [...Module.wrapper];
const file = h.at("body.cjs");
globalThis.__log = [];
const compiled = loader.compileCommonJS({
  key: h.key("body.cjs"),
  source: h.read(file),
  loader: ${reach === "require" ? `"js"` : "null"},
  reach: ${JSON.stringify(reach)},
  wrapper,
});
const logBeforeCall = [...globalThis.__log];
const exports = h.callModule(compiled, file);
h.emit({
  before,
  wrapper,
  getter,
  log: globalThis.__log,
  logBeforeCall,
  argc: globalThis.__argc ?? null,
  argumentCount: compiled.argumentCount,
  exports: h.view(exports, file),
  queries: h.frames(exports.stack, file).map(f => f.query),
});
`;
  const twin =
    String.raw`import Module from "node:module";
import * as h from "./h.mjs";
` +
    assign +
    String.raw`
const getter = [...Module.wrapper];
const file = h.at("body.cjs");
globalThis.__log = [];
const exports = ${reach === "require" ? "h.nodeRequire(file)" : "(await import(file)).default"};
h.emit({ getter, log: globalThis.__log, argc: globalThis.__argc ?? null, exports: h.view(exports, file) });
`;
  return { cap, twin };
}

describe.concurrent("module-wrapper", () => {
  for (const [state, writes, expected] of STATES) {
    for (const reach of ["require", "import"] as const) {
      test(`${state}, then a CommonJS file reached by ${reach}: moduleWrapper() passed to compileCommonJS gives the native twin's wrapper calls, body run, exports and positions`, async () => {
        const { cap, twin } = scripts(writes, reach);
        const result = await run(cap, twin);
        expect(result.cap.before).toBeNull();
        expect(result.cap.wrapper).toEqual(expected);
        expect(result.cap.getter).toEqual(result.twin.getter);
        expect(result.cap.log).toEqual(result.twin.log);
        expect(result.cap.exports).toEqual(result.twin.exports);
        expect(result.cap.argc).toBe(result.twin.argc);
        expect(result.cap.argumentCount).toBe(5);
        // A user wrapper's program runs when Bun evaluates it to obtain the module function, before the call.
        const outer = (result.twin.log as string[]).filter(entry => entry === "outer 2");
        expect(result.cap.logBeforeCall).toEqual(outer);
        if ((result.twin.log as string[]).includes("body")) {
          expect(new Set(result.cap.queries as string[])).toEqual(new Set(["omp-context=1"]));
        }
      });
    }
  }
});
