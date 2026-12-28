// The hook-answer matrix of the rv11 design: every cell of `expected-results.json`, which
// `/legion/scratch/tmp/rv11-design-gen.zGF7Gi/gen.mjs` writes, as one test named `hook answer [<cell id>]`. The kinds,
// sets and slots below are that generator's tables, ported so that each expectation is data a test can check rather
// than the generator's prose; `hookAnswerCells(capability)` registers the cells of one capability file. Each cell runs
// a twin (Bun's own requests of the plain path, no table, on official Bun 1.4.5: officialTwinExe) and a cap (the build
// under test, its tables live), each in its own copy of the files, and compares their records as `observations.md` says.
import { test } from "bun:test";
import type * as HarnessModule from "harness";
let harnessModule: typeof HarnessModule | undefined;
function harness() {
  return (harnessModule ??= require("harness"));
}
import { createReadStream, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";

type Mode = "settled" | "pending";
type Form = "import" | "require" | "requireStep+requireUnderKey" | "requireWithOwner";
type Producer =
  "hook" | "no-hook" | "table-own" | "table-own-over-hook" | "table-null-then-file" | "hook-then-table-null";
type Result = "native-twin" | "set-aside" | "keyed-rule";

type KindInfo = {
  accepted: boolean;
  requireOnly?: boolean;
  settledOnly?: boolean;
  pendingOnly?: boolean;
  tableOnly?: boolean;
  explicitOnly?: boolean;
};

// The order is the generator's: the sets below are filtered from it.
const KINDS: Record<string, KindInfo> = {
  "code-es": { accepted: true },
  "code-cjs": { accepted: true },
  "code-bad": { accepted: true },
  "code-ts": { accepted: true },
  "code-json": { accepted: true },
  "code-view": { accepted: true },
  "code-noloader": { accepted: true },
  obj: { accepted: true },
  "obj-esm-default": { accepted: true },
  "obj-esm-undefined": { accepted: true, requireOnly: true },
  // Bun fills only a `require`'s CommonJS record for an object answer whose `__esModule` reads truthy and whose
  // `default` is not undefined (ModuleLoader.cpp serveOnLoadResult): these two edges of that shape are row 2 of
  // 68d1bf7d, as official Bun 1.4.5 gives them (d0fff895).
  "obj-esm-null": { accepted: true, explicitOnly: true },
  "obj-esm-inherited": { accepted: true, explicitOnly: true },
  "obj-esm-getter-throws": { accepted: true, requireOnly: true },
  "obj-default-getter-throws": { accepted: true },
  "obj-no-exports": { accepted: false },
  "bad-loader": { accepted: false },
  "no-contents": { accepted: false },
  "loader-getter-throws": { accepted: false },
  "loader-coercion-throws": { accepted: false },
  "no-hook": { accepted: true, explicitOnly: true },
  "code-neutral": { accepted: true, explicitOnly: true, tableOnly: true },
  "read-once": { accepted: true },
  null: { accepted: false },
  undefined: { accepted: false },
  throw: { accepted: false, settledOnly: true },
  rejection: { accepted: false, pendingOnly: true },
  "table-number": { accepted: false, tableOnly: true },
  "table-promise": { accepted: false, tableOnly: true },
};
const kindNames = Object.keys(KINDS);

type KindSet = { settled: readonly string[]; pending: readonly string[]; allForms?: boolean };
const sets: Record<string, KindSet> = {
  full: {
    settled: kindNames.filter(
      k => !KINDS[k].pendingOnly && !KINDS[k].tableOnly && !KINDS[k].explicitOnly && k !== "code-noloader",
    ),
    pending: kindNames.filter(
      k => !KINDS[k].settledOnly && !KINDS[k].tableOnly && !KINDS[k].explicitOnly && k !== "code-noloader",
    ),
  },
  native: {
    settled: [
      "code-es",
      "code-bad",
      "obj",
      "obj-esm-default",
      "obj-esm-undefined",
      "obj-esm-getter-throws",
      "bad-loader",
      "loader-getter-throws",
      "loader-coercion-throws",
      "read-once",
      "null",
      "throw",
    ],
    pending: ["code-es", "code-bad", "obj-esm-default", "null", "rejection"],
  },
  // On record reuse Bun's own handling of an object answer reads its __esModule and default getters, so the getter
  // kinds are kept on imports too.
  reuse: {
    allForms: true,
    settled: [
      "code-es",
      "code-cjs",
      "code-bad",
      "obj",
      "obj-esm-default",
      "obj-esm-getter-throws",
      "obj-default-getter-throws",
      "bad-loader",
      "loader-getter-throws",
      "loader-coercion-throws",
      "read-once",
      "null",
      "undefined",
      "throw",
    ],
    pending: ["code-es", "code-bad", "obj-esm-default", "bad-loader", "null", "undefined", "rejection"],
  },
  rep: {
    settled: ["code-es", "code-bad", "obj-esm-default", "null"],
    pending: ["code-es", "code-bad", "null", "rejection"],
  },
  min: { settled: ["code-es", "obj-esm-default", "null"], pending: ["code-bad"] },
  sync: {
    settled: ["code-es", "code-bad", "obj-esm-default", "null", "throw", "read-once", "bad-loader"],
    pending: ["code-es", "rejection", "null", "bad-loader"],
  },
};
type SetRef = string | { name: string; extra?: { settled?: readonly string[]; pending?: readonly string[] } };

function kindsFor(ref: SetRef, form: "import" | "require") {
  const name = typeof ref === "string" ? ref : ref.name;
  const extra = typeof ref === "string" ? {} : (ref.extra ?? {});
  const set = sets[name];
  const pick = (list: readonly string[]) =>
    list.filter(k => form === "require" || set.allForms || !KINDS[k].requireOnly);
  return {
    settled: [...new Set([...pick(set.settled), ...pick(extra.settled ?? [])])],
    pending: [...new Set([...pick(set.pending), ...pick(extra.pending ?? [])])],
  };
}

// ---------- What a cell expects, as data ----------

/** A role name of a module: `K:<file>` is the file's key in the cap and its plain path in the twin; `P:<file>` the plain path. */
type Ref = string;
type Fn = "load" | "compiled" | "resolve" | "record" | "require";
const ALL_FNS: Fn[] = ["load", "compiled", "resolve", "record", "require"];
/** Whose answer a `load` call gets: none; the step's own producer answers, in order; the cap hook's answers a table overrides; one call's. */
type User = null | "step" | "user-step" | { call: number };
/**
 * A report of a user decision names the answer whose text its source must be (`carries`): `handed`, the answer that the
 * list's last `load` before it was handed; `decision`, the step's own hook answer, which no `load` was handed (a typed
 * request's or `requireUnderKey`'s decision).
 */
type Carries = "handed" | "decision";
type Spec =
  | { fn: "load"; key: Ref; user: User; text: number | "next" | null; table?: string }
  | { fn: "compiled"; key: Ref; text: number | "next"; by: "import" | "require"; loader: string; carries?: Carries }
  | { fn: "resolve"; specifier: string; referrer: Ref; mode: "import" | "require"; site?: number }
  | { fn: "record"; path: Ref; mode: "import" | "require"; type: string | null }
  | { fn: "require"; key: Ref };
/**
 * The calls of `fns` that the cap's tables get at `at`, in order, filtered to one key where `key` is given. `handoff`
 * is a route's handoff rule: each producer hook answer handed to the table gives one `load` of it, and on a keyed route
 * a JavaScript-family answer that compiles gives one `compiled` report of its own text after it (`report`).
 */
type Calls =
  | { at: string; fns: Fn[]; calls: Spec[]; key?: Ref }
  | { at: string; handoff: "keyed" | "plain"; key: Ref; report?: { by: "import" | "require"; loader: string } };
const exact = (at: string, fns: Fn[], calls: Spec[], key?: Ref): Calls => ({ at, fns, calls, ...(key ? { key } : {}) });
const load = (key: Ref, user: User, text: number | "next" | null, table?: string): Spec => ({
  fn: "load",
  key,
  user,
  text,
  ...(table ? { table } : {}),
});
const compiled = (
  key: Ref,
  text: number | "next",
  by: "import" | "require",
  loader = "js",
  carries?: Carries,
): Spec => ({
  fn: "compiled",
  key,
  text,
  by,
  loader,
  ...(carries ? { carries } : {}),
});
const reportedLoad = (key: Ref, user: User, text: number, by: "import" | "require", loader = "js"): Spec[] => [
  load(key, user, text),
  compiled(key, text, by, loader, "handed"),
];
const resolveCall = (specifier: string, referrer: Ref, mode: "import" | "require", site?: number): Spec => ({
  fn: "resolve",
  specifier,
  referrer,
  mode,
  ...(site ? { site } : {}),
});

/** How a cap's hook calls are judged: against the twin's, step by step; per phase; none; producer-aware. */
type Phased = { as: "phased"; setup: number; request: number; settlement: number; twin?: boolean };
type Hooks =
  | { as: "twin" }
  | { as: "none" }
  | { as: "producer-aware" }
  | { as: "over-hook" }
  | { as: "user-hooks" }
  | { as: "step-own" }
  | Phased;

/** `label` in the value's `field`; with `path`, in that field of the export the path names (a parent's re-export). */
type Rel = { label: string; field: "value.is" | "value.defaultIs" | "error.is"; path?: string[] };
/**
 * `keyed-rule`: judged by the cell's decided rule (U3: each reach asks the table again and gets its refusal). `asks`:
 * how many times a reach of a table's own record asks the table for the key (the route's rule).
 */
type Reach =
  | {
      form: "import" | "require";
      expected: "native-twin" | "recorded" | "observed" | "keyed-rule";
      calls?: Spec[];
      asks?: 0 | 1;
    }
  | { form: "import" | "require"; expected: "record-reuse"; gets: Rel[] | "refusal"; hooks: 0 | 1 };

/** Which assertions a cell's result takes beyond the shared ones. */
type Family =
  | "native"
  | "file"
  | "U2"
  | "U3"
  | "U4"
  | "U9"
  | "U10"
  | "step-refusal"
  | "M2"
  | "set-aside"
  | "set-aside-direct"
  | "set-aside-held"
  | "map-first"
  | "witness";

interface Expected {
  result: Result;
  family: Family;
  tables: Calls[];
  hooks: Hooks;
  /** For set-aside cells: which relation the request's value takes, or that it fails as the twin's. */
  setAside?: { refused: boolean; pendingRequire: boolean; gets?: Rel[]; error?: Rel[]; inFlight?: boolean };
  reaches?: Reach[];
  /**
   * For an in-flight cell whose held first fetch settles after the request installed the key's record: `twin` where
   * the twin's request installs its record first too, so the twin's settlement decides the cap's; `record` where only
   * the cap's does (a made key's first installed record keeps answering, or a binder the twin's request does not reach).
   */
  superseded?: "twin" | "record";
  /**
   * Bun reads an object answer's getters while it makes the object module's record; the cap may read them earlier, so
   * the log's hook calls, getter reads and the importing module's microtasks are compared with the twin's in order.
   */
  getterOrder?: boolean;
}

interface Slot {
  id: string;
  route: string;
  capability: string;
  key: "plain" | "unmade" | "made";
  madeBy?: string | null;
  table: string;
  state: string;
  hookAtFirstReach?: boolean | null;
  typed?: string | null;
  form: Form;
  fetch?: "async" | "sync-dependency";
  file?: string;
  setupCalls?: Calls[];
  setupMapByStep?: boolean;
  setAside?: { gets?: Rel[]; error?: Rel[] };
  program: (cell: CellBase) => Program;
}

interface CellBase {
  id: string;
  slot: Slot;
  producer: Producer;
  kind: string;
  mode: Mode;
  variant: string | null;
}
interface Cell extends CellBase {
  expected: Expected;
  decision: string | null;
}

const cells: Cell[] = [];

const accepted = (kind: string) => KINDS[kind].accepted;
const formOf = (slot: Slot): "import" | "require" => (slot.form === "import" ? "import" : "require");

// Routes whose code reads an accepted answer twice: U6 decides them as read once, as natively.
const DOUBLE_READ = new Set(["5", "9", "7", "2P", "5s", "7s", "10+12", "10+11 (unmade)", "19 → 10+12"]);
const GETTER_KINDS = new Set(["obj-esm-getter-throws", "obj-default-getter-throws"]);
const CJS_OBJECT_KINDS = new Set(["obj-esm-default", "obj-esm-null", "obj-esm-inherited"]);
// On record reuse the hook's answer gets Bun's own handling for the request's target, which these accepted answers
// fail as natively: code that does not parse, and an object whose __esModule or default getter throws.
const HANDLING_FAILS = new Set(["code-bad", ...GETTER_KINDS]);
// Kinds whose in-flight request ends at the binder, whose synchronous re-fetch makes the record.
const BINDS = new Set([
  "code-es",
  "code-cjs",
  "code-ts",
  "code-view",
  "code-noloader",
  "obj",
  "obj-esm-undefined",
  "read-once",
]);
const JS_FAMILY = new Set(["code-es", "code-cjs", "code-ts", "code-view", "code-noloader", "read-once"]);
const loaderOf = (kind: string) => (kind === "code-ts" ? "ts" : "js");

// The answers an in-flight cell's held first fetch settles with after the request installed the key's record. Bun
// handles a late answer as it handles any, its compile included, and drops an accepted result; where a direct import
// still waits on that fetch, an error of the handling fails the import. A code-macro text's macro logs `compile:<i>`
// while Bun compiles it, so a compile shows in the log.
const LATE_KINDS = [
  "rejection",
  "null",
  "bad-loader",
  "loader-getter-throws",
  "code-bad",
  "code-macro",
  "obj-esm-default",
  "obj-esm-getter-throws",
  "obj-default-getter-throws",
];
// Late answers whose fetch Bun fails: its validator's refusal, the hook's rejection, or a compile error.
const LATE_FAILS = new Set(["rejection", "null", "bad-loader", "loader-getter-throws", "code-bad"]);
// Where K has no ES entry (the direct CommonJS shape) the late answer's object module evaluates, so a throwing getter
// fails the import too.
const LATE_FAILS_CJS = new Set([...LATE_FAILS, ...GETTER_KINDS]);
const MACRO_TS = 'export function compiled(i) {\n  globalThis.log.push("compile:" + i);\n  return "answer " + i;\n}\n';

// ---------- Next reaches (observations.md §6), ported from the generator's stateAfterCell, reuseOf and nextReaches ----------

type State = {
  record: "none" | "es" | "cjs" | "es-error" | "cjs+es" | "es+map" | "observed";
  label?: string;
  esLabel?: string;
  mapLabel?: string;
  mapped?: boolean;
  byStep?: boolean;
  mapTyped?: boolean;
  typedFirst?: boolean;
  /** An import of K's CommonJS record failed at its object module's evaluation, and K's ES entry keeps that error. */
  esFailed?: boolean;
  /** The relation label of the CommonJS module's exports where it is no step's value: an import's default. */
  exports?: string;
  /**
   * A user hook's answer filled the CommonJS record while no load had made the key, so it is not the load's current
   * own module (loader.d.ts registerLoad).
   */
  hookFilled?: boolean;
};

function nativeLeaves(form: "import" | "require", kind: string, mode: Mode, step: string): State {
  if (!accepted(kind)) return { record: "none" };
  // Bun parses a hook's JSON text as JavaScript on both builds, so the record keeps its SyntaxError.
  const json: State = { record: "es-error", label: step, mapped: false };
  if (form === "require") {
    if (mode === "pending" || kind === "code-bad" || GETTER_KINDS.has(kind)) return { record: "none" };
    if (kind === "code-json") return json;
    if (CJS_OBJECT_KINDS.has(kind)) return { record: "cjs", label: step, mapped: true };
    return { record: "es", label: step, mapped: true };
  }
  if (kind === "code-bad" || GETTER_KINDS.has(kind)) return { record: "observed" };
  if (kind === "code-json") return json;
  return { record: "es", label: step, mapped: false };
}
function stepLeaves(kind: string, step: string): State {
  if (kind === "code-bad" || GETTER_KINDS.has(kind)) return { record: "none" };
  // Bun gives a JSON text's loader-json source to a plain provider (ML:437-438) and parses it as JavaScript, so the
  // record keeps its SyntaxError and no module is left in Bun's require map.
  if (kind === "code-json") return { record: "es-error", label: step, mapped: false };
  if (CJS_OBJECT_KINDS.has(kind)) return { record: "cjs", label: step, mapped: true, byStep: true };
  return { record: "es", label: step, mapped: true, byStep: true };
}
function inFlightBinds(mode: Mode, kind: string, result: Result) {
  return (
    mode === "settled" && accepted(kind) && !HANDLING_FAILS.has(kind) && (result === "set-aside" || BINDS.has(kind))
  );
}
function stateAfterCell(slot: Slot, mode: Mode, kind: string, result: Result): State {
  const settledAccepted = mode === "settled" && accepted(kind);
  const hostRequire = slot.form === "require";
  const stepForm = slot.form === "requireStep+requireUnderKey" || slot.form === "requireWithOwner";
  const stepReturned = stepForm && settledAccepted && !HANDLING_FAILS.has(kind);
  if (/^es-entry-no-record/.test(slot.state)) {
    if (inFlightBinds(mode, kind, result))
      return { record: "es", label: "step[require]", mapped: hostRequire || stepReturned, byStep: stepReturned };
    const firstFetch: State = { record: "es", label: "step[probe]", mapped: false };
    return stepReturned
      ? { ...firstFetch, record: "es+map", mapLabel: "step[require]", mapped: true, byStep: true }
      : firstFetch;
  }
  if (/^no entry/.test(slot.state)) {
    if (result === "set-aside")
      return { record: "cjs+es", label: "step[require]", esLabel: "step[import]", mapped: true };
    return settledAccepted
      ? { record: "es", label: "step[require]", mapped: true }
      : { record: "es", label: "step[import]", mapped: false };
  }
  if (slot.typed && /^none/.test(slot.state)) return { record: "none", mapped: false, typedFirst: true };
  const requestKept =
    (hostRequire || stepForm) &&
    result === "set-aside" &&
    settledAccepted &&
    !HANDLING_FAILS.has(kind) &&
    !/record keeps its error/.test(slot.state);
  if (/^cjs-record/.test(slot.state)) {
    const cjs: State = {
      record: "cjs",
      label: "step[0]",
      mapped: true,
      hookFilled: /while no load had made the key/.test(slot.state),
    };
    if (slot.form !== "import" || slot.typed || result !== "set-aside" || !accepted(kind)) return cjs;
    // A getter's error fails the bridge where the twin's import fails, at the object module's evaluation, and K's ES
    // entry keeps it as P's does.
    if (GETTER_KINDS.has(kind)) return { ...cjs, esFailed: true };
    return HANDLING_FAILS.has(kind) ? cjs : { ...cjs, record: "cjs+es", esLabel: "step[request]" };
  }
  if (/record keeps its error/.test(slot.state)) return { record: "es-error", label: "step[0]", mapped: false };
  if (/^es-record/.test(slot.state)) {
    const mapped = requestKept || !!slot.setupMapByStep;
    const setup: State = {
      record: "es",
      label: "step[0]",
      mapped,
      byStep: (requestKept && stepForm) || !!slot.setupMapByStep,
    };
    if (slot.typed && hostRequire && settledAccepted)
      return { ...setup, record: "es+map", mapLabel: "step[request]", mapped: true, mapTyped: true };
    if (stepReturned && result !== "set-aside")
      return { ...setup, record: "es+map", mapLabel: "step[request]", mapped: true, byStep: true };
    return setup;
  }
  if (stepForm) return settledAccepted ? stepLeaves(kind, "step[request]") : { record: "none", mapped: false };
  return nativeLeaves(hostRequire ? "require" : "import", kind, mode, "step[request]");
}
const rel = (label: string, field: Rel["field"]): Rel => ({ label, field });
/** A hook gives the reach's answer: a table forwards it, or answers null and leaves the hook's decision standing. */
const hookAnswers = (producer: Producer) => producer === "hook" || producer === "hook-then-table-null";
/** `hooked`: the reach's answer is the cell's hook's, whose handling can fail (a table's own answer has no hook). */
function reuseOf(form: "import" | "require", state: State, kind: string, mode: Mode, hooked: boolean) {
  // A record that a user hook's answer filled while no load had made the key is not the load's own: an import asks the
  // hook, whose module answers it as Bun's does, and Bun's require map keeps the record for a later require.
  if (form === "import" && state.record === "cjs" && state.hookFilled) {
    const entry: Reach = { form, expected: "native-twin" };
    const next: State = { ...state, record: "cjs+es", esLabel: "reach[import]" };
    return { entry, next };
  }
  const refused = !accepted(kind) || (mode === "pending" && form === "require") || (hooked && HANDLING_FAILS.has(kind));
  const route4 = form === "require" && !state.mapped;
  const L = state.label!;
  let gets: Rel[] | "refusal";
  switch (state.record) {
    case "es":
      gets = form === "require" && route4 && refused ? "refusal" : [rel(`${L}.value`, "value.is")];
      break;
    case "es-error":
      gets = form === "require" && refused ? "refusal" : [rel(`${L}.error`, "error.is")];
      break;
    case "cjs":
      gets =
        form === "import"
          ? refused
            ? "refusal"
            : [rel(`${L}.value`, "value.defaultIs")]
          : [rel(`${L}.value`, "value.is")];
      break;
    case "cjs+es":
      gets =
        form === "import"
          ? [
              ...(state.esLabel ? [rel(`${state.esLabel}.value`, "value.is")] : []),
              rel(state.exports ?? `${L}.value`, "value.defaultIs"),
            ]
          : [rel(state.exports ?? `${L}.value`, "value.is")];
      break;
    case "es+map":
      gets = form === "import" ? [rel(`${L}.value`, "value.is")] : [rel(`${state.mapLabel}.value`, "value.is")];
      break;
    default:
      throw new Error(`no reuse of ${state.record}`);
  }
  const asksHooks =
    (form === "import" && state.record === "cjs") ||
    (form === "require" && route4 && (state.record === "es" || state.record === "es-error"));
  const entry: Reach = { form, expected: "record-reuse", gets, hooks: asksHooks ? 1 : 0 };
  const kept = form === "require" && state.record !== "es-error" && !(route4 && refused);
  const next: State = kept
    ? { ...state, mapped: true, byStep: state.byStep && !route4 }
    : form === "import" && state.record === "cjs" && !refused
      ? { ...state, record: "cjs+es", esLabel: "reach[import]" }
      : state;
  return { entry, next };
}
function nextReaches(
  slot: Slot,
  mode: Mode,
  kind: string,
  result: Result,
  decision: string | null,
  hooked: boolean,
  leaves?: State,
): Reach[] {
  const other = slot.form === "import" ? "require" : "import";
  const order: ("import" | "require")[] = [other, other === "import" ? "require" : "import"];
  if (decision === "U2") return order.map(form => ({ form, expected: "recorded" }));
  if (decision === "U3") return order.map(form => ({ form, expected: "keyed-rule" }));
  const stepRan = slot.form === "requireStep+requireUnderKey" && mode === "settled" && accepted(kind);
  const made = slot.key === "made" || !!slot.madeBy || stepRan;
  if (!made) return order.map(form => ({ form, expected: "native-twin" }));
  let state = leaves ?? stateAfterCell(slot, mode, kind, result);
  return order.map((form): Reach => {
    if (state.record === "observed") return { form, expected: "observed" };
    if (state.record === "es+map" && state.mapTyped && form === "require") return { form, expected: "native-twin" };
    if (state.esFailed && form === "import") return { form, expected: "native-twin" };
    if (state.record !== "none") {
      const { entry, next } = reuseOf(form, state, kind, mode, hooked);
      state = next;
      return entry;
    }
    state = nativeLeaves(form, kind, mode, `reach[${form}]`);
    return { form, expected: "native-twin" };
  });
}

// ---------- The table-call rules of expected-results.md §1 ----------

const NONE: Fn[] = ["load", "compiled"];
const refusedOrPendingRequire = (kind: string, mode: Mode, form: "import" | "require") =>
  !accepted(kind) || (mode === "pending" && form === "require");
// A keyed table that returns the user's decision unchanged hands Bun that decision, and Bun reports its
// JavaScript-family text under the number `load` got once an entry takes it. The slot's form names the native path that
// compiles the text: a route-9 require compiles it for a CommonJS target, and an import, or a required module's static
// import (5s, whose form is "import"), through the ES fetch.
const keyedHandoff = (key: Ref) => (kind: string, mode: Mode, form: "import" | "require") =>
  refusedOrPendingRequire(kind, mode, form)
    ? [exact("hooked", NONE, [], key)]
    : [
        {
          at: "hooked",
          handoff: "keyed",
          key,
          ...(JS_FAMILY.has(kind) ? { report: { by: form, loader: loaderOf(kind) } } : {}),
        } as Calls,
      ];
const plainHandoff = (key: Ref) => (kind: string, mode: Mode, form: "import" | "require") =>
  refusedOrPendingRequire(kind, mode, form)
    ? [exact("hooked", ["load"], [], key)]
    : [{ at: "hooked", handoff: "plain", key } as Calls];
const noTable = (at: string) => () => [exact(at, ALL_FNS, [])];
const noLoad = (key: Ref) => () => [exact("request", ["load"], [], key)];

// An in-flight cell's calls by phase (setup, the request with the binder's re-fetch when it binds, settlement). The
// re-fetch's R and call 1's text are ES code that the entry takes; Bun compiles both through the import's ES fetch, with
// no CommonJS target, so each report is by "import".
function phasedCalls(setup: Calls[], own: Spec[], binds: boolean, ownFns: Fn[] = NONE): Calls[] {
  return [
    ...setup,
    exact(
      "phase:request",
      ownFns,
      [...own, ...(binds ? reportedLoad("K:v.mjs", { call: 3 }, 1, "import") : [])],
      "K:v.mjs",
    ),
    exact("phase:settlement", NONE, binds ? [] : reportedLoad("K:v.mjs", { call: 1 }, 1, "import"), "K:v.mjs"),
  ];
}
const phasedHooks = (binds: boolean): Phased => ({ as: "phased", setup: 1, request: binds ? 2 : 1, settlement: 0 });

function twinRule(rule: (kind: string, mode: Mode, form: "import" | "require") => Calls[], slot: Slot) {
  return (kind: string, mode: Mode): Expected => ({
    result: "native-twin",
    family: "native",
    tables: rule(kind, mode, formOf(slot)),
    hooks: { as: "twin" },
  });
}

function setAside(slot: Slot, form: "import" | "require") {
  return (kind: string, mode: Mode): Expected => {
    // A synchronous dependency's request is the require of its parent, which a pending answer refuses.
    const pendingRequire = (form === "require" || slot.fetch === "sync-dependency") && mode === "pending";
    // Where Bun's require map holds K's module, requireUnderKey returns it and serves no decision.
    const mapHit = slot.form === "requireStep+requireUnderKey" && !!slot.setupMapByStep;
    const refused = !accepted(kind) || pendingRequire || (!mapHit && HANDLING_FAILS.has(kind));
    const gets =
      slot.setAside?.gets ??
      (form === "import" ? [rel("step[0].value", "value.defaultIs")] : [rel("step[0].value", "value.is")]);
    return {
      result: "set-aside",
      family: "set-aside",
      tables: [exact("request", ["load", "compiled", "record"], [], "K:" + slot.file)],
      hooks: { as: "twin" },
      setAside: {
        refused,
        pendingRequire,
        ...(refused ? {} : slot.setAside?.error ? { error: slot.setAside.error } : { gets }),
      },
    };
  };
}

// ---------- Building the cells (the generator's add, cross and decide) ----------

function add(
  slot: Slot,
  producer: Producer,
  mode: Mode,
  kind: string,
  given: Expected | { undecided: string; native?: Expected },
  extra: { variant?: string; reaches?: Reach[] } = {},
) {
  if (kind === "no-hook") producer = "no-hook";
  let expected = given;
  if (
    kind === "read-once" &&
    producer === "hook" &&
    DOUBLE_READ.has(slot.route) &&
    "result" in expected &&
    expected.result === "native-twin" &&
    (mode === "settled" || slot.form === "import")
  )
    expected = { undecided: "U6", native: expected };
  const id = `${slot.id}${extra.variant ? `-${extra.variant}` : ""}/${producer}/${mode}/${kind}`;
  let decision: string | null = null;
  if ("undecided" in expected) {
    decision = expected.undecided;
    expected = decide(decision, slot, mode, kind, expected.native);
  }
  const reaches =
    extra.reaches ??
    expected.reaches ??
    nextReaches(slot, mode, kind, expected.result, decision, hookAnswers(producer));
  const untaken = UNTAKEN_REACHES[id];
  // A synchronous-dependency cell's request is the require of the parent, whose module re-exports the record that its
  // static import of the key made as `dep`: the design's "step[request].value" for the key's record is that export.
  const ofKey = (gets: Rel[] | "refusal") =>
    slot.fetch === "sync-dependency" && gets !== "refusal"
      ? gets.map(r => (r.label === "step[request].value" ? { ...r, label: "step[request].dep" } : r))
      : gets;
  const withCalls = reaches.map(reach =>
    reach.expected === "record-reuse"
      ? { ...reach, gets: ofKey(reach.gets) }
      : untaken?.[reach.form]
        ? { ...reach, calls: untaken[reach.form] }
        : reach,
  );
  cells.push({
    id,
    slot,
    producer,
    kind,
    mode,
    variant: extra.variant ?? null,
    decision,
    expected: { ...expected, reaches: withCalls as Reach[] },
  });
}
function cross(slot: Slot, set: SetRef, fn: (kind: string, mode: Mode) => Expected, producer: Producer = "hook") {
  const ks = kindsFor(set, formOf(slot));
  for (const mode of ["settled", "pending"] as const)
    for (const kind of ks[mode]) add(slot, producer, mode, kind, fn(kind, mode));
}

// A text that no entry takes takes no number; these reaches show the number through their own load.
const UNTAKEN_REACHES: Record<string, Partial<Record<"import" | "require", Spec[]>>> = {
  "S12-step-underkey/hook/settled/code-bad": { import: [load("K:v.mjs", "step", 1)] },
  "O19-owned-first/hook/settled/code-bad": { import: [load("K:v.cjs", "step", 1)] },
  "K6-typed-import/hook/settled/code-bad": {
    require: [load("K:v.mjs", "step", 1)],
    import: [load("K:v.mjs", "step", 2)],
  },
  "K6-typed-import/hook/pending/code-bad": { require: [], import: [load("K:v.mjs", "step", 1)] },
  "K6-typed-import-json/hook/pending/code-bad": { require: [], import: [load("K:data.json", "step", 1)] },
  "K6-typed-import-before-import/hook/pending/code-bad": { require: [], import: [load("K:v.mjs", "step", 2)] },
  "SY6s-typed-text/hook/pending/code-bad": { require: [], import: [load("K:dep.mjs", "step", 1)] },
  "SY6s-typed-json/hook/pending/code-bad": { require: [], import: [load("K:data.json", "step", 1)] },
};

function typedCalls(key: Ref, kind: string, n: number, at = "request"): Calls[] {
  if (!accepted(kind)) return [exact(at, NONE, [], key)];
  if (kind === "no-hook") return [exact(at, ["load"], [], key)];
  if (kind === "code-bad") return [exact(at, NONE, [], key)];
  if (JS_FAMILY.has(kind)) return [exact(at, NONE, [compiled(key, n, "import", loaderOf(kind), "decision")], key)];
  return [exact(at, NONE, [], key)];
}

function decide(q: string, slot: Slot, mode: Mode, kind: string, native?: Expected): Expected {
  const form = formOf(slot);
  const K = (slot.key === "plain" ? "P:" : "K:") + slot.file;
  switch (q) {
    case "U1":
      return {
        result: "native-twin",
        family: "native",
        // The table's null leaves the user's decision standing; on a keyed route Bun reports its text, which the
        // request's entry takes, by the request's form, as for keyedHandoff.
        tables: [
          exact(
            "request",
            NONE,
            slot.key === "plain"
              ? [load(K, "step", null)]
              : JS_FAMILY.has(kind)
                ? reportedLoad(K, "step", 1, form, loaderOf(kind))
                : [load(K, "step", 1)],
            K,
          ),
        ],
        hooks: { as: "twin" },
      };
    case "U2":
      return {
        result: "keyed-rule",
        family: "U2",
        tables: [exact("request", ["load"], [load(K, null, slot.key === "plain" ? null : 1)], K)],
        hooks: { as: "none" },
      };
    case "U3":
      return {
        result: "keyed-rule",
        family: "U3",
        tables: [exact("request", ["load"], [load(K, null, slot.key === "plain" ? null : 1)], K)],
        hooks: { as: "none" },
      };
    case "U4": {
      const noHook = kind === "no-hook";
      const refused = !noHook && (mode === "pending" || !accepted(kind));
      const jsText = JS_FAMILY.has(kind) && mode === "settled";
      return {
        result: "keyed-rule",
        family: "U4",
        tables: [
          exact("request", NONE, refused || !jsText ? [] : [compiled(K, 1, form, loaderOf(kind), "decision")], K),
        ],
        hooks: noHook ? { as: "none" } : { as: "twin" },
      };
    }
    case "U5": {
      const promise = mode === "pending";
      const refused = !accepted(kind);
      const step = slot.form !== "require";
      const owner = slot.form === "requireWithOwner" ? [resolveCall("./v.mjs", "P:entry.mjs", "require")] : [];
      const ownFns: Fn[] = slot.form === "requireWithOwner" ? ["load", "compiled", "resolve"] : NONE;
      if (step && (promise || refused))
        return {
          result: "keyed-rule",
          family: "step-refusal",
          tables: phasedCalls(slot.setupCalls ?? [], owner, false, ownFns),
          hooks: phasedHooks(false),
        };
      // An answer whose handling fails ends the require where native's ends, before the binder.
      const binds = !(promise || refused || HANDLING_FAILS.has(kind));
      return {
        result: "set-aside",
        family: "set-aside",
        tables: phasedCalls(slot.setupCalls ?? [], owner, binds, ownFns),
        hooks: { ...phasedHooks(binds), twin: false },
        setAside: { refused: !binds, pendingRequire: promise, inFlight: true },
      };
    }
    case "U6":
      return native!;
    case "U7":
      return {
        result: "native-twin",
        family: "native",
        tables: [exact("request", ["load"], [], K)],
        hooks: { as: "twin" },
      };
    case "U8":
      return {
        result: "native-twin",
        family: "native",
        tables: [exact("request", ["load"], [], K)],
        hooks: { as: "twin" },
      };
    case "U10":
      return {
        result: "keyed-rule",
        family: "U10",
        tables: [exact("request", ["load"], [load(K, "step", null, "plain-2")], K)],
        hooks: { as: "twin" },
      };
    case "U9": {
      const target = `K:${u9File(slot)}`;
      return {
        result: "keyed-rule",
        family: "U9",
        tables: [exact("request", ["load"], [load(target, null, 1)], target)],
        hooks: { as: "none" },
      };
    }
  }
  throw new Error(`no decision ${q}`);
}

// The table's own answer installs the key's record, so each later reach meets it as a made key's reach does
// (observations.md §6): one that meets it asks no table, one that meets none asks it once. No answer that such a reach
// meets can fail Bun's handling: a table's own answer has no hook, and over a hook the hook answers ES code.
function ownRecordReaches(slot: Slot, kind: string, leaves?: State): Reach[] {
  const reaches = nextReaches({ ...slot, key: "made" }, "settled", kind, "native-twin", null, false, leaves);
  return reaches.map(reach => (reach.expected === "native-twin" ? { ...reach, asks: 1 } : reach));
}
// U9's twin is Bun's own load of a file holding the table's CommonJS text; a `.mjs` file is always an ES module, so an
// import slot's target is a `.js` file in a package whose type makes it CommonJS.
const u9File = (slot: Slot) => (slot.file!.endsWith(".mjs") ? "commonjs/v.js" : slot.file!);
// The record a U9 request installs where Bun's own load of the path gives CommonJS; an ES kind leaves what nativeLeaves
// gives. Bun's import of a CommonJS file puts its module in Bun's require map too (Bun 1.4.5, tag bun-v1.4.5:
// ModuleLoader.cpp:508-509 and :1144-1145 -> JSCommonJSModule.cpp:1630-1639), so a later require gets that module's
// exports, the import's default.
const u9Leaves = (form: "import" | "require"): State =>
  form === "require"
    ? { record: "cjs", label: "step[request]", mapped: true }
    : {
        record: "cjs+es",
        label: "step[request]",
        esLabel: "step[request]",
        exports: "step[request].default",
        mapped: true,
      };

function tableOwn(slot: Slot, form: "import" | "require") {
  const K = (slot.key === "plain" ? "P:" : "K:") + slot.file;
  const text = slot.key === "plain" ? null : ("next" as const);
  const kinds = [
    "code-es",
    "code-cjs",
    "code-bad",
    "obj",
    "obj-esm-default",
    "obj-esm-undefined",
    "obj-esm-getter-throws",
    "obj-default-getter-throws",
    "code-json",
    "bad-loader",
    "loader-getter-throws",
    "loader-coercion-throws",
    "read-once",
    "table-number",
    "table-promise",
  ];
  const reachesOf = (kind: string) => (slot.key === "unmade" ? { reaches: ownRecordReaches(slot, kind) } : {});
  for (const kind of kinds) {
    if (form === "import" && KINDS[kind].requireOnly) continue;
    if (kind === "table-promise") add(slot, "table-own", "settled", kind, { undecided: "U2" });
    else if (kind === "table-number") add(slot, "table-own", "settled", kind, { undecided: "U3" });
    else if (kind === "code-json" && slot.key !== "plain" && form === "require")
      add(
        slot,
        "table-own",
        "settled",
        kind,
        {
          result: "native-twin",
          family: "native",
          tables: [exact("request", ["load"], [load("K:v.json", null, text)], "K:v.json")],
          hooks: { as: "none" },
        },
        {
          reaches: [
            {
              form: "import",
              expected: "record-reuse",
              gets: [rel("step[request].value", "value.defaultIs")],
              hooks: 0,
            },
            { form: "require", expected: "record-reuse", gets: [rel("step[request].value", "value.is")], hooks: 0 },
          ],
        },
      );
    else if (kind === "code-cjs" && slot.key !== "plain")
      add(
        slot,
        "table-own",
        "settled",
        kind,
        { undecided: "U9" },
        slot.key === "unmade" ? { reaches: ownRecordReaches(slot, kind, u9Leaves(form)) } : {},
      );
    else {
      // A data answer's file twin is v.json, and its next reach meets what the request left as the file's would: a
      // `require` after an import binds the import's entry, an import after a `require` reads the file, a reach of a
      // plain path asks the table, which makes no key, and an import or `require` of a key binds the record or entry
      // left.
      const data = kind === "code-json";
      const KD = data ? (slot.key === "plain" ? "P:" : "K:") + "v.json" : K;
      const reaches = data
        ? {
            reaches: [
              {
                form: form === "import" ? ("require" as const) : ("import" as const),
                expected: "native-twin" as const,
                asks: slot.key === "plain" ? 1 : 0,
              },
              ...(slot.key === "plain"
                ? []
                : [
                    {
                      form: form === "import" ? ("import" as const) : ("require" as const),
                      expected: "native-twin" as const,
                      asks: 0,
                    },
                  ]),
            ],
          }
        : reachesOf(kind);
      add(
        slot,
        "table-own",
        "settled",
        kind,
        {
          result: "native-twin",
          family: "native",
          tables: [exact("request", ["load"], [load(KD, null, text)], KD)],
          hooks: data ? { as: "none" } : { as: "producer-aware" },
        },
        reaches,
      );
    }
  }
  for (const kind of ["obj-esm-default", "code-cjs"])
    add(
      slot,
      "table-own-over-hook",
      "settled",
      kind,
      {
        result: "native-twin",
        family: "native",
        tables: [exact("request", ["load"], [load(K, "user-step", text)], K)],
        hooks: { as: "over-hook" },
      },
      reachesOf(kind),
    );
}

function tableNull(slot: Slot, form: "import" | "require", keyed: boolean) {
  const K = (keyed ? "K:" : "P:") + slot.file;
  add(slot, "table-null-then-file", "settled", "code-es", {
    result: "keyed-rule",
    family: "file",
    tables: [
      exact(
        "request",
        keyed ? NONE : ["load"],
        keyed ? [load(K, null, 1), compiled(K, 1, form)] : [load(K, null, null)],
        K,
      ),
    ],
    hooks: { as: "none" },
  });
  for (const kind of ["code-es", "code-cjs", "obj-esm-default"])
    add(slot, "hook-then-table-null", "settled", kind, { undecided: "U1" });
  if (form === "import") add(slot, "hook-then-table-null", "pending", "code-es", { undecided: "U1" });
}

// ---------- Slots: each one route, key, table, state, type, form and fetch, with the child program that makes it ----------

type Phase = "setup" | "request" | "settlement" | "reach";
/** What the twin's own step must show (its self-check): hook calls, evaluations and outcome. */
type Tw = { hooks?: number; evals?: string[]; outcome?: string };
type Op = {
  op: string;
  s?: string;
  x?: Ref;
  twinX?: Ref;
  type?: string;
  phase?: Phase;
  tw?: Tw;
  [field: string]: unknown;
};
interface Program {
  ops: Op[];
  /** The cell's own files, beside the shared ones; `{ cap, twin }` where the children's copies differ. */
  files?: Record<string, string | { cap: string; twin: string }>;
  /** The file whose loads the hook answers. */
  hookFile: string;
  /** The target of the next reaches. */
  reach: Ref;
  request: string;
  /** Specifiers that the keyed table's resolve answers with the key of the named file. */
  resolves?: Readonly<Record<string, string>>;
  /** The keyed table's require(key): an owned require with this loadKey. */
  ownedRequire?: "step" | "evaluate" | "own" | "own-throw";
  plainPaths?: readonly string[];
  plainRecord?: boolean;
  keyed?: boolean;
  twinKeyString?: boolean;
  /**
   * `held` holds the hook's first call; `held-after`, its first call during the held import (step[parent]), numbering
   * its answer when it is released, so that a decision taken while it waits keeps the number the twin gives it.
   */
  policy?: "each" | "held" | "held-cell" | "held-after";
  first?: string;
  refetch?: string;
  answerKind?: string;
  parent?: string;
  plugin?: boolean;
  /** The producer hook's calls and Bun's reads of an accessor push `hook:<n>` and `read:<prop>` to the log. */
  orderLog?: boolean;
  keyOfStep?: Ref;
  /** The requested key of the owned request whose OwnedLoad serves the hook file's key instead of its own. */
  otherRequested?: Ref;
  /** A reach before which both roles drop every user hook. */
  dropHooksBefore?: string;
  /** A reach before which both roles put a loaded module that user code made under the reach's key. */
  placeBefore?: string;
}

const throwing = (name: string, esm: boolean) =>
  [
    `globalThis.log.push("file:${name}");`,
    "globalThis.runs ??= {};",
    `const run = (globalThis.runs[${JSON.stringify(name)}] = (globalThis.runs[${JSON.stringify(name)}] ?? 0) + 1);`,
    "class BodyError extends Error {}",
    'BodyError.prototype.name = "BodyError";',
    ...(esm ? ["export {};"] : []),
    'throw new BodyError("body run " + run);',
    "",
  ].join("\n");
const BASE_FILES: Record<string, string> = {
  "entry.mjs": "export {};\n",
  "v.mjs": 'globalThis.log.push("file:v.mjs");\nexport default { from: "disk" };\n',
  "v.cjs": 'globalThis.log.push("file:v.cjs");\nmodule.exports = { from: "disk" };\n',
  "throw.mjs": throwing("throw.mjs", true),
  "throw.cjs": throwing("throw.cjs", false),
  "data.json": '{ "from": "disk" }\n',
  "dep.mjs": 'globalThis.log.push("file:dep.mjs");\nexport default { from: "disk" };\n',
  "dep.cjs": 'globalThis.log.push("file:dep.cjs");\nmodule.exports = { from: "disk" };\n',
  "host.cjs": "exports.handle = require;\nexports.record = module;\n",
};
const LAZY = 'globalThis.log.push("file:lazy.mjs");\nexport const later = () => import("fs");\n';
const A_CJS =
  'globalThis.log.push("file:a.cjs");\nexports.state = "a-start";\nconst b = require("./b.cjs");\nmodule.exports = { state: "a-final", b };\n';
const B_CJS =
  'globalThis.log.push("file:b.cjs");\nconst a = require("./a.cjs");\nmodule.exports = { a, sawA: a.state };\n';
const B_TWICE =
  'globalThis.log.push("file:b.cjs");\nconst a = require("./a.cjs");\nmodule.exports = { a, sawA: a.state, sameA: require("./a.cjs") === a };\n';
const A_THROW = [
  'globalThis.log.push("file:a.cjs");',
  "globalThis.runs ??= {};",
  'const run = (globalThis.runs["a.cjs"] = (globalThis.runs["a.cjs"] ?? 0) + 1);',
  "class BodyError extends Error {}",
  'BodyError.prototype.name = "BodyError";',
  'exports.state = "a-start";',
  'const b = require("./b.cjs");',
  'throw new BodyError("body run " + run);',
  "",
].join("\n");

const evalsOf = (file: string) => (file.endsWith(".json") ? [] : [`file:${file.split("/").pop()}`]);
const HOOK: Op = { op: "hook" };
/** A step before the hook: Bun's own load of the file, which the twin must show. */
const before = (op: string, s: string, x: Ref, file: string, more: Partial<Op> = {}): Op => ({
  op,
  s,
  x,
  phase: "setup",
  tw: {
    hooks: 0,
    evals: evalsOf(file),
    outcome: file.startsWith("throw") ? (op === "import" ? "rejection" : "throw") : "value",
  },
  ...more,
});
const request = (op: string, x: Ref, more: Partial<Op> = {}, s = "step[request]"): Op => ({
  op,
  s,
  x,
  phase: "request",
  ...more,
});
const fresh: Tw = { hooks: 1 };
/** Makes K by `by` before its first reach (cap only); a key made by record is made by that reach of its plain path. */
const makeOps = (by: string, file: string): Op[] =>
  by.startsWith("record") ? [] : [{ op: "make", by: by.split(" ")[0], x: `K:${file}` }];

const slots: Slot[] = [];
function defineSlot(slot: Slot) {
  slots.push(slot);
  return slot;
}

// Controls: no table at all.
for (const form of ["import", "require"] as const) {
  const file = form === "import" ? "v.mjs" : "v.cjs";
  const slot = defineSlot({
    id: `N-${form}`,
    route: form === "import" ? "1" : "2",
    capability: "keyed-load",
    key: "plain",
    table: "none",
    state: "none",
    form,
    file,
    program: () => ({
      ops: [HOOK, request(form, `P:${file}`, { tw: fresh })],
      hookFile: file,
      reach: `P:${file}`,
      request: "step[request]",
    }),
  });
  cross(
    slot,
    { name: "min", extra: { settled: ["throw", "code-bad"], pending: ["code-es", "null", "rejection"] } },
    twinRule(noTable("all"), slot),
  );
}

/**
 * A table's own JSON answer (the child's `texts(1).json`): a table serves a file's own text in that file's place, so
 * the twin loads a JSON file holding the text, with no hook, and the cap's copy holds other data.
 */
const jsonTextProgram = (form: "import" | "require", keyed: boolean): Program => ({
  ops: [request(form, `${keyed ? "K" : "P"}:v.json`, { tw: { hooks: 0, evals: [] } })],
  files: { "v.json": { cap: '{ "from": "the file on disk" }\n', twin: '{ "from": "answer 1" }\n' } },
  hookFile: "v.json",
  reach: `${keyed ? "K" : "P"}:v.json`,
  request: "step[request]",
  ...(keyed ? { keyed: true } : { plainPaths: ["v.json"] }),
});
const isDataText = (cell: CellBase) => cell.producer === "table-own" && cell.kind === "code-json";

// The plain table: route 7 (import) and 2P (require).
const plainProgram =
  (file: string, ops: Op[], more: Partial<Program> = {}) =>
  () =>
    ({ ops, hookFile: file, reach: `P:${file}`, request: "step[request]", plainPaths: [file], ...more }) as Program;
{
  const slot = defineSlot({
    id: "P7-import",
    route: "7",
    capability: "plain-load",
    key: "plain",
    table: "live",
    state: "none",
    form: "import",
    file: "v.mjs",
    program: cell =>
      cell.variant
        ? {
            ops: [
              HOOK,
              { op: "start", s: "step[request]", x: "P:v.mjs", phase: "request", tw: fresh },
              cell.variant === "table-dropped-while-pending"
                ? { op: "plainDrop" }
                : { op: "plainReplace", holds: cell.variant === "table-replaced-holding-while-pending" },
              { op: "release" },
              { op: "finish", s: "step[request]" },
            ],
            hookFile: "v.mjs",
            reach: "P:v.mjs",
            request: "step[request]",
            plainPaths: ["v.mjs"],
            policy: "held-cell",
          }
        : isDataText(cell)
          ? jsonTextProgram("import", false)
          : plainProgram("v.mjs", [HOOK, request("import", "P:v.mjs", { tw: fresh })])(),
  });
  cross(slot, "full", twinRule(plainHandoff("P:v.mjs"), slot));
  tableOwn(slot, "import");
  tableNull(slot, "import", false);
  add(slot, "hook", "pending", "code-es", { undecided: "U8" }, { variant: "table-dropped-while-pending" });
  add(
    slot,
    "hook",
    "pending",
    "obj-esm-default",
    { undecided: "U8" },
    { variant: "table-replaced-not-holding-while-pending" },
  );
  add(slot, "hook", "pending", "code-es", { undecided: "U10" }, { variant: "table-replaced-holding-while-pending" });
}
for (const [id, state, file, ops, set, first] of [
  [
    "P7-import-after-require",
    "cjs-record (a require with no hook made it)",
    "v.cjs",
    [before("require", "step[0]", "P:v.cjs", "v.cjs"), HOOK, request("import", "P:v.cjs")],
    "rep",
    false,
  ],
  [
    "P7-import-again",
    "after a hooked import of the same answer",
    "v.mjs",
    [HOOK, { op: "import", s: "step[0]", x: "P:v.mjs", phase: "setup", tw: fresh }, request("import", "P:v.mjs")],
    { name: "min", extra: { settled: ["code-bad"], pending: ["null"] } },
    true,
  ],
] as const) {
  const slot = defineSlot({
    id,
    route: "7",
    capability: "plain-load",
    key: "plain",
    table: "live",
    state,
    hookAtFirstReach: first,
    form: "import",
    file,
    program: plainProgram(file, ops as unknown as Op[]),
  });
  cross(slot, set as SetRef, twinRule(plainHandoff(`P:${file}`), slot));
}
{
  const slot = defineSlot({
    id: "P2P-require",
    route: "2P",
    capability: "plain-load",
    key: "plain",
    table: "live",
    state: "none",
    form: "require",
    file: "v.cjs",
    program: cell =>
      isDataText(cell)
        ? jsonTextProgram("require", false)
        : plainProgram("v.cjs", [HOOK, request("require", "P:v.cjs", { tw: fresh })])(),
  });
  cross(
    slot,
    {
      name: "native",
      extra: {
        settled: ["code-cjs", "obj-default-getter-throws", "obj-no-exports", "no-contents", "undefined"],
        pending: ["obj", "undefined", "bad-loader"],
      },
    },
    twinRule(plainHandoff("P:v.cjs"), slot),
  );
  tableOwn(slot, "require");
  tableNull(slot, "require", false);
}
for (const [id, state, file, ops, set, first] of [
  [
    "P2P-require-after-import",
    "es-record (an import with no hook made it)",
    "v.mjs",
    [before("import", "step[0]", "P:v.mjs", "v.mjs"), HOOK, request("require", "P:v.mjs")],
    "rep",
    false,
  ],
  [
    "P2P-require-again",
    "after a hooked require of the same answer",
    "v.cjs",
    [HOOK, { op: "require", s: "step[0]", x: "P:v.cjs", phase: "setup", tw: fresh }, request("require", "P:v.cjs")],
    { name: "min", extra: { settled: ["code-bad"] } },
    true,
  ],
] as const) {
  const slot = defineSlot({
    id,
    route: "2P",
    capability: "plain-load",
    key: "plain",
    table: "live",
    state,
    hookAtFirstReach: first,
    form: "require",
    file,
    program: plainProgram(file, ops as unknown as Op[]),
  });
  cross(slot, set as SetRef, twinRule(plainHandoff(`P:${file}`), slot));
}
{
  const slot = defineSlot({
    id: "P7-typed-import",
    route: "7 (typed)",
    capability: "plain-load",
    key: "plain",
    table: "live",
    state: "none",
    typed: "text",
    form: "import",
    file: "v.mjs",
    program: plainProgram("v.mjs", [HOOK, request("import", "P:v.mjs", { type: "text", tw: fresh })]),
  });
  tableNull(slot, "import", false);
}

// The keyed table, an unmade key: routes 5 (import), 9 (require, no entry), 8 (require, ES record), 13 and 6 (typed).
const keyedProgram =
  (file: string, ops: Op[], more: Partial<Program> = {}) =>
  () =>
    ({ ops, hookFile: file, reach: `K:${file}`, request: "step[request]", keyed: true, ...more }) as Program;
/** The table's own CommonJS text (the child's `texts(1).cjs`), held by the U9 twin's file. */
const CJS_TEXT_1 = 'globalThis.log.push("answer:1");\nmodule.exports = { from: "answer 1" };\n';
/** U9's table-own CommonJS text: no hook; the twin loads a file holding the text, whose body runs; the cap's copy throws if read. */
const cjsTextProgram = (form: "import" | "require", file: string): Program => ({
  ops: [request(form, `K:${file}`, { tw: { hooks: 0, evals: ["answer:1"] } })],
  files: {
    "commonjs/package.json": JSON.stringify({ name: "commonjs", type: "commonjs" }),
    [file]: { cap: 'throw new Error("the file on disk ran");\n', twin: CJS_TEXT_1 },
  },
  hookFile: file,
  reach: `K:${file}`,
  request: "step[request]",
  keyed: true,
});
const isU9Text = (cell: CellBase) => cell.producer === "table-own" && cell.kind === "code-cjs";
{
  const slot = defineSlot({
    id: "K5-import",
    route: "5",
    capability: "keyed-load",
    key: "unmade",
    table: "live",
    state: "none",
    form: "import",
    file: "v.mjs",
    program: cell =>
      isU9Text(cell)
        ? cjsTextProgram("import", "commonjs/v.js")
        : isDataText(cell)
          ? jsonTextProgram("import", true)
          : keyedProgram("v.mjs", [HOOK, request("import", "K:v.mjs", { tw: fresh })])(),
  });
  cross(slot, "full", twinRule(keyedHandoff("K:v.mjs"), slot));
  tableOwn(slot, "import");
  tableNull(slot, "import", true);
}
// U7: the table is dropped or replaced while the hook's answer is pending; the answer then settles. After a drop no
// table holds the query, so the twin uses the key string at every step, as on route 17. After a replacement the next
// reaches are keyed requests of the new table, compared with the plain path, so they must meet the record the twin's
// request made, as the cap's meet K's: a request under the key string leaves no record of the plain path. The twin's
// request therefore uses the plain path too, which its object answer allows, as that answer names no path.
for (const [variant, kind] of [
  ["dropped", "code-es"],
  ["replaced", "obj-esm-default"],
] as const) {
  const slot = defineSlot({
    id: `K5-import-table-${variant}-while-pending`,
    route: "5",
    capability: "keyed-load",
    key: "unmade",
    table: `${variant} while the answer is pending`,
    state: "none",
    form: "import",
    file: "v.mjs",
    program: keyedProgram(
      "v.mjs",
      [
        HOOK,
        { op: "start", s: "step[request]", x: "K:v.mjs", phase: "request", tw: fresh },
        { op: variant === "dropped" ? "drop" : "replace" },
        { op: "release" },
        { op: "finish", s: "step[request]" },
      ],
      { policy: "held-cell", twinKeyString: variant === "dropped" },
    ),
  });
  add(slot, "hook", "pending", kind, { undecided: "U7" });
}
for (const [id, state, file, ops, set, first] of [
  [
    "K5-import-after-require",
    "cjs-record in the require map only (a require with no hook made it)",
    "v.cjs",
    [before("require", "step[0]", "K:v.cjs", "v.cjs"), HOOK, request("import", "K:v.cjs")],
    "rep",
    false,
  ],
  [
    "K5-import-again",
    "after a hooked import of the same answer",
    "v.mjs",
    [HOOK, { op: "import", s: "step[0]", x: "K:v.mjs", phase: "setup", tw: fresh }, request("import", "K:v.mjs")],
    { name: "min", extra: { settled: ["code-bad"], pending: ["null", "rejection"] } },
    true,
  ],
  [
    "K5-import-after-cjs-throw",
    "a require of a CommonJS body that threw (no record)",
    "throw.cjs",
    [before("require", "step[0]", "K:throw.cjs", "throw.cjs"), HOOK, request("import", "K:throw.cjs")],
    { name: "min", extra: { pending: [] } },
    false,
  ],
] as const) {
  const slot = defineSlot({
    id,
    route: "5",
    capability: "keyed-load",
    key: "unmade",
    table: "live",
    state,
    hookAtFirstReach: first,
    form: "import",
    file,
    program: keyedProgram(file, ops as unknown as Op[]),
  });
  cross(slot, set as SetRef, twinRule(keyedHandoff(`K:${file}`), slot));
}
{
  const slot = defineSlot({
    id: "K9-require",
    route: "9",
    capability: "keyed-load",
    key: "unmade",
    table: "live",
    state: "none",
    form: "require",
    file: "v.cjs",
    program: cell =>
      isU9Text(cell)
        ? cjsTextProgram("require", "v.cjs")
        : isDataText(cell)
          ? jsonTextProgram("require", true)
          : keyedProgram("v.cjs", [HOOK, request("require", "K:v.cjs", { tw: fresh })])(),
  });
  cross(slot, "full", twinRule(keyedHandoff("K:v.cjs"), slot));
  tableOwn(slot, "require");
  tableNull(slot, "require", true);
}

// The in-flight fixtures (observations.md §5). `held`: the target is a static dependency of an imported parent, whose
// entry exists, Fetching, while the hook holds call 1; the probe proves it. `direct`: a direct import fetches before any
// entry exists, the no-entry control.
const heldOps = (requestOp: Op, beforeOps: Op[] = []): Op[] => [
  ...beforeOps,
  HOOK,
  { op: "held", s: "step[parent]", x: "P:parent.mjs", probe: "K:v.mjs", phase: "setup" },
  { ...requestOp, s: "step[require]", phase: "request" },
  { op: "release", phase: "settlement" },
  { op: "settle" },
];
const directOps = (first: Ref, requestOp: Op): Op[] => [
  HOOK,
  { op: "direct", s: "step[import]", x: first, phase: "setup" },
  { ...requestOp, s: "step[require]", phase: "request" },
  { op: "release", phase: "settlement" },
  { op: "settle" },
];
const noSetupCalls = [exact("phase:setup", ALL_FNS, [])];
const SETUP_RECORD = [
  exact("phase:setup", ["record", "load", "compiled"], [{ fn: "record", path: "P:v.mjs", mode: "import", type: null }]),
];
const SETUP_OWNER_PARENT = [
  exact(
    "phase:setup",
    ["load", "compiled", "resolve"],
    [
      load("K:parent.mjs", null, 1),
      compiled("K:parent.mjs", 1, "import"),
      resolveCall("./v.mjs", "P:parent.mjs", "import"),
    ],
  ),
];
function inFlightTwin(slot: Slot) {
  return (kind: string, mode: Mode): Expected => {
    const binds = mode === "settled" && BINDS.has(kind);
    return {
      result: "native-twin",
      family: "native",
      tables: phasedCalls(slot.setupCalls ?? [], [], binds),
      hooks: { ...phasedHooks(binds), twin: true },
    };
  };
}
const lateOf = (cell: CellBase): Partial<Program> => {
  const late = cell.variant?.startsWith("late-") ? cell.variant.slice("late-".length) : null;
  if (!late) return {};
  return late === "code-macro" ? { first: late, files: { "macro.ts": MACRO_TS } } : { first: late };
};
/** A late answer settles after the request, so the request keeps the expectation the slot gives it. */
function addLate(slot: Slot, kind: string, expected: Expected, reaches?: (late: string) => Reach[] | undefined) {
  for (const late of LATE_KINDS)
    add(slot, "hook", "settled", kind, expected, { variant: `late-${late}`, reaches: reaches?.(late) });
}

for (const [id, route, state, file, ops, set, first] of [
  [
    "K9-require-again",
    "9",
    "after a hooked require of the same answer",
    "v.cjs",
    [HOOK, { op: "require", s: "step[0]", x: "K:v.cjs", phase: "setup", tw: fresh }, request("require", "K:v.cjs")],
    { name: "min", extra: { settled: ["code-bad", "code-es", "code-cjs", "obj"] } },
    true,
  ],
  [
    "K8-require-after-import",
    "8",
    "es-record (an import with no hook made it)",
    "v.mjs",
    [before("import", "step[0]", "K:v.mjs", "v.mjs"), HOOK, request("require", "K:v.mjs")],
    { name: "native", extra: { settled: ["code-cjs", "obj-default-getter-throws"] } },
    false,
  ],
  [
    "K8-require-after-hooked-import",
    "8",
    "es-record made from the hook's answer",
    "v.mjs",
    [HOOK, { op: "import", s: "step[0]", x: "K:v.mjs", phase: "setup", tw: fresh }, request("require", "K:v.mjs")],
    { name: "min", extra: { settled: ["obj", "code-cjs"] } },
    true,
  ],
  [
    "K8-require-after-es-throw",
    "8",
    "an import of an ES body that threw (record keeps its error)",
    "throw.mjs",
    [before("import", "step[0]", "K:throw.mjs", "throw.mjs"), HOOK, request("require", "K:throw.mjs")],
    { name: "min", extra: { pending: [] } },
    false,
  ],
  [
    "K13-require-during-import",
    "13",
    "es-entry-no-record: a static dependency's entry, Fetching, its hook answer pending",
    "v.mjs",
    heldOps({ op: "require", x: "K:v.mjs" }),
    { name: "min", extra: { settled: ["code-bad"], pending: ["code-es"] } },
    true,
  ],
] as const) {
  const slot = defineSlot({
    id,
    route,
    capability: "keyed-load",
    key: "unmade",
    table: "live",
    state,
    hookAtFirstReach: first,
    form: "require",
    file,
    setupCalls: route === "13" ? noSetupCalls : undefined,
    program: cell =>
      keyedProgram(
        file,
        ops as unknown as Op[],
        route === "13" ? { policy: "held", request: "step[require]", parent: "K:v.mjs", ...lateOf(cell) } : {},
      )(),
  });
  const rule = route === "9" ? twinRule(keyedHandoff(`K:${file}`), slot) : twinRule(noLoad(`K:${file}`), slot);
  cross(slot, set as SetRef, route === "13" ? inFlightTwin(slot) : rule);
  if (route === "13") addLate(slot, "code-es", inFlightTwin(slot)("code-es", "settled"));
}
// The no-entry controls: a direct import's fetch is in flight before any entry exists, so the require is route 9.
for (const [id, key, madeBy, capability, first] of [
  ["K13-require-during-direct-import", "unmade", null, "keyed-load", "K:v.mjs"],
  ["M13-require-during-direct-import", "made", "record (PL:219)", "plain-record", "P:v.mjs"],
] as const) {
  const made = key === "made";
  const slot = defineSlot({
    id,
    route: "9",
    capability,
    key,
    madeBy,
    table: "live",
    state:
      "no entry: a direct import's fetch is in flight, its hook answer pending (JSModuleLoader.cpp:406-430 fetches before it registers)",
    hookAtFirstReach: true,
    form: "require",
    file: "v.mjs",
    setupCalls: made ? SETUP_RECORD : noSetupCalls,
    program: cell =>
      keyedProgram("v.mjs", directOps(first, { op: "require", x: "K:v.mjs" }), {
        policy: "held",
        request: "step[require]",
        ...(made ? { plainPaths: ["v.mjs"], plainRecord: true } : {}),
        ...lateOf(cell),
      })(),
  });
  const phased = (requestCalls: Spec[], settlement: Spec[]) => [
    ...(slot.setupCalls ?? []),
    exact("phase:request", NONE, requestCalls, "K:v.mjs"),
    exact("phase:settlement", NONE, settlement, "K:v.mjs"),
  ];
  const hooks: Hooks = { as: "phased", setup: 1, request: 1, settlement: 0, twin: true };
  for (const [mode, kind] of [
    ["settled", "code-es"],
    ["settled", "obj-esm-default"],
    ["pending", "code-es"],
  ] as const) {
    if (made && kind === "obj-esm-default") {
      const expected: Expected = {
        result: "set-aside",
        family: "set-aside-direct",
        tables: phased([load("K:v.mjs", { call: 2 }, 1)], []),
        hooks,
      };
      add(slot, "hook", mode, kind, expected);
      // pinned WebKit's JSMicrotask.cpp:1249-1251 and :1278-1280: a fetch error registers nothing where K has no ES
      // entry, so the next import asks the hook and gets the require's CommonJS record, the load's own (route 3,
      // loader.d.ts registerLoad); a getter's error comes from the object module's evaluation, which K's ES entry keeps
      // for the next import.
      addLate(slot, kind, expected, late =>
        GETTER_KINDS.has(late)
          ? [
              { form: "import", expected: "native-twin" },
              { form: "require", expected: "record-reuse", gets: [rel("step[require].value", "value.is")], hooks: 0 },
            ]
          : LATE_FAILS.has(late)
            ? [
                {
                  form: "import",
                  expected: "record-reuse",
                  gets: [rel("step[require].value", "value.defaultIs")],
                  hooks: 1,
                },
                { form: "require", expected: "record-reuse", gets: [rel("step[require].value", "value.is")], hooks: 0 },
              ]
            : undefined,
      );
      continue;
    }
    const requestCalls =
      mode === "pending"
        ? []
        : kind === "code-es"
          ? reportedLoad("K:v.mjs", { call: 2 }, 1, "require")
          : [load("K:v.mjs", { call: 2 }, 1)];
    const settlement =
      mode === "pending"
        ? reportedLoad("K:v.mjs", { call: 1 }, 1, "import")
        : kind === "obj-esm-default"
          ? reportedLoad("K:v.mjs", { call: 1 }, 2, "import")
          : [];
    const expected: Expected = {
      result: "native-twin",
      family: "native",
      tables: phased(requestCalls, settlement),
      hooks,
    };
    add(slot, "hook", mode, kind, expected);
    if (mode !== "settled" || kind !== "code-es") continue;
    // Bun fails a direct import whose late fetch fails, and the key's ES entry, which the require made, keeps that error
    // (pinned WebKit's JSMicrotask.cpp:1278-1282), so the next import fails as the twin's while the require map still
    // answers.
    addLate(slot, kind, expected, late =>
      made && LATE_FAILS.has(late)
        ? [
            { form: "import", expected: "native-twin" },
            { form: "require", expected: "record-reuse", gets: [rel("step[require].value", "value.is")], hooks: 0 },
          ]
        : undefined,
    );
  }
}

// runText makes the key after the require and before the import in flight settles, so only the record's origin, a
// hook's decision while no load had made the key, keeps that import from binding the record.
for (const [id, direct] of [
  ["K13-require-during-import-made-after", false],
  ["K13-require-during-direct-import-made-after", true],
] as const) {
  const ops = direct ? directOps("K:v.mjs", { op: "require", x: "K:v.mjs" }) : heldOps({ op: "require", x: "K:v.mjs" });
  ops.splice(3, 0, { op: "make", by: "runText", x: "K:v.mjs" });
  const slot = defineSlot({
    id,
    route: direct ? "9" : "13",
    capability: "keyed-load",
    key: "unmade",
    madeBy: null,
    table: "live",
    state: direct
      ? "no entry: a direct import's fetch is in flight, its hook answer pending (JSModuleLoader.cpp:406-430 fetches before it registers)"
      : "es-entry-no-record: a static dependency's entry, Fetching, its hook answer pending",
    hookAtFirstReach: true,
    form: "require",
    file: "v.mjs",
    setupCalls: noSetupCalls,
    program: () =>
      keyedProgram("v.mjs", ops, {
        policy: "held",
        request: "step[require]",
        ...(direct ? {} : { parent: "K:v.mjs" }),
      })(),
  });
  add(
    slot,
    "hook",
    "settled",
    "obj-esm-default",
    direct
      ? {
          result: "native-twin",
          family: "native",
          tables: [
            ...noSetupCalls,
            exact("phase:request", NONE, [load("K:v.mjs", { call: 2 }, 1)], "K:v.mjs"),
            exact("phase:settlement", NONE, reportedLoad("K:v.mjs", { call: 1 }, 2, "import"), "K:v.mjs"),
          ],
          hooks: { as: "phased", setup: 1, request: 1, settlement: 0, twin: true },
        }
      : inFlightTwin(slot)("obj-esm-default", "settled"),
  );
}

// The hook's decision fills the record before the import starts, and the key is made before that import settles. Where
// runText makes the key after the require, the record was filled while no load had made the key, so it is not the
// load's own (registerLoad): the import's own hook decides it, as Bun's does, the table is asked with that decision, and
// Bun's require map keeps the record for a later require. Where requireUnderKey made the key as it started, the record
// is the load's own and the import binds it, with no table asked (fetchRequiredRecord).
const requireThenImportOps = (request: Op): Op[] => [
  HOOK,
  { ...request, s: "step[0]", phase: "setup" },
  { op: "held", s: "step[parent]", x: "P:parent.mjs", probe: "K:v.mjs", phase: "request" },
  { op: "make", by: "runText", x: "K:v.mjs" },
  { op: "release", phase: "settlement" },
  { op: "settle" },
];
const requireThenImport = (setup: Calls[], settlement: Spec[]): Expected => ({
  result: "native-twin",
  family: "native",
  tables: [...setup, exact("phase:request", NONE, [], "K:v.mjs"), exact("phase:settlement", NONE, settlement, "K:v.mjs")],
  hooks: { as: "phased", setup: 1, request: 1, settlement: 0, twin: true },
});
const requireThenImportReaches: Reach[] = [
  { form: "import", expected: "native-twin" },
  { form: "require", expected: "record-reuse", gets: [rel("step[0].value", "value.is")], hooks: 0 },
];
const requireThenImportOwn = (setup: Calls[]): Expected => ({
  result: "set-aside",
  family: "set-aside",
  tables: [...setup, exact("phase:request", NONE, [], "K:v.mjs"), exact("phase:settlement", NONE, [], "K:v.mjs")],
  hooks: { as: "phased", setup: 1, request: 1, settlement: 0, twin: true },
  setAside: { refused: false, pendingRequire: false, gets: [rel("step[0].value", "value.defaultIs")] },
});
const requireThenImportOwnReaches: Reach[] = [
  { form: "import", expected: "record-reuse", gets: [rel("step[0].value", "value.defaultIs")], hooks: 0 },
  { form: "require", expected: "record-reuse", gets: [rel("step[0].value", "value.is")], hooks: 0 },
];
{
  const slot = defineSlot({
    id: "K13-require-then-import-made-after",
    route: "9, then 13",
    capability: "keyed-load",
    key: "unmade",
    madeBy: null,
    table: "live",
    state:
      "cjs-record that the hook's decision filled while no load had made the key, then an import of the key in flight, its hook answer pending",
    hookAtFirstReach: true,
    form: "require",
    file: "v.mjs",
    program: () =>
      keyedProgram("v.mjs", requireThenImportOps({ op: "require", x: "K:v.mjs" }), {
        policy: "held-after",
        request: "step[probe]",
        parent: "K:v.mjs",
      })(),
  });
  add(
    slot,
    "hook",
    "settled",
    "obj-esm-default",
    requireThenImport(
      [exact("phase:setup", NONE, [load("K:v.mjs", { call: 1 }, 1)], "K:v.mjs")],
      reportedLoad("K:v.mjs", { call: 2 }, 2, "import"),
    ),
    { reaches: requireThenImportReaches },
  );
}
// The import's table is dropped while its hook answer is pending, so the require's own hooks serve its record with no
// table (fetchCommonJSModule), and the load's query, kept once dropped, lets runText make the key afterwards.
{
  const ops = heldOps({ op: "require", x: "K:v.mjs" });
  ops.splice(2, 0, { op: "drop" });
  ops.splice(4, 0, { op: "make", by: "runText", x: "K:v.mjs" });
  const slot = defineSlot({
    id: "K13-require-during-import-dropped-made-after",
    route: "13 (dropped)",
    capability: "keyed-load",
    key: "unmade",
    madeBy: null,
    table: "dropped during the import's pending hook answer",
    state: "es-entry-no-record: a static dependency's entry, Fetching, its hook answer pending",
    hookAtFirstReach: true,
    form: "require",
    file: "v.mjs",
    setupCalls: noSetupCalls,
    program: () => keyedProgram("v.mjs", ops, { policy: "held", request: "step[require]", parent: "K:v.mjs" })(),
  });
  add(slot, "hook", "settled", "obj-esm-default", {
    result: "native-twin",
    family: "native",
    tables: [
      ...noSetupCalls,
      exact("phase:request", ALL_FNS, [], "K:v.mjs"),
      exact("phase:settlement", ALL_FNS, [], "K:v.mjs"),
    ],
    hooks: { as: "phased", setup: 1, request: 1, settlement: 0, twin: true },
  });
}

// Typed requests (d.ts:157): no load; compiled for a JavaScript-family text that compiles.
const READ_FIRST = (key: Ref) => [load(key, null, 1), compiled(key, 1, "import")];
{
  const slot = defineSlot({
    id: "K6-typed-import",
    route: "6",
    capability: "mixed-form",
    key: "unmade",
    table: "live",
    state: "none",
    typed: "text",
    form: "import",
    file: "v.mjs",
    program: keyedProgram("v.mjs", [HOOK, request("import", "K:v.mjs", { type: "text", tw: fresh })]),
  });
  cross(slot, "full", (kind, mode) => ({
    ...twinRule(() => [], slot)(kind, mode),
    tables: typedCalls("K:v.mjs", kind, 1),
  }));
  add(slot, "no-hook", "settled", "code-es", {
    result: "native-twin",
    family: "native",
    tables: [exact("request", ["load"], [], "K:v.mjs")],
    hooks: { as: "none" },
  });
}
{
  const ops = (file: string) => [
    before("import", "step[0]", `K:${file}`, file),
    HOOK,
    request("import", `K:${file}`, { type: "text" }),
  ];
  const slot = defineSlot({
    id: "K6-typed-import-after-import",
    route: "6",
    capability: "mixed-form",
    key: "unmade",
    table: "live",
    state: "es-record of the untyped request (no hook)",
    hookAtFirstReach: false,
    typed: "text",
    form: "import",
    file: "v.mjs",
    program: cell =>
      cell.variant
        ? keyedProgram(
            "lazy.mjs",
            [...ops("lazy.mjs"), { op: "later", s: "step[later]", from: "step[0]", path: ["later"], phase: "request" }],
            {
              files: { "lazy.mjs": LAZY },
            },
          )()
        : keyedProgram("v.mjs", ops("v.mjs"))(),
  });
  cross(slot, "rep", (kind, mode) => ({
    ...twinRule(() => [], slot)(kind, mode),
    tables: [
      exact("step[0]", NONE, READ_FIRST("K:v.mjs"), "K:v.mjs"),
      ...typedCalls("K:v.mjs", kind, 2, "step[request]"),
    ],
  }));
  add(
    slot,
    "hook",
    "settled",
    "code-bad",
    {
      result: "keyed-rule",
      family: "witness",
      tables: [
        exact("step[0]", NONE, READ_FIRST("K:lazy.mjs"), "K:lazy.mjs"),
        exact("step[request]", NONE, [], "K:lazy.mjs"),
        exact("step[later]", ["resolve", "load"], [resolveCall("fs", "P:lazy.mjs", "import", 1)]),
      ],
      hooks: { as: "twin" },
    },
    { variant: "lazy-import" },
  );
}
for (const [id, typeName, file, set, first] of [
  [
    "K6-typed-import-json",
    "json",
    "data.json",
    { name: "min", extra: { settled: ["code-json", "obj", "no-hook"], pending: ["code-json"] } },
    null,
  ],
  ["K6-typed-import-before-import", "text", "v.mjs", { name: "min", extra: { settled: ["no-hook"] } }, true],
] as const) {
  const beforeImport = id === "K6-typed-import-before-import";
  const slot = defineSlot({
    id,
    route: "6",
    capability: "mixed-form",
    key: "unmade",
    table: "live",
    state: beforeImport ? "none; an untyped import of K follows" : "none",
    hookAtFirstReach: first,
    typed: typeName,
    form: "import",
    file,
    program: keyedProgram(file, [
      HOOK,
      request("import", `K:${file}`, { type: typeName, tw: fresh }),
      ...(beforeImport ? [{ op: "import", s: "step[import]", x: `K:${file}`, phase: "request" } as Op] : []),
    ]),
  });
  const K = `K:${file}`;
  const followUp = (kind: string): Spec[] => {
    if (kind === "no-hook") return READ_FIRST(K);
    if (!accepted(kind)) return [];
    return JS_FAMILY.has(kind) ? reportedLoad(K, "step", 2, "import", loaderOf(kind)) : [load(K, "step", 1)];
  };
  cross(slot, set, (kind, mode) => ({
    ...twinRule(() => [], slot)(kind, mode),
    tables: [
      ...typedCalls(K, kind, 1, "step[request]"),
      ...(beforeImport ? [exact("step[import]", NONE, followUp(kind), K)] : []),
    ],
  }));
}
// U4: a typed require of a key takes the load's typed route.
{
  const slot = defineSlot({
    id: "K2-typed-require",
    route: "2 (typed, key string)",
    capability: "mixed-form",
    key: "unmade",
    table: "live",
    state: "none",
    typed: "text",
    form: "require",
    file: "v.mjs",
    program: keyedProgram("v.mjs", [
      HOOK,
      request("require", "K:v.mjs", { type: "text", tw: fresh }),
      { op: "import", s: "step[typed-import]", x: "K:v.mjs", type: "text", phase: "request" },
    ]),
  });
  for (const mode of ["settled", "pending"] as const)
    for (const kind of mode === "settled" ? ["code-es", "obj-esm-default", "null", "code-noloader"] : ["code-bad"])
      add(slot, "hook", mode, kind, { undecided: "U4" });
}
for (const [id, typeName, file, state, order] of [
  ["K2-typed-require-text-first", "text", "v.mjs", "none", "require"],
  ["K2-typed-import-text-first", "text", "v.mjs", "none", "import"],
  ["K2-typed-require-json-first", "json", "data.json", "none", "require"],
  ["K2-typed-import-json-first", "json", "data.json", "none", "import"],
  ["K2-typed-require-after-import", "text", "v.mjs", "es-record of an untyped import", "untyped-import"],
  ["K2-typed-require-after-require", "text", "v.cjs", "cjs-record of an untyped require", "untyped-require"],
] as const) {
  const K = `K:${file}`;
  const ops: Op[] =
    order === "require"
      ? [
          request("require", K, { type: typeName }),
          { op: "import", s: "step[typed-import]", x: K, type: typeName, phase: "request" },
        ]
      : order === "import"
        ? [
            { op: "import", s: "step[0]", x: K, type: typeName, phase: "setup", tw: { hooks: 0 } },
            request("require", K, { type: typeName }),
          ]
        : [
            before(order === "untyped-import" ? "import" : "require", "step[0]", K, file),
            request("require", K, { type: typeName }),
          ];
  const slot = defineSlot({
    id,
    route: "2 (typed, key string)",
    capability: "mixed-form",
    key: "unmade",
    table: "live",
    state,
    typed: typeName,
    form: "require",
    file,
    program: keyedProgram(file, ops),
  });
  add(slot, "no-hook", "settled", "no-hook", { undecided: "U4" });
}
{
  const slot = defineSlot({
    id: "K2-typed-require-after-typed-import",
    route: "2 (typed, key string)",
    capability: "mixed-form",
    key: "unmade",
    table: "live",
    state: "typed (text) es-entry of an import with no hook",
    hookAtFirstReach: false,
    typed: "text",
    form: "require",
    file: "v.mjs",
    program: keyedProgram("v.mjs", [
      { op: "import", s: "step[0]", x: "K:v.mjs", type: "text", phase: "setup", tw: { hooks: 0, evals: [] } },
      HOOK,
      request("require", "K:v.mjs", { type: "text" }),
    ]),
  });
  for (const [mode, kind] of [
    ["settled", "obj"],
    ["settled", "obj-esm-default"],
    ["settled", "code-es"],
    ["pending", "code-bad"],
  ] as const)
    add(slot, "hook", mode, kind, { undecided: "U4" });
}
// A typed require of a made key whose untyped record lives is never set aside.
{
  const typedRequire = request("require", "K:v.mjs", { type: "text" });
  // The base cells' step[0] is the import of K itself, made by resolve; the witness reaches K through m.mjs.
  const baseOps = [...makeOps("resolve", "v.mjs"), before("import", "step[0]", "K:v.mjs", "v.mjs"), HOOK, typedRequire];
  const witnessOps = [
    { op: "import", s: "step[0]", x: "K:m.mjs", phase: "setup", tw: { hooks: 0, evals: ["file:v.mjs"] } } as Op,
    HOOK,
    typedRequire,
    { op: "later", s: "step[later]", from: "step[0]", path: ["v", "later"], phase: "request" } as Op,
  ];
  const slot = defineSlot({
    id: "M2-typed-require-after-import",
    route: "2 (typed, key string)",
    capability: "mixed-form",
    key: "made",
    madeBy: "resolve (KL:215)",
    table: "live",
    state: "es-record of an untyped import of the made key (no hook)",
    hookAtFirstReach: false,
    typed: "text",
    form: "require",
    file: "v.mjs",
    program: cell =>
      keyedProgram("v.mjs", cell.variant ? witnessOps : baseOps, {
        resolves: { "./v.mjs": "v.mjs" },
        files: {
          "m.mjs": 'export * as v from "./v.mjs";\n',
          ...(cell.variant
            ? { "v.mjs": 'globalThis.log.push("file:v.mjs");\nexport const later = () => import("fs");\n' }
            : {}),
        },
      })(),
  });
  for (const [mode, kind] of [
    ["settled", "obj"],
    ["settled", "obj-esm-default"],
    ["settled", "code-es"],
    ["pending", "code-bad"],
  ] as const)
    add(slot, "hook", mode, kind, {
      result: "keyed-rule",
      family: "M2",
      tables: [exact("request", NONE, [], "K:v.mjs")],
      hooks: { as: "twin" },
    });
  add(
    slot,
    "hook",
    "settled",
    "code-es",
    {
      result: "keyed-rule",
      family: "witness",
      tables: [
        exact(
          "step[0]",
          ["load", "compiled", "resolve"],
          [
            load("K:m.mjs", null, 1),
            compiled("K:m.mjs", 1, "import"),
            resolveCall("./v.mjs", "P:m.mjs", "import"),
            load("K:v.mjs", null, 1),
            compiled("K:v.mjs", 1, "import"),
          ],
        ),
        exact("step[request]", NONE, [], "K:v.mjs"),
        exact("step[later]", ["resolve", "load"], [resolveCall("fs", "P:v.mjs", "import", 1)]),
      ],
      hooks: { as: "twin" },
      reaches: [
        { form: "import", expected: "record-reuse", gets: [rel("step[request].value", "value.is")], hooks: 0 },
        { form: "require", expected: "native-twin" },
      ],
    },
    { variant: "lazy-import" },
  );
}
for (const form of ["import", "require"] as const) {
  const file = form === "import" ? "v.mjs" : "v.cjs";
  const slot = defineSlot({
    id: `K17-${form}`,
    route: "17",
    capability: "keyed-load",
    key: "unmade",
    table: "dropped (none holds the query)",
    state: "none",
    form,
    file,
    program: keyedProgram(file, [{ op: "drop" }, HOOK, request(form, `K:${file}`, { tw: fresh })], {
      twinKeyString: true,
    }),
  });
  cross(slot, { name: "rep", extra: { settled: ["code-noloader", "obj"] } }, twinRule(noTable("request"), slot));
}

// The keyed table, a made key (made by the plain table's record unless named): routes 5, 9 (no record), 3, 4 (reuse).
const recordProgram = (file: string, ops: Op[], more: Partial<Program> = {}) =>
  keyedProgram(file, ops, { plainPaths: [file], plainRecord: true, ...more });
for (const form of ["import", "require"] as const) {
  const route = form === "import" ? "5" : "9";
  const file = form === "import" ? "v.mjs" : "v.cjs";
  const slot = defineSlot({
    id: `M${route}-${form}`,
    route,
    capability: "plain-record",
    key: "made",
    madeBy: "record (PL:219)",
    table: "live",
    state: "none",
    form,
    file,
    program: recordProgram(file, [HOOK, request(form, `P:${file}`, { tw: fresh })]),
  });
  cross(
    slot,
    form === "import"
      ? { name: "rep", extra: { settled: ["obj", "read-once", "bad-loader"] } }
      : { name: "native", extra: { settled: ["code-cjs"], pending: [] } },
    twinRule(keyedHandoff(`K:${file}`), slot),
  );
  add(slot, "table-own", "settled", "obj-esm-default", {
    result: "native-twin",
    family: "native",
    tables: [exact("request", ["load"], [load(`K:${file}`, null, 1)], `K:${file}`)],
    hooks: { as: "producer-aware" },
  });
}
const firstReach = (by: string, op: "import" | "require", file: string, more: Partial<Op> = {}) =>
  by.startsWith("record")
    ? { ...before(op, "step[0]", `P:${file}`, file), ...more }
    : { ...before(op, "step[0]", `K:${file}`, file), ...more };
for (const [form, route, first] of [
  ["import", "3", "require"],
  ["require", "4", "import"],
] as const) {
  const file = form === "import" ? "v.cjs" : "v.mjs";
  const state =
    form === "import" ? "cjs-record (a require with no hook made it)" : "es-record (an import with no hook made it)";
  for (const [table, set, madeBy] of [
    ["live", "reuse", "record (PL:219)"],
    ["dropped", { name: "min", extra: { settled: ["code-bad"], pending: ["null"] } }, "record (PL:219)"],
    [
      "replacement (a new table under the same query)",
      { name: "min", extra: { settled: ["code-bad"], pending: ["null"] } },
      "record (PL:219)",
    ],
    ...["resolve (KL:215)", "compileCommonJS (CC:224)", "runText (CS:246)", "makeModuleRecord (CC:325)"].map(
      by => ["live", { name: "min", extra: { settled: ["code-bad"], pending: [] } }, by] as const,
    ),
  ] as const) {
    const record = madeBy.startsWith("record");
    const ops: Op[] = [
      ...makeOps(madeBy, file),
      firstReach(madeBy, first, file),
      ...(table === "live" ? [] : [{ op: table === "dropped" ? "drop" : "replace" }]),
      HOOK,
      request(form, `K:${file}`),
    ];
    const slot = defineSlot({
      id: `M${route}-${form}-${table.split(" ")[0]}-${madeBy.split(" ")[0]}`,
      route,
      capability: record ? "plain-record" : "keyed-load",
      key: "made",
      madeBy,
      table,
      state,
      hookAtFirstReach: false,
      form,
      file,
      // With the table dropped a require of K is Bun's own request under the key, whose refusal of a pending answer
      // names the key, so those cells' twin requests the key string, as route 17's does.
      program: record
        ? cell => {
            const twinKeyString = table === "dropped" && form === "require" && cell.mode === "pending";
            const cellOps = twinKeyString
              ? ops.map(op => (op.s === "step[0]" ? { ...op, twinX: `K:${file}` as Ref } : op))
              : cell.variant === "getter-order"
                ? [...ops.slice(0, -1), request(form, `K:${file}`, { microtasks: true })]
                : ops;
            return recordProgram(file, cellOps, {
              twinKeyString,
              ...(cell.variant === "getter-order" ? { orderLog: true } : {}),
            })();
          }
        : keyedProgram(file, ops, { resolves: { [`./${file}`]: file } }),
    });
    cross(slot, set as SetRef, setAside(slot, form));
    if (table === "live" && record && form === "import")
      add(
        slot,
        "hook",
        "settled",
        "obj-default-getter-throws",
        { ...setAside(slot, form)("obj-default-getter-throws", "settled"), getterOrder: true },
        { variant: "getter-order" },
      );
  }
  const hooked = defineSlot({
    id: `M${route}-${form}-hooked-first`,
    route,
    capability: "plain-record",
    key: "made",
    madeBy: "record (PL:219)",
    table: "live",
    state:
      form === "import"
        ? "cjs-record from the hook's __esModule-default answer (target exports, ML:457-460)"
        : "es-record made from the hook's answer",
    hookAtFirstReach: true,
    form,
    file,
    program: recordProgram(file, [
      HOOK,
      { op: first, s: "step[0]", x: `P:${file}`, phase: "setup", tw: fresh },
      request(form, `K:${file}`),
    ]),
  });
  // The record's own `require` made the key (PL:219) before the hook's answer filled it, so the record is the load's
  // own (registerLoad) and the import gets it.
  for (const kind of form === "import" ? ["obj-esm-default"] : ["code-es", "obj", "obj-esm-default"])
    add(hooked, "hook", "settled", kind, setAside(hooked, form)(kind, "settled"));
}
{
  const slot = defineSlot({
    id: "M4-require-after-es-throw",
    route: "4",
    capability: "keyed-load",
    key: "made",
    madeBy: "resolve (KL:215)",
    table: "live",
    state: "an import of an ES body that threw (record keeps its error)",
    hookAtFirstReach: false,
    form: "require",
    file: "throw.mjs",
    setAside: { error: [rel("step[0].error", "error.is")] },
    program: keyedProgram(
      "throw.mjs",
      [
        ...makeOps("resolve", "throw.mjs"),
        before("import", "step[0]", "K:throw.mjs", "throw.mjs"),
        HOOK,
        request("require", "K:throw.mjs"),
      ],
      { resolves: { "./throw.mjs": "throw.mjs" } },
    ),
  });
  // After the body threw, a hook's object answer is the require's own module, as Bun's own require serves it, and
  // every other answer throws the body's error again (loader.d.ts registerLoad). That object answer leaves no record
  // that keeps the body's error for a later require, so its reaches take the twin's values too.
  const aside = setAside(slot, "require");
  const native = twinRule(noLoad("K:throw.mjs"), slot);
  const twinReaches: Reach[] = [
    { form: "import", expected: "native-twin" },
    { form: "require", expected: "native-twin" },
  ];
  cross(slot, { name: "min", extra: { settled: ["code-bad"], pending: [] } }, (kind: string, mode: Mode) =>
    kind === "obj-esm-default" ? { ...native(kind, mode), reaches: twinReaches } : aside(kind, mode),
  );
}
for (const [form, route, first] of [
  ["import", "5", "require"],
  ["require", "9", "import"],
] as const) {
  const file = form === "import" ? "v.cjs" : "v.mjs";
  const slot = defineSlot({
    id: `M${route}-${form}-after-delete`,
    route,
    capability: "plain-record",
    key: "made",
    madeBy: "record (PL:219)",
    table: "live",
    state: "record deleted (delete require.cache[K], CommonJS.ts:303-308)",
    hookAtFirstReach: false,
    form,
    file,
    program: recordProgram(file, [
      before(first, "step[0]", `P:${file}`, file),
      { op: "delete", x: `K:${file}` },
      HOOK,
      request(form, `K:${file}`),
    ]),
  });
  cross(slot, "min", twinRule(keyedHandoff(`K:${file}`), slot));
}
{
  const slot = defineSlot({
    id: "M5-import-after-cjs-throw",
    route: "5",
    capability: "keyed-load",
    key: "made",
    madeBy: "resolve (KL:215)",
    table: "live",
    state: "a require of a CommonJS body that threw (no record)",
    hookAtFirstReach: false,
    form: "import",
    file: "throw.cjs",
    program: keyedProgram(
      "throw.cjs",
      [
        before("owned", "step[0]", "K:throw.cjs", "throw.cjs", {
          spec: "./throw.cjs",
          owner: "entry",
          loadKey: "evaluate",
        }),
        HOOK,
        request("import", "K:throw.cjs"),
      ],
      { resolves: { "./throw.cjs": "throw.cjs" } },
    ),
  });
  cross(slot, { name: "min", extra: { pending: [] } }, twinRule(keyedHandoff("K:throw.cjs"), slot));
}
{
  const slot = defineSlot({
    id: "M13-require-during-import",
    route: "13",
    capability: "plain-record",
    key: "made",
    madeBy: "record (PL:219)",
    table: "live",
    state: "es-entry-no-record: a static dependency's entry, Fetching, its hook answer pending",
    hookAtFirstReach: true,
    form: "require",
    file: "v.mjs",
    setupCalls: SETUP_RECORD,
    program: cell =>
      recordProgram(
        "v.mjs",
        [
          ...heldOps({ op: "require", x: "K:v.mjs" }),
          ...(cell.variant === "lazy-import"
            ? [{ op: "later", s: "step[later]", from: "step[require]", path: ["later"], phase: "settlement" } as Op]
            : []),
        ],
        {
          policy: "held",
          request: "step[require]",
          parent: "./v.mjs",
          ...(cell.variant === "lazy-import" ? { first: "later-first", refetch: "later-fs" } : lateOf(cell)),
        },
      )(),
  });
  for (const mode of ["settled", "pending"] as const)
    for (const kind of mode === "settled"
      ? [
          "code-es",
          "code-bad",
          "obj",
          "obj-esm-default",
          "obj-esm-getter-throws",
          "obj-default-getter-throws",
          "null",
          "throw",
        ]
      : ["code-es", "code-bad", "null", "rejection"])
      add(slot, "hook", mode, kind, { undecided: "U5" });
  addLate(slot, "code-es", decide("U5", slot, "settled", "code-es"));
  add(
    slot,
    "hook",
    "settled",
    "code-es",
    {
      result: "keyed-rule",
      family: "set-aside",
      tables: [
        ...phasedCalls(SETUP_RECORD, [], true),
        exact("step[later]", ["resolve", "load"], [resolveCall("fs", "P:v.mjs", "import", 1)]),
      ],
      hooks: { ...phasedHooks(true), twin: false },
      setAside: { refused: false, pendingRequire: false, inFlight: true },
    },
    { variant: "lazy-import" },
  );
}
for (const form of ["import", "require"] as const) {
  const file = form === "import" ? "v.mjs" : "v.cjs";
  const slot = defineSlot({
    id: `M17-${form}`,
    route: "17",
    capability: "keyed-load",
    key: "made",
    madeBy: "resolve (KL:215)",
    table: "dropped",
    state: "none",
    form,
    file,
    program: keyedProgram(
      file,
      [...makeOps("resolve", file), { op: "drop" }, HOOK, request(form, `K:${file}`, { tw: fresh })],
      {
        twinKeyString: true,
        resolves: { [`./${file}`]: file },
      },
    ),
  });
  cross(slot, "min", twinRule(noTable("request"), slot));
}
{
  const slot = defineSlot({
    id: "M6-typed-import-after-require",
    route: "6",
    capability: "mixed-form",
    key: "made",
    madeBy: "record (PL:219)",
    table: "live",
    state: "cjs-record (no hook)",
    hookAtFirstReach: false,
    typed: "text",
    form: "import",
    file: "v.cjs",
    program: recordProgram("v.cjs", [
      before("require", "step[0]", "P:v.cjs", "v.cjs"),
      HOOK,
      request("import", "K:v.cjs", { type: "text" }),
    ]),
  });
  cross(slot, { name: "min", extra: { settled: ["obj"] } }, (kind, mode) => ({
    ...twinRule(() => [], slot)(kind, mode),
    tables: [
      exact("step[0]", NONE, [load("K:v.cjs", null, 1), compiled("K:v.cjs", 1, "require")], "K:v.cjs"),
      ...typedCalls("K:v.cjs", kind, 2, "step[request]"),
    ],
  }));
}

// requireStep + requireUnderKey (user-load-hooks), and requireWithOwner with the fork caller's loadKey (owned-load).
{
  const slot = defineSlot({
    id: "S12-step-underkey",
    route: "10+12",
    capability: "user-load-hooks",
    key: "unmade",
    table: "live",
    state: "none",
    form: "requireStep+requireUnderKey",
    file: "v.mjs",
    program: cell =>
      keyedProgram(
        "v.mjs",
        cell.variant
          ? [
              HOOK,
              request("step", "K:v.mjs", { tw: fresh }),
              { op: "require", s: "step[again]", x: "K:v.mjs", phase: "request" },
              { op: "delete", s: "step[delete]", x: "K:v.mjs", phase: "request" },
              { op: "require", s: "step[after]", x: "K:v.mjs", phase: "request" },
            ]
          : [HOOK, request("step", "K:v.mjs", { tw: fresh })],
      )(),
  });
  // The key's New entry takes a JavaScript-family decision text that compiles, read-once's included, and that text is
  // reported (seam-design.md §6).
  const sRule = (kind: string, mode: Mode): Calls[] =>
    mode === "pending" || !JS_FAMILY.has(kind)
      ? [exact("request", NONE, [], "K:v.mjs")]
      : [exact("request", NONE, [compiled("K:v.mjs", 1, "require", loaderOf(kind), "decision")], "K:v.mjs")];
  cross(slot, "full", (kind, mode) => ({ ...twinRule(() => [], slot)(kind, mode), tables: sRule(kind, mode) }));
  add(
    slot,
    "hook",
    "settled",
    "code-es",
    {
      result: "keyed-rule",
      family: "witness",
      tables: [
        exact("step[request]", NONE, [compiled("K:v.mjs", 1, "require", "js", "decision")], "K:v.mjs"),
        exact("step[again]", ALL_FNS, []),
        exact("step[delete]", ALL_FNS, []),
        exact("step[after]", NONE, reportedLoad("K:v.mjs", "step", 2, "require"), "K:v.mjs"),
      ],
      hooks: { as: "twin" },
      reaches: [
        { form: "import", expected: "record-reuse", gets: [rel("step[after].value", "value.is")], hooks: 0 },
        { form: "require", expected: "record-reuse", gets: [rel("step[after].value", "value.is")], hooks: 0 },
      ],
    },
    { variant: "map-then-delete" },
  );
}
// A require of a .cjs file whose hook answers code with loader "js": Bun's own require returns an empty namespace and
// runs no body, so the keyed route must too.
{
  const slot = defineSlot({
    id: "S12-step-underkey-cjs",
    route: "10+12",
    capability: "user-load-hooks",
    key: "unmade",
    table: "live",
    state: "none",
    form: "requireStep+requireUnderKey",
    file: "v.cjs",
    program: keyedProgram("v.cjs", [HOOK, request("step", "K:v.cjs", { tw: fresh })]),
  });
  add(slot, "hook", "settled", "code-cjs", {
    ...twinRule(() => [], slot)("code-cjs", "settled"),
    tables: [exact("request", NONE, [compiled("K:v.cjs", 1, "require", "js", "decision")], "K:v.cjs")],
  });
}
{
  const slot = defineSlot({
    id: "S11-step-underkey-after-import",
    route: "10+11 (unmade)",
    capability: "user-load-hooks",
    key: "unmade",
    table: "live",
    state: "es-record (an import with no hook made it)",
    hookAtFirstReach: false,
    form: "requireStep+requireUnderKey",
    file: "v.mjs",
    program: keyedProgram("v.mjs", [before("import", "step[0]", "K:v.mjs", "v.mjs"), HOOK, request("step", "K:v.mjs")]),
  });
  cross(slot, { name: "native", extra: { settled: ["code-cjs", "obj-default-getter-throws"] } }, (kind, mode) => ({
    ...twinRule(() => [], slot)(kind, mode),
    tables: [exact("request", NONE, [], "K:v.mjs")],
  }));
}
{
  const slot = defineSlot({
    id: "S11-step-underkey-made",
    route: "10+11 (made)",
    capability: "user-load-hooks",
    key: "made",
    madeBy: "requireUnderKey (UH:276)",
    table: "live",
    state:
      "es-record made by a first requireUnderKey({ loader }) with no hook, which left its module in Bun's require map (384b5b73 C)",
    hookAtFirstReach: false,
    form: "requireStep+requireUnderKey",
    file: "v.mjs",
    setupMapByStep: true,
    // Oh My Pi requires the key through requireWithOwner, whose loadKey hands requireUnderKey a supplier that calls
    // requireStep only where no record stands; the map-first cell keeps the eager form, which loader.d.ts allows callers.
    // In the held-other cell the OwnedLoad is another requested key's, so requireWithOwner's own map check passes and
    // requireUnderKey's map read is the one that answers, as on Oh My Pi's held === "other" path.
    program: cell => {
      const eager = cell.variant === "map-first";
      const other = cell.variant === "held-other";
      return keyedProgram(
        "v.mjs",
        [
          before(eager ? "step" : "underKeyLoader", "step[0]", "K:v.mjs", "v.mjs"),
          HOOK,
          eager
            ? request("step", "K:v.mjs")
            : request("owned", "K:v.mjs", {
                spec: other ? "./w.mjs" : "./v.mjs",
                twinSpec: "./v.mjs",
                owner: "entry",
                loadKey: other ? "step-other" : "step",
              }),
        ],
        {
          resolves: { "./v.mjs": "v.mjs", "./w.mjs": "w.mjs" },
          ...(other ? { files: { "w.mjs": 'export default { from: "w" };\n' }, otherRequested: "K:w.mjs" } : {}),
        },
      )();
    },
  });
  const standing = (kind: string, mode: Mode): Expected => ({
    ...twinRule(() => [exact("request", NONE, [], "K:v.mjs")], slot)(kind, mode),
    reaches: (["import", "require"] as const).map((form): Reach => ({
      form,
      expected: "record-reuse",
      gets: [rel("step[0].value", "value.is")],
      hooks: 0,
    })),
  });
  cross(slot, "reuse", standing);
  add(slot, "hook", "settled", "code-es", standing("code-es", "settled"), { variant: "held-other" });
  add(
    slot,
    "hook",
    "settled",
    "code-bad",
    {
      result: "keyed-rule",
      family: "map-first",
      tables: [exact("request", NONE, [], "K:v.mjs")],
      hooks: { as: "step-own" },
    },
    { variant: "map-first" },
  );
}
const heldImportOwn = (direct: boolean, request: Calls): Expected => ({
  result: "set-aside",
  family: direct ? "set-aside-direct" : "set-aside-held",
  tables: [...noSetupCalls, request, exact("phase:settlement", NONE, [], "K:v.mjs")],
  hooks: { as: "phased", setup: 1, request: 1, settlement: 0, twin: true },
  reaches: [
    {
      form: "import",
      expected: "record-reuse",
      gets: [
        rel(`${direct ? "step[import]" : "step[probe]"}.value`, "value.is"),
        rel("step[require].value", "value.defaultIs"),
      ],
      hooks: 0,
    },
    { form: "require", expected: "record-reuse", gets: [rel("step[require].value", "value.is")], hooks: 0 },
  ],
});
// The in-flight subroute of requireUnderKey, and of the owned require.
for (const [id, key, madeBy, form, route, requestOp, setupCalls, beforeOps] of [
  [
    "S13-step-underkey-during-import",
    "unmade",
    null,
    "requireStep+requireUnderKey",
    "10+13 (unmade)",
    { op: "step", x: "K:v.mjs" },
    noSetupCalls,
    [],
  ],
  [
    "S13-step-underkey-made-during-import",
    "made",
    "runText (CS:246)",
    "requireStep+requireUnderKey",
    "10+13 (made)",
    { op: "step", x: "K:v.mjs" },
    noSetupCalls,
    [{ op: "make", by: "runText", x: "K:v.mjs" }],
  ],
  [
    "O19-owned-during-import",
    "made",
    "resolve (RO:127-131 → KL:215)",
    "requireWithOwner",
    "19 → 10+13 (made)",
    { op: "owned", x: "K:v.mjs", spec: "./v.mjs", owner: "entry", loadKey: "step" },
    SETUP_OWNER_PARENT,
    [],
  ],
] as const) {
  const owner = form === "requireWithOwner";
  const slot = defineSlot({
    id,
    route,
    capability: owner ? "owned-load" : "user-load-hooks",
    key,
    madeBy,
    table: "live",
    state: "es-entry-no-record: a static dependency's entry, Fetching, its hook answer pending",
    hookAtFirstReach: true,
    form,
    file: "v.mjs",
    setupCalls: setupCalls as unknown as Calls[],
    program: cell =>
      keyedProgram(
        "v.mjs",
        heldOps(requestOp as unknown as Op, beforeOps as unknown as Op[]).map(op =>
          op.op === "held" && owner ? { ...op, x: "K:parent.mjs" } : op,
        ),
        {
          policy: "held",
          request: "step[require]",
          parent: owner ? "./v.mjs" : "K:v.mjs",
          ...(owner ? { resolves: { "./v.mjs": "v.mjs" } } : {}),
          ...lateOf(cell),
        },
      )(),
  });
  if (key === "unmade") {
    cross(
      slot,
      { name: "rep", extra: { settled: ["obj-esm-getter-throws", "obj-default-getter-throws"] } },
      (kind, mode) =>
        kind === "obj-esm-default" && mode === "settled"
          ? heldImportOwn(false, exact("phase:request", NONE, [], "K:v.mjs"))
          : inFlightTwin(slot)(kind, mode),
    );
    addLate(slot, "code-es", inFlightTwin(slot)("code-es", "settled"));
  } else {
    for (const mode of ["settled", "pending"] as const)
      for (const kind of mode === "settled"
        ? [
            "code-es",
            "code-bad",
            "obj",
            "obj-esm-default",
            "obj-esm-getter-throws",
            "obj-default-getter-throws",
            "null",
          ]
        : ["code-es", "code-bad", "null", "rejection"])
        add(slot, "hook", mode, kind, { undecided: "U5" });
    addLate(slot, "code-es", decide("U5", slot, "settled", "code-es"));
  }
}
{
  const slot = defineSlot({
    id: "S13-step-underkey-during-direct-import",
    route: "10+12 (direct import in flight)",
    capability: "user-load-hooks",
    key: "unmade",
    madeBy: null,
    table: "live",
    state:
      "no entry: a direct import's fetch is in flight, its hook answer pending (JSModuleLoader.cpp:406-430 fetches before it registers)",
    hookAtFirstReach: true,
    form: "requireStep+requireUnderKey",
    file: "v.mjs",
    setupCalls: noSetupCalls,
    program: cell =>
      keyedProgram("v.mjs", directOps("K:v.mjs", { op: "step", x: "K:v.mjs" }), {
        policy: "held",
        request: "step[require]",
        ...lateOf(cell),
      })(),
  });
  add(slot, "hook", "settled", "obj-esm-default", heldImportOwn(true, exact("phase:request", NONE, [], "K:v.mjs")));
}
{
  const slot = defineSlot({
    id: "S13-step-underkey-during-import-keyOf",
    route: "10+13 (unmade, from keyOf)",
    capability: "user-load-hooks",
    key: "unmade",
    madeBy: null,
    table: "live",
    state: "es-entry-no-record: a static dependency's entry, Fetching, its hook answer pending",
    hookAtFirstReach: true,
    form: "requireStep+requireUnderKey",
    file: "v.mjs",
    setupCalls: noSetupCalls,
    program: () =>
      keyedProgram(
        "v.mjs",
        [
          HOOK,
          { op: "held", s: "step[parent]", x: "P:parent.mjs", probe: "K:v.mjs", phase: "setup" },
          { op: "keyOfStep", s: "step[require]", x: "K:v.mjs", phase: "request" },
          { op: "release", phase: "settlement" },
          { op: "settle" },
        ],
        { policy: "held-after", request: "step[require]", parent: "K:v.mjs", keyOfStep: "K:v.mjs", resolves: { "./v.mjs": "entry.mjs" } },
      )(),
  });
  add(slot, "hook", "settled", "obj-esm-default", heldImportOwn(false, exact("phase:request", NONE, [], "K:v.mjs")));
}
// The specifier carries the load's query and the table's resolve answers null, so the owned require reaches loadKey
// with a key that no load made yet: any answer of resolve would make it first.
{
  const spec = "./v.mjs?omp-context=1";
  const slot = defineSlot({
    id: "O19-owned-unmade-during-import",
    route: "19 → 10+13 (unmade)",
    capability: "owned-load",
    key: "unmade",
    madeBy: null,
    table: "live",
    state: "es-entry-no-record: a static dependency's entry, Fetching, its hook answer pending",
    hookAtFirstReach: true,
    form: "requireWithOwner",
    file: "v.mjs",
    setupCalls: noSetupCalls,
    program: () =>
      keyedProgram(
        "v.mjs",
        heldOps({ op: "owned", x: "K:v.mjs", spec, twinSpec: "./v.mjs", owner: "entry", loadKey: "step" }),
        { policy: "held", request: "step[require]", parent: "K:v.mjs" },
      )(),
  });
  add(
    slot,
    "hook",
    "settled",
    "obj-esm-default",
    heldImportOwn(
      false,
      exact("phase:request", ["load", "compiled", "resolve"], [resolveCall(spec, "P:entry.mjs", "require")], "K:v.mjs"),
    ),
  );
}
{
  const spec = "./v.mjs?omp-context=1";
  const slot = defineSlot({
    id: "O19-owned-require-then-import-made-after",
    route: "19 → 10+12, then 13",
    capability: "owned-load",
    key: "unmade",
    madeBy: null,
    table: "live",
    state:
      "cjs-record that the hook's decision filled as requireUnderKey made the key, then an import of the key in flight, its hook answer pending",
    hookAtFirstReach: true,
    form: "requireWithOwner",
    file: "v.mjs",
    program: () =>
      keyedProgram(
        "v.mjs",
        requireThenImportOps({
          op: "owned",
          x: "K:v.mjs",
          spec,
          twinSpec: "./v.mjs",
          owner: "entry",
          loadKey: "step",
        }),
        { policy: "held-after", request: "step[probe]", parent: "K:v.mjs" },
      )(),
  });
  add(
    slot,
    "hook",
    "settled",
    "obj-esm-default",
    requireThenImportOwn([
      exact("phase:setup", ["load", "compiled", "resolve"], [resolveCall(spec, "P:entry.mjs", "require")], "K:v.mjs"),
    ]),
    { reaches: requireThenImportOwnReaches },
  );
}
{
  const owned = (s: string, owner: "entry" | "host", more: Partial<Op> = {}): Op => ({
    op: "owned",
    s,
    x: "K:v.cjs",
    spec: "./v.cjs",
    owner,
    loadKey: "step",
    phase: "request",
    ...more,
  });
  const slot = defineSlot({
    id: "O19-owned-first",
    route: "19 → 10+12",
    capability: "owned-load",
    key: "made",
    madeBy: "resolve (RO:127-131 → KL:215)",
    table: "live",
    state: "none",
    hookAtFirstReach: false,
    form: "requireWithOwner",
    file: "v.cjs",
    program: cell =>
      keyedProgram(
        "v.cjs",
        cell.variant?.startsWith("again")
          ? [
              { op: "host", s: "step[host]", phase: "setup" },
              HOOK,
              owned("step[request]", "host", { tw: fresh }),
              owned("step[again]", "host"),
            ]
          : [HOOK, owned("step[request]", "entry", { tw: fresh })],
        {
          resolves: { "./v.cjs": "v.cjs" },
          ...(cell.variant === "self-require" ? { ownedRequire: "step", answerKind: "self-require" } : {}),
          // A file with no CommonJS syntax, so that Bun's own read of it is not the record the hook's answer filled.
          ...(cell.variant === "again-dropped"
            ? { dropHooksBefore: "reach[import]", files: { "v.cjs": 'globalThis.log.push("file:v.cjs");\n' } }
            : {}),
          ...(cell.variant === "again-placed" ? { placeBefore: "reach[import]" } : {}),
        },
      )(),
  });
  const resolveEntry = resolveCall("./v.cjs", "P:entry.mjs", "require");
  cross(slot, { name: "rep", extra: { settled: ["obj"] } }, (kind, mode) => ({
    ...twinRule(() => [], slot)(kind, mode),
    tables: [
      exact(
        "request",
        ["load", "compiled", "resolve"],
        mode === "settled" && JS_FAMILY.has(kind)
          ? [resolveEntry, compiled("K:v.cjs", 1, "require", "js", "decision")]
          : [resolveEntry],
      ),
    ],
  }));
  const resolveHost = resolveCall("./v.cjs", "P:host.cjs", "require");
  const again = (kind: string): Expected => ({
    result: "keyed-rule",
    family: "witness",
    tables: [
      exact("step[host]", ALL_FNS, []),
      exact(
        "step[request]",
        ["load", "compiled", "resolve"],
        kind === "code-es" ? [resolveHost, compiled("K:v.cjs", 1, "require", "js", "decision")] : [resolveHost],
      ),
      exact("step[again]", ALL_FNS, [resolveHost]),
    ],
    hooks: { as: "twin" },
  });
  for (const kind of ["code-es", "obj-esm-default", "obj-esm-inherited"])
    add(slot, "hook", "settled", kind, again(kind), { variant: "again" });
  // A null default carries no identity for a reach to relate, so the record twin's values decide this cell.
  add(slot, "hook", "settled", "obj-esm-null", again("obj-esm-null"), {
    variant: "again",
    reaches: [
      { form: "import", expected: "record-reuse", gets: [], hooks: 1 },
      { form: "require", expected: "record-reuse", gets: [], hooks: 0 },
    ],
  });
  // b1ac578a: with the hooks dropped, the import gets the load's one record and runs no file, where Bun's own read of a
  // file with no CommonJS syntax gives a module of its own; a module that user code put under the key is no load's
  // record, so the hook's answer passes it by and it stays, as in Bun.
  add(slot, "hook", "settled", "obj-esm-default", again("obj-esm-default"), { variant: "again-dropped" });
  add(slot, "hook", "settled", "obj-esm-default", again("obj-esm-default"), {
    variant: "again-placed",
    reaches: [
      { form: "import", expected: "native-twin" },
      { form: "require", expected: "native-twin" },
    ],
  });
  add(
    slot,
    "hook",
    "settled",
    "code-es",
    {
      result: "keyed-rule",
      family: "witness",
      tables: [
        exact("step[request]", ALL_FNS, [
          resolveEntry,
          compiled("K:v.cjs", 1, "require", "js", "decision"),
          { fn: "require", key: "K:v.cjs" },
          resolveCall("./v.cjs", "P:v.cjs", "require"),
        ]),
      ],
      hooks: { as: "twin" },
    },
    { variant: "self-require" },
  );
}
// The cycle checks the two rules for an owned require of a key whose module is evaluating: a module of the key in Bun's
// require map answers it before loadKey is called, with no hook call; and a loadKey that keeps its own module is
// called again, each return writing the key's map entry, the outermost last, and a throw removing only its own key's.
const cycleOps: Op[] = [
  { op: "host", s: "step[host]", phase: "setup" },
  { op: "owned", s: "step[first]", x: "K:a.cjs", spec: "./a.cjs", owner: "host", loadKey: "table", phase: "request" },
  { op: "owned", s: "step[again]", x: "K:a.cjs", spec: "./a.cjs", owner: "host", loadKey: "table", phase: "request" },
  { op: "owned", s: "step[b]", x: "K:b.cjs", spec: "./b.cjs", owner: "host", loadKey: "table", phase: "request" },
];
const cycleResolves = { "./a.cjs": "a.cjs", "./b.cjs": "b.cjs" };
const cycleSlot = (id: string, route: string, ownedRequire: Program["ownedRequire"], files: Record<string, string>) =>
  defineSlot({
    id,
    route,
    capability: "owned-load",
    key: "made",
    madeBy: "resolve (RO:127-131 → KL:215)",
    table: "live",
    state: "none",
    form: "requireWithOwner",
    file: "a.cjs",
    program: () => ({
      ops: cycleOps,
      files,
      hookFile: "a.cjs",
      reach: "K:a.cjs",
      request: "step[first]",
      keyed: true,
      resolves: cycleResolves,
      ownedRequire,
    }),
  });
const resolveFrom = (specifier: string, from: string) => resolveCall(specifier, `P:${from}`, "require");
{
  const slot = cycleSlot("O19-owned-cycle", "19 → 10+12 (cycle)", "evaluate", { "a.cjs": A_CJS, "b.cjs": B_CJS });
  add(slot, "no-hook", "settled", "no-hook", {
    result: "keyed-rule",
    family: "witness",
    tables: [
      exact("step[host]", ALL_FNS, []),
      exact("step[first]", ALL_FNS, [
        resolveFrom("./a.cjs", "host.cjs"),
        resolveFrom("./b.cjs", "a.cjs"),
        resolveFrom("./a.cjs", "b.cjs"),
      ]),
      exact("step[again]", ALL_FNS, [resolveFrom("./a.cjs", "host.cjs")]),
      exact("step[b]", ALL_FNS, [resolveFrom("./b.cjs", "host.cjs")]),
    ],
    hooks: { as: "none" },
    reaches: [
      { form: "import", expected: "record-reuse", gets: [rel("step[first].value", "value.defaultIs")], hooks: 0 },
      { form: "require", expected: "record-reuse", gets: [rel("step[first].value", "value.is")], hooks: 0 },
    ],
  });
}
for (const throws of [false, true]) {
  const slot = cycleSlot(
    throws ? "O19-owned-cycle-own-module-throw" : "O19-owned-cycle-own-module",
    "19 (own module, cycle)",
    throws ? "own-throw" : "own",
    { "a.cjs": throws ? A_THROW : A_CJS, "b.cjs": B_TWICE },
  );
  add(slot, "no-hook", "settled", "no-hook", {
    result: "keyed-rule",
    family: "witness",
    tables: [
      exact("step[host]", ALL_FNS, []),
      exact("step[first]", ALL_FNS, [
        resolveFrom("./a.cjs", "host.cjs"),
        resolveFrom("./b.cjs", "a.cjs"),
        resolveFrom("./a.cjs", "b.cjs"),
        resolveFrom("./a.cjs", "b.cjs"),
      ]),
      exact(
        "step[again]",
        ALL_FNS,
        throws
          ? [resolveFrom("./a.cjs", "host.cjs"), resolveFrom("./b.cjs", "a.cjs")]
          : [resolveFrom("./a.cjs", "host.cjs")],
      ),
      exact("step[b]", ALL_FNS, [resolveFrom("./b.cjs", "host.cjs")]),
    ],
    hooks: { as: "none" },
    reaches: throws
      ? [
          { form: "import", expected: "native-twin" },
          { form: "require", expected: "native-twin" },
        ]
      : [
          { form: "import", expected: "record-reuse", gets: [rel("step[first].value", "value.defaultIs")], hooks: 0 },
          { form: "require", expected: "record-reuse", gets: [rel("step[first].value", "value.is")], hooks: 0 },
        ],
  });
}
{
  const slot = defineSlot({
    id: "O19-owned-after-import",
    route: "19 → 10+11 (made)",
    capability: "owned-load",
    key: "made",
    madeBy: "resolve (RO:127-131 → KL:215)",
    table: "live",
    state: "es-record (an import of K with no hook made it; K made by the resolve answer before requireUnderKey)",
    hookAtFirstReach: false,
    form: "requireWithOwner",
    file: "v.mjs",
    program: keyedProgram(
      "v.mjs",
      [
        ...makeOps("resolve", "v.mjs"),
        before("import", "step[0]", "K:v.mjs", "v.mjs"),
        HOOK,
        request("owned", "K:v.mjs", { spec: "./v.mjs", owner: "entry", loadKey: "step" }),
      ],
      { resolves: { "./v.mjs": "v.mjs" } },
    ),
  });
  const resolveOnce = [exact("request", ["load", "resolve"], [resolveCall("./v.mjs", "P:entry.mjs", "require")])];
  cross(slot, "rep", (kind, mode) =>
    mode === "pending" || !accepted(kind)
      ? { result: "keyed-rule", family: "step-refusal", tables: resolveOnce, hooks: { as: "twin" } }
      : { ...setAside(slot, "require")(kind, "settled"), tables: resolveOnce },
  );
}

// The synchronous dependency fetch: a require of an ES module whose static import meets the answer.
const PARENT_DEP = "import * as dep from './dep.mjs';\nexport { dep };\n";
for (const [id, route, key, table, capability, set, rule, more] of [
  ["SY1s-native", "1s", "plain", "none", "keyed-load", "sync", noTable("all"), {}],
  [
    "SY5s-keyed",
    "5s",
    "made",
    "live",
    "keyed-load",
    "sync",
    keyedHandoff("K:dep.mjs"),
    { keyed: true, resolves: { "./dep.mjs": "dep.mjs" } },
  ],
  ["SY7s-plain", "7s", "plain", "live", "plain-load", "sync", plainHandoff("P:dep.mjs"), { plainPaths: ["dep.mjs"] }],
] as const) {
  const parent = key === "made" ? "K:parent.mjs" : "P:parent.mjs";
  const slot = defineSlot({
    id,
    route,
    capability,
    key,
    madeBy: key === "made" ? "resolve (KL:215)" : null,
    table,
    state: "none",
    form: "import",
    fetch: "sync-dependency",
    file: "dep.mjs",
    program: (): Program => ({
      ops: [HOOK, request("require", parent, { tw: fresh })],
      files: { "parent.mjs": PARENT_DEP },
      hookFile: "dep.mjs",
      reach: key === "made" ? "K:dep.mjs" : "P:dep.mjs",
      request: "step[request]",
      ...more,
    }),
  });
  cross(slot, set, twinRule(rule as (kind: string, mode: Mode, form: "import" | "require") => Calls[], slot));
  if (route === "5s")
    add(slot, "table-own", "settled", "obj-esm-default", {
      result: "native-twin",
      family: "native",
      tables: [exact("request", ["load"], [load("K:dep.mjs", null, 1)], "K:dep.mjs")],
      hooks: { as: "producer-aware" },
    });
  if (route !== "1s") add(slot, "table-own", "settled", "table-promise", { undecided: "U2" });
  // A pending answer refuses the require of the parent, natively too, while dep's ES entry, which the parent's static
  // import made, is still fetching. The answer settles during the import that follows, the entry takes it, and that
  // import is the first to evaluate what the entry made, with no hook call. No record lives when the reach begins, so
  // it is native, compared with the twin's, not record reuse (observations.md §6).
  for (const cell of cells)
    if (cell.slot === slot && cell.mode === "pending")
      cell.expected.reaches = cell.expected.reaches?.map(reach =>
        reach.form === "import" && reach.expected === "record-reuse"
          ? { form: "import", expected: "native-twin" }
          : reach,
      );
}
// The typed synchronous fetch: a required ES module whose static import of a key carries a type.
for (const [id, typeName, file] of [
  ["SY6s-typed-text", "text", "dep.mjs"],
  ["SY6s-typed-json", "json", "data.json"],
] as const) {
  const slot = defineSlot({
    id,
    route: "6s",
    capability: "mixed-form",
    key: "made",
    madeBy: "resolve (KL:215)",
    table: "live",
    state: "none",
    typed: typeName,
    form: "import",
    fetch: "sync-dependency",
    file,
    program: () => ({
      ops: [HOOK, request("require", "K:parent.mjs", { tw: fresh })],
      files: { "parent.mjs": `import dep from './${file}' with { type: '${typeName}' };\nexport { dep };\n` },
      hookFile: file,
      reach: `K:${file}`,
      request: "step[request]",
      keyed: true,
      resolves: { [`./${file}`]: file },
    }),
  });
  cross(
    slot,
    {
      name: "min",
      extra: {
        settled: ["no-hook", "null", typeName === "json" ? "code-json" : "code-cjs"],
        pending: ["code-es", "null"],
      },
    },
    (kind, mode) => ({
      ...twinRule(() => [], slot)(kind, mode),
      tables: [
        exact("request", ["resolve"], [resolveCall(`./${file}`, "P:parent.mjs", "import")]),
        ...typedCalls(`K:${file}`, kind, 1),
      ],
    }),
  );
  // require(X) installs the untyped record that the import meets, except with no hook, where Bun's own require gets
  // the typed request's entry, so the import is the first untyped request.
  for (const cell of cells)
    if (cell.slot === slot && cell.kind === "no-hook")
      cell.expected.reaches = cell.expected.reaches?.map(reach =>
        reach.form === "import" && reach.expected === "record-reuse"
          ? { form: "import", expected: "native-twin" }
          : reach,
      );
}
// U9's kind selection for a load's own text with no hook decision.
const NEUTRAL_PACKAGES: Record<string, string> = {
  "untyped/package.json": JSON.stringify({ name: "untyped" }),
  "commonjs/package.json": JSON.stringify({ name: "commonjs", type: "commonjs" }),
  "module/package.json": JSON.stringify({ name: "module", type: "module" }),
};
for (const file of [
  "untyped/neutral.cjs",
  "untyped/neutral.cts",
  "commonjs/neutral.js",
  "module/neutral.js",
  "untyped/neutral.js",
  "untyped/neutral.ts",
]) {
  for (const [reach, form] of [
    ["import", "import"],
    ["import-plugin", "import"],
    ["require", "require"],
  ] as const) {
    const slot = defineSlot({
      id: `K5-neutral-${reach}-${file.replace(/[/.]/g, "-")}`,
      route: form === "import" ? "5" : "9",
      capability: "keyed-load",
      key: "unmade",
      table: "live",
      state: "none",
      form,
      file,
      program: () => ({
        ops: [
          ...(reach === "import-plugin" ? [{ op: "plugin" }] : []),
          request(form, `K:${file}`, { tw: { hooks: 0 } }),
        ],
        files: {
          ...NEUTRAL_PACKAGES,
          [file]: {
            cap: 'throw new Error("the file on disk ran");\n',
            twin: 'globalThis.log.push("answer:1:" + typeof arguments);\n',
          },
        },
        hookFile: file,
        reach: `K:${file}`,
        request: "step[request]",
        keyed: true,
      }),
    });
    // Where Bun's own load of the path gives CommonJS: an async import with no plugin goes by the package's type, a
    // require or a plugin's import by the extension too (KL:321-334).
    const cjs = file.startsWith("commonjs/") || (reach !== "import" && /\.c[jt]s$/.test(file));
    add(
      slot,
      "table-own",
      "settled",
      "code-neutral",
      { undecided: "U9" },
      { reaches: ownRecordReaches(slot, "code-neutral", cjs ? u9Leaves(form) : undefined) },
    );
  }
}
{
  const slot = defineSlot({
    id: "SY3s-reuse",
    route: "3s",
    capability: "keyed-load",
    key: "made",
    madeBy: "resolve (KL:215)",
    table: "live",
    state: "cjs-record of dep (no hook)",
    hookAtFirstReach: false,
    form: "import",
    fetch: "sync-dependency",
    file: "dep.cjs",
    setAside: { gets: [{ label: "step[0].value", field: "value.defaultIs", path: ["dep"] } as Rel] },
    program: () => ({
      ops: [
        ...makeOps("resolve", "dep.cjs"),
        before("require", "step[0]", "K:dep.cjs", "dep.cjs"),
        HOOK,
        request("require", "K:parent.mjs"),
      ],
      files: { "parent.mjs": "import * as dep from './dep.cjs';\nexport { dep };\n" },
      hookFile: "dep.cjs",
      reach: "K:dep.cjs",
      request: "step[request]",
      keyed: true,
      resolves: { "./dep.cjs": "dep.cjs" },
    }),
  });
  cross(slot, { name: "min", extra: { settled: ["code-bad"], pending: ["code-es"] } }, setAside(slot, "import"));
  // A pending answer refuses the require of the parent, so the request has no value for a reach to name: the import
  // meets step[0]'s live record, which the parent's import bridged, and asks no hook. Code that does not parse fails
  // that bridge when the answer settles, as natively, so the import meets dep's failed entry, as the twin's does.
  for (const cell of cells)
    if (cell.slot === slot && cell.mode === "pending")
      cell.expected.reaches = cell.expected.reaches?.map(reach =>
        reach.expected !== "record-reuse"
          ? reach
          : reach.form === "import" && HANDLING_FAILS.has(cell.kind)
            ? { form: "import", expected: "native-twin" }
            : reach.gets === "refusal"
              ? reach
              : { ...reach, gets: reach.gets.filter(r => !r.label.startsWith("step[request]")), hooks: 0 },
      );
}
// An in-flight cell's held first fetch is superseded where the request installed the key's record before it
// settles, which the cell's table rule shows as no call in the settlement. The twin's is superseded too where its own
// request installs a record first: the binder's re-fetch, or a direct import's require of an answer that makes an ES
// record.
for (const cell of cells) {
  if (!/^(es-entry-no-record|no entry)/.test(cell.slot.state) || cell.mode !== "settled") continue;
  const settlement = cell.expected.tables.find(calls => calls.at === "phase:settlement");
  if (!settlement || "handoff" in settlement || settlement.calls.length) continue;
  const twinFirst = cell.slot.state.startsWith("no entry")
    ? nativeLeaves("require", cell.kind, "settled", "step[require]").record === "es"
    : BINDS.has(cell.kind);
  cell.expected.superseded = twinFirst ? "twin" : "record";
}

/** Every cell, in the design's order; exported for the checks that read the table itself. */
export const hookAnswerCellList: readonly Cell[] = cells;

function rv11PendingRequireSteps(cell: Cell, program: Program) {
  if (cell.mode !== "pending" || !program.keyed || program.twinKeyString) return [];
  const hookedFile = program.hookFile;
  const steps: { step: string; target: Ref; caller: string }[] = [
    ...program.ops
      .filter(op => op.op === "require" && op.s && op.x?.slice(2) === hookedFile)
      .map(op => ({ step: op.s!, target: op.x!, caller: "HARNESS exec require: req(T(x))" })),
  ];
  if (program.reach.slice(2) === hookedFile && cell.expected.reaches?.some(reach => reach.form === "require"))
    steps.push({ step: "reach[require]", target: program.reach, caller: "HARNESS main: req(T(cell.reach))" });
  return steps;
}

function pendingRequestCatalog() {
  return cells.flatMap(cell => {
    const program = cell.slot.program(cell);
    return rv11PendingRequireSteps(cell, program).map(({ step, target, caller }) => ({
      family: "rv11",
      id: cell.id,
      step,
      firstStep: step,
      sourceClass: target[0] === "K" ? "literal-key" : "ordinary-plain-path",
      target,
      requested: `<dir>/${target.slice(2)}${target[0] === "K" ? `?${Q}` : ""}`,
      caller,
      sourceDefinition: "slot.program → op.x / program.reach → T; cap K is passed byte-for-byte, P remains P (8c2b2a89)",
      messageSource: target[0] === "K" ? "message-twin: native require(K)" : "twin: native require(P)",
      otherFieldsSource: "existing P twin",
      messageObservation: target[0] === "K" ? "separate official-Bun require(K) observation; pendingMessageRecipe(id)" : "existing P twin",
    }));
  });
}

function pendingAsyncPlainMessage(target: Ref) {
  return `require() async module "<dir>/${target.slice(2)}" is unsupported. use "await import()" instead.`;
}

function pendingMessageSteps(cell: Cell, program: Program, twin?: ChildRecord | null) {
  const literal = rv11PendingRequireSteps(cell, program).filter(entry => entry.target[0] === "K");
  if (!literal.length) return [];
  if (!twin) return literal.map(entry => entry.step);
  return literal
    .filter(entry => {
      const step = twin.steps.find(s => s.name === entry.step);
      return step?.error?.message === pendingAsyncPlainMessage(entry.target);
    })
    .map(entry => entry.step);
}

function nativePendingMessageRecipe(id: string, file: string): Record<string, string> {
  return {
    [file]: "export {};\n",
    "cell.json": JSON.stringify({ id, file }),
    "twin.mjs": String.raw`
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const config = JSON.parse(readFileSync(import.meta.dir + "/cell.json", "utf8"));
const requested = import.meta.dir + "/" + config.file + "?omp-context=1";
const pending = Promise.withResolvers();
let hookPath = null;
Bun.plugin({ name: "native pending message", setup(build) {
  build.onLoad({ filter: /\?omp-context=1$/ }, args => {
    hookPath = args.path;
    return pending.promise;
  });
} });
let outcome = "value";
let error = null;
try { createRequire(import.meta.url)(requested); }
catch (caught) {
  outcome = "throw";
  error = { class: { constructor: caught.constructor.name, name: caught.name }, message: caught.message };
}
pending.resolve({ contents: "export {};\n", loader: "js" });
await pending.promise;
console.log(JSON.stringify({ record: { id: config.id, requested, hookPath, outcome, error } },
  (_, value) => typeof value === "string" ? value.replaceAll(import.meta.dir, "<dir>") : value));
`,
  };
}

/** A separate native require(K) observation; only its message is an oracle for literal-K pending require calls. */
export function pendingMessageRecipe(id: string): Record<string, string> {
  const cell = cells.find(entry => entry.id === id);
  const literal = cell ? rv11PendingRequireSteps(cell, cell.slot.program(cell)).filter(entry => entry.target[0] === "K") : [];
  if (!literal.length) throw new Error(`No literal-K pending-message source: ${id}`);
  return nativePendingMessageRecipe(id, literal[0].target.slice(2));
}

function rsPendingLaterMessage(record: unknown): boolean {
  const later = (record as { later?: { error?: { message?: unknown } } } | null | undefined)?.later;
  return later?.error?.message === 'require() async module "<dir>/r.js" is unsupported. use "await import()" instead.';
}

export function rsPendingMessageRecipe(id: string): Record<string, string> {
  return nativePendingMessageRecipe(id, "r.js");
}

/** The message of the separate native require(K) observation (nativePendingMessageRecipe), once checked. */
function nativeKeyMessage(messageTwin: ChildRun | undefined, id: string, requested: string): string {
  const observed = messageTwin?.record as unknown as {
    id?: string;
    requested?: string;
    hookPath?: string;
    outcome?: string;
    error?: { class?: { constructor?: string; name?: string }; message?: string };
  } | null;
  same("twin self-check", "message-twin.recorded", !!observed, true, "a separate native require(K) observation");
  same("twin self-check", "message-twin.exitCode", messageTwin?.exitCode, 0, "a clean official-Bun exit");
  same("twin self-check", "message-twin.id", observed?.id, id);
  same("twin self-check", "message-twin.requested", observed?.requested, requested);
  same("twin self-check", "message-twin.hookPath", observed?.hookPath, requested);
  same("twin self-check", "message-twin.outcome", observed?.outcome, "throw");
  same("twin self-check", "message-twin.error.class", observed?.error?.class, {
    constructor: "TypeError",
    name: "TypeError",
  });
  same(
    "twin self-check",
    "message-twin.error.message",
    typeof observed?.error?.message === "string" && observed.error.message.length > 0,
    true,
    "a recorded native message",
  );
  return observed!.error!.message!;
}

/** `error` with `message` in place of its own message, in its stack's headline too. */
function replaceMessage(error: { class?: unknown; message?: unknown; stack?: unknown }, message: string) {
  const prior = error.message;
  const name = (error.class as { name?: string } | undefined)?.name;
  error.message = message;
  if (typeof prior === "string" && name)
    error.stack = mapStack(error.stack, stack => {
      const lines = stack.split("\n");
      if (lines[0] === `${name}: ${prior}`) lines[0] = `${name}: ${message}`;
      return lines.join("\n");
    });
}


// ---------- The error observer that every family's child embeds ----------

// `describeError(error)`: the class, name and message of a thrown value, its `code` and `requireStack`, and the request
// it names (`specifier`, `referrer`), as a ResolveMessage carries them. Accessors on the error's prototype chain are
// read through a guard; a field the error lacks is null and one it holds as undefined is "[undefined]". Paths stay
// raw: each child replaces its directory when it prints.
const OBSERVER = String.raw`if (process.env.HOOK_MATRIX_STACK_TRACE_LIMIT) Error.stackTraceLimit = Number(process.env.HOOK_MATRIX_STACK_TRACE_LIMIT); console.log(JSON.stringify({ stackTraceLimit: Error.stackTraceLimit }));
function describeError(error) {
  const shown = value =>
    value === undefined ? "[undefined]" : typeof value === "bigint" || typeof value === "symbol" ? String(value) : value;
  if (error === null || (typeof error !== "object" && typeof error !== "function"))
    return { class: { constructor: null, name: null }, message: shown(error), code: null, requireStack: null, specifier: null, referrer: null, stack: null, sourceURL: null, position: null };
  const descriptor = key => {
    for (let at = error; at; at = Object.getPrototypeOf(at)) {
      const d = Object.getOwnPropertyDescriptor(at, key);
      if (d) return d;
    }
    return undefined;
  };
  const read = key => {
    const d = descriptor(key);
    if (!d) return null;
    if ("value" in d) return shown(d.value);
    try {
      return shown(error[key]);
    } catch {
      return "[throws]";
    }
  };
  const ctor = descriptor("constructor");
  return {
    class: {
      constructor: ctor && "value" in ctor && typeof ctor.value === "function" ? (Object.getOwnPropertyDescriptor(ctor.value, "name")?.value ?? null) : null,
      name: read("name"),
    },
    message: read("message"),
    code: read("code"),
    requireStack: read("requireStack"),
    specifier: read("specifier"),
    referrer: read("referrer"),
    stack: read("stack"),
    sourceURL: read("sourceURL"),
    position: read("position"),
  };
}
`;

/** Reads membership without materializing an evaluated ES module's CommonJS wrapper. */
export function observeCachePresence(cache: object, key: string, path: string) {
  return { key: { present: key in cache }, path: { present: path in cache } };
}
/** A new plain entry is external only when this step began an untagged load outside the tagging flight. */
export function observePlainProvenance(
  pathPresent: boolean,
  prevPresent: boolean,
  prevProvenance: string,
  plainOwned: boolean,
  attempt?: { before: boolean; inFlight: boolean },
) {
  if (!pathPresent) return "none";
  if (plainOwned) return "plain-load";
  if (!prevPresent) return attempt && !attempt.before && !attempt.inFlight ? "external" : "none";
  return prevProvenance;
}
/** A cache value read here would change the require map before the requested operation. */
export function observePlainAttemptBefore(cache: object, plainPath: string, inFlight: boolean) {
  return { before: plainPath in cache, inFlight };
}

/** An RS probe records membership until its selected stop or identity child reads the entry. */
export function observeRsMembership(cache: object, key: string) {
  return key in cache;
}

// ---------- The child harness (observations.md §1-§4), shared by the cap and the twin ----------

// Each child reads its cell from cell.json, runs the ops as its role (`T` maps a `K:` ref to the key in the cap and to
// the plain path in the twin), then the next reaches, and prints one record. Every call and log entry carries the
// phase and step it happened in, so a step's record holds what happened while it was current, also for the in-flight
// steps that settle later. With "uninstrumented" it installs no unhandledRejection listener and prints a line per step.
const HARNESS = String.raw`
import Module, { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const dir = import.meta.dir;
const cell = JSON.parse(readFileSync(join(dir, "cell.json"), "utf8"));
const Q = "omp-context=1";
const entryPath = join(dir, "entry.mjs");
const req = createRequire(entryPath);
const cache = req.cache;
const plainOf = key => key.split("?")[0];
const sleep = ms => Bun.sleep(ms);
const STEP_LIMIT = 15000;

const state = { phase: "setup", step: null, hooked: false, sync: false };
// One order across hook calls, table calls and log entries.
let events = 0;
const logMeta = [];
class Log extends Array {
  push(...items) {
    for (let n = 0; n < items.length; n++) logMeta.push({ phase: state.phase, step: state.step, ord: ++events });
    return super.push(...items);
  }
}
globalThis.log = new Log();
const log = globalThis.log;

const labels = new Map();
const isObject = value => value !== null && (typeof value === "object" || typeof value === "function");
function label(value, name) {
  if (!isObject(value)) return;
  let set = labels.get(value);
  if (!set) labels.set(value, (set = new Set()));
  set.add(name);
}
const isOf = value => (isObject(value) ? [...(labels.get(value) ?? [])].sort() : []);

// Accessors under test count every read, Bun's and the observer's apart; the observer never runs their error.
const reads = {};
let observing = false;
function count(prop) {
  const at = (reads[state.step ?? "-"] ??= { bun: {}, observer: {} });
  const side = observing ? at.observer : at.bun;
  side[prop] = (side[prop] ?? 0) + 1;
  if (cell.orderLog && !observing) globalThis.log.push("read:" + prop);
  return observing;
}

class HookError extends Error {}
HookError.prototype.name = "HookError";
class GetterError extends Error {}
GetterError.prototype.name = "GetterError";
class LoaderError extends Error {}
LoaderError.prototype.name = "LoaderError";
class CoercionError extends Error {}
CoercionError.prototype.name = "CoercionError";
function thrown(Class, message, i) {
  const error = new Class(message);
  label(error, "thrown[" + i + "]");
  return error;
}

function texts(i) {
  const push = 'globalThis.log.push("answer:' + i + '");\n';
  return {
    es: push + 'export default { from: "answer ' + i + '" };\n',
    cjs: push + 'module.exports = { from: "answer ' + i + '" };\n',
    bad: push + 'export default { from: ;\n',
    ts: push + 'const from: string = "answer ' + i + '";\nexport default { from };\n',
    json: '{ "from": "answer ' + i + '" }\n',
    neutral: 'globalThis.log.push("answer:' + i + ':" + typeof arguments);\n',
    "later-first": push + 'export const later = () => "first fetch";\n',
    "later-fs": push + 'export const later = () => import("fs");\n',
    "self-require": push + 'export const inner = import.meta.require("./v.cjs");\n',
    macro: push + 'import { compiled } from ' + JSON.stringify(join(dir, "macro.ts")) + ' with { type: "macro" };\nexport default { from: compiled(' + i + ') };\n',
  };
}
function accessor(object, prop, get) {
  Object.defineProperty(object, prop, { enumerable: true, configurable: true, get });
}
function makeAnswer(kind, i, prefix) {
  const t = texts(i);
  const name = prefix + "[" + i + "]";
  let answer;
  switch (kind) {
    case "code-es":
      answer = { contents: t.es, loader: "js" };
      break;
    case "code-cjs":
      answer = { contents: t.cjs, loader: "js" };
      break;
    case "code-bad":
      answer = { contents: t.bad, loader: "js" };
      break;
    case "code-macro":
      answer = { contents: t.macro, loader: "js" };
      break;
    case "code-ts":
      answer = { contents: t.ts, loader: "ts" };
      break;
    case "code-json":
      answer = { contents: t.json, loader: "json" };
      break;
    case "code-view":
      answer = { contents: new TextEncoder().encode(t.es), loader: "js" };
      label(answer.contents, name + ".contents");
      break;
    case "code-noloader":
      answer = { contents: t.es };
      break;
    case "code-neutral":
      answer = { contents: t.neutral, loader: "js" };
      break;
    case "later-first":
    case "later-fs":
    case "self-require":
      answer = { contents: t[kind], loader: "js" };
      break;
    case "obj":
      answer = { exports: { from: "answer " + i }, loader: "object" };
      break;
    case "obj-esm-default":
      answer = { exports: { __esModule: true, default: { from: "answer " + i } }, loader: "object" };
      label(answer.exports.default, name + ".default");
      break;
    case "obj-esm-null":
      answer = { exports: { __esModule: true, default: null }, loader: "object" };
      break;
    case "obj-esm-inherited":
      answer = { exports: Object.assign(Object.create({ __esModule: true }), { default: { from: "answer " + i } }), loader: "object" };
      label(answer.exports.default, name + ".default");
      break;
    case "obj-esm-undefined":
      answer = { exports: { __esModule: true, default: undefined, from: "answer " + i }, loader: "object" };
      break;
    case "obj-esm-getter-throws": {
      const exports = { from: "answer " + i };
      accessor(exports, "__esModule", () => {
        if (count("__esModule")) return undefined;
        throw thrown(GetterError, "__esModule getter " + i, i);
      });
      answer = { exports, loader: "object" };
      break;
    }
    case "obj-default-getter-throws": {
      const exports = { __esModule: true };
      accessor(exports, "default", () => {
        if (count("default")) return undefined;
        throw thrown(GetterError, "default getter " + i, i);
      });
      answer = { exports, loader: "object" };
      break;
    }
    case "obj-no-exports":
      answer = { loader: "object" };
      break;
    case "bad-loader":
      answer = { contents: t.es, loader: "not-a-loader" };
      break;
    case "no-contents":
      answer = { loader: "js" };
      break;
    case "loader-getter-throws":
      answer = { contents: t.es };
      accessor(answer, "loader", () => {
        if (count("loader")) return "js";
        throw thrown(LoaderError, "loader getter " + i, i);
      });
      break;
    case "loader-coercion-throws":
      answer = {
        contents: t.es,
        loader: {
          toString() {
            if (count("loader.toString")) return "js";
            throw thrown(CoercionError, "loader conversion " + i, i);
          },
        },
      };
      break;
    case "read-once": {
      let loaderReads = 0;
      let contentsReads = 0;
      answer = {};
      accessor(answer, "loader", () => {
        if (count("loader")) return "js";
        if (++loaderReads > 1) throw thrown(GetterError, "loader read twice " + i, i);
        return "js";
      });
      accessor(answer, "contents", () => {
        if (count("contents")) return t.es;
        if (++contentsReads > 1) throw thrown(GetterError, "contents read twice " + i, i);
        return t.es;
      });
      break;
    }
    case "null":
      return null;
    case "undefined":
      return undefined;
    case "table-number":
      return 42;
    case "table-promise": {
      const value = { contents: t.es, loader: "js" };
      label(value, name + ".value");
      answer = Promise.resolve(value);
      answerPromises.push(answer);
      break;
    }
    default:
      throw new Error("no answer kind " + kind);
  }
  label(answer, name);
  // A compiled report carries the answer whose text it names (by its source's sha256).
  const text =
    kind === "read-once"
      ? t.es
      : typeof answer.contents === "string"
        ? answer.contents
        : answer.contents instanceof Uint8Array
          ? new TextDecoder().decode(answer.contents)
          : null;
  if (text !== null) carried.set(sha(text), name);
  if (isObject(answer.exports)) label(answer.exports, name + ".exports");
  return answer;
}

let L = null;
let role = "twin";
let instrumented = true;
let hook = null;
let hookCount = 0;
let keyOfStepped = false;
let requestCalls = 0;
let answerCount = 0;
let userCount = 0;
let held = null;
const entered = Promise.withResolvers();
const hookCalls = [];
const tableCalls = [];
const loadKeyCalls = [];
// The texts that an owned loadKey numbered with compileCommonJS, which Bun reports to no table.
const ownTexts = [];
const answerPromises = [];
const unhandled = [];
const setup = {};
const carried = new Map();
// The pending answers that a require asked for, oldest first, each until an unhandled rejection is matched to it.
const pendingRequires = [];

function produce(call, kind, mode, prefix) {
  const i = prefix === "user" ? ++userCount : ++answerCount;
  call.i = i;
  if (kind === "throw") throw thrown(HookError, "hook throw " + i, i);
  if (kind === "table-promise-refusal") throw new TypeError("table.load must return contents or null, not a promise");
  if (kind === "rejection") {
    call.pending = true;
    const promise = (async () => {
      await null;
      call.pending = false;
      throw thrown(HookError, "hook rejection " + i, i);
    })();
    answerPromises.push(promise);
    if (call.sync) pendingRequires.push(call);
    return promise;
  }
  const answer = makeAnswer(kind, i, prefix);
  const strip = cell.requireWithoutEsModule;
  if (role === "twin" && strip && call.sync && kind === "obj-esm-default" && (strip === "sync" || call.step === strip))
    delete answer.exports.__esModule;
  if (mode !== "pending") return answer;
  if (call.sync) pendingRequires.push(call);
  call.pending = true;
  const promise = (async () => {
    await null;
    call.pending = false;
    return answer;
  })();
  answerPromises.push(promise);
  return promise;
}
function onLoad(args) {
  const n = ++hookCount;
  const call = { path: args.path, role: hook.role, phase: state.phase, step: state.step, n, i: null, sync: state.sync, ord: ++events };
  hookCalls.push(call);
  if (cell.orderLog) globalThis.log.push("hook:" + n);
  if (state.phase === "request") requestCalls++;
  const policy = cell.policy ?? "each";
  const holds = policy === "held-after" ? !held && state.step === "step[parent]" : policy !== "each" && n === 1;
  if (holds) {
    const i = policy === "held-after" ? null : ++answerCount;
    call.i = i;
    const { promise, resolve, reject } = Promise.withResolvers();
    call.pending = true;
    const kind = policy === "held" || policy === "held-after" ? (cell.first ?? "code-es") : hook.kind;
    held = { resolve, reject, i, kind, promise, call, released: Promise.withResolvers() };
    entered.resolve(true);
    return promise;
  }
  // In a held fixture the request's later asks are the binder's re-fetch, whose answer R is ES code.
  if (policy === "held" && state.phase === "request" && requestCalls > 1) return produce(call, cell.refetch ?? "code-es", "settled", "answer");
  return produce(call, hook.kind, hook.mode, hook.prefix);
}
function installHook() {
  state.hooked = true;
  if (!hook) return;
  const escaped = cell.hookFile.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
  const filter = new RegExp("/" + escaped + "(\\?.*)?$");
  Bun.plugin({
    name: "matrix hook",
    setup(build) {
      build.onLoad({ filter }, onLoad);
    },
  });
}

function summary(value) {
  if (value === undefined) return "[undefined]";
  if (!isObject(value)) return value;
  const is = isOf(value);
  return is.length ? is : { type: typeof value };
}
function note(table, call) {
  const entry = { table, ...call, phase: state.phase, step: state.step, seq: tableCalls.length, ord: ++events };
  tableCalls.push(entry);
  return entry;
}
function tableAnswer(key, user) {
  if (plainOf(key) !== join(dir, cell.hookFile)) return user;
  if (cell.tableLoad === "null") return null;
  if (cell.tableLoad === "own")
    return makeAnswer(cell.tableKind, cell.tableKind === "code-json" ? 1 : ++answerCount, "answer");
  return user;
}
const sha = source => new Bun.CryptoHasher("sha256").update(source).digest("hex");
function keyedTable(name) {
  return {
    queries: [Q],
    boundModule: { default: { bound: true } },
    resolve(specifier, referrer, type, user, mode, site) {
      note(name, { fn: "resolve", specifier, referrer, type, user, mode, site: site ?? null });
      const file = cell.resolves?.[specifier];
      return file ? { key: join(dir, file) + "?" + Q } : null;
    },
    load(key, user, text) {
      const call = note(name, { fn: "load", key, user: summary(user), text });
      const answer = tableAnswer(key, user);
      call.answer = summary(answer);
      return answer;
    },
    require(key) {
      note(name, { fn: "require", key });
      if (!cell.ownedRequire) return createRequire(plainOf(key));
      const loadKey = loadKeyOf(cell.ownedRequire);
      return (spec, ...rest) => L.requireWithOwner(key, createRequire(plainOf(key)), spec, loadKey, ...rest);
    },
    compiled(key, text, source, by, loader) {
      const digest = sha(source);
      note(name, { fn: "compiled", key, text, source: digest, carries: carried.get(digest) ?? null, by: by ?? null, loader: loader ?? null });
    },
    builtin() {
      return false;
    },
    keyOf(path) {
      note(name, { fn: "keyOf", path });
      if (!cell.keyOfStep || keyOfStepped || path !== plainOf(T(cell.keyOfStep))) return null;
      keyOfStepped = true;
      const during = state.step;
      syncStep("step[require]", () => L.requireUnderKey(T(cell.keyOfStep), L.requireStep(path)));
      state.step = during;
      return T(cell.keyOfStep);
    },
  };
}
function plainTable(name, files) {
  const table = {
    paths: new Set(files.map(file => join(dir, file))),
    load(path, user) {
      const call = note(name, { fn: "load", key: path, user: summary(user), text: null });
      const answer = tableAnswer(path, user);
      call.answer = summary(answer);
      return answer;
    },
    resolve(specifier, referrer, type, user, mode) {
      note(name, { fn: "resolve", specifier, referrer, type, user, mode, site: null });
      return null;
    },
  };
  if (cell.plainRecord)
    table.record = (path, mode, type) => {
      note(name, { fn: "record", path, mode, type });
      return { key: path + "?" + Q };
    };
  return table;
}

// The loadKey functions an owned require hands a key to, one of each per child so that a cache is shared.
const loadKeys = {};
function loadKeyOf(kind) {
  if (loadKeys[kind]) return loadKeys[kind];
  let loadKey;
  if (kind === "step")
    loadKey = (key, load) => {
      loadKeyCalls.push(key);
      return load.requireUnderKey(key, (type, referrer) => L.requireStep(plainOf(key), type, referrer));
    };
  else if (kind === "step-other")
    loadKey = (key, load) => {
      loadKeyCalls.push(key);
      const served = T("K:" + cell.hookFile);
      return load.requireUnderKey(served, (type, referrer) => L.requireStep(plainOf(served), type, referrer));
    };
  else if (kind === "evaluate")
    // Oh My Pi's loadKey for a graph CommonJS file (legacy-pi-compat.ts): requireUnderKey refuses a CommonJS body that
    // Bun would compile, so the supplier compiles and runs an untyped JavaScript body itself.
    loadKey = (key, load) => {
      loadKeyCalls.push(key);
      return load.requireUnderKey(key, (type, referrer) => {
        const step = L.requireStep(plainOf(key), type, referrer);
        if (type !== undefined || "decision" in step || "handler" in step) return step;
        return {
          loader: step.loader,
          evaluate: module => {
            const file = plainOf(key);
            const source = readFileSync(file, "utf8");
            const compiled = L.compileCommonJS({ key, source, loader: step.loader, reach: "require", wrapper: L.moduleWrapper() });
            ownTexts.push({ key, text: compiled.text, seq: tableCalls.length });
            const require = spec => L.requireWithOwner(key, createRequire(file), spec, loadKey);
            const args = [module.exports, module.exports, require, module, file, dirname(file)];
            if (compiled.argumentCount === 6)
              args.push({ url: pathToFileURL(file).href, path: file, dir: dirname(file), file: basename(file), filename: file, dirname: dirname(file) });
            return compiled.fn.bind(...args);
          },
        };
      });
    };
  else {
    // As owned-load.test.ts's commonJSGraph: compiles each body itself and keeps its own module.
    const records = new Map();
    loadKey = key => {
      loadKeyCalls.push(key);
      if (records.has(key)) return records.get(key).exports;
      const file = plainOf(key);
      const record = { exports: {}, filename: file, id: file, loaded: false, children: [] };
      records.set(key, record);
      const require = spec => L.requireWithOwner(key, createRequire(file), spec, loadKey);
      const compiled = L.compileCommonJS({ key, source: readFileSync(file, "utf8"), loader: "js", reach: "require", wrapper: null });
      const args = [record.exports, require, record, file, dirname(file)];
      if (compiled.argumentCount === 6)
        args.push({ url: pathToFileURL(file).href, path: file, dir: dirname(file), file: basename(file), filename: file, dirname: dirname(file) });
      try {
        compiled.fn.apply(record, args);
      } catch (error) {
        // As Bun's own require drops a module whose body threw.
        if (kind === "own-throw") records.delete(key);
        throw error;
      }
      record.loaded = true;
      return record.exports;
    };
  }
  return (loadKeys[kind] = loadKey);
}

function T(ref) {
  const path = join(dir, ref.slice(2));
  if (ref[0] === "P") return path;
  return role === "cap" || cell.twinKeyString ? path + "?" + Q : path;
}

// ---------- observing a result (observations.md §1-§2) ----------
const prim = value =>
  value === undefined ? "[undefined]" : typeof value === "bigint" || typeof value === "symbol" ? String(value) : value;
function own(value, key) {
  try {
    return Object.getOwnPropertyDescriptor(value, key);
  } catch {
    return { tdz: true };
  }
}
function payload(value, depth) {
  if (typeof value === "function") return "[function]";
  const out = {};
  let keys;
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    return "[throws]";
  }
  for (const key of keys) {
    const name = String(key);
    const d = own(value, key);
    if (!d) continue;
    if (d.tdz) out[name] = "[tdz]";
    else if (!("value" in d)) out[name] = "[accessor]";
    else if (!isObject(d.value)) out[name] = prim(d.value);
    else if (typeof d.value === "function") out[name] = { is: isOf(d.value), fn: true };
    else out[name] = depth > 1 ? { is: isOf(d.value), payload: payload(d.value, depth - 1) } : { is: isOf(d.value) };
  }
  return out;
}
function describe(value) {
  observing = true;
  try {
    if (!isObject(value))
      return { kind: value === null ? "null" : typeof value, is: [], defaultIs: [], ownKeys: [], payload: prim(value) };
    const kind =
      typeof value === "function" ? "function" : Object.prototype.toString.call(value) === "[object Module]" ? "namespace" : "exports";
    let ownKeys;
    try {
      ownKeys = Reflect.ownKeys(value).map(String);
    } catch {
      ownKeys = "[throws]";
    }
    const d = own(value, "default");
    return { kind, is: isOf(value), defaultIs: d && "value" in d ? isOf(d.value) : [], ownKeys, payload: payload(value, 2) };
  } finally {
    observing = false;
  }
}
${OBSERVER}
function errorRecord(error) {
  observing = true;
  try {
    return { ...describeError(error), is: isOf(error) };
  } finally {
    observing = false;
  }
}

// ---------- steps ----------
const order = [];
const records = new Map();
const raw = new Map();
const inflight = new Map();
const inflightFlags = new Map();
const plainAttempts = new Map();
let plainPresent = false;
let plainActive = !!cell.plainPaths;
let plainProvenance = "none";
let stopped = false;
let stopSnapshot = null;
let host = null;
function begin(name) {
  state.step = name;
  if (records.has(name)) return;
  order.push(name);
  records.set(name, { name, phase: state.phase, hooked: state.hooked && state.phase !== "reach" });
}
function childrenOf() {
  try {
    return host.record.children.map(child => ({ id: child.id, exportsIs: isOf(child.exports) }));
  } catch (error) {
    return "[throws] " + String(error);
  }
}
${observeCachePresence.toString()}
${observePlainProvenance.toString()}
${observePlainAttemptBefore.toString()}
function captureCacheSnapshot(settling, provenance) {
  const prevStep = state.step;
  state.step = "terminal";
  try {
    const keyId = T(cell.cacheKey);
    const plainId = join(dir, cell.cacheKey.slice(2));
    const key = cacheEntry(keyId);
    const path = keyId === plainId ? key : cacheEntry(plainId);
    const plainOwned = role !== "cap" || cell.cacheKey[0] === "P";
    const terminalProvenance = !path.present ? "none" : plainOwned ? "plain-load" : provenance;
    return { key, path, inFlight: loadInFlight(settling), plainProvenance: terminalProvenance };
  } finally {
    state.step = prevStep;
  }
}
function cacheEntry(cacheId) {
  if (!(cacheId in cache)) return { present: false, filename: null, loaded: null, exports: null };
  const entry = cache[cacheId];
  if (!isObject(entry)) return { present: true, filename: null, loaded: null, exports: describe(entry) };
  return {
    present: true,
    filename: typeof entry.filename === "string" ? entry.filename : null,
    loaded: typeof entry.loaded === "boolean" ? entry.loaded : null,
    exports: describe(entry.exports),
  };
}
function loadInFlight(settling) {
  if (held && held.call.pending) return true;
  for (const [name, flag] of inflightFlags)
    if (name !== settling && name !== "step[probe]" && !flag.settled) return true;
  return false;
}
function settleStep(name, outcome, value, error) {
  const record = records.get(name);
  record.outcome = outcome;
  // An answer still pending as its step ends is handed to the table when it settles, whatever step runs then.
  for (const call of hookCalls) if (call.step === name && call.pending) call.pendingAtEnd = true;
  if (outcome === "value") {
    record.value = describe(value);
    raw.set(name, value);
    label(value, name + ".value");
    const d = isObject(value) ? own(value, "default") : undefined;
    if (d && "value" in d) label(d.value, name + ".default");
    // A synchronous-dependency parent re-exports the module its static import bound as dep.
    const dep = isObject(value) ? own(value, "dep") : undefined;
    if (dep && "value" in dep) label(dep.value, name + ".dep");
  } else if (outcome !== "timeout") {
    record.error = errorRecord(error);
    label(error, name + ".error");
  }
  if (cell.cacheKey) {
    const presence = observeCachePresence(cache, T(cell.cacheKey), join(dir, cell.cacheKey.slice(2)));
    plainProvenance = observePlainProvenance(
      presence.path.present,
      plainPresent,
      plainProvenance,
      role !== "cap" || cell.cacheKey[0] === "P",
      plainAttempts.get(name),
    );
    plainPresent = presence.path.present;
    record.inCache = { ...presence, inFlight: loadInFlight(name), plainProvenance };
    if (cell.stopAt === name) {
      if (host) record.children = childrenOf();
      stopSnapshot = captureCacheSnapshot(name, plainProvenance);
      stopped = true;
      emitRecord(stopSnapshot);
      process.exit(0);
    }
  }
  if (host) record.children = childrenOf();
  if (!instrumented) console.log(JSON.stringify({ stepLine: name }));
}
// A limit that a settled race clears, so that no timer keeps the child alive after its record.
function within(promise, ms, fallback) {
  const limit = Promise.withResolvers();
  const timer = setTimeout(() => limit.resolve(fallback), ms);
  return Promise.race([promise, limit.promise]).finally(() => clearTimeout(timer));
}
const outcomeOf = promise =>
  within(
    promise.then(
      value => ({ value }),
      error => ({ error }),
    ),
    STEP_LIMIT,
    { timeout: true },
  );
function settleFrom(name, result) {
  if (result.timeout) settleStep(name, "timeout");
  else if ("error" in result) settleStep(name, "rejection", undefined, result.error);
  else settleStep(name, "value", result.value);
}
async function awaitStep(name, fn) {
  begin(name);
  let promise;
  try {
    promise = fn();
  } catch (error) {
    settleStep(name, "throw", undefined, error);
    return;
  }
  settleFrom(name, await outcomeOf(Promise.resolve(promise)));
}
function syncStep(name, fn) {
  begin(name);
  let value;
  state.sync = true;
  try {
    value = fn();
  } catch (error) {
    settleStep(name, "throw", undefined, error);
    return;
  } finally {
    state.sync = false;
  }
  settleStep(name, "value", value);
}
function startImport(name, ref) {
  let promise;
  try {
    promise = import(T(ref));
  } catch (error) {
    promise = Promise.reject(error);
  }
  const flag = { settled: false };
  const watched = promise.then(
    value => ((flag.settled = true), value),
    error => {
      flag.settled = true;
      throw error;
    },
  );
  watched.catch(() => {});
  inflight.set(name, watched);
  inflightFlags.set(name, flag);
  return flag;
}
function make(by, key) {
  state.step = null;
  if (by === "resolve") {
    // The resolve's answer makes the key (KL:215). A loadKey that returns writes the key's map entry with its result,
    // so this one throws: the key is made with no map entry, the state the slot needs.
    const made = new Error("made by resolve");
    const asked = [];
    try {
      L.requireWithOwner(entryPath + "?" + Q, req, "./" + basename(plainOf(key)), loadKey => {
        asked.push(loadKey);
        throw made;
      });
    } catch (error) {
      if (error !== made) throw error;
    }
    setup.made = { asked, mapEntry: key in cache };
  } else if (by === "compileCommonJS")
    L.compileCommonJS({ key, source: "module.exports = {};\n", loader: "js", reach: "require", wrapper: null });
  else if (by === "runText") L.runText(key, 1);
  else if (by === "makeModuleRecord") L.makeModuleRecord(key, null);
}
// Bun reports one unhandled rejection for each pending answer that a require was refused, in the order the answers
// settle, and a rejection of the hook's own thrown object names its answer; so each rejection is labelled with the
// step whose request asked for that answer, not the step running when Bun reports it.
function causeOf(reason) {
  const own = isOf(reason)
    .map(name => /^thrown\[(\d+)\]$/.exec(name))
    .find(Boolean);
  const at = own ? pendingRequires.findIndex(call => call.i === Number(own[1])) : 0;
  if (at >= 0 && at < pendingRequires.length) return pendingRequires.splice(at, 1)[0].step;
  return own ? (hookCalls.find(call => call.i === Number(own[1]))?.step ?? state.step) : state.step;
}
function writeParent() {
  const target = cell.parent.startsWith("./") ? cell.parent : T(cell.parent);
  writeFileSync(join(dir, "parent.mjs"), "import * as v from " + JSON.stringify(target) + ";\nexport {};\n");
}
let dropKeyed = null;
let dropPlain = null;

async function exec(op) {
  if (op.phase) state.phase = op.phase;
  const x = role === "cap" ? op.x : op.twinX ?? op.x;
  if (role === "cap" && cell.cacheKey && op.s && x === "P:" + cell.cacheKey.slice(2) && !(cell.plainRecord && plainActive))
    plainAttempts.set(op.s, observePlainAttemptBefore(cache, join(dir, cell.cacheKey.slice(2)), loadInFlight(null)));
  if (role === "twin" && cell.recordReferenceBefore && op.s === cell.recordReferenceBefore)
    Bun.plugin.clearAll();
  switch (op.op) {
    case "hook":
      if (role === "twin" && cell.recordReferenceWithoutHook) return;
      return installHook();
    case "plugin":
      Bun.plugin({ name: "unrelated", setup(build) { build.onLoad({ filter: /\.never-matched$/ }, () => undefined); } });
      return;
    case "import":
      if (!op.microtasks) return awaitStep(op.s, () => (op.type ? import(T(x), { with: { type: op.type } }) : import(T(x))));
      // Microtasks queued just before and just after import() place Bun's getter reads in the log against the
      // importing module's own jobs.
      return awaitStep(op.s, () => {
        queueMicrotask(() => globalThis.log.push("microtask:before"));
        const imported = import(T(x));
        queueMicrotask(() => globalThis.log.push("microtask:after"));
        return imported;
      });
    case "require":
      return syncStep(op.s, () => (op.type ? req(T(x), { type: op.type }) : req(T(x))));
    case "drop":
      if (role === "cap") dropKeyed();
      return;
    case "replace":
      if (role === "cap") {
        dropKeyed();
        dropKeyed = L.registerLoad(keyedTable("keyed-2"));
      }
      return;
    case "plainDrop":
      if (role === "cap") {
        dropPlain();
        plainActive = false;
      }
      return;
    case "plainReplace":
      if (role === "cap") {
        dropPlain = L.setPlainTable(plainTable("plain-2", op.holds ? cell.plainPaths : ["other.mjs"]));
        plainActive = !!op.holds;
      }
      return;
    case "delete": {
      const remove = () => delete cache[T(x)];
      if (op.s) return syncStep(op.s, remove);
      remove();
      return;
    }
    case "step":
      return syncStep(op.s, () => (role === "cap" ? L.requireUnderKey(T(x), L.requireStep(plainOf(T(x)))) : req(T(x))));
    case "underKeyLoader":
      return awaitStep(op.s, () => (role === "cap" ? L.requireUnderKey(T(x), L.requireStep(plainOf(T(x)))) : req(T(x))));
    case "owned":
      return syncStep(op.s, () => {
        const handle = op.owner === "host" ? host.handle : req;
        if (role !== "cap") return handle(op.twinSpec ?? op.spec);
        const ownerKey = (op.owner === "host" ? join(dir, "host.cjs") : entryPath) + "?" + Q;
        return L.requireWithOwner(ownerKey, handle, op.spec, loadKeyOf(op.loadKey === "table" ? cell.ownedRequire : op.loadKey));
      });
    case "host":
      return syncStep(op.s, () => (host = req("./host.cjs")));
    case "keyOfStep":
      if (role !== "cap") return syncStep(op.s, () => req(T(x)));
      L.requireWithOwner(entryPath + "?" + Q, req, "./" + plainOf(T(x)).slice(dir.length + 1), () => undefined, { paths: [dir] });
      return;
    case "make":
      if (role === "cap") make(op.by, T(x));
      return;
    case "start":
      begin(op.s);
      startImport(op.s, x);
      await within(entered.promise, 5000, false);
      return;
    case "held":
    case "direct": {
      begin(op.s);
      if (op.op === "held") writeParent();
      const flag = startImport(op.s, x);
      const came = await within(entered.promise, 5000, false);
      setup.hookEntered = came === true;
      setup.parentSettled = flag.settled;
      if (op.op === "direct") return;
      const hooksBefore = hookCalls.length;
      const tablesBefore = tableCalls.length;
      begin("step[probe]");
      startImport("step[probe]", op.probe);
      await sleep(0);
      setup.probeHookCalls = hookCalls.length - hooksBefore;
      setup.probeTableCalls = tableCalls.length - tablesBefore;
      return;
    }
    case "release":
      if (op.phase === "settlement") state.step = "settle";
      if (held) {
        held.call.pending = false;
        if (held.i === null) held.call.i = held.i = ++answerCount;
        if (held.kind === "rejection") held.reject(thrown(HookError, "hook rejection " + held.i, held.i));
        else held.resolve(makeAnswer(held.kind, held.i, "answer"));
      }
      // The settle step waits on this, not on the hook's own promise, so no handler of the harness keeps Bun's handling
      // of that promise from leaving an unhandled rejection.
      held?.released.resolve();
      return;
    case "settle":
      state.step = "settle";
      if (held) await held.released.promise;
      for (const name of ["step[parent]", "step[import]", "step[probe]"]) {
        if (stopped) break;
        if (inflight.has(name)) settleFrom(name, await outcomeOf(inflight.get(name)));
      }
      if (!stopped) await sleep(0);
      state.step = "settle";
      return;
    case "finish":
      state.step = op.s;
      settleFrom(op.s, await outcomeOf(inflight.get(op.s)));
      return;
    case "later":
      return awaitStep(op.s, () => {
        let at = raw.get(op.from);
        for (const key of op.path) at = at[key];
        return at();
      });
  }
  throw new Error("no op " + op.op);
}

function finish(record) {
  const name = record.name;
  return {
    ...record,
    evaluations: log.filter((_, n) => logMeta[n].step === name),
    hookCalls: hookCalls.filter(call => call.step === name),
    tableCalls: tableCalls.filter(call => call.step === name),
    reads: reads[name] ?? { bun: {}, observer: {} },
  };
}
function phaseOf(phase) {
  return {
    evaluations: log.filter((_, n) => logMeta[n].phase === phase),
    hookCalls: hookCalls.filter(call => call.phase === phase),
    tableCalls: tableCalls.filter(call => call.phase === phase),
  };
}
function emitRecord(terminalCache) {
  const record = {
    role,
    done: true,
    ...(cell.stopAt ? { stopAt: cell.stopAt } : {}),
    steps: order.map(name => finish(records.get(name))),
    terminalCache,
    terminalCacheSource: cell.stopAt ? "stop-child" : "after-last-step",
    phases: { setup: phaseOf("setup"), request: phaseOf("request"), settlement: phaseOf("settlement") },
    settleReads: reads.settle ?? { bun: {}, observer: {} },
    setup,
    unhandled,
    log: [...log],
    logAt: logMeta,
    hookCalls,
    tableCalls,
    loadKeyCalls,
    ownTexts,
  };
  const url = pathToFileURL(dir).href;
  console.log(
    JSON.stringify({ record, debug: Bun.version.includes("debug") }, (_, value) =>
      typeof value === "string" ? value.replaceAll(url, "file://<dir>").replaceAll(dir, "<dir>") : value),
  );
}

export async function main(asRole, loader, uninstrumented) {
  role = asRole;
  L = loader;
  instrumented = !uninstrumented;
  hook = role === "cap" ? cell.capHook : cell.twinHook;
  if (instrumented)
    process.on("unhandledRejection", reason => unhandled.push({ ...errorRecord(reason), step: causeOf(reason), at: state.step, phase: state.phase }));
  if (role === "cap") {
    if (cell.keyed) dropKeyed = L.registerLoad(keyedTable("keyed"));
    if (cell.plainPaths) dropPlain = L.setPlainTable(plainTable("plain", cell.plainPaths));
  }
  for (const op of cell.ops) {
    if (stopped) break;
    await exec(op);
  }
  for (const form of cell.reaches) {
    if (stopped) break;
    state.phase = "reach";
    const name = "reach[" + form + "]";
    if (role === "twin" && name === cell.recordReferenceBefore) Bun.plugin.clearAll();
    if (name === cell.dropHooksBefore) Bun.plugin.clearAll();
    if (name === cell.placeBefore) {
      const placed = new Module(T(cell.reach));
      placed.exports = { from: "placed" };
      placed.loaded = true;
      cache[T(cell.reach)] = placed;
    }
    if (form === "import") await awaitStep(name, () => import(T(cell.reach)));
    else syncStep(name, () => req(cell.twinKeyRequire ? join(dir, cell.reach.slice(2)) + "?" + Q : T(cell.reach)));
  }
  if (!stopped) {
    await Promise.allSettled(answerPromises);
    await sleep(0);
    await sleep(0);
  }
  const terminalCache = cell.cacheKey
    ? (stopSnapshot ?? captureCacheSnapshot(null, plainProvenance))
    : undefined;
  emitRecord(terminalCache);
}
`;
const CAP_ENTRY = `import * as loader from "bun:loader";\nimport { main } from "./harness.mjs";\nawait main("cap", loader, process.argv[2] === "uninstrumented");\n`;
const TWIN_ENTRY = `import { main } from "./harness.mjs";\nawait main("twin", null, process.argv[2] === "uninstrumented");\n`;

// ---------- Running a cell ----------

type HookCall = {
  path: string;
  role: string;
  phase: string;
  step: string | null;
  n: number;
  i: number | null;
  ord: number;
  /** The answer was still pending when its step ended. */
  pendingAtEnd?: boolean;
};
type TableCall = {
  table: string;
  fn: string;
  phase: string;
  step: string | null;
  seq: number;
  ord: number;
  [field: string]: unknown;
};
type ValueRec = { kind: string; is: string[]; defaultIs: string[]; ownKeys: unknown; payload: unknown };
/** OBSERVER's `describeError` with the child's labels of the error (`is`). */
type ErrorRec = {
  class: unknown;
  message: unknown;
  code: unknown;
  requireStack: unknown;
  specifier: unknown;
  referrer: unknown;
  stack?: unknown;
  sourceURL?: unknown;
  position?: unknown;
  is: string[];
};
/** Every field of an error record, in the order a comparison reports the first unequal one. */
const ERROR_FIELDS = ["class", "message", "code", "requireStack", "specifier", "referrer", "is"] as const;
const DIAGNOSTIC_FIELDS = ["stack", "sourceURL", "position"] as const;
// Spec line 62 and 802d68ae: in these cells a stack's compared part is the frames that run code of a graph file, each
// its file (with the line 46 key), line, column and function name, in order. Loader, Bun and harness frames are recorded
// and not compared; a graph frame that turns into `(unknown)` or a harness file drops out of the list and so fails.
const HARNESS_FILES = ["harness.mjs", "main.mjs", "cap.mjs", "twin.mjs"];
type GraphFrame = { fn: string | null; file: string; line: number; column: number };
export function graphFramesOf(stack: unknown): GraphFrame[] | unknown {
  if (isStackPair(stack)) return { full: graphFramesOf(stack.full), default: graphFramesOf(stack.default) };
  if (typeof stack !== "string") return stack;
  return stack.split("\n").slice(1).flatMap(line => {
    const frame = /^\s+at (?:(.*) \()?(<dir>\/.+?):(\d+):(\d+)\)?$/.exec(line);
    if (!frame || HARNESS_FILES.includes(frame[2].slice("<dir>/".length).split("?")[0])) return [];
    return [{ fn: frame[1] ?? null, file: frame[2], line: Number(frame[3]), column: Number(frame[4]) }];
  });
}
/** e0cf289c: raised-limit graph frames match native exactly; default-limit frames are an exact prefix reaching at least as far. */
export function compareCutGraphFrames(
  fullCapStack: unknown,
  fullTwinStack: unknown,
  defaultCapStack: unknown,
  defaultTwinStack: unknown,
) {
  const fullCap = graphFramesOf(fullCapStack);
  const fullTwin = graphFramesOf(fullTwinStack);
  same("cap", "stack.full", fullCap, fullTwin);
  const cutCap = graphFramesOf(defaultCapStack);
  const cutTwin = graphFramesOf(defaultTwinStack);
  if (!Array.isArray(fullTwin) || !Array.isArray(cutCap) || !Array.isArray(cutTwin)) {
    same("cap", "stack.default", cutCap, cutTwin);
    return;
  }
  same("twin self-check", "stack.default.prefix", cutTwin, fullTwin.slice(0, cutTwin.length), "prefix of full native frames");
  if (cutCap.length < cutTwin.length)
    throw new Unequal("cap", "stack.default", cutCap, cutTwin, "at least native's graph-file frames");
  same("cap", "stack.default", cutCap, fullTwin.slice(0, cutCap.length), "prefix of full native frames");
}
function stackHeadline(stack: string) {
  const newline = stack.indexOf("\n");
  return newline < 0 ? stack : stack.slice(0, newline);
}
function frameLocation(line: string): string | null {
  const frame = /^\s+at (?:(?:.* )?\(([^()]*)\)|([^\s()]+:\d+:\d+))\s*$/.exec(line);
  const location = frame?.[1] ?? frame?.[2];
  return location && location !== "unknown" ? location : null;
}
/**
 * Whether the cap's first located stack frame is one of debug Bun's `(native:...)` frames. Frames at `(unknown)` and
 * frames with no location give no `sourceURL`, so they are passed over.
 */
export function topFrameIsNative(stack: unknown): boolean {
  if (isStackPair(stack)) return topFrameIsNative(stack.default);
  if (typeof stack !== "string") return false;
  const location = stack.split("\n").slice(1).map(frameLocation).find(location => location !== null);
  return !!location && /^native:./.test(location);
}
const GRAPH_FRAME_CELLS: Record<string, true> = {
  "O19-owned-cycle-own-module-throw/no-hook/settled/no-hook": true,
  ...Object.fromEntries(["R1", "R2", "R3", "R7"].map(route => [`${route}/present/none/load-throws/one/none`, true])),
  "K11/load-throws-admitted": true, "K11/loadKey-throws-admitted": true, "row8/resolve-throws": true,
  "row4/published/throw": true,
  ...Object.fromEntries(["drop-between", "hook-drops", "resolve-drops"]
    .map(user => [`R10/present/none/${user}/one/none`, true])),
};
const GRAPH_FRAME_RULING =
  "802d68ae: spec line 62 asks native positions only \"for each frame that runs code of a graph file, its position and function name in a stack\", and Verification says \"Compare only the frames that run code of the graph file\" and \"Frames that run the loader's or the harness's own code are recorded and not compared.\" The native twin's graph-file frames are the expected list (file with the line 46 key, line, column, function name, order); the cap must hold exactly that list. The withdrawn release-3 item 1 and 04a6375c section 2 Bun-frame comparison no longer apply; stack headline and loader, Bun and harness frames are recorded only.";
type CacheEntryRec = {
  present: boolean;
  filename: string | null;
  loaded: boolean | null;
  exports: ValueRec | null;
};
type PlainProvenance = "none" | "plain-load" | "external" | "package-dependency";
type InCacheRec = {
  key: { present: boolean };
  path: { present: boolean };
  inFlight: boolean;
  plainProvenance: PlainProvenance;
};
type TerminalCacheRec = Omit<InCacheRec, "key" | "path"> & { key: CacheEntryRec; path: CacheEntryRec };
type StepRec = {
  name: string;
  phase: string;
  hooked: boolean;
  outcome: string;
  value?: ValueRec;
  error?: ErrorRec;
  evaluations: string[];
  hookCalls: HookCall[];
  tableCalls: TableCall[];
  reads: { bun: Record<string, number>; observer: Record<string, number> };
  inCache?: InCacheRec;
  children?: unknown;
};
type PhaseRec = { evaluations: string[]; hookCalls: HookCall[]; tableCalls: TableCall[] };
type ChildRecord = {
  role: string;
  done: boolean;
  stopAt?: string;
  steps: StepRec[];
  terminalCache?: TerminalCacheRec;
  terminalCacheSource?: string;
  phases: Record<"setup" | "request" | "settlement", PhaseRec>;
  /** The accessor reads made while an in-flight fixture's first fetch settles (the `settle` op), as a step's `reads`. */
  settleReads: StepRec["reads"];
  setup: Record<string, unknown>;
  /** `step`: the step whose request asked for the answer that rejected; `at`: the step running when Bun reported it. */
  unhandled: (ErrorRec & { step: string | null; at: string | null })[];
  log: string[];
  logAt: { phase: string; step: string | null; ord: number }[];
  hookCalls: HookCall[];
  tableCalls: TableCall[];
  loadKeyCalls: string[];
  ownTexts: { key: string; text: number | null; seq: number }[];
};
type BuildFileIdentity = { path: string; bytes: number; sha256: string };

type ChildRun = {
  record: ChildRecord | null;
  exitCode: number | null;
  signalCode?: string | number | null;
  stderr: string;
  stepLines: number;
  errorLines: string[];
  debug?: boolean;
  stackTraceLimit?: number;
  stackCompanion?: ChildRun;
  rsObservationStatus?: Record<string, unknown>[];
  timing?: { start: number; end: number };
  launch?: {
    mode: "test-isolate" | "compiled-commonjs";
    argv: string[];
    stdout: string;
    build?: {
      argv: string[]; stdout: string; stderr: string; exitCode: number | null; signalCode: string | number | null;
      producer: {
        compiler: BuildFileIdentity; generator: BuildFileIdentity;
        inputs: BuildFileIdentity[]; inputSetSha256: string;
      };
      output?: BuildFileIdentity;
    };
  };
};
const DEFAULT_STACK_TRACE_LIMIT = 10;
const FULL_STACK_TRACE_LIMIT = 1000;
const stackReruns = new WeakMap<ChildRun, () => Promise<ChildRun>>();
type StackPair = { full: unknown; default: unknown };
const isStackPair = (value: unknown): value is StackPair =>
  !!value && typeof value === "object" && "full" in value && "default" in value;
function mapStack(stack: unknown, map: (stack: string) => string): unknown {
  if (typeof stack === "string") return map(stack);
  if (isStackPair(stack)) return { full: mapStack(stack.full, map), default: mapStack(stack.default, map) };
  return stack;
}
function errorRecords(value: unknown, path = ""): [string, Record<string, unknown>][] {
  if (!value || typeof value !== "object") return [];
  if (Array.isArray(value))
    return value.flatMap((item, n) => errorRecords(item, `${path}[${n}]`));
  const record = value as Record<string, unknown>;
  if ("class" in record && "requireStack" in record) return [[path, record]];
  return Object.entries(record).flatMap(([key, item]) =>
    ["value", "payload", "exports"].includes(key) ? [] : errorRecords(item, path ? `${path}.${key}` : key));
}
const stackFrameCount = (stack: unknown) =>
  typeof stack === "string" ? stack.split("\n").filter(line => /^\s+at\s/.test(line)).length : 0;
function cutStackPaths(runs: Record<string, ChildRun>): Set<string> {
  return new Set(Object.values(runs).flatMap(run => errorRecords(run.record)
    .filter(([, error]) => stackFrameCount(error.stack) >= (run.stackTraceLimit ?? DEFAULT_STACK_TRACE_LIMIT))
    .map(([path]) => path)));
}
async function observeFullStacks(runs: Record<string, ChildRun>) {
  const paths = cutStackPaths(runs);
  for (const run of Object.values(runs)) {
    if (run.stackCompanion || !errorRecords(run.record).some(([path]) => paths.has(path))) continue;
    const rerun = stackReruns.get(run);
    if (rerun) run.stackCompanion = await rerun();
  }
}
function prepareFullStacks(runs: Record<string, ChildRun>): () => void {
  const paths = cutStackPaths(runs);
  const originals = Object.values(runs).map(run => [run, run.record] as const);
  try {
    for (const [name, run] of Object.entries(runs)) {
      const errors = errorRecords(run.record).filter(([path]) => paths.has(path));
      if (!errors.length) continue;
      const category = name.toLowerCase().includes("twin") ? "twin self-check" : "setup";
      const companion = run.stackCompanion;
      same(category, `${name}.stackCompanion.recorded`, !!companion?.record, true, "a raised-limit run of the same child");
      same(category, `${name}.stackCompanion.stackTraceLimit`, companion!.stackTraceLimit, FULL_STACK_TRACE_LIMIT,
        "the raised limit applied before errors were created");
      same(category, `${name}.stackCompanion.exitCode`, companion!.exitCode, run.exitCode, "the same child's default run");
      same(category, `${name}.stackCompanion.signalCode`, companion!.signalCode ?? null, run.signalCode ?? null,
        "the same child's default run");
      const full = new Map(errorRecords(companion!.record));
      run.record = structuredClone(run.record);
      for (const [path, error] of errorRecords(run.record).filter(([path]) => paths.has(path))) {
        const fullError = full.get(path);
        same(category, `${name}.stackCompanion.${path}.recorded`, !!fullError, true, "the same error path");
        for (const field of ERROR_FIELDS)
          same(category, `${name}.stackCompanion.${path}.${field}`, fullError![field], error[field],
            "the same error in the default run");
        same(category, `${name}.stackCompanion.${path}.stack.full`,
          typeof fullError!.stack === "string" && stackFrameCount(fullError!.stack) < FULL_STACK_TRACE_LIMIT,
          true, "an uncut raised-limit stack");
        error.stack = { full: fullError!.stack, default: error.stack };
      }
    }
  } catch (error) {
    for (const [run, record] of originals) run.record = record;
    throw error;
  }
  return () => { for (const [run, record] of originals) run.record = record; };
}
type Runs = Record<"twin" | "cap", ChildRun> &
  Partial<
    Record<"twin-uninstrumented" | "cap-uninstrumented" | "message-twin" | "record-twin" | "file-twin", ChildRun>
  > & {
    stops?: Record<string, { twin: ChildRun; cap: ChildRun; recordTwin?: ChildRun }>;
  };

const Q = "omp-context=1";
// Spec line 46: a BuildMessage from Bun's own parse names the key only for a file that Bun runs as code, which the
// loader that parsed its text decides: the loader that a hook's or table's answer names (`loader`), or else Bun's
// default for the file's extension. An asset that Bun parses keeps its plain path.
type PathRole = { native: string; keyed: string; loader?: string };
const EXTENSION_ASSET_LOADERS: Record<string, string> = {
  ".json": "json",
  ".jsonc": "jsonc",
  ".toml": "toml",
  ".yaml": "yaml",
  ".yml": "yaml",
};
const ASSET_LOADERS = new Set(Object.values(EXTENSION_ASSET_LOADERS));
function expectedError<T extends Record<string, unknown>>(error: T, roles: readonly PathRole[]): T {
  let out: Record<string, unknown> = { ...error };
  for (const role of roles) {
    out = withForkReferrer(out, role.native, role.keyed);
    if (out.sourceURL === role.native) out.sourceURL = role.keyed;
    out.stack = mapStack(out.stack, stack => stack.split("\n").map((line, n) =>
      n === 0
        ? withForkReferrer({ message: line }, role.native, role.keyed).message as string
        : line.replaceAll(`${role.native}:`, `${role.keyed}:`),
    ).join("\n"));
    const position = out.position;
    const errorClass = out.class;
    if (errorClass && typeof errorClass === "object" && "name" in errorClass && errorClass.name === "BuildMessage" &&
        position && typeof position === "object" && "file" in position && position.file === role.native &&
        !ASSET_LOADERS.has(role.loader ?? EXTENSION_ASSET_LOADERS[extensionOf(role.native)] ?? ""))
      out.position = { ...position, file: role.keyed };
  }
  return out as T;
}
function expectedDiagnostics<T>(value: T, roles: readonly PathRole[]): T {
  if (Array.isArray(value)) return value.map(item => expectedDiagnostics(item, roles)) as T;
  if (value === null || typeof value !== "object") return value;
  if ("class" in value && "requireStack" in value)
    return expectedError(value as Record<string, unknown>, roles) as T;
  return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, ["value", "payload", "exports"].includes(key) ? item : expectedDiagnostics(item, roles)],
  )) as T;
}
/**
 * `error` with the file whose code Bun ran or parsed named as the load names it (spec line 46, 6d8798f1 point 1): its
 * `sourceURL`, which only code has, and a code parse's `BuildMessage` `position.file` take the name that `names` gives
 * the path. A JSON, TOML or text asset's `BuildMessage` keeps its plain path, and every other field keeps its value.
 */
function codeFileNamed(error: Record<string, unknown>, names: ReadonlyMap<string, string>, parsedAsCode: boolean) {
  const out = { ...error };
  const sourceURL = typeof out.sourceURL === "string" ? names.get(out.sourceURL) : undefined;
  if (sourceURL) out.sourceURL = sourceURL;
  const position = out.position;
  const file =
    position && typeof position === "object" && "file" in position && typeof position.file === "string"
      ? names.get(position.file)
      : undefined;
  const errorClass = out.class as { name?: unknown } | null | undefined;
  if (parsedAsCode && errorClass?.name === "BuildMessage" && file) out.position = { ...position, file };
  return out;
}
function expectedRecordFields(
  record: Record<string, unknown>,
  subject: string,
  keyed: boolean,
) {
  if (!keyed) return structuredClone(record);
  const role = { native: subject, keyed: `${subject}?${Q}` };
  const want = expectedDiagnostics(structuredClone(record), [role]);
  if (Array.isArray(want.children))
    want.children = want.children.map(child => (child === role.native ? role.keyed : child));
  return want;
}
function rv11HookPath(program: Program) {
  const liveByStep = new Map<string, boolean>();
  let live = true;
  for (const op of program.ops) {
    if (op.op === "drop") live = false;
    else if (op.op === "replace") live = true;
    if (op.s && !liveByStep.has(op.s)) liveByStep.set(op.s, live);
    if (op.op === "held") liveByStep.set("step[probe]", live);
  }
  return (call: HookCall) =>
    `<dir>/${program.hookFile}${program.keyed && !(call.step ? (liveByStep.get(call.step) ?? live) : live) ? `?${Q}` : ""}`;
}
function expectedRv11Twin(cell: Cell, program: Program, twin: ChildRecord, messageTwin?: ChildRun): ChildRecord {
  if (!program.keyed) return structuredClone(twin);
  const keyedFiles = new Set([program.hookFile, "entry.mjs", "host.cjs", ...Object.keys(program.files ?? {})]);
  // The hook file's text is the producer's answer where one answers it, a table's own answer before the hook's.
  // makeAnswer names ts for code-ts, json for code-json, js for these texts, and no loader for code-noloader.
  const JS_TEXT_KINDS = [
    "code-es",
    "code-cjs",
    "code-bad",
    "code-macro",
    "code-view",
    "code-neutral",
    "later-first",
    "later-fs",
    "self-require",
  ];
  const tableText = cell.producer === "table-own" || cell.producer === "table-own-over-hook";
  const kind = tableText ? cell.kind : (program.answerKind ?? cell.kind);
  const loader =
    !tableText && cell.producer !== "hook" && cell.producer !== "hook-then-table-null"
      ? undefined
      : kind === "code-ts"
        ? "ts"
        : kind === "code-json"
          ? "json"
          : JS_TEXT_KINDS.includes(kind)
            ? "js"
            : undefined;
  const roles: PathRole[] = [...keyedFiles].map(file => ({
    native: `<dir>/${file}`,
    keyed: `<dir>/${file}?${Q}`,
    ...(file === program.hookFile && loader ? { loader } : {}),
  }));
  const want = program.twinKeyString ? structuredClone(twin) : expectedDiagnostics(structuredClone(twin), roles);
  const plainHook = `<dir>/${program.hookFile}`;
  const keyedHook = `${plainHook}?${Q}`;
  const hookPath = rv11HookPath(program);
  const mapHookPath = (call: HookCall) =>
    call.path === plainHook || call.path === keyedHook ? { ...call, path: hookPath(call) } : call;
  want.hookCalls = want.hookCalls.map(mapHookPath);
  for (const phase of ["setup", "request", "settlement"] as const)
    want.phases[phase].hookCalls = want.phases[phase].hookCalls.map(mapHookPath);
  // Owned callbacks can keep plain-id modules; child edges use the key's require-map record instead.
  const keyedChildren = new Set<string>();
  for (const op of program.ops) {
    if (op.op !== "owned") continue;
    const ref = program.resolves?.[String(op.spec)];
    if (ref) keyedChildren.add(`<dir>/${ref.startsWith("K:") ? ref.slice(2) : ref}`);
  }
  if (program.ownedRequire === "evaluate")
    for (const ref of Object.values(program.resolves ?? {}))
      keyedChildren.add(`<dir>/${ref.startsWith("K:") ? ref.slice(2) : ref}`);
  for (const step of want.steps) {
    step.hookCalls = step.hookCalls.map(mapHookPath);
    if (Array.isArray(step.children))
      step.children = step.children.map(child =>
        keyedChildren.has(child.id) ? { ...child, id: `${child.id}?${Q}` } : child,
      );
  }
  // Where the twin requests what the cell's code writes, its own names stand: the step's requireStep(P) names P, and
  // the require of K that both write character for character names K (0f1ddc3e, fd6daf6f item 2).
  if (twinRequestsKey(cell, program)) {
    const ownNames = new Set([
      "reach[require]",
      ...program.ops.filter(op => op.op === "step" && op.s).map(op => op.s!),
    ]);
    for (const step of want.steps)
      if (ownNames.has(step.name)) step.error = structuredClone(stepOf(twin, step.name, "twin self-check").error);
    want.unhandled = want.unhandled.map((entry, n) =>
      ownNames.has(String(entry.step)) ? structuredClone(twin.unhandled[n]) : entry,
    );
  }
  const messageSteps = pendingMessageSteps(cell, program, twin);
  if (messageSteps.length) {
    const target = rv11PendingRequireSteps(cell, program).find(entry => entry.step === messageSteps[0])!.target;
    const message = nativeKeyMessage(messageTwin, cell.id, `<dir>/${target.slice(2)}?${Q}`);
    for (const name of messageSteps) {
      const step = stepOf(want, name, "twin self-check");
      same("twin self-check", `${name}.error (P source)`, !!step.error, true, "the existing P-twin error");
      replaceMessage(step.error!, message);
    }
  }
  return want;
}
// The eager step cells' refused parse of a pending code-bad answer reaches unhandled as a BuildMessage that only a
// native run of the same request can name, so their twin's require reach requests K as the cap's does.
const twinRequestsKey = (cell: Cell, program: Program) =>
  cell.slot.form === "requireStep+requireUnderKey" &&
  cell.mode === "pending" &&
  cell.kind === "code-bad" &&
  !cell.variant &&
  program.ops.some(op => op.op === "step");
const refPath = (ref: Ref) => `<dir>/${ref.slice(2)}${ref[0] === "K" ? "?" + Q : ""}`;
const inFlight = (slot: Slot) => /^(es-entry-no-record|no entry)/.test(slot.state);
const isDirect = (slot: Slot) => slot.state.startsWith("no entry");
const uninstrumentedPair = (cell: Cell) =>
  cell.mode === "pending" || cell.expected.result === "set-aside" || inFlight(cell.slot) || cell.expected.family === "U2";

// Where the twin's answer leaves out __esModule, so that official Bun's require over a standing ES record keeps that
// record: "sync", every synchronous obj-esm-default answer; or only the answer at the require reach of a
// sync-dependency slot, whose synchronous request answer is a static import's inside the required module and keeps it.
// An unmade slot counts too: its table's own answer makes the load's own record, which its require reach reuses.
function esRequireReference(cell: Cell): "sync" | "reach[require]" | null {
  if (cell.kind !== "obj-esm-default" || cell.mode !== "settled" || cell.slot.key === "plain") return null;
  if (cell.expected.family === "set-aside" && cell.slot.form !== "import" && cell.slot.state.startsWith("es-"))
    return "sync";
  if (
    cell.slot.form !== "import" ||
    cell.slot.state.startsWith("cjs-record") ||
    !cell.expected.reaches?.some(reach => reach.form === "require" && reach.expected === "record-reuse")
  )
    return null;
  return cell.slot.fetch === "sync-dependency" ? "reach[require]" : "sync";
}

function cjsImportReference(cell: Cell): { before: string; previous: string; noHook: boolean } | null {
  if (cell.expected.family === "set-aside" && cell.slot.form === "import" &&
      cell.slot.state.startsWith("cjs-record") && !cell.expected.setAside?.refused)
    return { before: "step[request]", previous: "step[0]", noHook: !cell.slot.hookAtFirstReach };
  if (cell.slot.id === "O19-owned-first" && cell.variant === "again" &&
      CJS_OBJECT_KINDS.has(cell.kind) && cell.mode === "settled")
    return { before: "reach[import]", previous: "step[again]", noHook: false };
  return null;
}

function recordReferenceConfig(cell: Cell, program: Program) {
  const reference = cjsImportReference(cell);
  if (!reference) return null;
  return {
    ...childConfig(cell, program),
    ...(reference.noHook ? { twinHook: null, recordReferenceWithoutHook: true } : { recordReferenceBefore: reference.before }),
  };
}
// A table's own answer stands for the file, so the later reaches that meet the record it made ask no table again,
// where Bun's own `require` asks the twin's stand-in hook (a reuse rule with one hook call) and reads the getters of its
// new answer. Those reaches' twin is Bun's own read, with no hook, of a file in the answer's place: one that throws
// while it runs for a throwing getter.
function fileTwinOf(cell: Cell, program: Program) {
  if (cell.producer !== "table-own" || (cell.kind !== "read-once" && !GETTER_KINDS.has(cell.kind))) return null;
  if (
    !cell.expected.reaches?.some(
      reach => reach.expected === "observed" || (reach.expected === "record-reuse" && reach.hooks === 1),
    )
  )
    return null;
  const file = program.hookFile;
  return {
    program: GETTER_KINDS.has(cell.kind)
      ? { ...program, files: { ...program.files, [file]: throwing(file, file.endsWith(".mjs")) } }
      : program,
    config: { ...childConfig(cell, program), twinHook: null },
  };
}
function childConfig(cell: Cell, program: Program) {
  const p = cell.producer;
  const hookKind = program.answerKind ?? cell.kind;
  const producerHook = { role: "producer", kind: hookKind, mode: cell.mode, prefix: "answer" };
  // A table's own CommonJS text (U9) and JSON answer have a file twin, with no hook standing in for the table.
  const standIn =
    (p === "table-own" || p === "table-own-over-hook") && cell.expected.family !== "U9" && !isDataText(cell);
  return {
    id: cell.id,
    ops: program.ops,
    hookFile: program.hookFile,
    reach: program.reach,
    cacheKey: program.reach,
    reaches: (cell.expected.reaches ?? []).map(reach => reach.form),
    resolves: program.resolves ?? null,
    ownedRequire: program.ownedRequire ?? null,
    plainPaths: program.plainPaths ?? null,
    plainRecord: !!program.plainRecord,
    keyed: !!program.keyed,
    twinKeyString: !!program.twinKeyString,
    twinKeyRequire: twinRequestsKey(cell, program),
    policy: program.policy ?? "each",
    first: program.first ?? null,
    keyOfStep: program.keyOfStep ?? null,
    dropHooksBefore: program.dropHooksBefore ?? null,
    placeBefore: program.placeBefore ?? null,
    refetch: program.refetch ?? null,
    parent: program.parent ?? null,
    orderLog: !!program.orderLog,
    requireWithoutEsModule: esRequireReference(cell),
    tableLoad:
      p === "table-own" || p === "table-own-over-hook"
        ? "own"
        : p === "table-null-then-file" || p === "hook-then-table-null"
          ? "null"
          : "forward",
    tableKind: cell.kind,
    capHook:
      p === "hook" || p === "hook-then-table-null"
        ? producerHook
        : p === "table-own-over-hook"
          ? { role: "producer", kind: "code-es", mode: "settled", prefix: "user" }
          : null,
    twinHook:
      p === "hook" || p === "hook-then-table-null"
        ? producerHook
        : standIn
          ? { role: "stand-in", kind: cell.expected.family === "U2" ? "table-promise-refusal" : cell.kind, mode: "settled", prefix: "answer" }
          : null,
  };
}

function childFiles(program: Program, role: "cap" | "twin", config: object): Record<string, string> {
  const files: Record<string, string> = { ...BASE_FILES };
  for (const [name, content] of Object.entries(program.files ?? {}))
    files[name] = typeof content === "string" ? content : content[role];
  files["cell.json"] = JSON.stringify(config);
  files["harness.mjs"] = HARNESS;
  files[`${role}.mjs`] = role === "cap" ? CAP_ENTRY : TWIN_ENTRY;
  return files;
}

/** Child files and stop points for the same hook-answer program; this function starts no runtime. */
export function hookAnswerRecipe(id: string, stopAt?: string) {
  const cell = cells.find(cell => cell.id === id);
  if (!cell) throw new Error(`Unknown hook-answer cell: ${id}`);
  const program = cell.slot.program(cell);
  const stops = rv11StopSteps(cell, program);
  if (stopAt && !stops.includes(stopAt)) throw new Error(`Unknown hook-answer stop: ${id}/${stopAt}`);
  const config = { ...childConfig(cell, program), ...(stopAt ? { stopAt } : {}) };
  const reference = recordReferenceConfig(cell, program);
  const fileTwin = fileTwinOf(cell, program);
  return {
    cap: childFiles(program, "cap", config), twin: childFiles(program, "twin", config), stops,
    ...(reference ? { recordTwin: childFiles(program, "twin", { ...reference, ...(stopAt ? { stopAt } : {}) }) } : {}),
    ...(fileTwin ? { fileTwin: childFiles(fileTwin.program, "twin", fileTwin.config) } : {}),
  };
}

type ChildLaunch = "script" | "test-isolate" | "compiled-commonjs";

async function compiledFileIdentity(path: string, recordedPath = path): Promise<BuildFileIdentity> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { path: recordedPath, bytes, sha256: hash.digest("hex") };
}

async function runChild(
  exe: string,
  files: Record<string, string>,
  role: "cap" | "twin",
  uninstrumented: boolean,
  flags: readonly string[] = [],
  launch: ChildLaunch = "script",
  stackTraceLimit?: number,
  childEnv: Readonly<Record<string, string>> = {},
): Promise<ChildRun> {
  const start = performance.now();
  using dir = harness().tempDir("hook-answer", files);
  const cwd = String(dir);
  const clean = (text: string) => text.replaceAll(cwd, "<dir>");
  const env = { ...harness().bunEnv, ...childEnv };
  if (stackTraceLimit === undefined) delete env.HOOK_MATRIX_STACK_TRACE_LIMIT;
  else env.HOOK_MATRIX_STACK_TRACE_LIMIT = String(stackTraceLimit);
  if (launch === "test-isolate") delete env.BUN_FEATURE_FLAG_DISABLE_ISOLATION_SOURCE_CACHE;
  let build: NonNullable<ChildRun["launch"]>["build"];
  if (launch === "compiled-commonjs") {
    const inputs = await Promise.all(Object.keys(files).sort().map(path =>
      compiledFileIdentity(join(cwd, path), path)));
    const producer = {
      compiler: await compiledFileIdentity(exe),
      generator: await compiledFileIdentity(import.meta.path, "test/js/bun/loader/hook-answer-matrix.ts"),
      inputs,
      inputSetSha256: createHash("sha256").update(JSON.stringify(inputs)).digest("hex"),
    };
    const argv = [exe, "build", "--compile", "--format=cjs", `--entry-naming=[name].[ext]?${Q}`,
      "--outfile", join(cwd, "embedded-runner"), "./embedded-runner.cjs",
      "./r.js", "./builtin-probe.js", "./unread-probe.js"];
    await using compiler = Bun.spawn({ cmd: argv, cwd, env, stdout: "pipe", stderr: "pipe", timeout: 50_000 });
    const [stdout, stderr, exitCode] = await Promise.all([
      compiler.stdout.text(), compiler.stderr.text(), compiler.exited,
    ]);
    build = { argv: argv.map(clean), stdout: clean(stdout), stderr: clean(stderr),
      exitCode, signalCode: compiler.signalCode, producer };
    if (exitCode !== 0 || compiler.signalCode)
      return { record: null, exitCode, signalCode: compiler.signalCode, stderr: clean(stderr), stepLines: 0,
        errorLines: [], launch: { mode: launch, argv: [], stdout: "", build }, timing: { start, end: performance.now() } };
    build.output = await compiledFileIdentity(join(cwd, "embedded-runner"), "<dir>/embedded-runner");
  }
  const argv = launch === "test-isolate"
    ? [exe, ...flags, "test", "--isolate", "./00-warm.test.mjs", "./01-observe.test.mjs"]
    : launch === "compiled-commonjs"
      ? [join(cwd, "embedded-runner"), join(cwd, `${role}.mjs`)]
      : [exe, ...flags, `${role}.mjs`, uninstrumented ? "uninstrumented" : "instrumented"];
  await using proc = Bun.spawn({
    cmd: argv,
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 50_000,
  });
  const [stdout, stderrRaw, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  const stderr = stderrRaw.replaceAll(cwd, "<dir>");
  let record: ChildRecord | null = null;
  let debug: boolean | undefined;
  let observedStackLimit: number | undefined;
  let stepLines = 0;
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    const parsed = JSON.parse(line);
    if (typeof parsed.stackTraceLimit === "number") observedStackLimit = parsed.stackTraceLimit;
    if (parsed.record) {
      record = parsed.record;
      if (typeof parsed.debug === "boolean") debug = parsed.debug;
    } else if (parsed.stepLine) stepLines++;
  }
  // Bun prints an uncaught error as `error: <message>`, or `<name>: <message>` for an error of another name.
  const errorLines = stderr.split("\n").filter(line => /^(error|[A-Z][A-Za-z]*(Error|Message)): /.test(line));
  const run: ChildRun = { record, exitCode, signalCode: proc.signalCode, stderr, stepLines, errorLines,
    ...(debug !== undefined ? { debug } : {}),
    ...(observedStackLimit !== undefined ? { stackTraceLimit: observedStackLimit } : {}),
    ...(launch === "script" ? {} : { launch: { mode: launch, argv: argv.map(clean), stdout: clean(stdout),
      ...(build ? { build } : {}) } }), timing: { start, end: performance.now() } };
  if (stackTraceLimit === undefined)
    stackReruns.set(run, () =>
      runChild(exe, files, role, uninstrumented, flags, launch, FULL_STACK_TRACE_LIMIT, childEnv),
    );
  return run;
}

/** A cell's verdict fails on its first unequal field, named with both values. */
class Unequal extends Error {
  constructor(
    readonly category: "twin self-check" | "setup" | "cap" | "crash" | "disposition",
    readonly field: string,
    readonly got: unknown,
    readonly want: unknown,
    against: string,
  ) {
    super(
      `${category}: ${field}: ${category === "twin self-check" ? "twin" : "cap"} ${show(got)} ≠ ${against} ${show(want)}`,
    );
  }
}
const show = (value: unknown) => {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 3000 ? text.slice(0, 3000) + "…" : text;
};
let comparisonExactStack = false;
let comparisonDebug = false;
let comparisonReleaseDiagnosticsPassed = false;
let releaseDiagnosticsCache: { file: string; passed: Set<string> } | undefined;
function releaseDiagnosticsPassedFor(
  family: string,
  id: string,
  file = process.env.BUN_LOADER_RELEASE_DIAGNOSTICS_FILE,
): boolean {
  if (!file) return false;
  if (!releaseDiagnosticsCache || releaseDiagnosticsCache.file !== file) {
    try {
      const raw = JSON.parse(require("node:fs").readFileSync(file, "utf8")) as unknown;
      const passed = new Set<string>();
      if (Array.isArray(raw)) {
        for (const entry of raw) if (typeof entry === "string") passed.add(entry);
      } else if (raw && typeof raw === "object") {
        for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (v === true) passed.add(k);
      }
      releaseDiagnosticsCache = { file, passed };
    } catch (error) {
      throw new Error(`Cannot read release diagnostic evidence ${JSON.stringify(file)}`, { cause: error });
    }
  }
  return releaseDiagnosticsCache.passed.has(`${family}:${id}`);
}
function debugDiagnosticsExempt(observed: Record<string, unknown>): boolean {
  return comparisonDebug && comparisonReleaseDiagnosticsPassed && topFrameIsNative(observed.stack);
}
function normalizeSourceURL(value: unknown, expected: unknown): unknown {
  return value === "<dir>/cap.mjs" && expected === "<dir>/twin.mjs" ? expected : value;
}
function stacksMatchUnderRule(observedStack: string, expectedStack: string): boolean {
  if (comparisonExactStack) return observedStack === expectedStack;
  const observedHeadline = stackHeadline(observedStack);
  const expectedHeadline = stackHeadline(expectedStack);
  return observedHeadline === expectedHeadline &&
    Bun.deepEquals(graphFramesOf(observedStack), graphFramesOf(expectedStack));
}
function comparisonValue(got: unknown, want: unknown, path: string): unknown {
  if (!got || !want || typeof got !== "object" || typeof want !== "object" || Array.isArray(got) !== Array.isArray(want))
    return got;
  if (Array.isArray(got))
    return got.map((value, n) => comparisonValue(value, (want as unknown[])[n], `${path}[${n}]`));
  const observed = got as Record<string, unknown>;
  const expected = want as Record<string, unknown>;
  const error = "class" in observed && "requireStack" in observed && "class" in expected;
  const debugExempt = error && debugDiagnosticsExempt(observed);
  const out: Record<string, unknown> = {};
  const keys = new Set(Object.keys(observed));
  if (error)
    for (const key of ["stack", "sourceURL", "position"])
      if (Object.hasOwn(expected, key)) keys.add(key);
  for (const key of keys) {
    const value = observed[key];
    if (debugExempt && (key === "stack" || key === "sourceURL")) {
      if (Object.hasOwn(expected, key)) out[key] = expected[key];
      continue;
    }
    if (error && key === "sourceURL") {
      out[key] = normalizeSourceURL(value, expected[key]);
      continue;
    }
    if (error && key === "stack" && isStackPair(value) && isStackPair(expected[key])) {
      const observedStacks = value;
      const expectedStacks = expected[key] as StackPair;
      try {
        if (comparisonExactStack) same("cap", "stack", observedStacks, expectedStacks);
        else {
          if (typeof observedStacks.default === "string" && typeof expectedStacks.default === "string")
            same("cap", "stack.headline", stackHeadline(observedStacks.default), stackHeadline(expectedStacks.default));
          if (typeof observedStacks.full === "string" && typeof expectedStacks.full === "string")
            same("cap", "stack.full.headline", stackHeadline(observedStacks.full), stackHeadline(expectedStacks.full));
          compareCutGraphFrames(observedStacks.full, expectedStacks.full, observedStacks.default, expectedStacks.default);
        }
        out[key] = expected[key];
      } catch (error) {
        if (!(error instanceof Unequal)) throw error;
        out[key] = value;
      }
      continue;
    }
    if (error && key === "stack" && typeof value === "string" && typeof expected[key] === "string") {
      out[key] = stacksMatchUnderRule(value, expected[key] as string) ? expected[key] : value;
      continue;
    }
    out[key] = ["value", "payload", "exports"].includes(key) ? value
      : comparisonValue(value, expected[key], path ? `${path}.${key}` : key);
  }
  return out;
}
function same(category: Unequal["category"], field: string, got: unknown, want: unknown, against = "twin") {
  const compared = comparisonValue(got, want, field);
  if (!Bun.deepEquals(compared, want)) throw new Unequal(category, field, got, want, against);
}
const fatalDiagnostic = (stderr: string) =>
  /ASSERTION FAILED|RELEASE_ASSERT|SIG(?:ABRT|SEGV|BUS|ILL|FPE)|Segmentation fault|^Aborted\b|^panic:|fatal error:/m.test(stderr);
function noRecord(runs: Record<string, { record: unknown; exitCode: number | null; signalCode?: string | number | null; stderr: string }>) {
  for (const [name, run] of Object.entries(runs))
    if (run.record === null || run.record === undefined)
      return new Unequal(
        "setup",
        `${name} record`,
        { exitCode: run.exitCode, signalCode: run.signalCode, stderr: run.stderr },
        "a record",
        "expected",
      );
  return null;
}
const verdictOf = (id: string, failure: Unequal | null) => ({
  id,
  pass: !failure,
  ...(failure
    ? {
        category: failure.category,
        ...(failure.category === "crash" ? { outcome: "crash" } : {}),
        field: failure.field,
        cap: failure.got,
        want: failure.want,
        message: failure.message,
      }
    : {}),
});
/** Writes a cell's runs and verdict as `<HOOK_MATRIX_RECORDS>/record-matrix/<runtime>/<family>/<id>.<name>.json`. */
function writeCellRecords(family: string, id: string, content: Record<string, unknown>) {
  const records = process.env.HOOK_MATRIX_RECORDS;
  if (!records) return;
  const runtime = recordRuntimeDir(records);
  for (const [name, value] of Object.entries(content)) {
    const file = join(runtime, family, `${id}.${name}.json`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value, null, 1) + "\n");
  }
}
type ComparisonOptions = {
  exactStack?: boolean;
  debug?: boolean;
  releaseDiagnosticsPassed?: boolean;
};
function recordedFailure(
  runs: Record<string, ChildRun>,
  judgement: () => void,
  twinSelfCheck?: () => void,
  options: ComparisonOptions = {},
) {
  const previousExactStack = comparisonExactStack;
  const previousDebug = comparisonDebug;
  const previousReleasePassed = comparisonReleaseDiagnosticsPassed;
  comparisonExactStack = !!options.exactStack;
  comparisonDebug = options.debug ?? runs.cap?.debug ?? false;
  comparisonReleaseDiagnosticsPassed = !!options.releaseDiagnosticsPassed;
  let restoreStacks: (() => void) | undefined;
  try {
    let failure = noRecord(Object.fromEntries(Object.entries(runs).filter(([name]) =>
      !name.startsWith("observer.") && !name.startsWith("stop.") && !name.endsWith("-uninstrumented"))));
    if (failure && runs.cap?.record == null && runs.twin?.record != null &&
        (fatalDiagnostic(runs.cap.stderr) || (runs.cap.signalCode != null && runs.cap.signalCode !== 0))) {
      try {
        if (twinSelfCheck) {
          twinSelfCheck();
          failure = new Unequal("crash", "cap record", {
            ...runs.cap,
            signalCode: runs.cap.signalCode ?? (runs.cap.signalCode === null ? null : "not-recorded"),
          }, "the successful twin's record", "expected");
        }
      } catch (error) {
        if (!(error instanceof Unequal)) throw error;
        failure = error;
      }
    }
    if (!failure)
      try {
        restoreStacks = prepareFullStacks(runs);
        judgement();
      } catch (error) {
        if (!(error instanceof Unequal)) throw error;
        failure = error;
      }
    return { failure };
  } finally {
    restoreStacks?.();
    comparisonExactStack = previousExactStack;
    comparisonDebug = previousDebug;
    comparisonReleaseDiagnosticsPassed = previousReleasePassed;
  }
}
function exactStackCell(family: string, id: string): boolean {
  if (family === "rv11") return cells.find(cell => cell.id === id)?.expected.family === "U2";
  if (family === "own") {
    const cell = recordCells.find(c => c.id === `own/${id}` || c.id === id);
    return !!cell && recordDroppedR13(cell);
  }
  return false;
}
async function judgeRecorded(
  family: string,
  id: string,
  runs: Record<string, ChildRun>,
  judgement: () => void,
  twinSelfCheck?: () => void,
) {
  await observeFullStacks(runs);
  const start = performance.now();
  const { failure } = recordedFailure(runs, judgement, twinSelfCheck, {
    exactStack: exactStackCell(family, id),
    releaseDiagnosticsPassed: releaseDiagnosticsPassedFor(family, id),
  });
  const needsArchitect = matrixNeedsArchitect(family, id, runs);
  writeCellRecords(family, id, { ...runs, verdict: { ...verdictOf(id, failure), ...(needsArchitect ? { needsArchitect } : {}),
    judging: { start, end: performance.now() } } });
  if (failure) throw failure;
  if (!failure && needsArchitect)
    throw new Unequal("disposition", "needsArchitect", needsArchitect, "a complete native or contract oracle", "required");
}

/**
 * The one change to a twin's text before comparing: the referrer that the twin's error names, a plain path, becomes
 * the fork's referrer, the importing key with its query or the owned route's
 * effective parent file name, in the error's `referrer`, its require stack and its message.
 */
export function withForkReferrer<T extends { message?: unknown; referrer?: unknown; requireStack?: unknown }>(
  error: T,
  twinReferrer: string,
  forkReferrer: string,
): T {
  const named = (path: unknown) => (path === twinReferrer ? forkReferrer : path);
  const line = (text: string) =>
    text === `- ${twinReferrer}`
      ? `- ${forkReferrer}`
      : text.endsWith(` imported from ${twinReferrer}`)
        ? text.slice(0, text.length - twinReferrer.length) + forkReferrer
        : text;
  return {
    ...error,
    referrer: named(error.referrer),
    requireStack: Array.isArray(error.requireStack) ? error.requireStack.map(named) : error.requireStack,
    message: typeof error.message === "string" ? error.message.split("\n").map(line).join("\n") : error.message,
  };
}

/** Every leaf path at which `got` and `want` differ, so that a verdict names each unequal field, not only the first. */
export function differences(got: unknown, want: unknown, path = ""): string[] {
  if (Bun.deepEquals(got, want)) return [];
  got = comparisonValue(got, want, path);
  const composite = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object";
  if (!composite(got) || !composite(want) || Array.isArray(got) !== Array.isArray(want)) return [path || "."];
  if (Array.isArray(got) && got.length !== (want as unknown[]).length) return [path || "."];
  const keys = [...new Set([...Object.keys(got), ...Object.keys(want)])];
  return keys.flatMap(key =>
    differences(got[key], want[key], Array.isArray(got) ? `${path}[${key}]` : path ? `${path}.${key}` : key),
  );
}

function stepNames(program: Program, cell: Cell) {
  const names: string[] = [];
  for (const op of program.ops) {
    if (op.s && !names.includes(op.s)) names.push(op.s);
    if (op.op === "held") names.push("step[probe]");
  }
  return [...names, ...(cell.expected.reaches ?? []).map(reach => `reach[${reach.form}]`)];
}
function stepOf(record: ChildRecord, name: string, category: Unequal["category"] = "cap"): StepRec {
  const step = record.steps.find(s => s.name === name);
  if (!step) throw new Unequal(category, name, "no such step", "a step", "expected");
  return step;
}
const hooksOf = (calls: HookCall[]) => calls.map(({ path, role, phase, i }) => ({ path, role, phase, i }));
const targetLoads = (step: StepRec, program: Program) =>
  step.tableCalls.filter(call => call.fn === "load" && String(call.key).split("?")[0] === `<dir>/${program.hookFile}`);

function compareHooks(where: string, c: StepRec, t: StepRec, hooks: Hooks, program: Program) {
  switch (hooks.as) {
    case "twin":
      return same("cap", `${where}.hookCalls`, hooksOf(c.hookCalls), hooksOf(t.hookCalls));
    case "phased":
      if (hooks.twin) same("cap", `${where}.hookCalls`, hooksOf(c.hookCalls), hooksOf(t.hookCalls));
      return;
    case "none":
      return same("cap", `${where}.hookCalls`, hooksOf(c.hookCalls), [], "expected");
    case "producer-aware":
    case "over-hook": {
      const producers = c.hookCalls.filter(call => call.role === "producer");
      const loads = targetLoads(c, program);
      if (hooks.as === "producer-aware") same("cap", `${where}.hookCalls`, hooksOf(producers), [], "expected");
      else {
        same(
          "cap",
          `${where}.hookCalls (one producer call per load the table overrides)`,
          producers.map(call => call.path),
          loads.map(call => String(call.key) === `<dir>/${program.hookFile}?${Q}` ? `<dir>/${program.hookFile}` : String(call.key)),
          "its loads",
        );
        same(
          "cap",
          `${where}.hookCalls (each producer call before the load it gives its answer to)`,
          producers.map((call, n) => call.ord < loads[n].ord),
          producers.map(() => true),
          "expected",
        );
      }
      const standIns = t.hookCalls.filter(call => call.role === "stand-in").map(call =>
        program.keyed && call.path === `<dir>/${program.hookFile}` ? `${call.path}?${Q}` : call.path,
      );
      return same(
        "cap",
        `${where}.load calls (against the twin's stand-in hook calls)`,
        loads.map(call => String(call.key)),
        standIns,
      );
    }
    // An over-hook cell's reach of its table's own record: the cap's real hook calls against the twin's.
    case "user-hooks":
      return same(
        "cap",
        `${where}.hookCalls (the real hook's against the twin's)`,
        c.hookCalls.filter(call => call.role === "producer").map(({ path, phase }) => ({ path, phase })),
        t.hookCalls.map(({ path, phase }) => ({ path, phase })),
      );
    // The request's one hook call is requireStep's own, about the plain path; the twin's map hit makes none.
    case "step-own":
      return same(
        "cap",
        `${where}.hookCalls (requireStep's own)`,
        hooksOf(c.hookCalls).map(({ path, role }) => ({ path, role })),
        [{ path: refPath(`P:${program.hookFile}`), role: "producer" }],
        "expected",
      );
  }
}
function cachePresenceRecorded(where: string, recorded: InCacheRec | undefined, category: Unequal["category"]) {
  same(category, `${where}.recorded`,
    !!recorded && typeof recorded.inFlight === "boolean" &&
    ["none", "plain-load", "external", "package-dependency"].includes(recorded.plainProvenance) &&
    [recorded.key, recorded.path].every(entry => !!entry && typeof entry.present === "boolean" &&
      Object.keys(entry).length === 1),
    true, "membership-only observations and load-flight state; values belong to stop children and terminalCache");
}
function filterReplacedLabels(labels: string[], replaced: ReadonlySet<string>) {
  return labels.filter(label => ![...replaced].some(name => label.startsWith(`${name}.`)));
}
function stripPayloadAliases(value: unknown, replaced: ReadonlySet<string>): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([prop, entry]) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [prop, entry];
    const record = entry as Record<string, unknown>;
    return [prop, {
      ...record,
      ...(Array.isArray(record.is) ? { is: filterReplacedLabels(record.is as string[], replaced) } : {}),
      ...(record.payload !== undefined ? { payload: stripPayloadAliases(record.payload, replaced) } : {}),
    }];
  }));
}
function stripExportAliases(exports: ValueRec | null, replaced: ReadonlySet<string>): ValueRec | null {
  if (!exports || !replaced.size) return exports;
  return {
    ...exports,
    is: filterReplacedLabels(exports.is, replaced),
    defaultIs: filterReplacedLabels(exports.defaultIs, replaced),
    payload: stripPayloadAliases(exports.payload, replaced),
  };
}
// Spec v71 lines 46 and 48 (88df0a40): mid-run steps check presence only; full values come from stop children or terminalCache.
function compareCachePresence(where: string, c: InCacheRec, t: InCacheRec, program: Program, terminal = false) {
  const { key: cKey, path: cPath } = c;
  const { key: tKey, path: tPath } = t;
  if (tKey.present && !cKey.present && !cPath.present)
    throw new Unequal("cap", where, { key: cKey, path: cPath }, tKey, "twin (both K and P absent where native has P)");
  same("cap", `${where}.key.present`, cKey.present, tKey.present);
  same("cap", `${where}.inFlight`, c.inFlight, t.inFlight);
  if (program.reach[0] === "K") {
    if (cPath.present) {
      const allowedPlain = c.plainProvenance === "package-dependency" ||
        (c.plainProvenance === "external" && !c.inFlight &&
          (!terminal || (c as TerminalCacheRec).path.exports?.kind === "exports"));
      if (!allowedPlain)
        throw new Unequal("cap", `${where}.path`,
          { path: cPath, inFlight: c.inFlight, plainProvenance: c.plainProvenance },
          { present: false }, "spec v71 lines 46 and 48");
    }
  } else {
    same("cap", `${where}.path.present`, cPath.present, tPath.present);
  }
}
function compareInCache(where: string, c: StepRec, t: StepRec, program: Program) {
  cachePresenceRecorded(`${where}.inCache`, c.inCache, "setup");
  cachePresenceRecorded(`${where}.inCache`, t.inCache, "twin self-check");
  compareCachePresence(`${where}.inCache`, c.inCache!, t.inCache!, program, false);
}
function keyRecordedAt(cell: Cell, program: Program): (snapshot: string) => boolean {
  if (cell.slot.key === "made" || cell.producer === "table-own" || cell.producer === "table-own-over-hook")
    return () => true;
  const stepAnswers = cell.mode === "settled" && accepted(cell.kind);
  const at = new Map<string, boolean>();
  const inFlight: string[] = [];
  let recorded = false;
  for (const op of program.ops) {
    if (op.op === "make" || op.op === "keyOfStep") recorded = true;
    else if (["step", "underKeyLoader", "owned"].includes(op.op) && (op.phase !== "request" || stepAnswers))
      recorded = true;
    if (op.op === "held" || op.op === "direct" || op.op === "start")
      inFlight.push(op.s!, ...(op.op === "held" ? ["step[probe]"] : []));
    else if (op.op === "settle" || op.op === "finish") for (const name of inFlight.splice(0)) at.set(name, recorded);
    else if (op.s) at.set(op.s, recorded);
  }
  return snapshot => at.get(snapshot) ?? recorded;
}
function compareFullCache(
  where: string,
  capCache: TerminalCacheRec | undefined,
  twinCache: TerminalCacheRec | undefined,
  keyRecorded: boolean,
  program: Program,
  replaced: ReadonlySet<string>,
  aliases: readonly string[] = [],
) {
  for (const [category, recorded] of [["setup", capCache], ["twin self-check", twinCache]] as const)
    same(category, `${where}.recorded`,
      !!recorded && typeof recorded.inFlight === "boolean" &&
      ["none", "plain-load", "external", "package-dependency"].includes(recorded.plainProvenance) &&
      [recorded.key, recorded.path].every(entry => !!entry && typeof entry.present === "boolean" &&
        ["filename", "loaded", "exports"].every(field => Object.hasOwn(entry, field))),
      true, "full cache entry summaries from a stop child or post-last-step snapshot");
  const c = capCache!;
  const t = twinCache!;
  const { key: cKey, path: cPath } = c;
  const { key: tKey, path: tPath } = t;
  if (tKey.present && !cKey.present && !cPath.present)
    throw new Unequal("cap", where, { key: cKey, path: cPath }, tKey, "twin (both K and P absent where native has P)");
  const keyed = program.reach[0] === "K";
  const plainTarget = `<dir>/${program.reach.slice(2)}`;
  const keyTarget = `${plainTarget}?${Q}`;
  const wantFilename =
    keyed && (tKey.filename === plainTarget || tKey.filename === keyTarget)
      ? keyRecorded
        ? plainTarget
        : keyTarget
      : tKey.filename;
  same("cap", `${where}.key.present`, cKey.present, tKey.present);
  same("cap", `${where}.key.filename`, cKey.filename, wantFilename);
  same("cap", `${where}.key.loaded`, cKey.loaded, tKey.loaded);
  const wantExports =
    tKey.exports && aliases.length
      ? { ...tKey.exports, is: [...new Set([...tKey.exports.is, ...aliases])].sort() }
      : tKey.exports;
  same(
    "cap",
    `${where}.key.exports`,
    stripExportAliases(cKey.exports, replaced),
    stripExportAliases(wantExports, replaced),
  );
  same("cap", `${where}.inFlight`, c.inFlight, t.inFlight);
  if (keyed) {
    if (cPath.present) {
      const allowedPlain =
        c.plainProvenance === "package-dependency" ||
        (c.plainProvenance === "external" && cPath.exports?.kind === "exports" && !c.inFlight);
      if (!allowedPlain)
        throw new Unequal("cap", `${where}.path`,
          { path: cPath, inFlight: c.inFlight, plainProvenance: c.plainProvenance },
          { present: false }, "spec v71 lines 46 and 48");
    }
  } else {
    same("cap", `${where}.path.present`, cPath.present, tPath.present);
    same("cap", `${where}.path.filename`, cPath.filename, tPath.filename);
    same("cap", `${where}.path.loaded`, cPath.loaded, tPath.loaded);
    same("cap", `${where}.path.exports`, stripExportAliases(cPath.exports, replaced), stripExportAliases(tPath.exports, replaced));
  }
}
function rv11StopSteps(cell: Cell, program: Program): string[] {
  const e = cell.expected;
  if (e.family === "U3") return [];
  const all = stepNames(program, cell);
  if (all.length <= 1) return [];
  const reaches = (e.reaches ?? []).map(reach => `reach[${reach.form}]`);
  const refusedU4 = cell.kind !== "no-hook" && (cell.mode === "pending" || !accepted(cell.kind));
  let compared: string[];
  switch (e.family) {
    case "U4":
    case "M2":
      compared = refusedU4 ? [program.request, ...reaches] : all;
      break;
    case "step-refusal":
      compared = [program.request, ...(inFlight(cell.slot) ? ["step[probe]"] : []), ...reaches];
      break;
    case "set-aside":
      compared = [program.request, ...(e.setAside?.refused && e.setAside.inFlight ? ["step[probe]"] : []), ...reaches];
      break;
    case "map-first":
      compared = ["step[0]", program.request, ...reaches];
      break;
    case "set-aside-direct":
      compared = ["step[require]", "step[import]", ...reaches];
      break;
    default:
      compared = all;
      break;
  }
  const last = all.at(-1);
  const reference = cjsImportReference(cell);
  if (reference) compared.unshift(reference.previous);
  return compared.filter((name, n) => name !== last && compared.indexOf(name) === n);
}
function compareStep(where: string, c: StepRec, t: StepRec, hooks: Hooks, program: Program, inCache = true) {
  same("cap", `${where}.outcome`, c.outcome, t.outcome);
  if (c.value || t.value)
    for (const field of ["kind", "is", "defaultIs", "ownKeys", "payload"] as const)
      same("cap", `${where}.value.${field}`, c.value?.[field], t.value?.[field]);
  if (c.error || t.error)
    for (const field of ERROR_FIELDS) same("cap", `${where}.error.${field}`, c.error?.[field], t.error?.[field]);
  compareErrorDiagnostics(`${where}.error`, c.error, t.error);
  same("cap", `${where}.evaluations`, c.evaluations, t.evaluations);
  compareHooks(where, c, t, hooks, program);
  same("cap", `${where}.reads.bun`, c.reads.bun, t.reads.bun);
  if (inCache) compareInCache(where, c, t, program);
}
function compareRefusal(where: string, c: StepRec, t: StepRec) {
  same("cap", `${where}.outcome`, c.outcome, t.outcome);
  for (const field of ERROR_FIELDS) same("cap", `${where}.error.${field}`, c.error?.[field], t.error?.[field]);
  compareErrorDiagnostics(`${where}.error`, c.error, t.error);
}
function compareErrorDiagnostics(path: string, got: ErrorRec | undefined, want: ErrorRec | undefined) {
  if (!got || !want) return;
  const compared = comparisonValue(got, want, path) as Record<string, unknown>;
  for (const field of DIAGNOSTIC_FIELDS)
    same("cap", `${path}.${field}`, compared[field], want[field]);
}
const unhandledOf = (record: ChildRecord, filter: (step: string | null | undefined) => boolean = () => true) =>
  record.unhandled
    .filter(entry => filter(entry.step))
    .map(entry => Object.fromEntries([...ERROR_FIELDS, ...DIAGNOSTIC_FIELDS].map(field => [field, entry[field]])));
const natural = (run: ChildRun) => ({
  exitCode: run.exitCode,
  errorLines: run.errorLines,
  stepLines: run.stepLines,
});
function compareNatural(runs: Runs) {
  const capU = runs["cap-uninstrumented"];
  const twinU = runs["twin-uninstrumented"];
  if (capU && twinU) same("cap", "uninstrumented run", natural(capU), natural(twinU));
}
function compareAftermath(
  runs: Runs,
  cap: ChildRecord,
  twin: ChildRecord,
  ruled: Map<string, number>,
  withLog = true,
  sameOperation = true,
) {
  const kept = (step: string | null | undefined) => !ruled.has(String(step));
  const log = (record: ChildRecord) => record.log.filter((_, n) => kept(record.logAt[n]?.step));
  if (withLog) same("cap", "log", log(cap), log(twin));
  if (sameOperation) {
    same("cap", "unhandled", unhandledOf(cap), unhandledOf(twin));
    compareNatural(runs);
    return;
  }
  same("cap", "unhandled", unhandledOf(cap, kept), unhandledOf(twin, kept));
  for (const [name, rejections] of ruled)
    same(
      "cap",
      `unhandled caused by ${name} (count, its rule)`,
      cap.unhandled.filter(entry => entry.step === name).length,
      rejections,
      "expected",
    );
  const capU = runs["cap-uninstrumented"];
  const twinU = runs["twin-uninstrumented"];
  if (!capU || !twinU) return;
  if ([cap, twin].every(record => record.unhandled.every(entry => kept(entry.step))))
    same("cap", "uninstrumented run", natural(capU), natural(twinU));
  else {
    const rejected = cap.unhandled.length > 0;
    same(
      "cap",
      "uninstrumented run (against its own rejections)",
      { failed: capU.exitCode !== 0, printed: capU.errorLines.length > 0 },
      { failed: rejected, printed: rejected },
      "expected",
    );
  }
}
/**
 * A superseded first fetch's settlement, where a compile shows as the `compile:<i>` entry that a code-macro text's
 * macro logs, and Bun's reads of the late answer as `settleReads`. With `record` the twin's first fetch is not
 * superseded: where Bun's handling accepts the late answer and its object module, if any, evaluates without an error,
 * the twin's import makes and evaluates a module of its own, which the cap's never makes, and where it fails, at the
 * fetch or at that evaluation, both imports fail. No evaluation count is compared there: a failing late answer is
 * checked through the import's refusal (`compareRefusal` on `step[import]`), and an accepted one through the record
 * the cap keeps.
 */
function compareSettlement(cell: Cell, cap: ChildRecord, twin: ChildRecord) {
  const compiles = (record: ChildRecord) => record.log.filter(entry => entry.startsWith("compile:"));
  same("cap", "log (compile entries)", compiles(cap), compiles(twin));
  same("cap", "settleReads.bun", cap.settleReads.bun, twin.settleReads.bun);
  if (cell.expected.superseded === "twin")
    same("cap", "phases.settlement.evaluations", cap.phases.settlement.evaluations, twin.phases.settlement.evaluations);
}
/**
 * OBSERVER's record of a new error of one class and message, as a decided refusal or a ruled failure is: it carries no
 * code, require stack or request.
 */
const newError = (constructor: string, message: string) => ({
  class: { constructor, name: constructor },
  message,
  code: null,
  requireStack: null,
  specifier: null,
  referrer: null,
});
// Bun's refusal of a number, which only a table can answer, has the diagnostics of native Bun's refusal of the same
// answer from a hook (`onLoad() expects an object returned`): no graph-file frame, the requesting file as its
// sourceURL, and no position.
const U3_ERROR: ErrorRec = {
  ...newError("Error", "Expected module mock to return an object"),
  is: [],
  stack: "Error: Expected module mock to return an object",
  sourceURL: "<dir>/harness.mjs",
  position: null,
};
function tablePromiseRefusal(
  where: string,
  step: StepRec,
  outcome: string,
  category: Unequal["category"],
) {
  same(category, `${where}.outcome`, step.outcome, outcome, "the synchronous table-answer refusal contract");
  same(category, `${where}.value`, step.value, undefined, "nothing loaded");
  same(category, `${where}.error.class`, step.error?.class,
    { constructor: "TypeError", name: "TypeError" }, "loader.d.ts:284,442 (9a7a96ee cites prior lines 263,413)");
  cachePresenceRecorded(`${where}.inCache`, step.inCache, category);
  for (const field of ["key", "path"] as const)
    same(category, `${where}.inCache.${field}`, step.inCache?.[field], { present: false }, "nothing loaded");
  same(category, `${where}.inCache.inFlight`, step.inCache?.inFlight, false, "nothing loaded");
  same(category, `${where}.inCache.plainProvenance`, step.inCache?.plainProvenance, "none", "nothing loaded");
  same(category, `${where}.evaluations`, step.evaluations, [], "nothing loaded");
}
const TABLE_PROMISE_PRODUCE_FRAME = (() => {
  const lines = HARNESS.split("\n");
  const line = lines.findIndex(text => text.includes('if (kind === "table-promise-refusal") throw new TypeError('));
  if (line < 0) throw new Error("HARNESS is missing the table-promise stand-in throw site");
  const column = lines[line].indexOf("TypeError(") + 1;
  return `    at produce (<dir>/harness.mjs:${line + 1}:${column})`;
})();
function mapTablePromiseTwinStep(where: string, c: StepRec, t: StepRec): StepRec {
  if (!t.error) return t;
  const mappedStack = mapStack(t.error.stack, stack => {
    const lines = stack.split("\n");
    same("twin self-check", `${where}.error.stack`, lines[1], TABLE_PROMISE_PRODUCE_FRAME,
      "first stack frame naming produce in harness.mjs at the stand-in throw site");
    return [lines[0], ...lines.slice(2)].join("\n");
  });
  same("twin self-check", `${where}.error.stack.recorded`,
    typeof t.error.stack === "string" || isStackPair(t.error.stack), true, "the native stand-in stack");
  mapStack(c.error?.stack, stack => {
    if (stack.split("\n").slice(1).some(line => /^\s*at\s+(?:async\s+)?produce(?:\s|\(|$)/.test(line)))
      throw new Unequal("cap", `${where}.error.stack`, c.error!.stack, mappedStack, "no produce frame in cap stack");
    return stack;
  });
  return { ...t, error: { ...t.error, stack: mappedStack } };
}
function compareTablePromiseStep(where: string, c: StepRec, t: StepRec, program: Program) {
  const mapped = mapTablePromiseTwinStep(where, c, t);
  compareStep(where, c, mapped, { as: "producer-aware" }, program);
  for (const field of ["name", "phase", "hooked", "children"] as const)
    same("cap", `${where}.${field}`, c[field], mapped[field]);
  same("cap", `${where}.reads.observer`, c.reads.observer, mapped.reads.observer);
  if (!program.keyed || !mapped.inCache?.path.present) {
    same("cap", `${where}.inCache.path`, c.inCache?.path, mapped.inCache?.path);
    same("cap", `${where}.inCache.plainProvenance`, c.inCache?.plainProvenance, mapped.inCache?.plainProvenance);
  }
  for (const field of ["value", "error"] as const) {
    if (field === "error" && c.error && mapped.error &&
        ["stack", "sourceURL", "position"].some(key => !Object.hasOwn(c.error!, key) || !Object.hasOwn(mapped.error!, key)))
      throw new Unequal("cap", `${where}.${field}`, c[field], mapped[field], "twin");
    if (!Bun.deepEquals(comparisonValue(c[field], mapped[field], `${where}.${field}`), mapped[field]))
      throw new Unequal("cap", `${where}.${field}`, c[field], mapped[field], "twin");
  }
  same("cap", `${where}.hookCalls`, c.hookCalls, [], "table-only protocol");
  const standIns = t.hookCalls.filter(call => call.role === "stand-in");
  same("twin self-check", `${where}.hookCalls`, t.hookCalls, standIns, "only the native stand-in");
  same("twin self-check", `${where}.hookCalls (stage)`,
    standIns.map(({ path, phase, step }) => ({ path, phase, step })),
    standIns.map(() => ({ path: `<dir>/${program.hookFile}`, phase: "reach", step: where })), "the same native reach stage");
  const calls = c.tableCalls.filter(call =>
    ["load", "compiled"].includes(call.fn) && String(call.key).split("?")[0] === `<dir>/${program.hookFile}`);
  same("cap", `${where}.tableCalls (table-only protocol)`,
    calls.map(call => ({ fn: call.fn, key: call.key, user: call.user, text: call.text })),
    standIns.map(call => ({
      fn: "load", key: refPath(program.reach), user: null, text: program.keyed ? call.i : null,
    })), "the native stand-in acquisitions and table protocol");
}
function compareTablePromiseAftermath(runs: Runs, cap: ChildRecord, twin: ChildRecord) {
  same("cap", "log", cap.log, twin.log);
  if (!Bun.deepEquals(cap.unhandled, twin.unhandled))
    throw new Unequal("cap", "unhandled", cap.unhandled, twin.unhandled, "twin");
  same("cap", "settleReads", cap.settleReads, twin.settleReads);
  for (const field of ["exitCode", "signalCode", "stderr"] as const)
    same("cap", field, runs.cap[field], runs.twin[field]);
  const capU = runs["cap-uninstrumented"];
  const twinU = runs["twin-uninstrumented"];
  same("setup", "uninstrumented run.recorded", !!capU && !!twinU, true, "both natural runs");
  same("cap", "uninstrumented run",
    { ...natural(capU!), signalCode: capU!.signalCode, stderr: capU!.stderr },
    { ...natural(twinU!), signalCode: twinU!.signalCode, stderr: twinU!.stderr });
}
/** A request or reach that fails with a decided refusal: a new error, of the decided class and message. */
function decidedRefusal(where: string, c: StepRec, want: ErrorRec) {
  same("cap", `${where}.outcome`, c.outcome === "value" ? "value" : "failed", "failed", "expected");
  same(
    "cap",
    `${where}.error`,
    Object.fromEntries([...ERROR_FIELDS, ...DIAGNOSTIC_FIELDS].map(field => [field, c.error?.[field]])),
    want,
    "expected",
  );
}
/** A payload entry of an object property: its labels and, one level down, its own payload (observations.md §2). */
type Entry = { is?: string[]; payload?: unknown };
const entryOf = (payload: unknown, name: string): Entry | undefined =>
  payload && typeof payload === "object" && name in payload ? (payload as Record<string, Entry>)[name] : undefined;
function relField(step: StepRec, rel: Rel): unknown {
  if (rel.field === "error.is") return step.error?.is;
  if (!rel.path) return step.value?.[rel.field === "value.is" ? "is" : "defaultIs"];
  let at: Entry | undefined = { payload: step.value?.payload };
  for (const name of rel.path) at = entryOf(at?.payload, name);
  return rel.field === "value.defaultIs" ? entryOf(at?.payload, "default")?.is : at?.is;
}
function holds(where: string, step: StepRec, rel: Rel) {
  const field = relField(step, rel);
  if (!Array.isArray(field) || !field.includes(rel.label))
    throw new Unequal(
      "cap",
      `${where}.${rel.field}${rel.path ? `[${rel.path.join(".")}]` : ""}`,
      field ?? { outcome: step.outcome, error: step.error },
      `holds "${rel.label}"`,
      "expected",
    );
}
/**
 * The request's or reach's own answers must not run nor reach the table, and Bun's getter reads match the twin.
 * Table loads of the key have no native counterpart (test limit).
 */
function nothingServed(
  where: string,
  step: StepRec,
  program: Program,
  ownAnswers: HookCall[],
  loads: boolean,
  t: StepRec,
) {
  const answers = ownAnswers
    .filter(call => call.role === "producer" && call.i !== null)
    .map(call => `answer:${call.i}`);
  const ran = step.evaluations.filter(entry =>
    answers.some(answer => entry === answer || entry.startsWith(answer + ":")),
  );
  same("cap", `${where}.evaluations (of its own answer)`, ran, [], "expected");
  same("cap", `${where}.reads.bun`, step.reads.bun, t.reads.bun);
  // An in-flight request's step also holds the binder's re-fetch, whose load its phase's table rule asserts.
  if (loads) same("cap", `${where}.load calls of the key`, targetLoads(step, program).length, 0, "expected");
}

/** Where the lazy-import witnesses' texts call import("fs"): their second line, after `export const later = () => `. */
const LATER_SITE = { line: 2, column: "export const later = () => ".length + 1 };
/**
 * The step a table call belongs to: the step whose request asked for the answer it carries, where that answer was still
 * pending as its step ended, since a pending answer is handed to the table when it settles, whatever step runs then;
 * otherwise the step that ran it.
 */
function ownerOf(cell: Cell, cap: ChildRecord) {
  const prefix = cell.producer === "table-own-over-hook" ? "user" : "answer";
  return (call: TableCall) => {
    const carried =
      call.fn === "load" && Array.isArray(call.user) ? call.user : call.fn === "compiled" ? [call.carries] : [];
    const hook = cap.hookCalls.find(
      hook => hook.role === "producer" && hook.pendingAtEnd && carried.includes(`${prefix}[${hook.i}]`),
    );
    return hook ? hook.step : call.step;
  };
}
function checkTables(cell: Cell, program: Program, cap: ChildRecord) {
  const hookedSteps = new Set(cap.steps.filter(step => step.hooked).map(step => step.name));
  const stepPhase = new Map(cap.steps.map(step => [step.name, step.phase]));
  const ownerOfCall = ownerOf(cell, cap);
  const scope = (at: string) =>
    cap.tableCalls.filter(call => {
      const owner = ownerOfCall(call);
      if (at === "all") return true;
      if (at === "request") return owner === program.request;
      if (at === "hooked") return hookedSteps.has(String(owner));
      // A call that a pending answer moved to its step is of that step's phase, not of the one running as it settled.
      if (at.startsWith("phase:"))
        return (owner === call.step ? call.phase : stepPhase.get(String(owner))) === at.slice(6);
      return owner === at;
    });
  const keyOf = (call: TableCall) => String(call.fn === "record" ? call.path : call.key);
  const tableTexts = (key: string, before: number) =>
    cap.tableCalls
      .filter(
        call =>
          call.seq < before &&
          (call.fn === "load" || call.fn === "compiled") &&
          call.key === key &&
          typeof call.text === "number",
      )
      .map(call => call.text as number);
  // compileCommonJS takes its key's next text number and reports it to no table, so the judge assigns each one the
  // number after the key's earlier texts and never takes it from the build.
  const ownNumbers: number[] = [];
  for (const [i, own] of cap.ownTexts.entries()) {
    const earlier = cap.ownTexts.slice(0, i).flatMap((prior, j) => (prior.key === own.key ? [ownNumbers[j]] : []));
    ownNumbers.push(1 + Math.max(0, ...tableTexts(own.key, own.seq), ...earlier));
  }
  same(
    "cap",
    "ownTexts (each compileCommonJS text takes its key's next number)",
    cap.ownTexts.map(own => own.text),
    ownNumbers,
    "expected",
  );
  const nextText = (key: string, before: number) =>
    1 +
    Math.max(
      0,
      ...tableTexts(key, before),
      ...cap.ownTexts.flatMap((own, i) => (own.seq <= before && own.key === key ? [ownNumbers[i]] : [])),
    );
  const producers = (step: string | null, prefix: string) =>
    cap.hookCalls.filter(call => call.role === "producer" && call.step === step).map(call => `${prefix}[${call.i}]`);
  // Bun reports a text before the record that it makes runs, so a report of an answer's text comes before that text's
  // first run in the log (its first line logs `answer:<i>`), where it runs at all; the twin has no report to compare.
  const reportedFirst = (field: string, reports: TableCall[]) => {
    const late = reports.flatMap(report => {
      const i = /^answer\[(\d+)\]$/.exec(String(report.carries))?.[1];
      const ran = cap.log.findIndex(entry => entry === `answer:${i}` || entry.startsWith(`answer:${i}:`));
      return ran >= 0 && cap.logAt[ran].ord < report.ord ? [`${report.carries}'s report after its text ran`] : [];
    });
    same("cap", `${field} (each report before its text's record runs)`, late, [], "expected");
  };
  for (const calls of [...cell.expected.tables, ...reachTables(cell)]) {
    if ("handoff" in calls) {
      const key = refPath(calls.key);
      const fns = calls.handoff === "keyed" ? ["load", "compiled"] : ["load"];
      for (const step of hookedSteps) {
        const own = cap.tableCalls.filter(
          call => ownerOfCall(call) === step && fns.includes(call.fn) && call.key === key,
        );
        const loads = own.filter(call => call.fn === "load");
        const users = producers(step, "answer");
        const want = users.flatMap((user, n) => {
          const text = calls.handoff === "plain" ? null : loads[n] ? nextText(key, loads[n].seq) : "next";
          const handed = { fn: "load", key, user, text };
          return calls.report
            ? [handed, { fn: "compiled", key, text, carries: user, by: calls.report.by, loader: calls.report.loader }]
            : [handed];
        });
        const got = own.map(call =>
          call.fn === "load"
            ? {
                fn: "load",
                key: call.key,
                user:
                  Array.isArray(call.user) && call.user.includes(users[loads.indexOf(call)])
                    ? users[loads.indexOf(call)]
                    : call.user,
                text: call.text,
              }
            : {
                fn: "compiled",
                key: call.key,
                text: call.text,
                carries: call.carries,
                by: call.by,
                loader: call.loader,
              },
        );
        same("cap", `tableCalls[${step}] (each hook answer handed to the table once)`, got, want, "expected");
        reportedFirst(
          `tableCalls[${step}]`,
          own.filter(call => call.fn === "compiled"),
        );
      }
      continue;
    }
    const actual = scope(calls.at).filter(
      call =>
        calls.fns.includes(call.fn as Fn) &&
        (!calls.key || call.fn === "resolve" || keyOf(call) === refPath(calls.key)),
    );
    const userCursor: Record<string, number> = {};
    let handedUser: unknown = null;
    const want = calls.calls.map((spec, n) => {
      const at = actual[n];
      switch (spec.fn) {
        case "load": {
          let user: unknown = null;
          if (spec.user === "step" || spec.user === "user-step") {
            const step = at ? ownerOfCall(at) : program.request;
            const list = producers(step, spec.user === "step" ? "answer" : "user");
            const cursor = (userCursor[`${step}/${spec.user}`] ??= 0);
            user = list[cursor] ?? `${spec.user === "step" ? "answer" : "user"}[none]`;
            userCursor[`${step}/${spec.user}`]++;
          } else if (spec.user)
            user = `answer[${cap.hookCalls.find(call => call.n === (spec.user as { call: number }).call)?.i ?? "none"}]`;
          const key = refPath(spec.key);
          handedUser = user;
          return {
            fn: "load",
            key,
            user,
            text: spec.text === "next" ? (at ? nextText(key, at.seq) : "next") : spec.text,
            ...(spec.table ? { table: spec.table } : {}),
          };
        }
        case "compiled": {
          const key = refPath(spec.key);
          let carries: unknown = handedUser;
          if (spec.carries === "decision") {
            const step = at ? ownerOfCall(at) : program.request;
            const cursor = (userCursor[`${step}/decision`] ??= 0);
            carries = producers(step, "answer")[cursor] ?? "answer[none]";
            userCursor[`${step}/decision`]++;
          }
          return {
            fn: "compiled",
            key,
            text: spec.text === "next" ? (at ? nextText(key, at.seq) : "next") : spec.text,
            ...(spec.carries ? { carries } : {}),
            by: spec.by,
            loader: spec.loader,
          };
        }
        case "resolve":
          return {
            fn: "resolve",
            specifier: spec.specifier,
            referrer: refPath(spec.referrer),
            mode: spec.mode,
            site: spec.site ? { text: spec.site, ...LATER_SITE } : null,
          };
        case "record":
          return { fn: "record", path: refPath(spec.path), mode: spec.mode, type: spec.type };
        case "require":
          return { fn: "require", key: refPath(spec.key) };
      }
    });
    const got = actual.map((call, n) => {
      switch (call.fn) {
        case "load": {
          const wanted = want[n] as { user?: unknown; table?: string } | undefined;
          const user = Array.isArray(call.user) && call.user.includes(wanted?.user) ? wanted!.user : call.user;
          return { fn: "load", key: call.key, user, text: call.text, ...(wanted?.table ? { table: call.table } : {}) };
        }
        case "compiled": {
          const wanted = want[n] as { carries?: unknown } | undefined;
          return {
            fn: "compiled",
            key: call.key,
            text: call.text,
            ...(wanted && "carries" in wanted ? { carries: call.carries } : {}),
            by: call.by,
            loader: call.loader,
          };
        }
        case "resolve":
          return {
            fn: "resolve",
            specifier: call.specifier,
            referrer: call.referrer,
            mode: call.mode,
            site: call.site ?? null,
          };
        case "record":
          return { fn: "record", path: call.path, mode: call.mode, type: call.type };
        default:
          return { fn: call.fn, key: call.key };
      }
    });
    const field = `tableCalls[${calls.at}${calls.key ? ` of ${refPath(calls.key)}` : ""}]`;
    same("cap", `${field} (${calls.fns.join(", ")})`, got, want, "expected");
    reportedFirst(
      field,
      actual.filter((_, n) => "carries" in want[n]!),
    );
  }
}
/** A reach that its untakenCheck names asks load as given; a reach of a live record asks none (record reuse). */
function reachTables(cell: Cell): Calls[] {
  return (cell.expected.reaches ?? []).flatMap(reach =>
    reach.expected === "record-reuse" || !("calls" in reach) || !reach.calls
      ? []
      : [exact(`reach[${reach.form}]`, ["load"], reach.calls, `K:${cell.slot.file}`)],
  );
}

/**
 * Judges each next reach by the state it meets (observations.md §6). Returns the reaches judged by their own rule,
 * each with the unhandled rejections that rule leaves the cap: a pending answer that a reach's require is refused goes
 * on to Bun's own handling, as natively, so a refused value, a rejection or code that does not parse leaves
 * one and other contents none (§3).
 */
function checkReaches(
  cell: Cell,
  program: Program,
  cap: ChildRecord,
  twin: ChildRecord,
  fileTwin?: ChildRecord,
): { ruled: Map<string, number>; replaced: Set<string> } {
  const ruled = new Map<string, number>();
  const replaced = new Set<string>();
  // A keyed table's own answer: a reach's table calls follow the route rule, not the twin's stand-in.
  const ownTable =
    cell.slot.key !== "plain" && (cell.producer === "table-own" || cell.producer === "table-own-over-hook");
  const nativeHooks: Hooks = ownTable
    ? cell.producer === "table-own"
      ? { as: "none" }
      : { as: "user-hooks" }
    : cell.expected.hooks.as === "phased"
      ? { as: "twin" }
      : cell.expected.hooks;
  const asks = (name: string, c: StepRec, count: number) =>
    same("cap", `${name}.load calls of the key (the route rule)`, targetLoads(c, program).length, count, "expected");
  const reuse = (name: string, form: string, c: StepRec, t: StepRec, gets: Rel[] | "refusal", replacesValue: boolean) => {
    if (gets === "refusal") compareRefusal(name, c, t);
    else for (const r of gets) holds(name, c, r);
    const own = fileTwin ? stepOf(fileTwin, name, "twin self-check") : undefined;
    if (own) {
      same("cap", `${name}.outcome`, c.outcome, own.outcome, "Bun's own read of the file");
      if (gets !== "refusal")
        for (const r of gets) {
          const holdsLabel = (step: StepRec) => {
            const field = relField(step, r);
            return Array.isArray(field) && field.includes(r.label);
          };
          same(
            "cap",
            `${name}.${r.field} holds ${r.label}`,
            holdsLabel(c),
            holdsLabel(own),
            "Bun's own read of the file",
          );
        }
    }
    if (replacesValue) replaced.add(name);
    nothingServed(name, c, program, c.hookCalls, true, own ?? t);
    compareInCache(name, c, t, program);
    same(
      "cap",
      `${name}.hookCalls (count)`,
      c.hookCalls.filter(call => call.role === "producer").length,
      cell.producer === "table-own" ? 0 : t.hookCalls.length,
      cell.producer === "table-own" ? "table-only protocol" : "twin",
    );
    const askedPending =
      form === "require" && cell.mode === "pending" && c.hookCalls.some(call => call.role === "producer");
    ruled.set(name, askedPending && (!accepted(cell.kind) || HANDLING_FAILS.has(cell.kind)) ? 1 : 0);
  };
  for (const reach of cell.expected.reaches ?? []) {
    const name = `reach[${reach.form}]`;
    const c = stepOf(cap, name);
    const t = stepOf(twin, name);
    switch (reach.expected) {
      case "recorded":
        if (cell.expected.family === "U2") compareTablePromiseStep(name, c, t, program);
        else compareStep(name, c, t, nativeHooks, program);
        continue;
      case "keyed-rule":
        // U3: no record was installed, so the reach asks the table again and gets the validator's refusal.
        decidedRefusal(name, c, U3_ERROR);
        compareHooks(name, c, t, { as: "none" }, program);
        asks(name, c, 1);
        ruled.set(name, 0);
        continue;
      case "native-twin":
        compareStep(name, c, t, nativeHooks, program);
        if (reach.asks !== undefined) asks(name, c, reach.asks);
        continue;
      case "observed": {
        // observations.md §6: a record lives when the cap's previous step left K in require.cache, or when K's ES
        // record keeps its evaluation error, which shows as Bun throwing that same error object again; the record-reuse
        // rule then applies in full, hook calls included.
        const previous = cap.steps[cap.steps.indexOf(c) - 1];
        // Where Bun's own read of the file is the twin, it says whether the reach meets the kept error, not the cap.
        const observed = fileTwin ? stepOf(fileTwin, name, "twin self-check") : c;
        const keptError = !!previous && !!observed.error?.is.includes(`${previous.name}.error`);
        if (previous?.inCache?.key.present || keptError) {
          const state: State = keptError
            ? { record: "es-error", label: previous.name, mapped: false }
            : { record: previous.value?.kind === "exports" ? "cjs" : "es", label: previous.name, mapped: true };
          const { entry } = reuseOf(reach.form, state, cell.kind, cell.mode, hookAnswers(cell.producer));
          if (entry.expected === "record-reuse") {
            const replacesValue = entry.gets !== "refusal" && !keptError && entry.hooks === 1;
            reuse(name, reach.form, c, t, entry.gets, replacesValue);
            if (keptError && entry.gets !== "refusal" && !fileTwin) compareRefusal(name, c, t);
          }
        } else {
          compareStep(name, c, t, nativeHooks, program);
          if (ownTable) asks(name, c, 1);
        }
        continue;
      }
      case "record-reuse": {
        // Where the twin's import made a module of its own, as a table's data answer's file twin does or a twin whose
        // pending hook answer the import took, the record that the import reuses carries an alias that no twin can show.
        const twinOwnModule =
          reach.form === "import" &&
          reach.gets !== "refusal" &&
          !reach.gets.every(rel => {
            const field = relField(t, rel);
            return Array.isArray(field) && field.includes(rel.label);
          });
        const replacesValue = reach.gets !== "refusal" && (reach.hooks === 1 || twinOwnModule);
        reuse(name, reach.form, c, t, reach.gets, replacesValue);
      }
    }
  }
  // Bun refuses a reach's own answer before any table where its validator refuses it (KL:455-462, PL:91-97) or where it
  // is a pending answer to a require (expected-results.md §1). Such an answer reaches no table call later either, when
  // it settles during another step, which the reach's own rules do not see.
  if (cell.producer === "hook" || cell.producer === "hook-then-table-null")
    for (const reach of cell.expected.reaches ?? []) {
      if (!refusedOrPendingRequire(cell.kind, cell.mode, reach.form)) continue;
      const name = `reach[${reach.form}]`;
      const own = cap.hookCalls
        .filter(call => call.role === "producer" && call.step === name)
        .map(call => `answer[${call.i}]`);
      const reached = cap.tableCalls.filter(call =>
        own.some(answer => (Array.isArray(call.user) && call.user.includes(answer)) || call.carries === answer),
      );
      same(
        "cap",
        `${name}.answers in table calls (refused at the reach)`,
        reached.map(call => `${call.fn}(${call.key}) during ${call.step}`),
        [],
        "expected",
      );
    }
  return { ruled, replaced };
}
const isOwned = (cell: Cell) => cell.slot.form === "requireWithOwner";

function checkPhases(cell: Cell, program: Program, cap: ChildRecord, twin: ChildRecord) {
  const hooks = cell.expected.hooks;
  if (hooks.as !== "phased") return;
  const hookPath = rv11HookPath(program);
  for (const phase of ["setup", "request", "settlement"] as const) {
    const calls = cap.phases[phase].hookCalls;
    same("cap", `phases.${phase}.hookCalls (count)`, calls.length, hooks[phase], "expected");
    same(
      "cap",
      `phases.${phase}.hookCalls (paths)`,
      calls.map(call => call.path),
      calls.map(hookPath),
      "expected",
    );
    if (hooks.twin) same("cap", `phases.${phase}.hookCalls`, hooksOf(calls), hooksOf(twin.phases[phase].hookCalls));
  }
}

function twinSelfChecks(cell: Cell, program: Program, run: ChildRun) {
  const raw = run.record!;
  const twin = raw;
  same(
    "twin self-check",
    "steps",
    twin.steps.map(step => step.name),
    stepNames(program, cell),
    "expected",
  );
  const hasHook = !!childConfig(cell, program).twinHook;
  for (const op of program.ops) {
    if (!op.s || !op.tw) continue;
    const step = stepOf(twin, op.s, "twin self-check");
    if (op.tw.hooks !== undefined)
      same(
        "twin self-check",
        `${op.s}.hookCalls (count)`,
        step.hookCalls.length,
        hasHook ? op.tw.hooks : 0,
        "expected",
      );
    if (op.tw.evals) same("twin self-check", `${op.s}.evaluations`, step.evaluations, op.tw.evals, "expected");
    if (op.tw.outcome) same("twin self-check", `${op.s}.outcome`, step.outcome, op.tw.outcome, "expected");
  }
  if (cell.expected.hooks.as === "phased") {
    const direct = isDirect(cell.slot);
    const proof = direct && cell.kind === "code-es" && cell.mode === "settled" ? "setup" : "twin self-check";
    const nativeBinds =
      !direct && cell.mode === "settled" && (BINDS.has(cell.kind) || esRequireReference(cell) !== null);
    same("twin self-check", "phases.setup.hookCalls (count)", twin.phases.setup.hookCalls.length, 1, "expected");
    same(
      proof,
      "phases.request.hookCalls (count, twin)",
      twin.phases.request.hookCalls.length,
      nativeBinds ? 2 : 1,
      "expected",
    );
    same(
      "twin self-check",
      "phases.settlement.hookCalls (count)",
      twin.phases.settlement.hookCalls.length,
      0,
      "expected",
    );
  }
}
function setupProof(cell: Cell, program: Program, record: ChildRecord, category: Unequal["category"]) {
  if (program.ops.some(op => op.op === "held"))
    same(
      category,
      "setup",
      record.setup,
      { hookEntered: true, parentSettled: false, probeHookCalls: 0, probeTableCalls: 0 },
      "expected",
    );
  else if (program.ops.some(op => op.op === "direct")) {
    same(category, "setup", record.setup, { hookEntered: true, parentSettled: false }, "expected");
    if (cell.kind === "code-es" && cell.mode === "settled")
      same(
        "setup",
        "phases.request.hookCalls (count: call 2, no re-fetch)",
        record.phases.request.hookCalls.length,
        1,
        "expected",
      );
  }
}
/** The cap's resolve made the key and wrote no map entry for it. */
function madeProof(program: Program, capRaw: ChildRecord) {
  const made = program.ops.find(op => op.op === "make" && op.by === "resolve");
  if (made) same("setup", "setup.made", capRaw.setup.made, { asked: [refPath(made.x!)], mapEntry: false }, "expected");
}
function checkSetAside(cell: Cell, program: Program, runs: Runs, cap: ChildRecord, twin: ChildRecord) {
  const aside = cell.expected.setAside!;
  const where = program.request;
  const c = stepOf(cap, where);
  const t = stepOf(twin, where);
  if (aside.refused) {
    compareRefusal(where, c, t);
    if (cell.expected.getterOrder) {
      const order = (record: ChildRecord) => record.log.filter(entry => /^(hook|read|microtask):/.test(entry));
      same("cap", "log (hook calls, getter reads and microtasks, in order)", order(cap), order(twin));
    }
    if (!aside.inFlight) compareHooks(where, c, t, { as: "twin" }, program);
    nothingServed(where, c, program, c.hookCalls, true, t);
    compareInCache(where, c, t, program);
    // A pending require's value goes on to Bun's own handling, so its aftermath is the twin's (compareAftermath).
    if (!aside.pendingRequire) {
      same("cap", "unhandled", unhandledOf(cap), unhandledOf(twin));
      compareNatural(runs);
    }
    if (aside.inFlight)
      compareStep("step[probe]", stepOf(cap, "step[probe]"), stepOf(twin, "step[probe]"), { as: "twin" }, program);
    return;
  }
  if (aside.inFlight) {
    // The binder's re-fetch (call 3, R) makes the key's one record; call 1's and call 2's texts never run.
    const [own, refetch] = cap.phases.request.hookCalls;
    same("cap", `${where}.value.kind`, c.value?.kind, "namespace", "expected");
    if (program.refetch)
      same("cap", `${where}.value.ownKeys`, c.value?.ownKeys, ["later", "Symbol(Symbol.toStringTag)"], "expected");
    else {
      const payload = c.value?.payload;
      const exported = payload && typeof payload === "object" && "default" in payload ? payload.default : undefined;
      same(
        "cap",
        `${where}.value.payload.default`,
        exported,
        { is: [], payload: { from: `answer ${refetch?.i}` } },
        "expected",
      );
    }
    holds("step[probe]", stepOf(cap, "step[probe]"), rel(`${where}.value`, "value.is"));
    const count = (entry: string) => cap.log.filter(e => e === entry).length;
    same(
      "cap",
      "log (R's text once, call 1's and call 2's never)",
      [count(`answer:${refetch?.i}`), count("answer:1"), count("answer:2")],
      [1, 0, 0],
      "expected",
    );
    nothingServed(where, c, program, own ? [own] : [], false, t);
    compareInCache(where, c, t, program);
    // The lazy-import witness: R's later() gives Bun's own node:fs namespace, as the twin's does.
    if (program.ops.some(op => op.op === "later")) {
      const [later, twinLater] = [stepOf(cap, "step[later]"), stepOf(twin, "step[later]")];
      same("cap", "step[later].outcome", later.outcome, twinLater.outcome);
      same("cap", "step[later].value.kind", later.value?.kind, twinLater.value?.kind);
    }
  } else {
    for (const r of aside.gets ?? []) holds(where, c, r);
    for (const r of aside.error ?? []) holds(where, c, r);
    if (cell.slot.form === "import" && cell.slot.fetch !== "sync-dependency")
      same("cap", `${where}.value.kind`, c.value?.kind, "namespace", "expected");
    compareHooks(where, c, t, { as: "twin" }, program);
    nothingServed(where, c, program, c.hookCalls, true, t);
    compareInCache(where, c, t, program);
  }
  // Where the twin's first fetch is superseded too, the rejections are the twin's (judge, compareAftermath).
  if (cell.expected.superseded === "twin") return;
  same("cap", "unhandled", unhandledOf(cap), unhandledOf(twin));
  compareNatural(runs);
}

const OWN_KEYS: Record<string, Ref[]> = {
  "O19-owned-first-self-require/hook/settled/code-es": ["K:v.cjs"],
  "O19-owned-cycle/no-hook/settled/no-hook": ["K:a.cjs", "K:b.cjs"],
  "O19-owned-cycle-own-module/no-hook/settled/no-hook": ["K:a.cjs", "K:b.cjs", "K:a.cjs"],
  "O19-owned-cycle-own-module-throw/no-hook/settled/no-hook": ["K:a.cjs", "K:b.cjs", "K:a.cjs", "K:a.cjs"],
};

function checkWitness(cell: Cell, capRaw: ChildRecord) {
  const keys = OWN_KEYS[cell.id];
  if (keys) same("cap", "loadKey calls", capRaw.loadKeyCalls, keys.map(refPath), "expected");
}

function judge(cell: Cell, program: Program, runs: Runs) {
  const missing = noRecord({ twin: runs.twin, cap: runs.cap });
  if (missing) throw missing;
  twinSelfChecks(cell, program, runs.twin);
  const twin = expectedRv11Twin(cell, program, runs.twin.record!, runs["message-twin"]);
  setupProof(cell, program, twin, "setup");
  const capRaw = runs.cap.record!;
  const cap = structuredClone(capRaw);
  if (GRAPH_FRAME_CELLS[cell.id])
    for (const record of [twin, cap])
      for (const step of record.steps)
        if (step.error) step.error = { ...step.error, stack: graphFramesOf(step.error.stack) };
  // Each step's table calls are the ones it owns, so a reach's rules count a pending answer's calls where it was asked.
  const owner = ownerOf(cell, cap);
  for (const step of cap.steps) step.tableCalls = cap.tableCalls.filter(call => owner(call) === step.name);
  setupProof(cell, program, cap, "setup");
  madeProof(program, capRaw);
  if (program.keyOfStep) {
    const calls = cap.tableCalls.filter(call => call.fn === "keyOf");
    same("setup", "tableCalls.keyOf", calls.map(call => call.path), [refPath(`P:${program.hookFile}`)],
      "owned options.paths resolves ./v.mjs, not the table's answered entry.mjs");
  }
  if (program.otherRequested)
    same(
      "setup",
      "loadKeyCalls",
      capRaw.loadKeyCalls,
      [refPath(program.otherRequested)],
      "one OwnedLoad, of the other requested key, which serves the hook file's key",
    );
  const e = cell.expected;
  const names = stepNames(program, cell).filter(name => !name.startsWith("reach["));
  const request = () => [stepOf(cap, program.request), stepOf(twin, program.request)] as const;
  const allSteps = (inCache = true) => {
    for (const name of names) compareStep(name, stepOf(cap, name), stepOf(twin, name), e.hooks, program, inCache);
  };
  const refusedU4 = cell.kind !== "no-hook" && (cell.mode === "pending" || !accepted(cell.kind));
  let aftermath = true;
  switch (e.family) {
    case "native":
    case "file":
    case "U9":
    case "U10":
      allSteps();
      checkPhases(cell, program, cap, twin);
      break;
    case "U2": {
      const [c, t] = request();
      const outcome = program.ops.find(op => op.s === program.request)?.op === "import" ? "rejection" : "throw";
      tablePromiseRefusal(program.request, c, outcome, "cap");
      tablePromiseRefusal(program.request, t, outcome, "twin self-check");
      same("twin self-check", `${program.request}.hookCalls (count)`, t.hookCalls.length, 1,
        "a synchronous native stand-in throw at the same request stage");
      compareHooks(program.request, c, t, { as: "producer-aware" }, program);
      same("twin self-check", `${program.request}.hookCalls (stage)`,
        t.hookCalls.map(({ path, role, phase, step }) => ({ path, role, phase, step })),
        [{ path: `<dir>/${program.hookFile}`, role: "stand-in", phase: "request", step: program.request }],
        "a synchronous native stand-in at the same request stage");
      same("cap", `${program.request}.hookCalls`, c.hookCalls, [], "table-only protocol");
      same("cap", `${program.request}.reads`, c.reads, t.reads);
      break;
    }
    case "U3": {
      aftermath = false;
      const [c] = request();
      decidedRefusal(program.request, c, U3_ERROR);
      same(
        "cap",
        "log (no text of the answer evaluated)",
        cap.log.filter(entry => entry.startsWith("answer:")),
        [],
        "expected",
      );
      compareHooks(program.request, c, c, { as: "none" }, program);
      break;
    }
    case "U4":
    case "M2":
      if (refusedU4) {
        const [c, t] = request();
        compareRefusal(program.request, c, t);
        compareHooks(program.request, c, t, e.hooks, program);
        compareInCache(program.request, c, t, program);
      } else allSteps();
      break;
    case "step-refusal": {
      aftermath = cell.mode === "pending";
      const [c, t] = request();
      compareRefusal(program.request, c, t);
      compareHooks(program.request, c, t, { as: "twin" }, program);
      compareInCache(program.request, c, t, program);
      checkPhases(cell, program, cap, twin);
      if (inFlight(cell.slot))
        compareStep("step[probe]", stepOf(cap, "step[probe]"), stepOf(twin, "step[probe]"), { as: "twin" }, program);
      break;
    }
    case "set-aside":
      aftermath = !!e.setAside?.pendingRequire;
      checkPhases(cell, program, cap, twin);
      checkSetAside(cell, program, runs, cap, twin);
      break;
    // Official Bun has no requireStep, so no native run is the eager request's reference: requireStep's own hook call
    // and the standing record's value are its expectation.
    case "map-first": {
      compareStep("step[0]", stepOf(cap, "step[0]"), stepOf(twin, "step[0]"), { as: "twin" }, program);
      const [c] = request();
      same("cap", `${program.request}.outcome`, c.outcome, "value", "expected");
      holds(program.request, c, rel("step[0].value", "value.is"));
      compareHooks(program.request, c, c, e.hooks, program);
      break;
    }
    case "set-aside-direct":
    case "set-aside-held": {
      aftermath = false;
      checkPhases(cell, program, cap, twin);
      const importStep = e.family === "set-aside-held" ? "step[probe]" : "step[import]";
      if (e.family === "set-aside-held")
        compareStep("step[parent]", stepOf(cap, "step[parent]"), stepOf(twin, "step[parent]"), e.hooks, program);
      const c = stepOf(cap, "step[require]");
      compareStep("step[require]", c, stepOf(twin, "step[require]"), e.hooks, program);
      const call1 = cap.hookCalls.find(call => call.n === 1)?.i;
      const call2 = cap.hookCalls.find(call => call.n === 2)?.i;
      holds("step[require]", c, rel(`answer[${call2}].default`, "value.is"));
      // A late answer that Bun's handling fails, at the fetch or when its object module evaluates, fails the import as
      // the twin's fails, so no record is taken. Otherwise the import takes the load's one record, so its default is the
      // entry's exports (R1, spec line 36).
      const imported = stepOf(cap, importStep);
      const twinImported = stepOf(twin, importStep);
      const lateFails = LATE_FAILS_CJS.has(program.first ?? "code-es");
      if (lateFails) compareRefusal(importStep, imported, twinImported);
      else holds(importStep, imported, rel("step[require].value", "value.defaultIs"));
      compareInCache(importStep, imported, twinImported, program);
      const secondObject = cap.steps.filter(step =>
        step.value?.is.some(name => name === `answer[${call1}]` || name === `answer[${call1}].default`),
      );
      same(
        "cap",
        "steps whose value is call 1's answer (no second object)",
        secondObject.map(step => step.name),
        [],
        "expected",
      );
      same(
        "cap",
        "log (call 1's answer set aside)",
        cap.log.filter(entry => entry === `answer:${call1}`),
        [],
        "expected",
      );
      same("cap", "unhandled", unhandledOf(cap), unhandledOf(twin));
      compareNatural(runs);
      break;
    }
    case "witness":
      allSteps();
      checkWitness(cell, capRaw);
      break;
  }
  checkTables(cell, program, capRaw);
  let fileTwin: ChildRecord | undefined;
  if (fileTwinOf(cell, program)) {
    const run = runs["file-twin"];
    same("twin self-check", "file-twin.recorded", !!run?.record, true, "Bun's own read of the file, with no hook");
    same("twin self-check", "file-twin.exitCode", run?.exitCode, 0, "a clean official-Bun exit");
    fileTwin = run!.record!;
  }
  const { ruled, replaced } = checkReaches(cell, program, cap, twin, fileTwin);
  const reference = cjsImportReference(cell);
  let recordTwin: ChildRecord | undefined;
  if (reference) {
    const run = runs["record-twin"];
    same("twin self-check", "record-twin.recorded", !!run?.record, true, "a native import without a hook");
    same("twin self-check", "record-twin.exitCode", run?.exitCode, 0, "a clean official-Bun exit");
    recordTwin = expectedRv11Twin(cell, program, run!.record!);
    const before = runs.stops?.[reference.previous];
    same("twin self-check", "record-twin.previous.recorded",
      !!before?.twin.record?.terminalCache && !!before?.recordTwin?.record?.terminalCache, true,
      "both native runs stopped before the reuse import");
    const hookedCache = before!.twin.record!.terminalCache!;
    const unhookedCache = before!.recordTwin!.record!.terminalCache!;
    same("twin self-check", "record-twin.previous.cache", unhookedCache, hookedCache,
      "the same complete standing record before the no-hook import");
    same("twin self-check", "record-twin.previous.loaded", unhookedCache.key.loaded, true,
      "a standing CommonJS record, not a materialized ES namespace");
    same("twin self-check", "record-twin.previous.exports.kind", unhookedCache.key.exports?.kind,
      cell.kind === "obj-esm-null" ? "null" : "exports");
    const ordered = stepNames(program, cell);
    for (const name of ordered.slice(ordered.indexOf(reference.before))) {
      const native = stepOf(recordTwin, name, "twin self-check");
      const actual = stepOf(cap, name);
      if (native.value)
        for (const field of ["kind", "is", "defaultIs", "ownKeys", "payload"] as const)
          same("cap", `${name}.value.${field}`, actual.value?.[field], native.value[field],
            "official Bun importing the same standing CommonJS record without a hook");
    }
  }
  if (esRequireReference(cell)) {
    for (const native of twin.steps) {
      const actual = stepOf(cap, native.name);
      if (native.value)
        for (const field of ["kind", "is", "defaultIs", "ownKeys", "payload"] as const)
          same("cap", `${native.name}.value.${field}`, actual.value?.[field], native.value[field],
            "official Bun, same steps and hook, without __esModule on the require");
    }
  }
  if (e.family !== "U3") {
    const orderedSteps = stepNames(program, cell);
    const replacedUpTo = (stepName: string) => {
      const index = orderedSteps.indexOf(stepName);
      return new Set([...replaced].filter(name => {
        const at = orderedSteps.indexOf(name);
        return at >= 0 && at <= index;
      }));
    };
    // R1 (spec line 36): the import that a set-aside settles takes the load's one record, so the entry's
    // exports is that import's default (3a7dab96 item 2). The hooked twin holds a second record, so the alias comes
    // from R1 and the steps the twin settled, never from the cap.
    const r1Import = (name: string) =>
      e.family === "set-aside-direct" || e.family === "set-aside-held"
        ? name.endsWith("[import]") || name === "step[probe]"
        : e.family === "set-aside" &&
          !reference &&
          !e.setAside?.refused &&
          !!e.setAside?.gets?.some(r => r.field === "value.defaultIs" && !r.path) &&
          name === program.request;
    const r1Aliases = (record: ChildRecord) =>
      LATE_FAILS_CJS.has(program.first ?? "code-es")
        ? []
        : record.steps
            .filter(step => r1Import(step.name) && step.outcome === "value")
            .map(step => `${step.name}.default`);
    const recordedAt = keyRecordedAt(cell, program);
    const compareCache = (
      snapshot: string,
      where: string,
      cCache: TerminalCacheRec | undefined,
      tCache: TerminalCacheRec | undefined,
      rep: ReadonlySet<string>,
      aliases: readonly string[],
    ) =>
      compareFullCache(
        where,
        cCache,
        tCache,
        recordedAt(snapshot),
        program,
        recordTwin || esRequireReference(cell) ? new Set() : rep,
        aliases,
      );
    for (const stopStep of rv11StopSteps(cell, program)) {
      const pair = runs.stops?.[stopStep];
      const twinStop = reference ? pair?.recordTwin : pair?.twin;
      same("setup", `${stopStep}.stopChild.recorded`, !!pair?.cap?.record, true, "a cap stop child for this earlier step");
      same("twin self-check", `${stopStep}.stopChild.recorded`, !!twinStop?.record, true, "a twin stop child for this earlier step");
      same("setup", `${stopStep}.stopChild.exitCode`, pair!.cap.exitCode, 0, "the cap stopped cleanly");
      same("twin self-check", `${stopStep}.stopChild.exitCode`, twinStop!.exitCode, 0, "the twin stopped cleanly");
      same("setup", `${stopStep}.stopChild.stopAt`, pair!.cap.record!.stopAt, stopStep, "the requested stop step");
      same("twin self-check", `${stopStep}.stopChild.stopAt`, twinStop!.record!.stopAt, stopStep, "the requested stop step");
      const stopCap = pair!.cap.record!.terminalCache;
      const stopTwin = twinStop!.record!.terminalCache;
      compareCache(
        stopStep,
        `${stopStep}.inCache`,
        stopCap,
        stopTwin,
        replacedUpTo(stopStep),
        r1Aliases(twinStop!.record!),
      );
      if (e.family === "U2" && (!program.keyed || !stopTwin?.path.present)) {
        same("cap", `${stopStep}.inCache.path`, stopCap?.path, stopTwin?.path);
        same("cap", `${stopStep}.inCache.plainProvenance`, stopCap?.plainProvenance, stopTwin?.plainProvenance);
      }
      const mainCap = stepOf(cap, stopStep).inCache!;
      const mainTwin = stepOf(recordTwin ?? twin, stopStep).inCache!;
      same("setup", `${stopStep}.stopChild.presence`,
        { key: stopCap!.key.present, path: stopCap!.path.present, inFlight: stopCap!.inFlight },
        { key: mainCap.key.present, path: mainCap.path.present, inFlight: mainCap.inFlight },
        "main run presence observation");
      same("twin self-check", `${stopStep}.stopChild.presence`,
        { key: stopTwin!.key.present, path: stopTwin!.path.present, inFlight: stopTwin!.inFlight },
        { key: mainTwin.key.present, path: mainTwin.path.present, inFlight: mainTwin.inFlight },
        "main run presence observation");
    }
    compareCache(
      "terminalCache",
      "terminalCache",
      cap.terminalCache,
      (recordTwin ?? twin).terminalCache,
      replaced,
      r1Aliases(recordTwin ?? twin),
    );
    if (e.family === "U2" && (!program.keyed || !twin.terminalCache?.path.present)) {
      same("cap", "terminalCache.path", cap.terminalCache?.path, twin.terminalCache?.path);
      same("cap", "terminalCache.plainProvenance", cap.terminalCache?.plainProvenance, twin.terminalCache?.plainProvenance);
    }
  }
  if (isOwned(cell)) {
    const childrenTwin = recordTwin ?? twin;
    const rep = recordTwin || esRequireReference(cell) ? new Set<string>() : replaced;
    const unaliased = (children: unknown) =>
      Array.isArray(children)
        ? children.map(child => ({ ...child, exportsIs: filterReplacedLabels(child.exportsIs, rep) }))
        : children;
    for (const step of childrenTwin.steps)
      if (step.children !== undefined)
        same("cap", `${step.name}.children`, unaliased(stepOf(cap, step.name).children), unaliased(step.children));
  }
  if (e.superseded) compareSettlement(cell, cap, twin);
  const sameOperation = cell.producer !== "table-own" && e.family !== "U2" && e.family !== "U3";
  if (e.family === "U2") compareTablePromiseAftermath(runs, cap, twin);
  else if (aftermath) compareAftermath(runs, cap, twin, ruled, true, sameOperation);
  else if (e.superseded === "twin") compareAftermath(runs, cap, twin, ruled, false, sameOperation);
}

function writeRecord(dir: string, cell: Cell, name: string, content: unknown) {
  const file = join(dir, `${cell.id}.${name}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(content, null, 1) + "\n");
}

async function runCell(cell: Cell) {
  const program = cell.slot.program(cell);
  const config = childConfig(cell, program);
  const twinExe = await officialTwinExe();
  const jobs: [string, () => Promise<ChildRun>][] = [
    ["twin", () => runChild(twinExe, childFiles(program, "twin", config), "twin", false)],
    ["cap", () => runChild(harness().bunExe(), childFiles(program, "cap", config), "cap", false)],
  ];
  const referenceConfig = recordReferenceConfig(cell, program);
  if (referenceConfig)
    jobs.push(["record-twin", () => runChild(twinExe, childFiles(program, "twin", referenceConfig), "twin", false)]);
  const fileTwin = fileTwinOf(cell, program);
  if (fileTwin)
    jobs.push([
      "file-twin",
      () => runChild(twinExe, childFiles(fileTwin.program, "twin", fileTwin.config), "twin", false),
    ]);
  if (uninstrumentedPair(cell))
    jobs.push(
      ["twin-uninstrumented", () => runChild(twinExe, childFiles(program, "twin", config), "twin", true)],
      ["cap-uninstrumented", () => runChild(harness().bunExe(), childFiles(program, "cap", config), "cap", true)],
    );
  const stopSteps = rv11StopSteps(cell, program);
  for (const stopAt of stopSteps) {
    const stopConfig = { ...config, stopAt };
    jobs.push(
      [`stop.${stopAt}.twin`, () => runChild(twinExe, childFiles(program, "twin", stopConfig), "twin", false)],
      [`stop.${stopAt}.cap`, () => runChild(harness().bunExe(), childFiles(program, "cap", stopConfig), "cap", false)],
    );
    if (referenceConfig)
      jobs.push([`stop.${stopAt}.record-twin`, () => runChild(twinExe, childFiles(program, "twin", { ...referenceConfig, stopAt }), "twin", false)]);
  }
  const results: Record<string, ChildRun> = {};
  if (process.env.HOOK_MATRIX_SERIAL) for (const [name, job] of jobs) results[name] = await job();
  else (await Promise.all(jobs.map(([, job]) => job()))).forEach((run, n) => (results[jobs[n][0]] = run));
  if (pendingMessageSteps(cell, program, results.twin?.record ?? undefined).length) {
    results["message-twin"] = await runChild(twinExe, pendingMessageRecipe(cell.id), "twin", false);
    jobs.push(["message-twin", async () => results["message-twin"]]);
  }
  await observeFullStacks(results);
  const runs: Runs = {
    twin: results.twin,
    cap: results.cap,
    ...(results["message-twin"] ? { "message-twin": results["message-twin"] } : {}),
    ...(results["record-twin"] ? { "record-twin": results["record-twin"] } : {}),
    ...(results["file-twin"] ? { "file-twin": results["file-twin"] } : {}),
    ...(results["twin-uninstrumented"] ? { "twin-uninstrumented": results["twin-uninstrumented"] } : {}),
    ...(results["cap-uninstrumented"] ? { "cap-uninstrumented": results["cap-uninstrumented"] } : {}),
    ...(stopSteps.length
      ? {
          stops: Object.fromEntries(stopSteps.map(stepName => [
            stepName,
            {
              twin: results[`stop.${stepName}.twin`],
              cap: results[`stop.${stepName}.cap`],
              ...(results[`stop.${stepName}.record-twin`] ? { recordTwin: results[`stop.${stepName}.record-twin`] } : {}),
            },
          ])),
        }
      : {}),
  };
  const records = process.env.HOOK_MATRIX_RECORDS;
  if (records) for (const [name] of jobs) writeRecord(records, cell, name, results[name]);
  const { failure } = recordedFailure(
    results,
    () => judge(cell, program, runs),
    () => twinSelfChecks(cell, program, runs.twin),
    { exactStack: exactStackCell("rv11", cell.id), releaseDiagnosticsPassed: releaseDiagnosticsPassedFor("rv11", cell.id) },
  );
  if (records)
    writeRecord(records, cell, "verdict", {
      id: cell.id,
      pass: !failure,
      ...(failure
        ? {
            category: failure.category,
            field: failure.field,
            cap: failure.got,
            want: failure.want,
            message: failure.message,
          }
        : {}),
    });
  if (failure) throw failure;
}

/** Registers one test per cell of `capability`, named `hook answer [<cell id>]`. */
export function hookAnswerCells(capability: string) {
  for (const cell of cells)
    if (cell.slot.capability === capability) test.concurrent(`hook answer [${cell.id}]`, () => runCell(cell));
}

/** The decided errors and each cell's twin hook, for the check that compares this module with the design. */
export const hookAnswerRules = {
  U3_ERROR,
  twinRole: (cell: Cell) => childConfig(cell, cell.slot.program(cell)).twinHook?.role ?? null,
};

// ---------- The record matrix: requests that reach a record that a `require` placed ----------
//
// Three families of generated cells, each named
// `record matrix [<family>/<route>/<key>/<table>/<state>/<decision>/<error>/<file>]`:
// - `own`: a `require` whose own fetch reaches the record that it placed, while an import of the key waits on a user
//   hook's first call (a static import of a parent, so the key's entry is Fetching). The require is Bun's own (R13),
//   requireUnderKey's step (U13), requireWithOwner's loadKey (O19-step), or a saved builtin extension
//   handler called with a record that a replaced handler finished (SB).
// - `meet`: another request, an import or a `require`, meets a record that a `require` placed, in each of its states.
// - `native`: Bun's own paths, no load and no table, with and without user hooks: the twin program of each other
//   scenario, run on the build under test.
// Every twin runs on official Bun 1.4.5 (BUN_LOADER_TWIN_EXE), never on the build under test, whose own paths share the
// code that a load changes. The cap must equal the twin field by field, which pairs of the values it reaches are one
// object included (`identity`). The rulings decide two things instead: the value of an import that record reuse
// answers and the record it is (`record-reuse`), and the table's `load` and `compiled` calls once the cell's request
// starts (`recordMatrixCalls`). Record reuse holds only for a key that a load made by the time the reach is answered:
// a cell keeps the label only where the cap's calls show a table answer for the key or a `bun:loader` function given
// it before then. A failure that only a table can cause, a throw of `load` or `compiled`, has as its twin the same
// request failing natively with the same error at the next user hook call that it makes.

type RecordFamily = "own" | "meet" | "native";
type RecordTable = "live" | "dropped" | "hook-drops" | "load-drops";
// `finished-loaded` and `finished-unloaded`: a replaced Module._extensions handler that does not delegate finished the
// record and set `module.loaded` to true or to false itself. `waiting-mocked` and `finished-mocked`: mock.module() of
// the key while that handler runs, or once it finished. `waiting-handler`: an own require's record waits while such a
// handler is the one Bun's own `require` of the file calls. `user-filled`: user code made a record, marked it loaded,
// ran the file's body in it itself and put it in require.cache, as a loader that runs a walk's CommonJS body does;
// `user-filled-required` then requires the key; `user-loaded`: user code made a record with exports of its own and
// marked it loaded; `user-unloaded`: the same record, not marked loaded. `imported-mocked`: an import of the key, then
// mock.module() of it.
type RecordState =
  | "none"
  | "waiting"
  | "waiting-handler"
  | "waiting-mocked"
  | "filled"
  | "finished"
  | "finished-loaded"
  | "finished-unloaded"
  | "finished-mocked"
  | "imported-mocked"
  | "body"
  | "own-read"
  | "loaded-false"
  | "user-filled"
  | "user-filled-required"
  | "user-loaded"
  | "user-unloaded";
type RecordDecision = "table-null" | "table-own" | "no-hook" | "hook-settled" | "hook-pending" | "hook-rejects";
type RecordError = "none" | "load-throws" | "compiled-throws";
// When the cell makes the key: `made`, before the request (on O19, the owner's resolve in it); `unmade`, never, so
// only a route's own `require` can (requireUnderKey on U13 and O19-step); or by runText during an own `require`, from
// `table.require` or from the CommonJS body, or after it, before the import in flight is answered.
type RecordKey = "made" | "unmade" | "made-in-table-require" | "made-in-body" | "made-after-require";
interface RecordCell {
  id: string;
  family: RecordFamily;
  route: string;
  key: RecordKey;
  table: RecordTable;
  state: RecordState;
  decision: RecordDecision;
  error: RecordError;
  file: string;
  label: "record-reuse" | null;
  /** A native cell's scenario: the cell whose twin program it runs as its cap. */
  of?: RecordCell;
}

const hookDecides = (decision: RecordDecision) => decision.startsWith("hook-");
const refusedDecision = (decision: RecordDecision) => decision === "hook-pending" || decision === "hook-rejects";
const bodyless = (state: RecordState) =>
  state === "finished" ||
  state === "finished-loaded" ||
  state === "finished-unloaded" ||
  state === "waiting" ||
  state === "loaded-false";

// Files of every other loader that an own route's fetch reaches, and a file of an unknown extension, which Bun's own
// import reads with its file loader and Bun's own `require` compiles as TypeScript. A bunfig maps `.png` to the file
// loader.
const OTHER_FILES = [
  "subject.json",
  "subject.jsonc",
  "subject.toml",
  "subject.yaml",
  "subject.txt",
  "subject.png",
  "subject.wasm",
  "subject.dat",
];
// The loader of a table's own answer for a data file whose value its text gives. Bun's validator accepts no jsonc or
// text loader in an answer.
const DATA_LOADERS: Record<string, string> = {
  ".json": "json",
  ".toml": "toml",
  ".yaml": "yaml",
};
const extensionOf = (file: string) => file.slice(file.lastIndexOf("."));
// requireUnderKey's routes: it makes the key as it starts, and reads a data file itself, asking no `load`.
const STEP_ROUTES = new Set(["U13", "O19-step"]);
const OWN_ROUTES: Record<
  string,
  { tables: RecordTable[]; keys: RecordKey[]; files: string[]; fill: boolean; other: string[] }
> = {
  R13: {
    tables: ["live", "dropped", "hook-drops", "load-drops"],
    keys: ["made", "unmade"],
    files: ["subject.cjs", "subject.mjs"],
    fill: true,
    other: OTHER_FILES,
  },
  // requireUnderKey refuses a file's own CommonJS body before any fetch and needs a live table; requireStep asks the
  // hooks before the module is placed, so no hook call can fill it.
  U13: {
    tables: ["live", "load-drops"],
    keys: ["made", "unmade"],
    files: ["subject.js"],
    fill: false,
    other: OTHER_FILES,
  },
  // The owner's table.resolve makes the key.
  "O19-step": { tables: ["live"], keys: ["made"], files: ["subject.js"], fill: false, other: OTHER_FILES },
  // With no live table the saved builtin is Bun's own handler on the plain path, whose entry is not the key's. Of the
  // other files only JSON has a saved builtin handler.
  SB: { tables: ["live"], keys: ["made", "unmade"], files: ["subject.js"], fill: false, other: ["subject.json"] },
};
const OWN_DECISIONS: Record<RecordTable, RecordDecision[]> = {
  live: ["table-null", "table-own", "hook-settled", "hook-pending", "hook-rejects"],
  dropped: ["no-hook", "hook-settled", "hook-pending", "hook-rejects"],
  // A user onLoad hook must answer an object, so a hook that drops the table also decides.
  "hook-drops": ["hook-settled"],
  // `load` drops its own table in the require's own fetch and answers null.
  "load-drops": ["table-null"],
};
// A throw needs a table call in the request, which a refused or rejected hook answer never reaches; a `compiled` throw
// needs a reported text, which a text that `load` answered itself is not.
function ownErrors(table: RecordTable, decision: RecordDecision): RecordError[] {
  if (table !== "live" || refusedDecision(decision)) return ["none"];
  return decision === "table-own" ? ["none", "load-throws"] : ["none", "load-throws", "compiled-throws"];
}
// An import meets a made key's live record through record reuse, which asks no table; an unmade key's import asks
// `load` whatever the record. A JSON record takes no CommonJS text of a table's own.
function meetDecisions(key: RecordKey, state: RecordState): RecordDecision[] {
  if (state === "filled") return ["hook-settled", "hook-pending", "hook-rejects"];
  if (key === "made" && state !== "none") return ["no-hook", "hook-settled", "hook-pending", "hook-rejects"];
  if (state === "own-read") return ["table-null", "hook-settled", "hook-pending", "hook-rejects"];
  return ["table-null", "table-own", "hook-settled", "hook-pending", "hook-rejects"];
}
// A table's own answer to the setup's require makes the key, whose record every later request then meets as a made
// key's (`loadUnderTable`), so record reuse asks the table nothing.
const madeBeforeRequest = (key: RecordKey, state: RecordState, decision: RecordDecision) =>
  key === "made" || (decision === "table-own" && (state === "body" || state === "loaded-false"));
// A pending answer's table call comes after the answer settles, which the cell does not vary.
function meetErrors(key: RecordKey, state: RecordState, decision: RecordDecision): RecordError[] {
  const asks =
    (!madeBeforeRequest(key, state, decision) || state === "none") &&
    decision !== "no-hook" &&
    decision !== "hook-rejects";
  if (!asks || decision === "hook-pending") return ["none"];
  const reports = decision === "hook-settled" || (decision === "table-null" && state === "none");
  return reports ? ["none", "load-throws", "compiled-throws"] : ["none", "load-throws"];
}

const recordCells: RecordCell[] = [];
function addRecordCell(cell: Omit<RecordCell, "id" | "label">) {
  const id = [cell.family, cell.route, cell.key, cell.table, cell.state, cell.decision, cell.error, cell.file].join(
    "/",
  );
  const full: RecordCell = { ...cell, id, label: null };
  full.label = recordLabel(full);
  recordCells.push(full);
}
for (const [route, spec] of Object.entries(OWN_ROUTES))
  for (const key of spec.keys)
    for (const table of spec.tables)
      for (const decision of OWN_DECISIONS[table])
        for (const filled of spec.fill && hookDecides(decision) ? [false, true] : [false])
          for (const error of ownErrors(table, decision))
            for (const file of spec.files)
              addRecordCell({
                family: "own",
                route,
                key,
                table,
                state: route === "SB" ? "finished" : filled ? "filled" : "waiting",
                decision,
                error,
                file,
              });
for (const key of ["made", "unmade"] as const)
  for (const state of ["none", "body", "own-read", "finished", "waiting", "loaded-false", "filled"] as const) {
    const file = state === "own-read" ? "subject.json" : "subject.cjs";
    for (const decision of meetDecisions(key, state))
      for (const error of meetErrors(key, state, decision))
        addRecordCell({ family: "meet", route: "import", key, table: "live", state, decision, error, file });
    // A record in Bun's require map answers a `require` before any hook or table.
    if (state !== "none" && state !== "filled")
      addRecordCell({
        family: "meet",
        route: "require",
        key,
        table: "live",
        state,
        decision: "no-hook",
        error: "none",
        file,
      });
  }

// A replaced handler that does not delegate and sets `module.loaded` itself, then an import that no hook decides, of a
// data file and of a CommonJS file.
for (const key of ["made", "unmade"] as const)
  for (const state of ["finished-loaded", "finished-unloaded"] as const)
    for (const file of ["subject.json", "subject.cjs"])
      addRecordCell({
        family: "meet",
        route: "import",
        key,
        table: "live",
        state,
        decision: key === "made" ? "no-hook" : "table-null",
        error: "none",
        file,
      });

// mock.module() of a key that a load made, while a replaced handler runs or once it finished, then an import of the key
// that no hook decides. The child's import is outside every load, so every field is native's: the twin's.
for (const state of ["waiting-mocked", "finished-mocked"] as const)
  for (const file of ["subject.json", "subject.cjs"])
    addRecordCell({
      family: "meet",
      route: "import",
      key: "made",
      table: "live",
      state,
      decision: "no-hook",
      error: "none",
      file,
    });

// An import of a key that a load made, then mock.module() of the key, then an import and a `require` of it: the module
// loader's record that the first import made still answers the second import, as natively.
for (const file of ["subject.json", "subject.cjs"])
  addRecordCell({
    family: "meet",
    route: "import-require",
    key: "made",
    table: "live",
    state: "imported-mocked",
    decision: "no-hook",
    error: "none",
    file,
  });

// Each own route with each other file, where the route's own fetch reads the file or a table answers for it: a null
// answer of a live table, of one that `load` drops, or a dropped table; a table's own data answer where `load` is asked,
// which neither requireUnderKey's data read nor the saved builtin of JSON does. A hook decides with JavaScript whatever
// the file. JSON also takes the throw of `load` where `load` is asked; no other file's text is reported, so none takes
// the throw of `compiled`.
for (const [route, spec] of Object.entries(OWN_ROUTES))
  for (const key of spec.keys)
    for (const table of spec.tables)
      for (const decision of OWN_DECISIONS[table])
        for (const file of spec.other) {
          const asksLoad = !STEP_ROUTES.has(route) && route !== "SB";
          const reads =
            decision === "table-null"
              ? table === "live" || asksLoad
              : decision === "table-own"
                ? !!DATA_LOADERS[extensionOf(file)] && asksLoad
                : decision === "no-hook";
          if (!reads) continue;
          const errors: RecordError[] =
            file === "subject.json" && asksLoad
              ? ownErrors(table, decision).filter(e => e !== "compiled-throws")
              : ["none"];
          for (const error of errors)
            addRecordCell({
              family: "own",
              route,
              key,
              table,
              state: route === "SB" ? "finished" : "waiting",
              decision,
              error,
              file,
            });
        }

// When the key becomes made against a live table's null answer: during Bun's own `require` of a CommonJS file, from
// `table.require` or from its body, and after the `require` on each route whose key the cell makes (requireUnderKey and
// an owner's resolve make it during their own `require`).
for (const [route, files] of [
  ["R13", ["subject.cjs", ...OTHER_FILES]],
  ["SB", ["subject.js", "subject.json"]],
] as const)
  for (const key of ["made-in-table-require", "made-in-body", "made-after-require"] as const)
    for (const file of files)
      if (key === "made-after-require" || (route === "R13" && file === "subject.cjs"))
        addRecordCell({
          family: "own",
          route,
          key,
          table: "live",
          state: route === "SB" ? "finished" : "waiting",
          decision: "table-null",
          error: "none",
          file,
        });

// A replaced handler of a CommonJS file's extension that does not delegate, which Bun's own `require` of the file calls,
// on the routes whose own fetch is Bun's own `require` of the key.
for (const [route, key] of [
  ["R13", "made"],
  ["R13", "unmade"],
] as const)
  addRecordCell({
    family: "own",
    route,
    key,
    table: "live",
    state: "waiting-handler",
    decision: "table-null",
    error: "none",
    file: "subject.cjs",
  });

// A record that user code made and filled, and put in require.cache, is not the load's own module, so with no hook an
// import of a key that a load made reads the file for itself, as Bun's own import does: a typeless file whose syntax
// leaves its kind open, its body run by user code, then the import, or a require and then the import; a typeless file
// whose exports are another CommonJS file's; and a record whose exports user code wrote, of a data file and of a
// CommonJS file, under a made key and, where the native twin decides, an unmade one.
for (const [state, file] of [
  ["user-filled", "kind-open.js"],
  ["user-filled-required", "kind-open.js"],
  ["user-filled-required", "reexport.js"],
] as const)
  addRecordCell({
    family: "meet",
    route: "import",
    key: "made",
    table: "live",
    state,
    decision: "no-hook",
    error: "none",
    file,
  });
for (const key of ["made", "unmade"] as const)
  for (const file of ["subject.json", "subject.cjs"])
    addRecordCell({
      family: "meet",
      route: "import",
      key,
      table: "live",
      state: "user-loaded",
      decision: key === "made" ? "no-hook" : "table-null",
      error: "none",
      file,
    });
// Before an import of an unmade key, a record that user code placed binds only where Bun's own read of the file gives
// CommonJS, `.cjs` or a typeless package's `.js` whose text has no module syntax, and one that is not marked loaded fails
// it and leaves the cache; an ES file is the import's own module, and the record stays.
for (const state of ["user-loaded", "user-unloaded"] as const)
  for (const file of state === "user-loaded"
    ? ["subject.mjs", "typeless-cjs.js"]
    : ["subject.cjs", "subject.mjs", "typeless-cjs.js"])
    addRecordCell({
      family: "meet",
      route: "import",
      key: "unmade",
      table: "live",
      state,
      decision: "table-null",
      error: "none",
      file,
    });

// A record that Bun's own `require` filled from the file under a made key, then its table dropped: a later import
// that a hook decides still binds that record, as every later request of a key that a load made does.
addRecordCell({
  family: "meet",
  route: "import",
  key: "made",
  table: "dropped",
  state: "body",
  decision: "hook-settled",
  error: "none",
  file: "subject.cjs",
});

// A table's own data answer to an import, then a `require` of the key, which binds the import's entry and gets its
// namespace, as Bun's own `require` of the file does after its import.
for (const key of ["made", "unmade"] as const)
  for (const file of ["subject.json", "subject.toml", "subject.yaml"])
    addRecordCell({
      family: "meet",
      route: "import-require",
      key,
      table: "live",
      state: "none",
      decision: "table-own",
      error: "none",
      file,
    });

// Whether what the route's own `require` gets from the file, or from a table's own answer, stays in its record, as Bun's
// own `require` keeps it there: a CommonJS body, a data value, or a replaced handler's exports. An ES module, which a
// text file and an ES file give, goes to the key's entry, which the import in flight then binds as natively.
function keepsRecord(route: string, file: string, from: "file" | "table") {
  switch (extensionOf(file)) {
    case ".mjs":
    case ".txt":
      return false;
    case ".js":
      return from === "table";
    case ".dat":
      return !STEP_ROUTES.has(route);
    default:
      return true;
  }
}
// Whether the key is made before the import in flight is answered at settlement: by the cell, or on a route whose own
// `require` makes it.
function madeByAnswer(cell: RecordCell) {
  return cell.key !== "unmade" || STEP_ROUTES.has(cell.route) || cell.route.startsWith("O19");
}

/**
 * Where the rulings decide an import's value apart from the twin's: record reuse (e00cc024) gives an import of a key
 * that a load made that a hook decides the record that Bun's require cache holds, in place of the hook's module, and a
 * record that neither ran a body nor got a text fails it (6bb35775 (1)); a `require`'s own fetch gives its record what
 * Bun's own `require` gives it, and an import in flight of a key that a load made by the time that import is answered
 * binds that record (6c1fb7b9, 86e50f5a). A table's own answer makes the key; a null answer does not.
 */
function recordLabel(cell: RecordCell): RecordCell["label"] {
  if (cell.family === "meet")
    return cell.route === "import" &&
      cell.key === "made" &&
      cell.state !== "none" &&
      (cell.decision === "hook-settled" || cell.decision === "hook-pending")
      ? "record-reuse"
      : null;
  if (cell.family !== "own") return null;
  const failed = refusedDecision(cell.decision) || cell.error !== "none";
  if (failed) return cell.route === "SB" && cell.key === "made" ? "record-reuse" : null;
  if (cell.state === "filled" || hookDecides(cell.decision)) return null;
  const tableOwn = cell.decision === "table-own";
  return (tableOwn || madeByAnswer(cell)) && keepsRecord(cell.route, cell.file, tableOwn ? "table" : "file")
    ? "record-reuse"
    : null;
}

// Native Bun's own `Failed to evaluate module` carries no stack, sourceURL or position.
const RECORD_FAILED = {
  error: { ...newError("Error", "Failed to evaluate module"), stack: null, sourceURL: null, position: null },
};
/**
 * A reach's failure that the rulings give in place of the twin's outcome. It is Bun's own new error, so it is not an
 * error that the cell's code threw.
 */
function ruledFailure(want: Record<string, unknown>, field: string, failed: Record<string, unknown> = RECORD_FAILED) {
  want[field] = failed;
  const identity = want.identity as Identity;
  if (Object.keys(identity).some(pair => pair.split("~").includes("thrown")))
    want.identity = { ...identity, [pairOf(`${field}.error`, "thrown")]: false };
}
// A text of a file of the cell's route: an unknown extension's is ES where requireUnderKey compiles it, since that
// refuses a CommonJS body, as `subject.js`'s own text is ES on the routes that use it. `kind-open.js` writes no syntax
// that decides its kind; `reexport.js` gives `other.cjs`'s exports as its own; `typeless-cjs.js`, in a package with no
// `type`, sets `module.exports` and writes no module syntax, so Bun reads it as CommonJS.
function recordBody(file: string, from: string, route: string) {
  if (file === "kind-open.js") return "globalThis.bodies++;\n";
  if (file === "reexport.js") return 'globalThis.bodies++;\nmodule.exports = require("./other.cjs");\n';
  if (file === "typeless-cjs.js") return `globalThis.bodies++;\nmodule.exports = { from: "${from}" };\n`;
  switch (extensionOf(file)) {
    case ".json":
      return `{ "from": "${from}" }\n`;
    case ".jsonc":
      return `// ${from}\n{ "from": "${from}", }\n`;
    case ".toml":
      return `from = "${from}"\n`;
    case ".yaml":
      return `from: ${from}\n`;
    case ".txt":
      return `from ${from}\n`;
    case ".png":
      return `png from ${from}\n`;
    case ".wasm":
      return "\0asm\x01\0\0\0";
  }
  const es =
    file.endsWith(".mjs") ||
    (from === "file" && (file === "subject.js" || (file === "subject.dat" && STEP_ROUTES.has(route))));
  return `globalThis.bodies++;\n${es ? "export default " : "module.exports = "}{ from: "${from}" };\n`;
}
// The text that `load` answers itself: CommonJS, except for an ES file on Bun's own require route, whose text is ES, and
// a data file, whose text is data of the file's loader.
const ownTextFile = (cell: RecordCell) =>
  cell.file === "subject.mjs" || DATA_LOADERS[extensionOf(cell.file)] ? cell.file : "subject.cjs";

type HookStep = {
  answer: "decided" | "rejected" | "pending" | "hook-later" | "decided-later";
  fill?: boolean;
  drop?: boolean;
  throws?: string | null;
};

function recordConfig(cell: RecordCell, role: "cap" | "twin") {
  const cap = role === "cap" && cell.family !== "native";
  const scenario = cell.of ?? cell;
  const fails =
    scenario.error === "load-throws" ? "load threw" : scenario.error === "compiled-throws" ? "compiled threw" : null;
  const twinFails = !cap && !!fails;
  const filled = scenario.state === "filled";
  const queriedId = cap || (scenario.family === "own" && scenario.route === "R13" &&
    (scenario.table === "live" || scenario.table === "dropped") && refusedDecision(scenario.decision));
  const later: HookStep["answer"] =
    scenario.decision === "hook-pending" ? (scenario.family === "meet" ? "decided-later" : "pending") : "rejected";
  const plan: HookStep[] = [];
  if (scenario.family === "own") {
    plan.push({ answer: "hook-later" });
    if (twinFails) plan.push({ answer: "decided", fill: filled, throws: fails });
    else if (scenario.decision === "hook-settled")
      plan.push(
        { answer: "decided", fill: filled },
        { answer: "decided", drop: cap && scenario.table === "hook-drops" },
      );
    else if (refusedDecision(scenario.decision)) {
      // Bun's own require checks the hooks before its own fetch; the saved builtin reads the file without them.
      if (scenario.route !== "SB") plan.push({ answer: "decided", fill: filled });
      plan.push({ answer: later });
    }
  } else if (twinFails) plan.push({ answer: "decided", fill: filled, throws: fails });
  else if (hookDecides(scenario.decision))
    plan.push({ answer: scenario.decision === "hook-settled" ? "decided" : later, fill: filled });
  return {
    cap,
    queriedId,
    family: scenario.family,
    route: scenario.route,
    state: scenario.state,
    file: scenario.file,
    made: cap && scenario.key === "made",
    // Where the cell's runText makes the key during or after the request.
    makeAt: cap
      ? ({ "made-in-table-require": "table-require", "made-in-body": "body", "made-after-require": "after" }[
          scenario.key as string
        ] ?? null)
      : null,
    handler: scenario.state === "waiting-handler",
    error: cap ? scenario.error : "none",
    tableOwn:
      cap && scenario.decision === "table-own" ? recordBody(ownTextFile(scenario), "table", scenario.route) : null,
    tableLoader: DATA_LOADERS[extensionOf(ownTextFile(scenario))] ?? "js",
    loadDrops: cap && scenario.table === "load-drops",
    dropBefore: cap && scenario.table === "dropped",
    clearHooks: scenario.family === "own" && !hookDecides(scenario.decision) && !twinFails,
    pendingRequest: scenario.family === "meet" && scenario.decision === "hook-pending" && !twinFails,
    plan,
  };
}

// R1's one record is a claim about identity, which a JSON snapshot loses: two equal objects print as one. So a cell
// names the values it reaches with see(), and the record prints, for every two names it saw, whether their values are
// one object ("identity", keys "<a>~<b>" in sorted order). "reach": what the cell's reach of the record gets, which a
// record-reuse label is about; "record": the key's require cache exports when that reach is answered, with a value or
// a failure; "required": what the cell's require returned; "namespace": the namespace of an import that a require
// follows. Once the cell's own code (a hook, the table or user code at its point) throws an error (`throws`), each
// request that fails after it (`failed`) adds the pair "<request>.error~thrown": whether it fails with that very
// object, which a new error of the same class and message is not. A child defines `require`, `id`, `rel` and
// `failure` before it.
const SEE_IDENTITY = String.raw`
const seen = new Map();
const see = (name, value) => (seen.set(name, value), value);
function seeRecord() {
  const entry = require.cache[id];
  if (entry) see("record", entry.exports);
}
const seeReach = value => (seeRecord(), see("reach", value));
let thrownError;
const thrownPairs = {};
const throws = error => (thrownError = error);
const failed = (name, error) => {
  if (thrownError !== undefined) thrownPairs[[name + ".error", "thrown"].sort().join("~")] = error === thrownError;
  return failure(error);
};
const reached = (promise, name, namespace) =>
  promise.then(
    ns => {
      if (namespace) see("namespace", ns);
      return { value: rel(seeReach(ns.default ?? ns.value)) };
    },
    error => (seeRecord(), failed(name, error)),
  );
function identity() {
  const names = [...seen.keys()].sort();
  const pairs = {};
  for (let a = 0; a < names.length; a++)
    for (let b = a + 1; b < names.length; b++)
      pairs[names[a] + "~" + names[b]] = seen.get(names[a]) === seen.get(names[b]);
  return Object.assign(pairs, thrownPairs);
}
`;

const RECORD_CHILD = String.raw`
import Module, { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { drainMicrotasks } from "bun:jsc";
const c = JSON.parse(readFileSync(import.meta.dir + "/cell.json", "utf8"));
const L = c.cap ? await import("bun:loader") : null;
const require = createRequire(import.meta.url);
const dir = import.meta.dir;
const Q = "omp-context=1";
const plain = dir + "/" + c.file;
const id = c.queriedId ? plain + "?" + Q : plain;
const rel = value =>
  JSON.parse(JSON.stringify(value ?? null, (_, v) => (typeof v === "string" ? v.replaceAll(dir, "<dir>") : v)));
${OBSERVER}
const failure = error => ({ error: rel(describeError(error)) });
${SEE_IDENTITY}
const unhandled = [];
process.on("unhandledRejection", error => unhandled.push(failure(error).error));
globalThis.bodies = 0;
globalThis.fills = 0;
let handled = 0;
const requirer = require("./requirer.cjs");
const extension = c.file.slice(c.file.lastIndexOf("."));
const own = Module._extensions[extension];
const calls = [];
// A table's answer for the key, or a bun:loader function given it, makes the key (madeBeforeAnswer).
const noteMade = (key, by) => calls.push({ phase, fn: "made", key: rel(key), by });
const makeKey = () => {
  noteMade(id, "runText");
  L.runText(id, 1);
};
if (c.makeAt === "body") globalThis.makeKey = makeKey;
const finishedByHandler = [
  "finished",
  "finished-loaded",
  "finished-unloaded",
  "finished-mocked",
  "waiting",
  "waiting-mocked",
  "filled",
].includes(c.state);
const waiting = c.state === "waiting" || c.state === "waiting-mocked";
const mocking = c.state.endsWith("-mocked") ? (await import("bun:test")).mock : null;
const mockRecord = () => mocking.module(id, () => ({ mocked: true }));
// A record that user code makes, marks loaded unless the cell's state says not, and puts in require.cache, running
// the file's body in it itself or writing its exports.
function makeUserRecord() {
  const record = new Module(id);
  record.filename = plain;
  record.loaded = c.state !== "user-unloaded";
  if (c.state === "user-loaded" || c.state === "user-unloaded") record.exports = { fromUser: true };
  else
    new Function("exports", "require", "module", "__filename", "__dirname", readFileSync(plain, "utf8")).call(
      record.exports,
      record.exports,
      createRequire(plain),
      record,
      plain,
      dir,
    );
  require.cache[id] = record;
}
let phase = "setup";
let hookCalls = 0;
const hooks = [];
const settlers = [];
const { promise: firstCall, resolve: noteCall } = Promise.withResolvers();
const HOOK = { contents: 'export default "hook";', loader: "js" };
const DECIDED = { contents: 'export default "decided";', loader: "js" };
let drop = () => {};
function installHook() {
  if (c.plan.length === 0) return;
  Bun.plugin({
    name: "record matrix hook",
    setup(build) {
      build.onLoad({ filter: /subject\.[a-z]+(\?omp-context=1)?$/ }, args => {
        const step = c.plan[Math.min(++hookCalls, c.plan.length) - 1];
        hooks.push({ phase, path: rel(args.path) });
        noteCall();
        if (step.fill) {
          const record = require.cache[id];
          record.exports = { filled: true };
          record.loaded = true;
          globalThis.fills++;
        }
        if (step.drop) drop();
        if (step.throws) throw throws(new Error(step.throws));
        if (step.answer === "decided") return DECIDED;
        if (step.answer === "rejected") return Promise.reject(new Error("hook rejected"));
        const pending = Promise.withResolvers();
        if (step.answer === "hook-later") settlers.push(() => pending.resolve(HOOK));
        if (step.answer === "decided-later") settlers.push(() => pending.resolve(DECIDED));
        return pending.promise;
      });
    },
  });
}
if (c.cap) {
  const contents = user => (user == null ? null : String(user.contents));
  drop = L.registerLoad({
    queries: [Q],
    boundModule: {},
    resolve(specifier) {
      calls.push({ phase, fn: "resolve", specifier });
      if (specifier !== "./" + c.file) return null;
      noteMade(id, "resolve");
      return { key: id };
    },
    load(key, user, text) {
      calls.push({ phase, fn: "load", key: rel(key), user: contents(user), text });
      if (phase === "request" && c.error === "load-throws") throw throws(new Error("load threw"));
      if (phase === "request" && c.loadDrops) drop();
      // A record that a body made is the table's own text from its first load on, as the twin's file is; a replaced
      // handler makes the others.
      const ownText = c.tableOwn ? { contents: c.tableOwn, loader: c.tableLoader } : null;
      const answer = phase === "request" || (c.family === "meet" && !finishedByHandler) ? ownText : null;
      if (answer) noteMade(key, "load");
      return answer;
    },
    require: key => {
      if (phase === "request" && c.makeAt === "table-require") makeKey();
      return createRequire(key.split("?")[0]);
    },
    compiled(key, text, source, by, loader) {
      calls.push({ phase, fn: "compiled", key: rel(key), text, by, loader });
      if (phase === "request" && c.error === "compiled-throws") throw throws(new Error("compiled threw"));
    },
    builtin: () => false,
    keyOf: () => null,
  });
  if (c.made && !c.route.startsWith("O19")) {
    noteMade(id, "runText");
    L.runText(id, 1);
  }
}
const handlerExports = { fromHandler: true };
let request = null;
let pendingImport = null;
function startRequest() {
  phase = "request";
  installHook();
  if (c.route === "import" || c.route === "import-require")
    pendingImport = reached(import(id), "request", c.route === "import-require");
  else {
    try {
      request = { value: rel(seeReach(requirer.load(id))) };
    } catch (error) {
      seeRecord();
      request = failed("request", error);
    }
  }
}
function ownRequest() {
  if (c.route === "R13") return requirer.load(id);
  if (c.route === "U13") {
    if (!c.cap) return require(plain);
    noteMade(id, "requireUnderKey");
    return L.requireUnderKey(id, L.requireStep(plain));
  }
  if (c.route === "SB") {
    own(require.cache[id], plain);
    return require.cache[id].exports;
  }
  if (!c.cap) return requirer.require("./" + c.file);
  return L.requireWithOwner(dir + "/requirer.cjs?" + Q, requirer.require, "./" + c.file, (key, load) => {
    noteMade(key, "requireUnderKey");
    return load.requireUnderKey(key, (type, referrer) => L.requireStep(key.split("?")[0], type, referrer));
  });
}
let inflight = null;
let required = null;
if (c.family === "own") {
  if (c.route === "SB") {
    Module._extensions[extension] = module => {
      handled++;
      module.exports = handlerExports;
    };
    require(id);
  }
  installHook();
  const importing = reached(import("./parent.mjs"), "inflight");
  await firstCall;
  if (c.clearHooks) Bun.plugin.clearAll();
  if (c.dropBefore) drop();
  if (c.handler)
    Module._extensions[extension] = module => {
      handled++;
      module.exports = handlerExports;
    };
  phase = "request";
  try {
    request = { value: rel(see("required", ownRequest())) };
  } catch (error) {
    request = failed("request", error);
  }
  if (c.makeAt === "after") makeKey();
  phase = "settlement";
  for (const settle of settlers) settle();
  inflight = await importing;
} else {
  if (finishedByHandler)
    Module._extensions[extension] = module => {
      handled++;
      if (c.state === "waiting-mocked") mockRecord();
      if (waiting) {
        startRequest();
        if (pendingImport) drainMicrotasks();
        phase = "setup";
      }
      module.exports = handlerExports;
      if (c.state === "finished-loaded") module.loaded = true;
      if (c.state === "finished-unloaded") module.loaded = false;
    };
  if (c.state.startsWith("user-")) makeUserRecord();
  else if (c.state === "imported-mocked") see("imported", await import(id));
  else if (c.state !== "none") see("required", require(id));
  if (c.state === "user-filled-required") see("required", require(id));
  if (c.state === "loaded-false") require.cache[id].loaded = false;
  if (c.state === "finished-mocked" || c.state === "imported-mocked") mockRecord();
  if (c.dropBefore) drop();
  if (!waiting) startRequest();
  phase = "request";
  if (c.pendingRequest) {
    await firstCall;
    for (const settle of settlers) settle();
  }
  if (pendingImport) request = await pendingImport;
  if (c.route === "import-require")
    try {
      required = { value: rel(see("required", requirer.load(id))) };
    } catch (error) {
      required = failed("required", error);
    }
}
const entry = require.cache[id];
console.log(JSON.stringify({ record: {
  request,
  inflight,
  required,
  bodies: globalThis.bodies,
  fills: globalThis.fills,
  handled,
  cache: entry ? { loaded: entry.loaded, exports: rel(entry.exports) } : null,
  children: rel(requirer.children()),
  unhandled,
  hooks,
  calls,
  identity: identity(),
} }));
`;

function recordFiles(cell: RecordCell, role: "cap" | "twin"): Record<string, string> {
  const config = recordConfig(cell, role);
  const scenario = cell.of ?? cell;
  const query = config.queriedId ? "?omp-context=1" : "";
  const subject =
    !config.cap && scenario.decision === "table-own" && (scenario.family === "meet" || scenario.error === "none")
      ? recordBody(ownTextFile(scenario), "table", scenario.route)
      : recordBody(scenario.file, "file", scenario.route);
  return {
    [scenario.file]: scenario.key === "made-in-body" ? `globalThis.makeKey?.();\n${subject}` : subject,
    "parent.mjs": `import value from "./${scenario.file}${query}";\nexport { value };\n`,
    "requirer.cjs":
      "module.exports = { load: id => require(id), require, children: () => module.children.map(child => child.id) };\n",
    ...(scenario.file.endsWith(".png") ? { "bunfig.toml": '[loader]\n".png" = "file"\n' } : {}),
    ...(scenario.file === "reexport.js"
      ? { "other.cjs": 'globalThis.bodies++;\nmodule.exports = { from: "other" };\n' }
      : {}),
    ...(scenario.file === "typeless-cjs.js" ? { "package.json": "{}\n" } : {}),
    "cell.json": JSON.stringify(config),
    [`${role}.mjs`]: RECORD_CHILD,
  };
}

// Each native cell runs the twin program of one scenario on the build under test, once per distinct program.
{
  const seen = new Set<string>();
  for (const cell of [...recordCells]) {
    const program = JSON.stringify(recordFiles(cell, "twin"));
    if (seen.has(program)) continue;
    seen.add(program);
    const id = `native/${cell.id.slice(cell.id.indexOf("/") + 1)}`;
    recordCells.push({ ...cell, id, family: "native", label: null, of: cell });
  }
}

export const recordMatrixCellList: readonly RecordCell[] = recordCells;

/** One record cell's child files, without starting a runtime. */
export function recordRecipe(id: string) {
  const cell = recordCells.find(cell => cell.id === id);
  if (!cell) throw new Error(`Unknown record cell: ${id}`);
  return { cap: recordFiles(cell, "cap"), twin: recordFiles(cell, "twin"), twinEnv: recordTwinEnv(cell) };
}

/** The table's `load` and `compiled` calls from the cell's request on that the rulings decide, keys as `<dir>/<file>?<query>`. */
export function recordMatrixCalls(cell: RecordCell) {
  if (cell.family === "native") return [];
  const key = `<dir>/${cell.file}?omp-context=1`;
  const loadCall = (phase: string, user: string | null, text: number) => ({ phase, fn: "load", key, user, text });
  const report = (phase: string, text: number, loader = "js") => ({
    phase,
    fn: "compiled",
    key,
    text,
    by: "import",
    loader,
  });
  const decided = 'export default "decided";';
  if (cell.family === "meet") {
    if (cell.route === "require") return [];
    if (madeBeforeRequest(cell.key, cell.state, cell.decision) && cell.state !== "none") return [];
    if (cell.decision === "hook-rejects") return [];
    // A record that user code placed binds an unmade key's import, or fails it, with no table call where Bun's own read
    // of the file gives CommonJS; any other file goes on to `load` and Bun's own read, whose JavaScript-family text is
    // reported.
    const placed = cell.state === "user-loaded" || cell.state === "user-unloaded";
    if (placed && (cell.file.endsWith(".cjs") || cell.file === "typeless-cjs.js")) return [];
    // A record that user code made asked no table in the setup.
    const text = cell.state === "none" || cell.state.startsWith("user-") ? 1 : 2;
    const forwarded = hookDecides(cell.decision);
    const reported =
      cell.error !== "load-throws" &&
      (forwarded ||
        (cell.decision === "table-null" && (cell.state === "none" || (placed && cell.file.endsWith(".mjs")))));
    return [loadCall("request", forwarded ? decided : null, text), ...(reported ? [report("request", text)] : [])];
  }
  if (cell.table === "dropped" || cell.table === "hook-drops") return [];
  const first = cell.route === "SB" ? 2 : 1;
  const refused = refusedDecision(cell.decision);
  // requireUnderKey reads a data file for itself, and the saved builtin of JSON reads it natively: neither asks `load`.
  const asks =
    !refused &&
    !(STEP_ROUTES.has(cell.route) && keepsRecord(cell.route, cell.file, "file")) &&
    !(cell.route === "SB" && cell.file !== "subject.js");
  // Only a JavaScript-family text is reported: Bun reads a `.js` file with its jsx loader, and a `require` compiles a
  // file of an unknown extension with its ts loader, except on requireUnderKey's routes, where that text goes to the
  // entry that the import is still loading, which then takes the import's own read of the file with its file loader.
  // A replaced handler compiles nothing.
  const extension = extensionOf(cell.file);
  const reads =
    cell.state !== "waiting-handler" &&
    ([".cjs", ".mjs", ".js"].includes(extension) || (extension === ".dat" && !STEP_ROUTES.has(cell.route)));
  const readLoader =
    extension === ".dat" ? "ts" : cell.file === "subject.js" && cell.decision === "table-null" ? "jsx" : "js";
  const request = asks
    ? [
        loadCall("request", cell.decision === "hook-settled" ? decided : null, first),
        ...(cell.decision === "table-own" || cell.error === "load-throws" || (!reads && !hookDecides(cell.decision))
          ? []
          : [report("request", first, readLoader)]),
      ]
    : [];
  // The import in flight goes on to its own hook answer, which then goes to a live table, where the require's own fetch
  // failed, unless record reuse answers it with the saved builtin's record of a made key, and where that fetch kept
  // what it read in the require's record while the key stays unmade until the import is answered.
  const failed = refused || cell.error !== "none";
  const ownRecord =
    !failed && !madeByAnswer(cell) && cell.decision === "table-null" && keepsRecord(cell.route, cell.file, "file");
  const next = first + (request.length ? 1 : 0);
  return [
    ...request,
    ...((failed && cell.label !== "record-reuse") || (ownRecord && cell.table === "live")
      ? [loadCall("settlement", 'export default "hook";', next), report("settlement", next)]
      : []),
  ];
}

const PHASES = ["setup", "request", "settlement"];
/**
 * Whether the cap's calls show `key` made, by a table's answer for it or a `bun:loader` function given it, in a phase
 * before `answered`, the phase in which the labelled reach is answered.
 */
function madeBeforeAnswer(key: string, answered: string, calls: { phase: string; fn: string; key?: string }[]) {
  return calls.some(
    call => call.fn === "made" && call.key === key && PHASES.indexOf(call.phase) < PHASES.indexOf(answered),
  );
}

// Only a twin on official Bun 1.4.5 shows native parity: a twin on the build under test shows only that two of its own
// paths agree. The loader tests that claim native parity run their twins here.
const OFFICIAL_REVISION = "1.4.5+a7733435c";
let officialTwin: Promise<string> | undefined;
export function officialTwinExe(): Promise<string> {
  return (officialTwin ??= (async () => {
    const exe = process.env.BUN_LOADER_TWIN_EXE;
    if (!exe) throw new Error("a native twin needs BUN_LOADER_TWIN_EXE, official Bun 1.4.5");
    await using proc = Bun.spawn({ cmd: [exe, "--revision"], env: harness().bunEnv, stdout: "pipe", stderr: "pipe" });
    const revision = (await proc.stdout.text()).trim();
    if (revision !== OFFICIAL_REVISION)
      throw new Error(`BUN_LOADER_TWIN_EXE is ${revision}, not official Bun ${OFFICIAL_REVISION}`);
    return exe;
  })());
}

/** A stack frame as the loader tests' observers record it. */
export type StackFrame = { fn: string | null; file: string; line: number; column: number };
/**
 * `record` without the frames of its `error.frames` that equal one of `debugFrames`, for a cap that a debug build ran.
 * Bun's debug build turns on JSC's `showPrivateScriptsInStackTraces` (ZigGlobalObject.cpp, `BUN_DEBUG`). Official
 * release Bun shows the frames that `debugFrames` names with that option on and none of them with it off. Only a frame
 * equal to one of them is left out; every other frame stays compared.
 */
export function withoutDebugFrames<T extends { readonly [key: string]: unknown }>(
  record: T,
  debugFrames: readonly StackFrame[],
): T {
  const error = record.error as { frames?: StackFrame[] } | null | undefined;
  if (!error?.frames) return record;
  const frames = error.frames.filter(frame => !debugFrames.some(debug => Bun.deepEquals(frame, debug)));
  return { ...record, error: { ...error, frames } };
}

/** Records go under `<HOOK_MATRIX_RECORDS>/record-matrix/<runtime>/`, one directory per build that ran the cap. */
function recordRuntimeDir(root: string) {
  const exe = harness().bunExe();
  const { size, mtimeMs } = statSync(exe);
  const runtime = join(root, "record-matrix", `${size}-${Math.round(mtimeMs)}`);
  mkdirSync(runtime, { recursive: true });
  writeFileSync(join(runtime, "runtime.json"), JSON.stringify({ exe, size, mtimeMs, revision: Bun.revision }) + "\n");
  return runtime;
}

type Identity = Record<string, boolean>;
const pairOf = (a: string, b: string) => [a, b].sort().join("~");
/**
 * The identity pairs (RECORD_CHILD's see()) that a record-reuse label claims. The label says that the labelled reach
 * gets the record, so the cell wants `reach~record` true and each other pair `reach~<name>` as the cap's own
 * `record~<name>`; where the outcome that the label claims for the reach is a failure, the reach got no value, so the
 * cell wants no pair of `reach`. Every pair without `reach` is the twin's, as an unlabelled cell's every pair is.
 */
function reuseIdentity(reach: { value?: unknown; error?: unknown }, twin: Identity, cap: Identity): Identity {
  const want = Object.fromEntries(Object.entries(twin).filter(([pair]) => !pair.split("~").includes("reach")));
  if ("error" in reach) return want;
  want[pairOf("reach", "record")] = true;
  for (const [pair, one] of Object.entries(cap)) {
    const names = pair.split("~");
    const other = names.find(name => name !== "record")!;
    if (names.includes("record") && other !== "reach") want[pairOf("reach", other)] = one;
  }
  return want;
}

function recordWant(
  cell: RecordCell,
  twin: Record<string, unknown>,
  cap: Record<string, unknown>,
  failureTwin?: Record<string, unknown>,
) {
  const { calls: _, ...want } = twin;
  // A throw of `load` or `compiled` uses a throwing twin hook in its place, so its hook calls have no native equal.
  if ((cell.label === "record-reuse" && cell.family === "meet") || (cell.family !== "native" && cell.error !== "none"))
    delete want.hooks;
  if (cell.label !== "record-reuse") return want;
  const cache = want.cache as { exports: unknown } | null;
  // A handler still running when the import binds the record writes its own exports.
  if (cell.family === "meet") {
    if (bodyless(cell.state))
      ruledFailure(want, "request", failureTwin?.request as Record<string, unknown> | undefined);
    else want.request = { value: cache?.exports ?? null };
  } else if (
    // A record that a replaced handler finished has no body, so record reuse fails the import in flight (6bb35775 (1)).
    (cell.route === "SB" && (refusedDecision(cell.decision) || cell.error !== "none")) ||
    cell.state === "waiting-handler"
  )
    ruledFailure(want, "inflight");
  else want.inflight = want.request;
  want.identity = reuseIdentity(
    (cell.family === "meet" ? want.request : want.inflight) as { value?: unknown; error?: unknown },
    want.identity as Identity,
    cap.identity as Identity,
  );
  return want;
}

// In these cells the cap compiles the module that the waiting handler's import binds on the calling thread, so the
// import settles inside the handler's drainMicrotasks() with that frame on its error. Official Bun compiles there only
// with its async transpiler off.
const SYNC_TRANSPILER_TWINS = new Set([
  "meet/import/unmade/live/waiting/table-null/none/subject.cjs",
  "meet/import/unmade/live/waiting/table-own/none/subject.cjs",
  "meet/import/made/live/waiting/hook-settled/none/subject.cjs",
]);
const recordTwinEnv = (cell: RecordCell): Record<string, string> =>
  SYNC_TRANSPILER_TWINS.has(cell.id) ? { BUN_FEATURE_FLAG_DISABLE_ASYNC_TRANSPILER: "1" } : {};

// A ruled failure takes the form that Bun's own `Failed to evaluate module` has in the cell's twin environment: the
// request of the same scenario with no hook decision, which Bun's own import fails so.
const failureTwinOf = (cell: RecordCell) =>
  cell.label === "record-reuse" && SYNC_TRANSPILER_TWINS.has(cell.id)
    ? { ...cell, decision: "no-hook" as const }
    : null;

async function runRecordCell(cell: RecordCell) {
  const twinExe = await officialTwinExe();
  const failureCell = failureTwinOf(cell);
  const [twin, cap, failureTwin] = await Promise.all([
    runChild(twinExe, recordFiles(cell, "twin"), "twin", false, [], "script", undefined, recordTwinEnv(cell)),
    runChild(harness().bunExe(), recordFiles(cell, "cap"), "cap", false),
    failureCell
      ? runChild(twinExe, recordFiles(failureCell, "twin"), "twin", false, [], "script", undefined, recordTwinEnv(cell))
      : undefined,
  ]);
  const messageTwin = recordKeyMessage(cell)
    ? await runChild(twinExe, nativePendingMessageRecipe(cell.id, cell.file), "twin", false)
    : undefined;
  const runs = {
    twin,
    cap,
    ...(messageTwin ? { "message-twin": messageTwin } : {}),
    ...(failureTwin ? { "failure-twin": failureTwin } : {}),
  };
  await judgeRecorded("", cell.id, runs, () => recordJudge(cell, twin, cap, messageTwin, failureTwin));
}
// requireUnderKey's route requests the key itself, as RECORD_CHILD writes it, so the message of its pending refusal is
// native require(K)'s; every other field keeps the plain-path twin.
function recordKeyMessage(cell: RecordCell) {
  return cell.family === "own" && cell.route === "U13" && refusedDecision(cell.decision);
}
function recordLiveR13(cell: RecordCell) {
  return cell.family === "own" && cell.route === "R13" && cell.table === "live" &&
    ["subject.cjs", "subject.mjs"].includes(cell.file) &&
    ["filled", "waiting"].includes(cell.state) && ["made", "unmade"].includes(cell.key) &&
    refusedDecision(cell.decision);
}
function recordDroppedR13(cell: RecordCell) {
  const scenario = cell.of ?? cell;
  return scenario.family === "own" && scenario.route === "R13" && recordConfig(cell, "cap").dropBefore &&
    ["subject.cjs", "subject.mjs"].includes(scenario.file) &&
    ["filled", "waiting"].includes(scenario.state) && ["made", "unmade"].includes(scenario.key) &&
    ["hook-pending", "hook-rejects"].includes(scenario.decision);
}
function recordPendingMessage(cell: RecordCell, message: unknown) {
  const scenario = cell.of ?? cell;
  const plain = `<dir>/${scenario.file}`;
  const input = recordConfig(cell, "twin").queriedId ? `${plain}?${Q}` : plain;
  const native = `require() async module "${input}" is unsupported. use "await import()" instead.`;
  same("twin self-check", "request.error.message", message, native, "the native requested-id diagnostic stage");
  return native;
}
function recordHarnessFrames(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(recordHarnessFrames);
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  const error = "class" in record && "requireStack" in record;
  return Object.fromEntries(Object.entries(record).map(([key, item]) => [
    key,
    error && key === "stack"
      ? mapStack(item, stack => stack.split("\n").map(line => line.replace(
        /^(\s+at (?:.* \()?<dir>\/)(?:cap|twin)(\.mjs:\d+:\d+\)?)$/,
        "$1harness$2",
      )).join("\n"))
      : ["value", "payload", "exports"].includes(key) ? item : recordHarnessFrames(item),
  ]));
}

function recordJudge(cell: RecordCell, twin: ChildRun, cap: ChildRun, messageTwin?: ChildRun, failureTwin?: ChildRun) {
  const twinRecord = structuredClone(twin.record) as unknown as Record<string, unknown>;
  const capRecord = structuredClone(cap.record) as unknown as Record<string, unknown>;
  if (recordDroppedR13(cell)) {
    Object.assign(twinRecord, recordHarnessFrames(twinRecord));
    Object.assign(capRecord, recordHarnessFrames(capRecord));
  }
  const got = capRecord;
  const twinQueried = recordConfig(cell, "twin").queriedId;
  const mappedTwin = expectedRecordFields(twinRecord, `<dir>/${cell.file}`, cell.family !== "native" && !twinQueried);
  if (cell.family !== "native" && Array.isArray(mappedTwin.hooks)) {
    const config = recordConfig(cell, "cap");
    const liveR13 = recordLiveR13(cell);
    const droppedR13 = recordDroppedR13(cell);
    let live = true;
    let requestStarted = false;
    mappedTwin.hooks = mappedTwin.hooks.map((call: { phase: string; path: string }, n: number) => {
      if (!requestStarted && call.phase !== "setup") {
        requestStarted = true;
        if (config.dropBefore) live = false;
      }
      const plain = `<dir>/${cell.file}`;
      // Under spec line 62, onLoad sees plain P while the table is live; post-drop K comes from the K twin natively.
      const expected = (liveR13 || (droppedR13 && live)) && call.path === `${plain}?${Q}` ? { ...call, path: plain }
        : !live && !twinQueried && call.path === plain ? { ...call, path: `${plain}?${Q}` } : call;
      if (config.plan[Math.min(n, config.plan.length - 1)]?.drop) live = false;
      if (config.loadDrops && call.phase === "request") live = false;
      return expected;
    });
  }
  if (recordLiveR13(cell) || recordDroppedR13(cell)) {
    const request = mappedTwin.request as { error?: { class?: { name?: string }; message?: string } };
    same("twin self-check", "request.error.class.name", request.error?.class?.name, "TypeError", "native pending-answer refusal");
    request.error!.message = recordPendingMessage(cell, request.error?.message);
  }
  if (recordKeyMessage(cell)) {
    const request = mappedTwin.request as { error?: { class?: unknown; message?: unknown; stack?: unknown } };
    recordPendingMessage(cell, request.error?.message);
    replaceMessage(request.error!, nativeKeyMessage(messageTwin, cell.id, `<dir>/${cell.file}?${Q}`));
  }
  let failed: Record<string, unknown> | undefined;
  if (failureTwinOf(cell)) {
    same("twin self-check", "failure-twin.exitCode", failureTwin?.exitCode, 0, "a clean exit");
    const request = (failureTwin!.record as unknown as Record<string, { error?: { message?: unknown } }>).request;
    same(
      "twin self-check",
      "failure-twin.request.error.message",
      request?.error?.message,
      "Failed to evaluate module",
      "Bun's own failure of the import",
    );
    failed = expectedRecordFields(
      failureTwin!.record as unknown as Record<string, unknown>,
      `<dir>/${cell.file}`,
      !twinQueried,
    );
  }
  const want = recordWant(cell, mappedTwin, capRecord, failed);
  const fields: Record<string, { cap: unknown; want: unknown }> = {};
  // The labelled reach is the import in flight, answered at settlement, for `own`, and the request for `meet`.
  const answered = cell.family === "own" ? "settlement" : "request";
  if (cell.label === "record-reuse" && !madeBeforeAnswer(`<dir>/${cell.file}?omp-context=1`, answered, capRecord.calls))
    fields.label = {
      cap: capRecord.calls.filter((call: { fn: string }) => call.fn === "made"),
      want: "a key that a load made before its reach is answered",
    };
  for (const field of Object.keys(want))
    if (!Bun.deepEquals(comparisonValue(got[field], want[field], field), want[field]))
      fields[field] = { cap: got[field], want: want[field] };
  const ruled = capRecord.calls.filter(
    (call: { phase: string; fn: string }) => call.phase !== "setup" && (call.fn === "load" || call.fn === "compiled"),
  );
  if (!Bun.deepEquals(ruled, recordMatrixCalls(cell))) fields.calls = { cap: ruled, want: recordMatrixCalls(cell) };
  if (cap.exitCode !== 0) fields.exitCode = { cap: cap.exitCode, want: 0 };
  same("twin self-check", "exit code", twin.exitCode, 0, "a clean exit");
  same("twin self-check", "calls", twinRecord.calls, [], "no table");
  for (const [field, { cap: value, want: expected }] of Object.entries(fields)) {
    const ruled = field === "calls" || field === "label" || (field === "identity" && cell.label === "record-reuse");
    same("cap", field, value, expected, field === "exitCode" ? "a clean exit" : ruled ? "the rulings" : "twin");
  }
}

/** Registers one test per record-matrix cell, named `record matrix [<cell id>]`. */
export function recordMatrixCells() {
  for (const cell of recordCells) test.concurrent(`record matrix [${cell.id}]`, () => runRecordCell(cell));
}

// ---------- The re-entry matrix: user code that runs while an import of the key is answered ----------
//
// Cells named `re-entry matrix [<point>/<does>/<route>/<state>/<decision>/<load>/<error>/<file>]`. An import of a key
// that no load made is in flight under a live table, and user code runs at one point of its answer (`point`): the
// import's own onLoad callback, a getter of its pending answer (`contents`, `loader`, an object answer's `exports`, or
// its exports' `default`), `table.keyOf`, `table.load` or `table.compiled`. Bun asks `keyOf` only for a request that
// user code makes (loader.d.ts keyOf), here while the import's pending answer is held, or just before an import that
// no hook answers: an owned `require` whose `options.paths` resolve the subject where `resolve` answered another key's
// file, or, for `make`, the saved builtin handler called with another key's record and the subject's path. There that
// code makes the key with runText (`make`, the record already filled by Bun's own `require` before the import began),
// fills a record with an own route's `require` (`fill`), or both, in either order. The record's `state` is how that
// `require` filled it: Bun's own read of the file, a table's own text, a replaced Module._extensions handler that does
// not delegate, a user hook's decision, or the saved builtin on a record that such a handler finished. The import's
// own answer (`decision`) is a hook's code or object answer, given at once or pending, or none; `load` is what
// `table.load` gives the import: null, the decision it was given, or its own text.
//
// The import's fetch decides whether a record supersedes it after all hook user code, before `table.load`, and again
// after `table.load` returns, before its text is compiled and `compiled` is told (eb0e56d9). A record supersedes it
// where the key is made by then, unless a hook decided the record while no load had made the key after the fetch began
// (b43ce453); with no hook answer, the import reads the file for itself for a record that it would read for itself as
// an import of a made key (fetchRequiredRecord). Such a cell carries `record-reuse` (e00cc024): the import gets the
// record, no table is asked after the decision, `compiled` is not told of the import's text, and the hook's code never
// runs. `default` and `compiled` run after the key's entry took its text, so their cells keep the twin's outcome. The
// twin runs the same user code at the latest native point before its import is answered: the hook's callback, the
// pending answer's `contents` getter, or, with no hook, before the import; for `keyOf`, at the cap's moment, followed
// by the request natively: a plain `require` of the subject, or the saved builtin's call.

type ReentryPoint = "callback" | "contents" | "loader" | "exports" | "default" | "keyOf" | "load" | "compiled";
type ReentryDoes = "make" | "fill" | "fill-make" | "make-fill";
// `decided-code`, `refused` and `deferred`: the `require`'s hook answers code, an answer that Bun refuses, or a pending
// answer, which a `require` refuses.
type ReentryState = "file" | "table" | "handler" | "decided" | "decided-code" | "refused" | "deferred" | "finished";
type ReentryDecision = "hook" | "pending" | "none";
type ReentryLoad = "null" | "echo" | "own";
interface ReentryCell {
  id: string;
  point: ReentryPoint;
  does: ReentryDoes;
  route: string;
  state: ReentryState;
  decision: ReentryDecision;
  load: ReentryLoad;
  error: "none" | "throws";
  file: string;
  label: "record-reuse" | null;
}

const REENTRY_POINTS: [ReentryPoint, ReentryDecision[]][] = [
  ["callback", ["hook"]],
  ["contents", ["pending"]],
  ["loader", ["pending"]],
  ["exports", ["pending"]],
  ["default", ["pending"]],
  // The pending answer holds the import while user code makes the request that asks keyOf; nothing holds a keyed
  // import with no hook, since `load` answers synchronously.
  ["keyOf", ["pending"]],
  ["load", ["hook", "pending", "none"]],
  // Only a JavaScript-family text that the import's entry takes is reported, which a hook's code is.
  ["compiled", ["hook"]],
];
// The routes of a `require` that fills the key's record, with the states it can leave the record in. requireUnderKey
// refuses a file's own CommonJS body. The saved builtin fills a record that a replaced handler finished; of these files
// only JSON has a saved builtin.
const REENTRY_FILLS: [string, ReentryState, string[]][] = [
  ["R13", "file", ["subject.json", "subject.cjs"]],
  ["R13", "table", ["subject.json", "subject.cjs"]],
  ["R13", "handler", ["subject.json", "subject.cjs"]],
  ["R13", "decided", ["subject.json", "subject.cjs"]],
  ["U13", "file", ["subject.json"]],
  ["U13", "decided", ["subject.json"]],
  ["O19-step", "file", ["subject.json"]],
  ["O19-step", "decided", ["subject.json"]],
  ["SB", "finished", ["subject.json"]],
];

const reentryCells: ReentryCell[] = [];
function addReentryCell(cell: Omit<ReentryCell, "id" | "label">) {
  const id = [cell.point, cell.does, cell.route, cell.state, cell.decision, cell.load, cell.error, cell.file].join("/");
  const full: ReentryCell = { ...cell, id, label: null };
  full.label = reentryLabel(full);
  reentryCells.push(full);
}
for (const [point, decisions] of REENTRY_POINTS)
  for (const decision of decisions)
    for (const load of point === "load" ? (["null", "echo", "own"] as const) : (["null"] as const)) {
      if (load === "echo" && decision === "none") continue;
      for (const state of ["file", "handler", "decided"] as const)
        for (const file of ["subject.json", "subject.cjs"])
          addReentryCell({ point, does: "make", route: "R13", state, decision, load, error: "none", file });
      for (const [route, state, files] of REENTRY_FILLS)
        for (const does of ["fill", "fill-make", "make-fill"] as const)
          for (const file of files) addReentryCell({ point, does, route, state, decision, load, error: "none", file });
    }
// User code that throws once it filled the record and made the key: the import fails with that error, as natively. A
// throw of keyOf fails the request that asked it, not the import (BunLoaderResolveOrigin.cpp ownedIdOfTarget).
for (const [point, decisions] of REENTRY_POINTS)
  for (const decision of decisions)
    if (decision !== "none" && point !== "keyOf")
      addReentryCell({
        point,
        does: "fill-make",
        route: "R13",
        state: "file",
        decision,
        load: "null",
        error: "throws",
        file: "subject.json",
      });
// With no hook nothing holds the import, so the request that asks keyOf runs just before it: an import of the key that
// keyOf made then meets, with no hook, a record that a hook decided, which is not the load's own, so Bun's own read of
// the file answers it, as natively (fetchRequiredRecord).
for (const [does, route] of [
  ["make-fill", "R13"],
  ["make-fill", "U13"],
  ["fill", "O19-step"],
  ["fill-make", "O19-step"],
  ["make-fill", "O19-step"],
] as const)
  addReentryCell({
    point: "keyOf",
    does,
    route,
    state: "decided",
    decision: "none",
    load: "null",
    error: "none",
    file: "subject.json",
  });
// A reach of the key between answer time and the moment its entry holds its finished record gets Bun's own outcome,
// whatever its hook answers (a5f20f12 point 1, e3d82ab0 condition 4): on each reach route, with the key unmade and made,
// for each kind of answer, for no answer with an ES file, which Bun's own `require` reads and then binds the entry for,
// and for the saved builtin of an ES file, whose module is the key's entry (condition 3).
const WINDOW_DECISIONS: ReentryState[] = ["decided-code", "refused", "deferred"];
for (const [point, decision] of [
  ["default", "pending"],
  ["compiled", "hook"],
] as const) {
  for (const route of ["R13", "U13", "O19-step"])
    for (const does of ["fill", "make-fill"] as const) {
      for (const state of WINDOW_DECISIONS)
        addReentryCell({ point, does, route, state, decision, load: "null", error: "none", file: "subject.json" });
      if (point === "default")
        addReentryCell({
          point,
          does,
          route,
          state: "file",
          decision,
          load: "null",
          error: "none",
          file: "subject.js",
        });
    }
  for (const does of ["fill", "make-fill"] as const)
    addReentryCell({
      point,
      does,
      route: "SB",
      state: "finished",
      decision,
      load: "null",
      error: "none",
      file: "subject.js",
    });
}

// The table calls of a reach in the window, for the cells that rule on them, by what Bun's own `require` does there. A
// reach whose hooks decided either throws first or hands the decision to the entry and binds it, and a saved builtin
// of an ES file binds the entry with the file it read: none asks the table. With no hook answer, Bun's own `require`
// reads the file once before it binds the entry, so its own fetch asks `load` once (9e167459, 847e500d (2)), and tells
// `compiled` of no text, since no entry takes one; requireUnderKey reads the file with Bun's own loader, asking nothing.
function windowReachCalls(cell: ReentryCell): { fn: string; user?: string | null }[] | null {
  if (cell.point !== "default") return null;
  if (WINDOW_DECISIONS.includes(cell.state) || (cell.route === "SB" && cell.file.endsWith(".js"))) return [];
  if (cell.state !== "file" || !cell.file.endsWith(".js")) return null;
  return cell.route === "R13" ? [{ fn: "load", user: null }] : [];
}

/** Whether the import's fetch decides that the key's record supersedes it, as eb0e56d9 places that decision. */
function reentryLabel(cell: ReentryCell): ReentryCell["label"] {
  if (cell.error !== "none" || cell.point === "default" || cell.point === "compiled") return null;
  // requireUnderKey makes the key as it starts, an owner's resolve answers it, a table's own answer makes it, and so
  // does the key that keyOf gives the request that asked it, as keyOf returns.
  const fillMakes = cell.route === "U13" || cell.route.startsWith("O19") || cell.state === "table";
  if (cell.does === "fill" && !fillMakes && cell.point !== "keyOf") return null;
  // On R13 a hook decides the route's `require` while no load has made the key, unless runText made it first, so that
  // record is not the load's own (loader.d.ts registerLoad): an import that its own hook decides takes that hook's
  // answer, one that no hook decides reads the file for itself (fetchRequiredRecord), and one inside `load` gets what
  // the table serves, as natively (68d1bf7d row 2). requireUnderKey and an owner's resolve make the key before the
  // hook's answer fills the record, which is then the load's own.
  if (cell.state === "decided" && cell.route === "R13" && cell.does !== "make-fill") return null;
  // With no hook answer, the import reads the file for itself where an import of a made key would
  // (fetchRequiredRecord): for Bun's own read of the file, which the saved builtin of a JSON file is, and so is an
  // owned requireUnderKey's data value, its parent's own `require` of the file (serveTranspiled), and for a record that
  // Bun's own `require` placed with no body, text or exports. The parentless requireUnderKey of U13 is not Bun's own
  // read, so its record answers the import.
  if (
    cell.decision === "none" &&
    (cell.state === "handler" ||
      cell.route === "SB" ||
      (cell.state === "file" && (cell.route === "R13" || cell.route === "O19-step")))
  )
    return null;
  return "record-reuse";
}

const REENTRY_CHILD = String.raw`
import Module, { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const c = JSON.parse(readFileSync(import.meta.dir + "/cell.json", "utf8"));
const L = c.cap ? await import("bun:loader") : null;
const require = createRequire(import.meta.url);
const dir = import.meta.dir;
const Q = "omp-context=1";
const plain = dir + "/" + c.file;
const id = c.cap ? plain + "?" + Q : plain;
const rel = value =>
  JSON.parse(JSON.stringify(value ?? null, (_, v) => (typeof v === "string" ? v.replaceAll(dir, "<dir>") : v)));
${OBSERVER}
const failure = error => ({ error: rel(describeError(error)) });
${SEE_IDENTITY}
globalThis.bodies = 0;
globalThis.evaluations = [];
const requirer = require("./requirer.cjs");
const extension = c.file.slice(c.file.lastIndexOf("."));
const own = Module._extensions[extension];
let handled = 0;
const handler = module => {
  handled++;
  module.exports = { fromHandler: true };
};
// Where user code runs: "setup", the re-entry point, "import" while the import is answered, or "after".
let at = "setup";
const made = [];
const noteMade = by => made.push({ by, at });
const calls = [];
const hookCalls = [];
let filling = false;
let required = null;
let asked = null;
const DECIDED = { decided: true };
const CODE = 'globalThis.evaluations.push("hook");\nexport default "hook";\n';
const OWN_TEXT = 'globalThis.evaluations.push("table");\nexport default "table";\n';

function routeRequire() {
  switch (c.route) {
    case "R13":
      return requirer.load(id);
    case "U13":
      if (!c.cap) return require(plain);
      noteMade("requireUnderKey");
      return L.requireUnderKey(id, L.requireStep(plain));
    case "SB":
      own(require.cache[id], plain);
      return require.cache[id].exports;
  }
  if (!c.cap) return requirer.require("./" + c.file);
  return L.requireWithOwner(dir + "/requirer.cjs?" + Q, requirer.require, "./" + c.file, (key, load) => {
    noteMade("requireUnderKey");
    return load.requireUnderKey(key, (type, referrer) => L.requireStep(key.split("?")[0], type, referrer));
  });
}
// The route's own require of the key, which no user hook decides unless the record's state is a hook's decision.
function fill() {
  Bun.plugin.clearAll();
  const answers = {
    decided: { exports: { __esModule: true, default: DECIDED }, loader: "object" },
    "decided-code": { contents: 'export default { decided: "code" };\n', loader: "js" },
    refused: { loader: "none of Bun's" },
  };
  if (c.state in answers || c.state === "deferred")
    Bun.plugin({
      name: "decides the require",
      setup(build) {
        build.onLoad({ filter: /subject\.[a-z]+$/ }, args => {
          hookCalls.push({ path: rel(args.path), for: "require" });
          return c.state === "deferred" ? new Promise(() => {}) : answers[c.state];
        });
      },
    });
  if (c.state === "handler") Module._extensions[extension] = handler;
  filling = true;
  try {
    required = { value: rel(see("required", routeRequire())) };
  } catch (error) {
    required = failed("required", error);
  }
  filling = false;
  if (c.state === "handler") Module._extensions[extension] = own;
  Bun.plugin.clearAll();
}
let acted = false;
function act(point) {
  if (acted) return;
  acted = true;
  at = point;
  const makeKey = c.cap && c.does !== "fill";
  if (makeKey && c.does === "make-fill") {
    noteMade("runText");
    L.runText(id, 1);
  }
  if (c.does !== "make") fill();
  if (makeKey && c.does !== "make-fill") {
    noteMade("runText");
    L.runText(id, 1);
  }
  at = "import";
  if (c.error === "throws") throw throws(new Error("re-entry threw"));
}
// The twin has no table: what the cap runs in load or compiled runs there at the latest native point before the import
// is answered.
const actsAt =
  c.cap || !["load", "compiled"].includes(c.point)
    ? c.point
    : c.decision === "hook"
      ? "callback"
      : c.decision === "pending"
        ? "contents"
        : "before";
function answer() {
  switch (actsAt) {
    case "contents":
      return {
        loader: "js",
        get contents() {
          act("contents");
          return CODE;
        },
      };
    case "loader":
      return {
        get loader() {
          act("loader");
          return "js";
        },
        contents: CODE,
      };
    case "exports":
      return {
        loader: "object",
        get exports() {
          act("exports");
          return { default: "hook" };
        },
      };
    case "default":
      return {
        loader: "object",
        exports: {
          get default() {
            act("default");
            return "hook";
          },
        },
      };
  }
  return { contents: CODE, loader: "js" };
}
const entered = Promise.withResolvers();
let release = () => {};
function installImportHook() {
  if (c.decision === "none") return;
  Bun.plugin({
    name: "answers the import",
    setup(build) {
      build.onLoad({ filter: /subject\.[a-z]+$/ }, args => {
        hookCalls.push({ path: rel(args.path), for: "import" });
        hookEntered = true;
        entered.resolve();
        if (actsAt === "callback") act("callback");
        if (c.decision === "hook") return answer();
        const pending = Promise.withResolvers();
        release = () => pending.resolve(answer());
        return pending.promise;
      });
    },
  });
}
let hookEntered = false;
let importSettled = false;
// Another key of the load: the one that resolve answers the request that asks keyOf, and, for make, the key of the
// record that the saved builtin is called with.
const other = dir + "/other" + extension + (c.cap ? "?" + Q : "");
let answerOther = false;
let asking = false;
if (c.cap)
  L.registerLoad({
    queries: [Q],
    boundModule: {},
    resolve(specifier) {
      if (specifier !== "./" + c.file) return null;
      if (answerOther) {
        answerOther = false;
        return { key: other };
      }
      noteMade("resolve");
      return { key: id };
    },
    load(key, user, text) {
      calls.push({ fn: "load", key: rel(key), user: user ? "decision" : null, text, filling, asking, at });
      if (filling) {
        if (c.state !== "table") return null;
        noteMade("load");
        return { contents: readFileSync(dir + "/table-text", "utf8"), loader: c.tableLoader };
      }
      // Only the import's own load, not the load of the setup's require of the saved builtin's record.
      if (c.point !== "load" || at !== "import") return null;
      act("load");
      if (c.load === "echo") return user;
      return c.load === "own" ? { contents: OWN_TEXT, loader: "js" } : null;
    },
    require: key => createRequire(key.split("?")[0]),
    compiled(key, text, source, by) {
      calls.push({ fn: "compiled", key: rel(key), text, by, filling, asking, at });
      if (!filling && c.point === "compiled" && by === "import") act("compiled");
    },
    builtin: () => false,
    keyOf(path) {
      calls.push({ fn: "keyOf", path: rel(path), filling, at, entered: hookEntered, settled: importSettled });
      if (path !== plain) return null;
      if (c.point === "keyOf") act("keyOf");
      made.push({ by: "keyOf", at: "keyOf" });
      return id;
    },
  });
if (c.route === "SB") {
  Module._extensions[extension] = handler;
  require(id);
}
if (c.point === "keyOf" && c.does === "make") {
  Module._extensions[extension] = handler;
  require(other);
  Module._extensions[extension] = own;
}
if (c.does === "make") fill();
// The request that asks keyOf about the subject. The cap's owned require gets the other key from resolve, and its
// paths resolve the subject, whose record keyOf's user code filled; the saved builtin, called with the other key's
// record and the subject's path, asks too. The twin runs that user code, then makes the request natively.
function keyOfRequest() {
  if (!c.cap) act("keyOf");
  if (c.does === "make") {
    // Bun has no saved builtin of .cjs; the .js one is the builtin that runs a CommonJS file.
    (own ?? Module._extensions[".js"])(require.cache[other], plain);
    return require.cache[other].exports;
  }
  if (!c.cap) return requirer.require("./" + c.file);
  answerOther = true;
  return L.requireWithOwner(dir + "/requirer.cjs?" + Q, requirer.require, "./" + c.file, () => undefined, {
    paths: [dir],
  });
}
function askKeyOf() {
  asking = true;
  try {
    asked = { value: rel(see("asked", keyOfRequest())) };
  } catch (error) {
    asked = failed("asked", error);
  }
  asking = false;
}
if (actsAt === "before") act("before");
if (c.point === "keyOf" && c.decision === "none") askKeyOf();
installImportHook();
at = "import";
const importing = reached(import(id), "imported");
importing.then(() => (importSettled = true));
if (c.decision === "pending") {
  await Promise.race([entered.promise, importing]);
  if (c.point === "keyOf") askKeyOf();
  release();
}
const imported = await importing;
at = "after";
const entry = require.cache[id];
console.log(
  JSON.stringify({
    record: {
      acted,
      imported,
      required,
      asked,
      identity: identity(),
      cached: entry ? { loaded: entry.loaded, exports: rel(entry.exports) } : null,
      // The child edges of the module whose require the O19 routes make, which Bun's own require adds for a CommonJS
      // module and not for an ES module.
      children: c.point === "default" ? require.cache[dir + "/requirer.cjs"].children.map(child => rel(child.id)) : undefined,
      bodies: globalThis.bodies,
      handled,
      evaluations: globalThis.evaluations,
      hookCalls,
      calls,
      made,
    },
  }),
);
`;

function reentryFiles(cell: ReentryCell, role: "cap" | "twin"): Record<string, string> {
  const cap = role === "cap";
  const json = cell.file.endsWith(".json");
  // A `.js` file is the saved builtin's subject, an ES module as on the record matrix's SB route.
  const text = (from: string) =>
    json
      ? `{ "from": "${from}" }\n`
      : `globalThis.bodies++;\n${cell.file.endsWith(".js") ? "export default" : "module.exports ="} { from: "${from}" };\n`;
  return {
    // A table's own text stands for the file: the twin's file holds it.
    [cell.file]: text(!cap && cell.state === "table" ? "table" : "file"),
    "table-text": text("table"),
    ...(cell.point === "keyOf" ? { [`other${extensionOf(cell.file)}`]: text("other") } : {}),
    "requirer.cjs": "module.exports = { load: id => require(id), require };\n",
    "cell.json": JSON.stringify({ ...cell, cap, tableLoader: json ? "json" : "js" }),
    [`${role}.mjs`]: REENTRY_CHILD,
  };
}

function reentryWant(cell: ReentryCell, twin: Record<string, unknown>, cap: Record<string, unknown>) {
  const { calls: _calls, made: _made, hookCalls: _hookCalls, ...want } = twin;
  // The twin has no table, so a table's own text that the import gets has no native outcome: the import gets that
  // text's module, and the require's record stays as the require left it.
  if (cell.point === "load" && cell.load === "own" && cell.error === "none" && cell.label !== "record-reuse") {
    want.imported = { value: "table" };
    want.evaluations = ["table"];
    want.identity = { "reach~record": false, "reach~required": false, "record~required": true };
    delete want.cached;
  }
  if (cell.label !== "record-reuse") return want;
  // A record that neither ran a body nor got a text or exports fails the import that record reuse answers
  // (6bb35775 (1)). The record stays in the cache (7fa41dbe), where native Bun's import that no hook decides takes the
  // entry of the file it read for itself out.
  const required = want.required as { value?: unknown };
  if (cell.state === "handler") ruledFailure(want, "imported");
  else want.imported = required;
  want.evaluations = [];
  const identity = { ...(want.identity as Identity) };
  if (want.cached === null) {
    want.cached = { loaded: true, exports: required.value };
    identity["record~required"] = true;
  }
  want.identity = reuseIdentity(
    want.imported as { value?: unknown; error?: unknown },
    identity,
    cap.identity as Identity,
  );
  return want;
}

async function runReentryCell(cell: ReentryCell) {
  const twinExe = await officialTwinExe();
  const [twin, cap] = await Promise.all([
    runChild(twinExe, reentryFiles(cell, "twin"), "twin", false),
    runChild(harness().bunExe(), reentryFiles(cell, "cap"), "cap", false),
  ]);
  const messageTwin = reentryKeyMessage(cell)
    ? await runChild(twinExe, nativePendingMessageRecipe(cell.id, cell.file), "twin", false)
    : undefined;
  const runs = { twin, cap, ...(messageTwin ? { "message-twin": messageTwin } : {}) };
  await judgeRecorded("re-entry", cell.id, runs, () => reentryJudge(cell, twin, cap, messageTwin));
}
// The R13 route's require is Bun's own require of the key itself, as REENTRY_CHILD writes it, so the message of its
// pending refusal is native require(K)'s; every other field keeps the plain-path twin.
function reentryKeyMessage(cell: ReentryCell) {
  return cell.route === "R13" && cell.state === "deferred";
}
function reentryJudge(cell: ReentryCell, twin: ChildRun, cap: ChildRun, messageTwin?: ChildRun) {
  same("twin self-check", "exit code", twin.exitCode, 0, "a clean exit");
  same("cap", "exit code", cap.exitCode, 0, "a clean exit");
  const twinRecord = expectedRecordFields(structuredClone(twin.record) as unknown as Record<string, unknown>, `<dir>/${cell.file}`, true);
  const capRecord = structuredClone(cap.record) as unknown as Record<string, unknown>;
  same("twin self-check", "acted", twinRecord.acted, true, "user code at the twin's point");
  same("setup", "acted", capRecord.acted, true, "user code at the cell's point");
  if (reentryKeyMessage(cell)) {
    const required = twinRecord.required as { error?: { class?: unknown; message?: unknown; stack?: unknown } } | null;
    same(
      "twin self-check",
      "required.error.message",
      required?.error?.message,
      `require() async module "<dir>/${cell.file}" is unsupported. use "await import()" instead.`,
      "the plain-path refusal",
    );
    replaceMessage(required!.error!, nativeKeyMessage(messageTwin, cell.id, `<dir>/${cell.file}?${Q}`));
  }
  if (cell.point === "keyOf") {
    const before = cell.decision === "none";
    same(
      "setup",
      "calls.keyOf",
      (capRecord.calls as { fn: string; path?: string; at?: string; entered?: boolean; settled?: boolean }[])
        .filter(call => call.fn === "keyOf")
        .map(({ path, at, entered, settled }) => ({ path, at, entered, settled })),
      [{ path: `<dir>/${cell.file}`, at: before ? "setup" : "import", entered: !before, settled: false }],
      before
        ? "one keyOf of the subject, asked just before the import"
        : "one keyOf of the subject, asked while the import's hook has entered and the import has not settled",
    );
  }
  const want = reentryWant(cell, twinRecord, capRecord);
  const fields: Record<string, { cap: unknown; want: unknown }> = {};
  // The twin runs load's and compiled's code in the hook, so only the set of hook calls compares.
  const capHooks = capRecord.hookCalls.map((call: unknown) => JSON.stringify(call)).sort();
  const twinHooks = twinRecord.hookCalls.map((call: unknown) => JSON.stringify(call)).sort();
  if (!Bun.deepEquals(capHooks, twinHooks)) fields.hookCalls = { cap: capRecord.hookCalls, want: twinHooks };
  for (const field of Object.keys(want))
    if (!Bun.deepEquals(comparisonValue(capRecord[field], want[field], field), want[field]))
      fields[field] = { cap: capRecord[field], want: want[field] };
  const reachRuled = windowReachCalls(cell);
  if (reachRuled) {
    const reach = (capRecord.calls as { fn: string; filling: boolean; user?: string | null }[])
      .filter(call => call.filling)
      .map(call => (call.fn === "load" ? { fn: call.fn, user: call.user } : { fn: call.fn }));
    if (!Bun.deepEquals(reach, reachRuled)) fields.reachCalls = { cap: reach, want: reachRuled };
  }
  if (cell.label === "record-reuse") {
    if (!(capRecord.made as { at: string }[]).some(call => call.at === cell.point))
      fields.label = { cap: capRecord.made, want: `the key made at ${cell.point}, before the import is answered` };
    // Once a record supersedes the import, the import asks no table after it decided so, and `compiled` is not told
    // of its text: no call before `table.load`, the `load` alone after it. The setup's own requests, and the request
    // that asks keyOf, are not the import's.
    const own = (
      capRecord.calls as { fn: string; filling: boolean; asking?: boolean; at: string; user?: string | null }[]
    )
      .filter(call => !call.filling && !call.asking && call.at !== "setup" && call.fn !== "keyOf")
      .map(call => (call.fn === "load" ? { fn: call.fn, user: call.user } : { fn: call.fn }));
    const ruled = cell.point === "load" ? [{ fn: "load", user: cell.decision === "none" ? null : "decision" }] : [];
    if (!Bun.deepEquals(own, ruled)) fields.calls = { cap: own, want: ruled };
  }
  for (const [field, { cap: value, want: expected }] of Object.entries(fields))
    same("cap", field, value, expected, field === "calls" || field === "label" || cell.label ? "the rulings" : "twin");
}

export const reentryMatrixCellList: readonly ReentryCell[] = reentryCells;

/** Registers one test per re-entry cell, named `re-entry matrix [<cell id>]`. */
export function reentryMatrixCells() {
  for (const cell of reentryCells) test.concurrent(`re-entry matrix [${cell.id}]`, () => runReentryCell(cell), 60_000);
}

// ---------- The provenance of a decision that a plain table passes on, on both of Bun's own require paths ----------
//
// Cells named `provenance matrix [<branch>/<answer>]`. An import of a key starts under a live table and its hook's
// answer is held; the table is dropped, and a plain table that holds the key answers a `require` of it, which a hook
// decides with an object whose __esModule default is the require's exports: the plain table answers null or the
// decision it was given, which pass the hook's decision on, or its own object answer. Then runText makes the key and
// the held answer settles. No plain table's record is the load's own (loader.d.ts registerLoad), whatever answered the
// require: a record that a hook decided while no load had made the key carries the stamp, and the plain table's own
// object answer makes a CommonJS record, so the import waits for its own hook and keeps its own module, as natively
// (b43ce453, 68d1bf7d row 2). `script` runs the child as `bun <role>.mjs`, and `bun-test` as `bun test`, whose copy of
// fetchCommonJSModule's virtual-module block only that runs.

type ProvenanceCell = { id: string; branch: "script" | "bun-test"; answer: "null" | "echo" | "own" };
const provenanceCells: ProvenanceCell[] = [];
for (const branch of ["script", "bun-test"] as const)
  for (const answer of ["null", "echo", "own"] as const)
    provenanceCells.push({ id: `${branch}/${answer}`, branch, answer });

const PROVENANCE_CHILD = String.raw`
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
export async function main() {
  const c = JSON.parse(readFileSync(import.meta.dir + "/cell.json", "utf8"));
  const L = c.cap ? await import("bun:loader") : null;
  const require = createRequire(import.meta.url);
  const dir = import.meta.dir;
  const plain = dir + "/v.mjs";
  const K = c.cap ? plain + "?omp-context=1" : plain;
  const rel = value =>
    JSON.parse(JSON.stringify(value ?? null, (_, v) => (typeof v === "string" ? v.replaceAll(dir, "<dir>") : v)));
  ${OBSERVER}
  const failure = error => ({ error: rel(describeError(error)) });
  globalThis.evaluations = [];
  const decided = { from: "answer 2" };
  const owned = { from: "plain table" };
  const plainCalls = [];
  let hookCalls = 0;
  let release;
  const entered = Promise.withResolvers();
  const drop = c.cap
    ? L.registerLoad({
        queries: ["omp-context=1"],
        boundModule: {},
        resolve: () => null,
        load: () => null,
        require: key => createRequire(key.split("?")[0]),
        compiled() {},
        builtin: () => false,
        keyOf: () => null,
      })
    : () => {};
  Bun.plugin({
    name: "provenance",
    setup(build) {
      build.onLoad({ filter: /\/v\.mjs(\?.*)?$/ }, () => {
        if (++hookCalls > 1) return { exports: { __esModule: true, default: decided }, loader: "object" };
        const answer = Promise.withResolvers();
        release = () =>
          answer.resolve({
            contents: 'globalThis.evaluations.push("answer:1");\nexport default { from: "answer 1" };\n',
            loader: "js",
          });
        entered.resolve();
        return answer.promise;
      });
    },
  });
  const importing = import(K).then(
    ns => ({ ns }),
    error => ({ error }),
  );
  await entered.promise;
  drop();
  if (c.cap)
    L.setPlainTable({
      paths: new Set([K]),
      load(path, user) {
        plainCalls.push({ path: rel(path), user: user ? "decision" : null });
        if (c.answer === "echo") return user;
        return c.answer === "own" ? { exports: { __esModule: true, default: owned }, loader: "object" } : null;
      },
      resolve: () => null,
    });
  let required;
  let requiredValue;
  try {
    requiredValue = require(K);
    required = { value: rel(requiredValue) };
  } catch (error) {
    required = failure(error);
  }
  if (c.cap) L.runText(K, 1);
  release();
  const settled = await importing;
  const importedDefault = settled.ns ? settled.ns.default : undefined;
  console.log(
    JSON.stringify({
      record: {
        required,
        requiredIsDecided: requiredValue === decided,
        imported: settled.error ? failure(settled.error) : { value: rel(importedDefault) },
        importIsRequired: settled.ns ? importedDefault === requiredValue : null,
        cacheIsRequired: require.cache[K]?.exports === requiredValue,
        evaluations: globalThis.evaluations,
        hookCalls,
        plainCalls,
      },
    }),
  );
}
`;

async function runProvenanceChild(exe: string, cell: ProvenanceCell, role: "cap" | "twin", stackTraceLimit?: number): Promise<ChildRun> {
  const bunTest = cell.branch === "bun-test";
  const name = bunTest ? `${role}.test.mjs` : `${role}.mjs`;
  using dir = harness().tempDir("provenance", {
    "v.mjs": 'export default { from: "the file" };\n',
    "child.mjs": PROVENANCE_CHILD,
    "cell.json": JSON.stringify({ ...cell, cap: role === "cap" }),
    [name]: bunTest
      ? 'import { test } from "bun:test";\nimport { main } from "./child.mjs";\ntest("provenance", () => main());\n'
      : 'import { main } from "./child.mjs";\nawait main();\n',
  });
  await using proc = Bun.spawn({
    cmd: bunTest ? [exe, "test", `./${name}`] : [exe, name],
    cwd: String(dir),
    env: { ...harness().bunEnv, HOOK_MATRIX_STACK_TRACE_LIMIT: stackTraceLimit === undefined ? undefined : String(stackTraceLimit) },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 50_000,
  });
  const [stdout, stderrRaw, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  const line = stdout.split("\n").find(text => text.startsWith('{"record"'));
  const observedStackLimit = stdout.split("\n").filter(text => text.startsWith('{"stackTraceLimit"'))
    .map(text => JSON.parse(text).stackTraceLimit).at(-1) as number | undefined;
  const run: ChildRun = {
    record: line ? (JSON.parse(line).record as ChildRecord) : null,
    exitCode,
    signalCode: proc.signalCode,
    stderr: stderrRaw.replaceAll(String(dir), "<dir>"),
    stepLines: 0,
    errorLines: [],
    ...(observedStackLimit !== undefined ? { stackTraceLimit: observedStackLimit } : {}),
  };
  if (stackTraceLimit === undefined)
    stackReruns.set(run, () => runProvenanceChild(exe, cell, role, FULL_STACK_TRACE_LIMIT));
  return run;
}

async function runProvenanceCell(cell: ProvenanceCell) {
  const [twin, cap] = await Promise.all([
    runProvenanceChild(await officialTwinExe(), cell, "twin"),
    runProvenanceChild(harness().bunExe(), cell, "cap"),
  ]);
  await judgeRecorded("provenance", cell.id, { twin, cap }, () => provenanceJudge(cell, twin, cap));
}
function provenanceJudge(cell: ProvenanceCell, twin: ChildRun, cap: ChildRun) {
    same("twin self-check", "exit code", twin.exitCode, 0, "a clean exit");
    same("cap", "exit code", cap.exitCode, 0, "a clean exit");
    same("twin self-check", "record", twin.record, {
      required: { value: { from: "answer 2" } },
      requiredIsDecided: true,
      imported: { value: { from: "answer 1" } },
      importIsRequired: false,
      cacheIsRequired: true,
      evaluations: ["answer:1"],
      hookCalls: 2,
      plainCalls: [],
    });
    const plainCalls = [{ path: "<dir>/v.mjs?omp-context=1", user: "decision" }];
    // The plain table's own answer is what the require gets; the import keeps the twin's value.
    const required =
      cell.answer === "own" ? { required: { value: { from: "plain table" } }, requiredIsDecided: false } : {};
    same("cap", "record", cap.record, { ...twin.record, ...required, plainCalls });
}

/** Registers one test per provenance cell, named `provenance matrix [<cell id>]`. */
export function provenanceMatrixCells() {
  for (const cell of provenanceCells)
    test.concurrent(`provenance matrix [${cell.id}]`, () => runProvenanceCell(cell), 60_000);
}

// ---------- Reaches of a key whose module record is being made ----------
//
// Tests named `window edge [<scenario>]`, against official Bun 1.4.5. An import of A settles with an object answer
// whose `default` getter runs while A's module record is made, the window of a5f20f12 point 1, and reaches A from there.
// Each reach gets Bun's own outcome, with the hook asked as often as natively.
// - `nested`: the getter makes A (runText) and requires c.mjs, whose static import of b.json is answered with another
//   object. B's record is made inside A's, and B's `default` getter requires A. That reach of A is in A's window, inside
//   B's: it gets the hook's decision and asks no table (e3d82ab0 condition 1).
// - `same-key`: the getter makes A and requires it; the hook answers an ES module, so the `require` binds A's entry,
//   which makes A's record again inside the first making. Once that inner making ends, A has no entry left: in
//   `same-key-code` the hook answers the getter's second `require` of A, after it removed the record from Bun's require
//   cache, with another ES module, and official 1.4.5 gives that `require` the new module, not A's. So that second
//   `require` is a keyed `require` of a key with no entry: it gets the hook's decision (`{decided: true}` in
//   `same-key`) and asks `table.load` once with it, and an ES module that it gives a new entry is told to
//   `table.compiled`.
// - `plain-code` and `plain-file`: A is a path of no load. The `require` gets an ES module from the hook, or with no
//   hook from the file, and binds A's entry, as natively.

const WINDOW_FILES: Record<string, string> = {
  nested: "a.json",
  "same-key": "a.json",
  "same-key-code": "a.json",
  "plain-code": "a.json",
  "plain-file": "a.js",
};
// Official Bun 1.4.5's runs of A's getter, which a `require` that binds A's entry runs again, and the reach's result.
const WINDOW_GETTER_RUNS: Record<string, number> = {
  nested: 1,
  "same-key": 2,
  "same-key-code": 2,
  "plain-code": 2,
  "plain-file": 2,
};
const DECIDED_REACH = { value: { decided: true }, isDecided: true };
const ENTRY_REACH = { value: { default: "A" }, isDecided: false };
const WINDOW_REQUIRED: Record<string, unknown> = {
  nested: DECIDED_REACH,
  "same-key": DECIDED_REACH,
  "same-key-code": { value: { default: "second" }, isDecided: false },
  "plain-code": ENTRY_REACH,
  "plain-file": ENTRY_REACH,
};

const WINDOW_CHILD = String.raw`
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const c = JSON.parse(readFileSync(import.meta.dir + "/cell.json", "utf8"));
const keyed = c.cap && !c.scenario.startsWith("plain-");
const L = keyed ? await import("bun:loader") : null;
const require = createRequire(import.meta.url);
const dir = import.meta.dir;
const A = dir + "/" + c.file + (keyed ? "?omp-context=1" : "");
const rel = value =>
  JSON.parse(JSON.stringify(value ?? null, (_, v) => (typeof v === "string" ? v.replaceAll(dir, "<dir>") : v)));
${OBSERVER}
const failure = error => ({ error: rel(describeError(error)) });
globalThis.evaluations = [];
const DECIDED = { decided: true };
const CODE = 'globalThis.evaluations.push("code");\nexport default "code";\n';
const out = { hookCalls: [], reachCalls: [], aGetterRuns: 0 };
let reaching = false;
if (keyed)
  L.registerLoad({
    queries: ["omp-context=1"],
    boundModule: {},
    resolve: () => null,
    load(key, user, text) {
      if (reaching) out.reachCalls.push({ fn: "load", key: rel(key), user: user ? "decision" : null, text });
      return null;
    },
    require: key => createRequire(key.split("?")[0]),
    compiled(key, text, source, by) {
      if (reaching) out.reachCalls.push({ fn: "compiled", key: rel(key), text, by });
    },
    builtin: () => false,
    keyOf: () => null,
  });
function reach(field) {
  reaching = true;
  try {
    const value = require(A);
    out[field] = { value: rel(value), isDecided: value === DECIDED };
  } catch (error) {
    out[field] = failure(error);
  } finally {
    reaching = false;
  }
}
function act() {
  switch (c.scenario) {
    case "nested":
      try {
        out.c = rel(require("./c.mjs").default);
      } catch (error) {
        out.c = failure(error);
      }
      return;
    case "same-key":
    case "same-key-code":
      reach("first");
      delete require.cache[A];
      reach("required");
      return;
    case "plain-file":
      Bun.plugin.clearAll();
  }
  reach("required");
}
const entered = Promise.withResolvers();
let release = () => {};
let aCalls = 0;
Bun.plugin({
  name: "window edges",
  setup(build) {
    build.onLoad({ filter: /\/[ab]\.(json|js)$/ }, args => {
      const file = args.path.slice(args.path.lastIndexOf("/") + 1);
      out.hookCalls.push(file);
      if (file === "b.json")
        return {
          loader: "object",
          exports: {
            get default() {
              reach("required");
              return "B";
            },
          },
        };
      entered.resolve();
      const n = ++aCalls;
      if (n === 1) {
        const pending = Promise.withResolvers();
        release = () =>
          pending.resolve({
            loader: "object",
            exports: {
              get default() {
                if (++out.aGetterRuns === 1) {
                  if (keyed) L.runText(A, 1);
                  act();
                }
                return "A";
              },
            },
          });
        return pending.promise;
      }
      if (c.scenario === "same-key-code" && n > 2)
        return { contents: 'globalThis.evaluations.push("second");\nexport default "second";\n', loader: "js" };
      if (c.scenario === "nested" || n > 2) return { exports: { __esModule: true, default: DECIDED }, loader: "object" };
      return { contents: CODE, loader: "js" };
    });
  },
});
const importing = import(A).then(
  ns => ({ value: rel(ns.default) }),
  failure,
);
await Promise.race([entered.promise, importing]);
release();
out.imported = await importing;
const entry = require.cache[A];
out.cached = entry ? { loaded: entry.loaded, exports: rel(entry.exports) } : null;
out.evaluations = globalThis.evaluations;
console.log(JSON.stringify({ record: out }));
`;

async function runWindowEdge(scenario: string) {
  const files = (role: "cap" | "twin") => ({
    "a.json": '{ "from": "a" }\n',
    "a.js": 'globalThis.evaluations.push("file");\nexport default { from: "file" };\n',
    "b.json": '{ "from": "b" }\n',
    "c.mjs": 'import b from "./b.json";\nexport default b;\n',
    "cell.json": JSON.stringify({ scenario, file: WINDOW_FILES[scenario], cap: role === "cap" }),
    [`${role}.mjs`]: WINDOW_CHILD,
  });
  const [twin, cap] = await Promise.all([
    runChild(await officialTwinExe(), files("twin"), "twin", false),
    runChild(harness().bunExe(), files("cap"), "cap", false),
  ]);
  await judgeRecorded("window", scenario, { twin, cap }, () => windowJudge(scenario, twin, cap));
}
function windowJudge(scenario: string, twin: ChildRun, cap: ChildRun) {
    same("twin self-check", "exit code", twin.exitCode, 0, "a clean exit");
    same("cap", "exit code", cap.exitCode, 0, "a clean exit");
    same("twin self-check", "aGetterRuns", twin.record?.aGetterRuns, WINDOW_GETTER_RUNS[scenario], "the getter's runs");
    same("twin self-check", "required", twin.record?.required, WINDOW_REQUIRED[scenario], "Bun's own outcome");
    // The second `require` of the same-key scenarios meets no entry of A (see above).
    const second = { fn: "load", key: "<dir>/a.json?omp-context=1", user: "decision", text: 2 };
    const reachCalls: Record<string, unknown[]> = {
      "same-key": [second],
      "same-key-code": [second, { fn: "compiled", key: "<dir>/a.json?omp-context=1", text: 2, by: "require" }],
    };
    const want = reachCalls[scenario] ? { ...twin.record, reachCalls: reachCalls[scenario] } : twin.record;
    same("cap", "record", cap.record, expectedDiagnostics(want, [{ native: `<dir>/${WINDOW_FILES[scenario]}`, keyed: `<dir>/${WINDOW_FILES[scenario]}?${Q}` }]));
}

/** Registers one test per window edge, named `window edge [<scenario>]`. */
export function windowEdgeCells() {
  for (const scenario of Object.keys(WINDOW_FILES))
    test.concurrent(`window edge [${scenario}]`, () => runWindowEdge(scenario), 60_000);
}

// ---------- An import's own hook code installs the key's entry or record ----------
//
// Tests named `supersede edge [<scenario>]`, against official Bun 1.4.5. In each, another request changes what serves
// the key before the import's fetch decides (supersedingRecord); the import then asks no table after that point, and
// `compiled` is told of no text of its own. A `require` among those requests asks the table as it would anywhere.
// - `entry-import`: the import's synchronous onLoad callback requires the key, whose hook answers an ES module that the
//   `require` gives the key's entry, so that entry is past Fetching when the callback returns: the import shares that
//   module, as imports of one key share one module.
// - `entry-sync-queue`: the same, where the import is a static import of a module that a `require` loads, so the
//   import's fetch runs in a synchronous module queue, which takes a record of the key as a fetch that provides
//   nothing, as the asynchronous queue does.
// - `entry-sync-queue-load`: the same queue, where the import's `table.load` runs that `require`, so the fetch decides
//   after `load` (decision point 2). Its twin has no table, so its `require` runs before the import.
//   In both, the static import's first fetch is still running when the `require` comes, so the key's entry is New.
//   Every call of each method of the table is recorded with its phase (`tableCalls`) and compared with the twin's,
//   which has none, but for entry-sync-queue-load's own `load`: the `require`'s hook decides it, so Bun's own path
//   reads no file, and the table is asked no more often. A control of each adds one call of the table's `require` or
//   `keyOf` while the `require` runs, which must fail the edge at `tableCalls`.
// - `typed`: two JSON-typed imports of the key, which run no user code between them; the first's answer is pending
//   until the second has its module, which the first then shares.
// - `typed-saved-builtin`: the import, of an ES file, runs in a synchronous queue, and its callback loads a JSON-typed
//   import of the key, whose object answer's `default` getter runs the saved builtin on the record that a replaced
//   handler finished. That typed record is being made while the import is still fetching, the overlap where the mark
//   (LoadTables::recordInMaking) holds the key's string for another entry. The key's JavaScript entry is still New, so
//   it takes the builtin's text, as natively, and the import shares that module.
// - `compile-error`: the callback requires the key, whose table's own text fills the record and makes the key, then
//   answers code that does not compile. That record supersedes the import, and the decision's compile error fails it.
// - `drops-table`: the callback fills the record that way, drops the only table and answers code. That record still
//   supersedes the import, which binds it (record reuse); its twin has no record reuse, so the import gets the hook's
//   module there.

const SUPERSEDE_TABLE_TEXT = 'globalThis.bodies++;\nmodule.exports = { from: "table" };\n';
const SUPERSEDE_EDGES = {
  "entry-import": "subject.json",
  "entry-sync-queue": "subject.json",
  "entry-sync-queue-load": "subject.js",
  typed: "subject.json",
  "typed-saved-builtin": "subject.js",
  "compile-error": "subject.cjs",
  "drops-table": "subject.cjs",
} as const;

const SUPERSEDE_CHILD = String.raw`
import Module, { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
const c = JSON.parse(readFileSync(import.meta.dir + "/cell.json", "utf8"));
const L = c.cap ? await import("bun:loader") : null;
const require = createRequire(import.meta.url);
const dir = import.meta.dir;
const A = dir + "/" + c.file + (c.cap ? "?omp-context=1" : "");
const rel = value =>
  JSON.parse(JSON.stringify(value ?? null, (_, v) => (typeof v === "string" ? v.replaceAll(dir, "<dir>") : v)));
${OBSERVER}
const failure = error => ({ error: rel(describeError(error)) });
globalThis.bodies = 0;
globalThis.evaluations = [];
const out = { hookCalls: 0, importCalls: [] };
// Every call of each method of the table in the entry-sync-queue edges, with the phase it falls in.
if (c.scenario.startsWith("entry-sync-queue")) out.tableCalls = [];
// The saved builtin's own table calls in typed-saved-builtin.
if (c.scenario === "typed-saved-builtin") out.builtinCalls = [];
// "reach" while the import's hook runs a require, "import" otherwise until the import settles.
let phase = "setup";
const noteCall = call => out.tableCalls?.push({ phase, ...rel(call) });
const table = c.cap
  ? {
      queries: ["omp-context=1"],
      boundModule: {},
      resolve(specifier, referrer, type, user, mode, site) {
        noteCall({ fn: "resolve", specifier, referrer, type, user, mode, site });
        return null;
      },
      load(key, user, text) {
        noteCall({ fn: "load", key, user: user ? "decision" : null, text });
        if (phase === "import") out.importCalls.push({ fn: "load", user: user ? "decision" : null, text });
        if (phase === "builtin") out.builtinCalls.push({ fn: "load", user: user ? "decision" : null, text });
        if (phase === "import" && c.scenario === "entry-sync-queue-load") reachWithHook();
        return phase === "reach" && c.file.endsWith(".cjs") ? { contents: c.tableText, loader: "js" } : null;
      },
      require(key) {
        noteCall({ fn: "require", key });
        return createRequire(key.split("?")[0]);
      },
      compiled(key, text, source, by) {
        noteCall({ fn: "compiled", key, text, by });
        if (phase === "import") out.importCalls.push({ fn: "compiled", text, by });
        if (phase === "builtin") out.builtinCalls.push({ fn: "compiled", text, by });
      },
      builtin(key, text, line, column) {
        noteCall({ fn: "builtin", key, text, line, column });
        return false;
      },
      keyOf(path) {
        noteCall({ fn: "keyOf", path });
        return null;
      },
    }
  : null;
const drop = table ? L.registerLoad(table) : null;
let reached;
let record = null;
function reach() {
  phase = "reach";
  if (table && c.extra) table[c.extra](c.extra === "keyOf" ? dir + "/" + c.file : A);
  try {
    reached = require(A);
    out.required = { value: rel(reached) };
  } catch (error) {
    out.required = failure(error);
  } finally {
    phase = "import";
  }
}
const REQUIRE_CODE = 'globalThis.evaluations.push("require");\nexport default "require";\n';
// A require whose own hook answers an ES module, which the require gives the key's entry.
function reachWithHook() {
  Bun.plugin({
    name: "answers the require",
    setup(build) {
      build.onLoad({ filter: /subject\.[a-z]+$/ }, () => {
        ++out.hookCalls;
        return { contents: REQUIRE_CODE, loader: "js" };
      });
    },
  });
  reach();
}
let release = () => {};
// The record that a replaced handler finished, as on the re-entry matrix's SB route, and Bun's own handler.
let saved = null;
if (c.scenario === "typed-saved-builtin") {
  const own = Module._extensions[".js"];
  Module._extensions[".js"] = module => {
    module.exports = { fromHandler: true };
  };
  require(A);
  Module._extensions[".js"] = own;
  saved = { own, record: require.cache[A] };
}
function runSavedBuiltin() {
  const was = phase;
  phase = "builtin";
  try {
    saved.own(saved.record, dir + "/" + c.file);
    out.builtin = { exports: rel(saved.record.exports), loaded: saved.record.loaded };
  } catch (error) {
    out.builtin = failure(error);
  } finally {
    phase = was;
  }
}
const IMPORT_CODE = 'globalThis.evaluations.push("import");\nexport default "import";\n';
Bun.plugin({
  name: "supersede edges",
  setup(build) {
    build.onLoad({ filter: /subject\.[a-z]+$/ }, () => {
      const n = ++out.hookCalls;
      switch (c.scenario) {
        case "entry-import":
        case "entry-sync-queue":
          if (n > 1) return { contents: REQUIRE_CODE, loader: "js" };
          reach();
          return { contents: IMPORT_CODE, loader: "js" };
        case "typed": {
          if (n > 1) return { exports: { default: { from: "second" } }, loader: "object" };
          const pending = Promise.withResolvers();
          release = () => pending.resolve({ exports: { default: { from: "first" } }, loader: "object" });
          return pending.promise;
        }
        case "typed-saved-builtin":
          if (n > 1)
            return {
              loader: "object",
              exports: {
                get default() {
                  runSavedBuiltin();
                  return "typed";
                },
              },
            };
          phase = "reach";
          try {
            out.typed = rel(require("./y.mjs").default);
          } catch (error) {
            out.typed = failure(error);
          }
          phase = "import";
          return { contents: IMPORT_CODE, loader: "js" };
      }
      // No hook answers the require, so the table's own text fills its record.
      Bun.plugin.clearAll();
      reach();
      record = require.cache[A];
      if (c.scenario === "compile-error") return { contents: "export default {\n", loader: "js" };
      if (drop) drop();
      return { contents: IMPORT_CODE, loader: "js" };
    });
  },
});
// No hook answers the import in entry-sync-queue-load: only its require's own hook runs.
if (c.scenario === "entry-sync-queue-load") Bun.plugin.clearAll();
writeFileSync(dir + "/x.mjs", "import * as ns from " + JSON.stringify(A) + ";\nexport { ns };\n");
writeFileSync(dir + "/y.mjs", "import data from " + JSON.stringify(A) + ' with { type: "json" };\nexport default data;\n');
phase = "import";
let settled;
try {
  if (c.scenario === "entry-sync-queue-load" && !c.cap) reachWithHook();
  if (c.scenario.startsWith("entry-sync-queue") || c.scenario === "typed-saved-builtin")
    settled = { ns: require("./x.mjs").ns };
  else if (c.scenario === "typed") {
    const typed = { with: { type: "json" } };
    const first = import(A, typed);
    const second = await import(A, typed);
    release();
    settled = { ns: await first };
    out.importIsSecond = settled.ns === second;
  } else settled = { ns: await import(A) };
} catch (error) {
  settled = { error };
}
phase = "after";
out.imported = settled.error ? failure(settled.error) : { value: rel(settled.ns.default) };
if (c.scenario.startsWith("entry-")) out.importIsRequired = settled.ns === reached;
if (record) out.importIsRecord = settled.ns?.default === record.exports;
out.bodies = globalThis.bodies;
out.evaluations = globalThis.evaluations;
console.log(JSON.stringify({ record: out }));
`;

async function runSupersedeEdge(scenario: keyof typeof SUPERSEDE_EDGES, extra: "require" | "keyOf" | null = null) {
  const file = SUPERSEDE_EDGES[scenario];
  const cjs = file.endsWith(".cjs");
  const files = (role: "cap" | "twin") => ({
    // A table's own text stands for the file: the twin's file holds it. An ES file is one that Bun would compile and
    // report to `table.compiled` if the import read it.
    [file]: file.endsWith(".js")
      ? 'export default { from: "file" };\n'
      : !cjs
        ? '{ "from": "file" }\n'
        : role === "twin"
          ? SUPERSEDE_TABLE_TEXT
          : 'module.exports = { from: "file" };\n',
    "cell.json": JSON.stringify({ scenario, file, cap: role === "cap", tableText: SUPERSEDE_TABLE_TEXT, extra }),
    [`${role}.mjs`]: SUPERSEDE_CHILD,
  });
  const [twin, cap] = await Promise.all([
    runChild(await officialTwinExe(), files("twin"), "twin", false),
    runChild(harness().bunExe(), files("cap"), "cap", false),
  ]);
  await judgeRecorded("supersede", extra ? `${scenario}/control-${extra}` : scenario, { twin, cap }, () => supersedeJudge(scenario, twin, cap));
}
function supersedeJudge(scenario: keyof typeof SUPERSEDE_EDGES, twin: ChildRun, cap: ChildRun) {
    same("twin self-check", "exit code", twin.exitCode, 0, "a clean exit");
    same("cap", "exit code", cap.exitCode, 0, "a clean exit");
    same("twin self-check", "importCalls", twin.record?.importCalls, [], "no table");
    if (scenario === "typed-saved-builtin") {
      same(
        "cap",
        "record",
        cap.record,
        { ...twin.record, builtinCalls: [{ fn: "compiled", text: 2, by: "require" }] },
        "the rulings",
      );
      return;
    }
    if (scenario === "entry-sync-queue" || scenario === "entry-sync-queue-load") {
      same("twin self-check", "tableCalls", twin.record?.tableCalls, [], "no table");
      const { tableCalls, ...got } = (cap.record ?? {}) as Record<string, unknown>;
      const { tableCalls: twinCalls, ...want } = (twin.record ?? {}) as Record<string, unknown>;
      if (scenario === "entry-sync-queue") {
        same("cap", "record", got, want);
        same("cap", "tableCalls", tableCalls, twinCalls);
        return;
      }
      same("cap", "record", got, { ...want, importCalls: [{ fn: "load", user: null, text: 1 }] }, "the rulings");
      same(
        "cap",
        "tableCalls",
        tableCalls,
        [{ phase: "import", fn: "load", key: "<dir>/subject.js?omp-context=1", user: null, text: 1 }],
        "the rulings",
      );
      return;
    }
    if (scenario === "compile-error") {
      // Spec line 46: the position of a BuildMessage from Bun's own parse of the key's text names the key. That field
      // alone is mapped; every other field is the twin's.
      const want = structuredClone(twin.record) as unknown as {
        imported?: { error?: { class?: { name?: string }; position?: { file?: string } } };
      };
      const error = want.imported?.error;
      same("twin self-check", "imported.error.class.name", error?.class?.name, "BuildMessage", "Bun's own parse error");
      same(
        "twin self-check",
        "imported.error.position.file",
        error?.position?.file,
        "<dir>/subject.cjs",
        "the plain path",
      );
      error!.position!.file = `<dir>/subject.cjs?${Q}`;
      same("cap", "record", cap.record, want, "spec line 46: the key");
      return;
    }
    if (scenario !== "drops-table") {
      same("cap", "record", cap.record, twin.record);
      return;
    }
    same("twin self-check", "imported", twin.record?.imported, { value: "import" }, "the hook's module");
    same(
      "cap",
      "record",
      cap.record,
      { ...twin.record, imported: { value: { from: "table" } }, importIsRecord: true, evaluations: [] },
      "the rulings",
    );
}

// A control of each entry-sync-queue edge: with the table's `require`, or its `keyOf`, called once more while the
// import's `require` runs, as Bun would call it, the edge fails at `tableCalls` alone, which holds that call. The edge
// compares its table calls after the rest of its record, so that one call more or less fails there alone.
const supersedeControls = [
  {
    scenario: "entry-sync-queue",
    extra: "require",
    tableCalls: [{ phase: "reach", fn: "require", key: "<dir>/subject.json?omp-context=1" }],
  },
  {
    scenario: "entry-sync-queue-load",
    extra: "keyOf",
    tableCalls: [
      { phase: "import", fn: "load", key: "<dir>/subject.js?omp-context=1", user: null, text: 1 },
      { phase: "reach", fn: "keyOf", path: "<dir>/subject.js" },
    ],
  },
] as const;
async function runSupersedeControl({ scenario, extra, tableCalls }: (typeof supersedeControls)[number]) {
  const refused = await runSupersedeEdge(scenario, extra).then(
    () => null,
    (error: unknown) => error,
  );
  if (!(refused instanceof Unequal) || refused.category !== "cap" || refused.field !== "tableCalls")
    throw refused ?? new Error(`one more table.${extra} call passed the edge`);
  same("cap", "refused tableCalls", refused.got, tableCalls, `the edge's calls and one more table.${extra} call`);
}

/**
 * Registers one test per supersede edge, named `supersede edge [<scenario>]`, and one per control of an
 * entry-sync-queue edge, named `supersede edge [<scenario>/control: one more table.<method> call]`.
 */
export function supersedeEdgeCells() {
  for (const scenario of Object.keys(SUPERSEDE_EDGES) as (keyof typeof SUPERSEDE_EDGES)[])
    test.concurrent(`supersede edge [${scenario}]`, () => runSupersedeEdge(scenario), 60_000);
  for (const control of supersedeControls)
    test.concurrent(
      `supersede edge [${control.scenario}/control: one more table.${control.extra} call]`,
      () => runSupersedeControl(control),
      60_000,
    );
}

// ---------- A reach of a key while another entry of the key is being made ----------
//
// Cells named `overlap matrix [<making>/<route>/<key>/<entry>/<decision>]`. A record of the key that is not its
// JavaScript entry is made from an object answer, whose `default` getter reaches the key on one of the window's routes:
// a JSON-typed import (`json`), an import with another type attribute (`text`), or a Bun.ModuleGraph's import
// (`graph`). Meanwhile the key's JavaScript entry is absent while an untyped dynamic import of the key waits on its
// hook (`pending`), registered and Fetching while a static importer's import of the key waits on its hook (`static`),
// or holds the finished module of an untyped import (`done`). The key is made before the imports (`made`, by runText)
// or not (`unmade`; an owner's resolve makes it on the O19 routes). The reach's hooks give no answer (`none`), an object
// with an `__esModule` default (`object`), or an ES module (`code`).
// That other entry's making changes nothing for the reach, which concerns the key's JavaScript entry alone (15537168):
// each cell runs the same child with the reach done directly instead of inside the getter (`none` making), and wants
// every value, hook call and table call of the reach to match, natively and in the cap. The cap is also held to the
// official twin of the same child, as the record matrix is (30e8d4f1), apart from the cells that the rulings give
// another outcome, which carry its label (overlapLabel) and must show the key made before the reach's `require`, as the
// record matrix's labelled cells must (madeBeforeAnswer). Two label controls, `label-control/...`, label a reach of a
// key that no load made before it and want that label refused.

type OverlapMaking = "json" | "text" | "graph";
interface OverlapCell {
  id: string;
  making: OverlapMaking;
  route: "R13" | "U13" | "O19-step" | "SB";
  key: "made" | "unmade";
  entry: "pending" | "static" | "done";
  decision: "none" | "object" | "code";
  label: "record-reuse" | "set-aside" | null;
}
// The cells whose expected values follow the rulings, not the twin (89ea53b8): a load made the key before the reach's
// `require`, whose hook decides an object, while the key has an import entry. A finished entry gets record reuse
// (e00cc024): the `require` keeps the import's evaluated ES record. A dynamic import in flight waits for its own hook
// and then gets the record that the decision filled, the load's own (68d1bf7d row 2 with R1, loader.d.ts registerLoad).
// A static import's entry, registered and Fetching, gets M13's set-aside (U5), which the `require` binds. The key is
// made by runText (`made`), on the O19 routes by the owner's resolve, and on U13 by the reach's own requireUnderKey as
// it starts, before the hook's answer fills its record (d83acc2e option A). That making chooses no record of an entry
// that came before it: a finished entry keeps the twin's values, and a static entry in flight gets the filled record as
// a dynamic one does. The saved builtin's `require` asks no hook.
function overlapLabel(cell: Omit<OverlapCell, "id" | "label">): OverlapCell["label"] {
  if (cell.decision !== "object" || cell.route === "SB") return null;
  if (cell.key !== "made" && cell.route === "R13") return null;
  if (cell.key !== "made" && cell.route === "U13") return cell.entry === "done" ? null : "record-reuse";
  return cell.entry === "static" ? "set-aside" : "record-reuse";
}
const overlapCells: OverlapCell[] = [];
for (const making of ["json", "text", "graph"] as const)
  for (const route of ["R13", "U13", "O19-step", "SB"] as const)
    for (const key of ["made", "unmade"] as const)
      for (const entry of ["pending", "static", "done"] as const)
        for (const decision of ["none", "object", "code"] as const) {
          const cell = { making, route, key, entry, decision };
          overlapCells.push({
            id: [making, route, key, entry, decision].join("/"),
            ...cell,
            label: overlapLabel(cell),
          });
        }

const OVERLAP_CHILD = String.raw`
import Module, { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
const c = JSON.parse(readFileSync(import.meta.dir + "/cell.json", "utf8"));
const L = c.cap ? await import("bun:loader") : null;
const require = createRequire(import.meta.url);
const dir = import.meta.dir;
const Q = "omp-context=1";
const plain = dir + "/subject.js";
const id = c.cap ? plain + "?" + Q : plain;
const rel = value =>
  JSON.parse(
    JSON.stringify(value ?? null, (_, v) => (typeof v === "string" ? v.replaceAll(dir, "<dir>") : v)),
  );
${OBSERVER}
const failure = error => ({ error: rel(describeError(error)) });
globalThis.evaluations = [];
const out = { hookCalls: 0, reachCalls: [], calls: [] };
let reaching = false;
// Each making of the key, with the phase it falls in: the request begins as the reach's own require starts, after an
// owner's resolve, and settlement once the reach is done. requireUnderKey makes the key as it starts, but only after it
// read whether a load had made it, so its making falls in the request.
let phase = "setup";
const noteMade = by => out.calls.push({ phase, fn: "made", key: id.replace(dir, "<dir>"), by });
const requirer = require("./requirer.cjs");
if (c.cap)
  L.registerLoad({
    queries: [Q],
    boundModule: {},
    resolve(specifier) {
      if (specifier !== "./subject.js") return null;
      noteMade("resolve");
      return { key: id };
    },
    load(key, user, text) {
      if (reaching) out.reachCalls.push({ fn: "load", user: user ? "decision" : null });
      return null;
    },
    require: key => createRequire(key.split("?")[0]),
    compiled(key, text, source, by) {
      if (reaching) out.reachCalls.push({ fn: "compiled", by });
    },
    builtin: () => false,
    keyOf: () => null,
  });
const own = Module._extensions[".js"];
let record = null;
if (c.route === "SB") {
  Module._extensions[".js"] = module => {
    module.exports = { fromHandler: true };
  };
  require(id);
  Module._extensions[".js"] = own;
  record = require.cache[id];
}
if (c.cap && c.key === "made") {
  noteMade("runText");
  L.runText(id, 1);
}
function underKey(key, load) {
  noteMade("requireUnderKey");
  if (load) return load.requireUnderKey(key, (type, referrer) => L.requireStep(key.split("?")[0], type, referrer));
  return L.requireUnderKey(key, L.requireStep(key.split("?")[0]));
}
function asked(load, key, cell) {
  phase = "request";
  return load(key, cell);
}
function route() {
  switch (c.route) {
    case "R13":
      return asked(requirer.load, id);
    case "U13":
      return c.cap ? asked(underKey, id) : asked(require, plain);
    case "SB":
      phase = "request";
      own(record, plain);
      return { exports: record.exports, loaded: record.loaded };
  }
  if (!c.cap) return asked(requirer.require, "./subject.js");
  return L.requireWithOwner(dir + "/requirer.cjs?" + Q, requirer.require, "./subject.js", (key, cell) => asked(underKey, key, cell));
}
function reach() {
  Bun.plugin.clearAll();
  if (c.decision !== "none")
    Bun.plugin({
      name: "decides the reach",
      setup(build) {
        build.onLoad({ filter: /subject\.js/ }, () => {
          out.hookCalls++;
          return c.decision === "object"
            ? { exports: { __esModule: true, default: { decided: true } }, loader: "object" }
            : { contents: 'globalThis.evaluations.push("decided");\nexport default "decided";\n', loader: "js" };
        });
      },
    });
  reaching = true;
  try {
    out.reached = { value: rel(route()) };
  } catch (error) {
    out.reached = failure(error);
  } finally {
    reaching = false;
    phase = "settlement";
  }
}
let release = () => {};
let calls = 0;
function installHook() {
  Bun.plugin({
    name: "overlap",
    setup(build) {
      build.onLoad({ filter: /subject\.js/ }, () => {
        out.hookCalls++;
        if (c.entry !== "done" && ++calls === 1) {
          const pending = Promise.withResolvers();
          release = () =>
            pending.resolve({ contents: 'globalThis.evaluations.push("import");\nexport default "import";\n', loader: "js" });
          return pending.promise;
        }
        return {
          loader: "object",
          exports: {
            get default() {
              reach();
              return "made";
            },
          },
        };
      });
    },
  });
}
let imported;
if (c.entry === "done") imported = await import(id).then(ns => ({ value: rel(ns.default) }), failure);
installHook();
if (c.entry !== "done") {
  if (c.entry === "static")
    writeFileSync(dir + "/importer.mjs", "import value from " + JSON.stringify(id) + ";\nexport default value;\n");
  imported = import(c.entry === "static" ? dir + "/importer.mjs" : id).then(ns => ({ value: rel(ns.default) }), failure);
  const waited = Promise.withResolvers();
  setTimeout(waited.resolve, 20);
  await waited.promise;
}
if (c.making === "none") reach();
else
  try {
    const ns = c.making === "graph" ? await new Bun.ModuleGraph().import(id) : await import(id, { with: { type: c.making } });
    out.making = rel(ns.default);
  } catch (error) {
    out.making = failure(error);
  }
release();
out.imported = await imported;
out.evaluations = globalThis.evaluations;
console.log(JSON.stringify({ record: out }));
`;

// A record of the child without what only the overlapping making adds: its own result and its own hook call.
function withoutMaking(record: Record<string, unknown> | null, making: boolean) {
  if (!record) return record;
  const { making: _making, ...rest } = record;
  return making ? { ...rest, hookCalls: (rest.hookCalls as number) - 1 } : rest;
}

// The cap's values, the reach's table calls and makings of the key aside: the twin's, except in a labelled cell
// (overlapLabel), where a hook decided an object for the `require` while the key has an import entry:
// - record reuse, finished entry: it keeps the ES record that the import made (requireImportedRecord, requireUnderKey),
//   so the `require` binds that module, and the decision is served for its errors alone;
// - record reuse, dynamic import still in flight: it binds the record that the decision filled for the `require`, so
//   the import gets that record's exports, and its own answer is never evaluated;
// - set-aside, a static import's entry registered and Fetching: it is the module that the `require` binds, as M13's
//   set-aside cells want (U5): the require's own fetch of the entry asks the hooks again, once more than natively, and
//   the entry takes that object, so the `require` gets its namespace and the import its default.
function overlapWant(cell: OverlapCell, twin: Record<string, unknown>) {
  const { reachCalls: _reachCalls, calls: _calls, ...want } = twin;
  const decided = { decided: true };
  if (cell.label === "set-aside")
    return {
      ...want,
      hookCalls: (twin.hookCalls as number) + 1,
      reached: { value: { __esModule: true, default: decided } },
      imported: { value: decided },
      evaluations: [],
    };
  if (cell.label !== "record-reuse") return want;
  if (cell.entry === "done") return { ...want, reached: { value: { default: { from: "file" } } } };
  return { ...want, imported: { value: decided }, evaluations: [] };
}

async function runOverlapCell(cell: OverlapCell) {
  const files = (cap: boolean, making: OverlapMaking | "none") => ({
    "subject.js": 'globalThis.evaluations.push("file");\nexport default { from: "file" };\n',
    "requirer.cjs": "module.exports = { load: id => require(id), require };\n",
    "cell.json": JSON.stringify({ ...cell, making, cap }),
    [`${cap ? "cap" : "twin"}.mjs`]: OVERLAP_CHILD,
  });
  const twinExe = await officialTwinExe();
  const [twin, twinAlone, cap, capAlone] = await Promise.all([
    runChild(twinExe, files(false, cell.making), "twin", false),
    runChild(twinExe, files(false, "none"), "twin", false),
    runChild(harness().bunExe(), files(true, cell.making), "cap", false),
    runChild(harness().bunExe(), files(true, "none"), "cap", false),
  ]);
  await judgeRecorded("overlap", cell.id, { twin, twinAlone, cap, capAlone }, () => overlapJudge(cell, twin, twinAlone, cap, capAlone));
}
function overlapJudge(cell: OverlapCell, twin: ChildRun, twinAlone: ChildRun, cap: ChildRun, capAlone: ChildRun) {
  const makings = (cap.record as { calls?: KeyMaking[] } | null)?.calls ?? [];
  const guard = cell.label ? overlapKeyMade(makings) : null;
  same("twin self-check", "exit code", twin.exitCode, 0, "a clean exit");
  same("twin self-check", "alone exit code", twinAlone.exitCode, 0, "a clean exit");
  same("cap", "exit code", cap.exitCode, 0, "a clean exit");
  same("cap", "alone exit code", capAlone.exitCode, 0, "a clean exit");
  if (cell.decision === "code")
    same(
      "twin self-check",
      "hook calls",
      (twinAlone.record as { hookCalls?: number } | null)?.hookCalls,
      { done: 1, pending: 2, static: 3 }[cell.entry] - (cell.route === "SB" ? 1 : 0),
      "the entry's state",
    );
  same(
    "twin self-check",
    "record",
    withoutMaking(twin.record, true),
    withoutMaking(twinAlone.record, false),
    "the reach alone",
  );
  if (cell.label)
    same("cap", "label", guard ? cell.label : makings, cell.label, "a key that a load made before the reach's fill");
  same(
    "cap",
    "record",
    withoutMaking(cap.record, true),
    withoutMaking(capAlone.record, false),
    "the reach with no other entry being made",
  );
  const { reachCalls: _reachCalls, calls: _calls, ...got } = cap.record as Record<string, unknown>;
  same("cap", "values", got, overlapWant(cell, expectedRecordFields(twin.record as unknown as Record<string, unknown>, "<dir>/subject.js", true)), "the twin and the rulings");
}

type KeyMaking = { phase: string; fn: string; key?: string; by?: string };
// Whether a load made the key before the reach's `require` filled its record: before the request, or by that
// `require`'s own requireUnderKey, which makes the key as it starts (d83acc2e option A, d0fff895 point 1).
function overlapKeyMade(makings: KeyMaking[]) {
  const key = "<dir>/subject.js?omp-context=1";
  return (
    madeBeforeAnswer(key, "request", makings) ||
    makings.some(
      call => call.fn === "made" && call.key === key && call.phase === "request" && call.by === "requireUnderKey",
    )
  );
}

// R13 makes the key nowhere, so a label on its reach must fail at the label, with the makings the cap saw. U13's
// requireUnderKey makes the key as it starts, so the label on its reach holds, with that making as the reason.
const overlapLabelControls = (["R13", "U13"] as const).map((route): [OverlapCell, KeyMaking[]] => [
  {
    id: `label-control/json/${route}/unmade/pending/object`,
    making: "json",
    route,
    key: "unmade",
    entry: "pending",
    decision: "object",
    label: "record-reuse",
  },
  route === "R13"
    ? []
    : [{ phase: "request", fn: "made", key: "<dir>/subject.js?omp-context=1", by: "requireUnderKey" }],
]);
async function runOverlapLabelControl(cell: OverlapCell, makings: KeyMaking[]) {
  const outcome = await runOverlapCell(cell).then(
    () => null,
    (error: unknown) => error,
  );
  judgeOverlapLabelControl(cell, makings, outcome);
}
function judgeOverlapLabelControl(cell: OverlapCell, makings: KeyMaking[], outcome: unknown) {
  const refused = outcome instanceof Unequal && outcome.category === "cap" && outcome.field === "label";
  if (cell.route === "U13") {
    // Only the label is this control's: the overlap cell of the same id judges every value.
    if (refused) throw outcome;
    same("cap", "label guard", overlapKeyMade(makings), true, "requireUnderKey's own making before its fill");
    return;
  }
  if (!refused) throw outcome ?? new Error("the label on a key that no load made was accepted");
  same("cap", "refused makings", (outcome as Unequal).got, makings, "the makings of an unmade key");
}

// ---------- Family RS: the record of an import's CommonJS answer ----------
//
// Cells named `rs matrix [<route>/<placer>/<moment>/<kind>/<loaded>]`, generated, and `rs matrix [named/<name>]`. A
// request of r.js (CommonJS, in a package with no type) runs under a live table whose `load` answers commonjs, while a
// placer puts a module under the key in Bun's require map at a moment. The twin, on official Bun 1.4.5, runs the same
// user code at the native point of each cap point. Placement before the request stays before the request, after the
// user's onLoad hook and before any table is asked. Unloaded published records whose filename is the plain path are
// observed natively twice: under K for the names, and under P for the entries, later reaches and identities, as Bun's
// failed import removes a module by its own filename and the loader's placement stands for the plain path. The cap's
// `load` stands for the file's body, a nested `load` for r2.js's body, and an answer getter for a
// getter on module.exports. Bun's own body supplies the during-load published twin's exports, while its loaded flag
// follows the answer-adoption contract separately. On the import route, a `require` in progress while `load` runs is
// the twin's require between `import()` and its await. Each child records the
// request's outcome, the require's return, the cache entry, a later require, the import's names and values, `loaded`
// and `children`, the identity pairs and the body count; the cap's record, its keys made plain except in an error's
// own text, must equal the twin's whole. The table calls have no native equal: the cap's `load` calls are held to
// loader.d.ts's numbering (each key's texts counted from 1 in call order) and to the keys the cell requests. A field
// is left out only under a label whose guard holds.

type RsRoute = "import" | "require";
type RsPlacer = "require" | "user" | "hook" | "publish";
type RsMoment = "before-load" | "during-load" | "nested" | "after-answer";
type RsKind = "placed" | "other" | "namespace";
interface RsCell {
  id: string;
  route: RsRoute | null;
  placer: RsPlacer | null;
  moment: RsMoment | null;
  kind: RsKind | null;
  loaded: boolean | null;
  named: string | null;
  nullLoad?: boolean;
  launch?: ChildLaunch;
}
type RsLabel = { fields: string[]; ruling: string; guard: (cap: Record<string, unknown>) => boolean };

// The combinations that no request can make, each dropped by the rule it names.
const RS_DROPS: [rule: string, drops: (cell: Omit<RsCell, "id" | "named">) => boolean][] = [
  [
    "an onLoad hook runs only when its own fetch asks it, before that fetch's load: never during the key's load or after its answer",
    cell => cell.placer === "hook" && (cell.moment === "during-load" || cell.moment === "after-answer"),
  ],
  [
    "the loader publishes its module before it answers",
    cell => cell.placer === "publish" && cell.moment === "after-answer",
  ],
  [
    "a require's own module exists only once the require starts, so an answer given before it cannot hold that module's exports",
    cell => cell.placer === "require" && cell.moment === "after-answer" && cell.kind === "placed",
  ],
];
const rsCells: RsCell[] = [];
const rsDropped: { combination: string; rule: string }[] = [];
for (const route of ["import", "require"] as const)
  for (const placer of ["require", "user", "hook", "publish"] as const)
    for (const moment of ["before-load", "during-load", "nested", "after-answer"] as const)
      for (const kind of ["placed", "other", "namespace"] as const)
        // A module that Bun's own require places has Bun's own `loaded`; the other placers make it loaded or not.
        for (const loaded of placer === "require" ? [null] : [true, false]) {
          const cell = { route, placer, moment, kind, loaded };
          const id = [route, placer, moment, kind, loaded === null ? "bun" : loaded ? "loaded" : "not-loaded"].join(
            "/",
          );
          const drop = RS_DROPS.find(([, drops]) => drops(cell));
          if (drop) rsDropped.push({ combination: id, rule: drop[0] });
          else rsCells.push({ id, ...cell, named: null });
        }

// Named cells, each a scenario of RS_CHILD's NAMED table, written the same for both roles where Bun has the same
// path, and with the twin's native point where the cap's point has none.
const RS_NAMED = [
  // The binder case: `load` of text 1 requires the key; that require's own fetch puts B under the key and answers
  // commonjs with r.js's body; text 1 answers commonjs with what the require returned. The control replaces nothing.
  "binder/swap",
  "binder/B-not-loaded",
  "binder/control",
  // The binder mark's own cases.
  "binder/two-binders",
  "binder/drop-between-take-and-record",
  "binder/loadRequire-exit",
  "binder/deleted-entry-keeps-handed-names",
  // The controls of the carrier that tells an import in flight that a require took a commonjs answer.
  "carrier/stale-require-before-import",
  "carrier/stale-earlier-import-binder",
  "carrier/no-take",
  "carrier/take-commonjs-text",
  "carrier/take-data-value",
  "carrier/take-replaced-handler",
  "carrier/pending-hook-commonjs",
  "carrier/pending-hook-null",
  "carrier/take-in-keyOf",
  "carrier/take-for-K2-nested",
  "carrier/typed-beside-require",
  "carrier/two-dynamic-roots",
  "carrier/static-beside-dynamic-root",
  "carrier/entry-removed-before-binder-selection",
  "carrier/entry-captured-before-removal",
  "carrier/take-inside-table-load",
  "carrier/take-inside-answer-validation-getter",
  "carrier/take-inside-table-load/no-take",
  "carrier/pending-take-cache-absent-at-settle",
  "carrier/pending-take-cache-absent-at-settle/no-take",
  "carrier/sync-no-hook-read-for-itself",
  "carrier/static-and-sync-refetch",
  "carrier/reentry-while-new",
  "carrier/reentry-record-first",
  "carrier/drop-while-pending",
  "carrier/abandoned-rejected",
  "carrier/abandoned-removed",
  "carrier/late-fulfill-after-replacement",
  "carrier/late-reject-after-replacement",
  "carrier/never-settles-continuation-collected",
  "carrier/never-settles-realm-teardown",
  "carrier/worker-terminated-mid-import",
  "carrier/removed-and-collected",
  "carrier/replaced-by-module-from-setup",
  "carrier/replaced-by-module-through-kept-build",
  "carrier/persistent-provider-from-setup",
  "carrier/persistent-provider-through-kept-build",
  "carrier/abandonment-without-take",
  "equal-but-distinct",
  // commonjs-answer.test.ts cells of the cjs patch that no generated cell is.
  "moved/require-hook-puts-nothing",
  "moved/require-load-puts-B-filename-not-key-loaded",
  "moved/require-load-puts-B-filename-not-key-not-loaded",
  "moved/published-then-load-puts-B",
  "moved/load-puts-B-handed-names-loaded",
  "moved/load-puts-B-handed-names-not-loaded",
  "moved/non-module-value-before-import",
] as const;
for (const name of RS_NAMED)
  rsCells.push({ id: `named/${name}`, route: null, placer: null, moment: null, kind: null, loaded: null, named: name });
// Each of these runs again with every `load` answering null, so that the cap runs the twin's own user code and the
// hooks decide every fetch, as natively: such a cell shows the entries' lifecycle apart from the commonjs answer, which
// no native hook can give.
const RS_LOAD_NULL = [
  "carrier/stale-earlier-import-binder",
  "carrier/two-dynamic-roots",
  "carrier/static-beside-dynamic-root",
  "carrier/entry-removed-before-binder-selection",
  "carrier/static-and-sync-refetch",
  "carrier/drop-while-pending",
  "carrier/abandoned-rejected",
  "carrier/abandoned-removed",
  "carrier/late-fulfill-after-replacement",
  "carrier/late-reject-after-replacement",
  "carrier/never-settles-continuation-collected",
  "carrier/never-settles-realm-teardown",
  "carrier/worker-terminated-mid-import",
  "carrier/removed-and-collected",
  "carrier/replaced-by-module-from-setup",
  "carrier/replaced-by-module-through-kept-build",
] as const;
for (const name of RS_LOAD_NULL)
  rsCells.push({
    id: `named/${name}/load-null`,
    route: null,
    placer: null,
    moment: null,
    kind: null,
    loaded: null,
    named: name,
    nullLoad: true,
  });
for (const name of ["carrier/persistent-provider-from-setup", "carrier/persistent-provider-through-kept-build"])
  rsCells.push({ id: `named/${name}/load-null`, route: null, placer: null, moment: null, kind: null, loaded: null, named: name, nullLoad: true });

const RS_CONSUMED = [
  "fetching-settled", "fetching-pending/table-data", "fetching-pending/lazy-cjs-text",
  "fetching-pending/lazy-cjs-throw", "fetching-pending/no-decision",
  "fetching-pending/file-read", "fetching-pending/drop-before-refetch",
  "fetching-pending/plain-table", "fetching-pending/no-loader", "fetching-pending/hijacked-extension",
  "fetched", "record-making",
  "remove-in-hook/code", "replace-in-hook/code", "remove-in-validator/code", "replace-in-validator/code",
  "remove-in-default/object", "replace-in-default/object",
  "post-provide/absent", "post-provide/restored", "post-provide/replaced", "post-provide/new",
  "fetch-failed", "load-own/post-provide/restored",
  "claimed-pending/fulfill", "claimed-pending/reject", "claimed-pending/intervening-record",
  "claimed-pending/entry-past-fetching", "claimed-pending/drop-table", "claimed-pending/realm-teardown",
  "already-settled-hook-promise", "nested-same-key", "hook-error", "validator-error", "default-error",
  "provider/keyof-claimed", "provider/keyof-not-claimed", "provider/owned-excluded",
  "claimed-pending/gc-while-pending", "claimed-pending/cache-deleted",
  "claimed-pending/worker-terminated", "claimed-pending/unreferenced-continuation",
] as const;
for (const name of RS_CONSUMED)
  rsCells.push({ id: `named/carrier/consumed/${name}`, route: null, placer: null, moment: null,
    kind: null, loaded: null, named: `carrier/consumed/${name}` });
rsDropped.push({
  combination: "named/carrier/consumed/fetching-pending/drop-in-refetch",
  rule: "An unmatched ask runs no callback to drop the table; a callback that drops it must answer an object and therefore decides (R13 hook-drops -> hook-settled). This impossible combination follows the named K2/R13 exclusion convention. dispatch://INFRA-8096/comment/815b8207-fd77-49c2-ae67-5b229926c5b3",
});
const RS_REFETCH_NO_MATCH: readonly string[] = [
  "fetching-pending/drop-before-refetch", "fetching-pending/plain-table", "fetching-pending/no-loader",
  "fetching-pending/isolation-cache", "fetching-pending/hijacked-extension",
];
for (const [name, launch] of [
  ["fetching-pending/compiled-builtin", "compiled-commonjs"],
  ["fetching-pending/isolation-cache", "test-isolate"],
] as const)
  rsCells.push({ id: `named/carrier/consumed/${name}`, route: null, placer: null, moment: null,
    kind: null, loaded: null, named: `carrier/consumed/${name}`, launch });
rsCells.push({
  id: "named/metadata/body-paths", named: "metadata/body-paths",
  route: null, placer: null, moment: null, kind: null, loaded: null,
});
// The host's own module of P beside the publish cells' placement at K, then the failed import of K (be723987).
const RS_HOST_ENTRY = "publish/failed-import-keeps-host-entry";
rsCells.push({
  id: `named/${RS_HOST_ENTRY}`,
  named: RS_HOST_ENTRY,
  route: null,
  placer: null,
  moment: null,
  kind: null,
  loaded: null,
});

export const rsReplayAliases: Readonly<Record<string, string>> = {
  "named/carrier/entry-replaced-during-binder": "named/carrier/entry-removed-before-binder-selection",
  "named/carrier/entry-replaced-during-binder/load-null": "named/carrier/entry-removed-before-binder-selection/load-null",
};

// RS cells that also assert the native facts of a named commonjs-answer case, keyed by cell id: the case's name, and
// the twin's record paths with their values, checked as twin self-checks.
export const rsMovedCells: Record<string, { from: string; check: Record<string, unknown> }> = {
  "import/publish/before-load/namespace/loaded": {
    from: "a module that the loader published under the key before the import, whose exports is another value: …",
    check: { "identity.B~entry": true, "identity.later~answered": null, "identity.default~B:exports": true, evaluations: 0 },
  },
  "import/publish/before-load/namespace/not-loaded": {
    from: "a module that the loader published under the key before the import, not loaded, whose exports is another value: …",
    check: { "identity.B~entry": true, "identity.later~answered": null, "cache.loaded": false, "cacheAtEnd.loaded": false, evaluations: 0 },
  },
  "import/hook/before-load/other/loaded": {
    from: "a user onLoad hook of the file puts a module of its own under the key before load is asked, marked loaded, …",
    check: {
      "cache.is": "B",
      "cache.loaded": true,
      "identity.B:exports~answered": false,
      "identity.later~B:exports": true,
    },
  },
  "require/hook/before-load/other/loaded": {
    from: "the hook puts a module of its own under the key, marked loaded, whose filename is the key: …",
    check: { "identity.req~A:exports": true, "identity.later~B:exports": true, "cache.is": "B", "cache.loaded": true },
  },
  "require/require/before-load/other/bun": {
    from: "load puts nothing under the key: the require and a later require get the answer, …",
    check: { "identity.req~A:exports": true, "identity.later~req": true, "cache.is": "A" },
  },
  "require/user/during-load/other/loaded": {
    from: "load puts a module of its own under the key, marked loaded, whose filename is the key: …",
    check: { "identity.req~A:exports": true, "identity.later~B:exports": true, "cache.is": "B", "cache.loaded": true },
  },
  "require/user/during-load/other/not-loaded": {
    from: "load puts a module of its own under the key, not marked loaded, whose filename is the key: …",
    check: { "identity.req~A:exports": true, "identity.later~B:exports": true, "cache.is": "B", "cache.loaded": false },
  },
  "import/user/during-load/other/loaded": {
    from: "load puts a module of its own under the key, marked loaded; the answer hands no namespace: …",
    check: {
      "cache.is": "B",
      "cache.loaded": true,
      "identity.B:exports~answered": false,
      "identity.later~B:exports": true,
    },
  },
  "import/user/during-load/other/not-loaded": {
    from: "load puts a module of its own under the key, not marked loaded; the answer hands no namespace: …",
    check: {
      "cache.is": "B",
      "cache.loaded": false,
      "identity.B:exports~answered": false,
      "identity.later~B:exports": true,
    },
  },
  "import/publish/during-load/placed/not-loaded": {
    from: "a module that the loader publishes under the key while load runs and runs the body into, …",
    check: { "cache.is": "B", "identity.B~entry": true, "identity.later~answered": true },
  },
  "named/moved/require-hook-puts-nothing": {
    from: "the hook puts nothing under the key: the require and a later require get the answer, …",
    check: { "identity.req~A:exports": true, "identity.later~req": true, "cache.is": "A" },
  },
  "named/moved/require-load-puts-B-filename-not-key-loaded": {
    from: "load puts a module of its own under the key, marked loaded, whose filename is not the key: …",
    check: { "identity.req~A:exports": true, "identity.later~B:exports": true, "cache.is": "B", "cache.loaded": true },
  },
  "named/moved/require-load-puts-B-filename-not-key-not-loaded": {
    from: "load puts a module of its own under the key, not marked loaded, whose filename is not the key: …",
    check: { "identity.req~A:exports": true, "identity.later~B:exports": true, "cache.is": "B", "cache.loaded": false },
  },
  "named/moved/published-then-load-puts-B": {
    from: "a module that the loader published under the key before the import, which load replaces with a module of its own: …",
    check: { cache: null, cacheAtEnd: null, evaluations: 0 },
  },
  "named/moved/load-puts-B-handed-names-loaded": {
    from: "load puts a module of its own under the key, marked loaded; the answer hands names: …",
    check: { "cache.is": "B", "cache.loaded": true, "identity.later~B:exports": true },
  },
  "named/moved/load-puts-B-handed-names-not-loaded": {
    from: "load puts a module of its own under the key, not marked loaded; the answer hands names: …",
    check: { "cache.is": "B", "cache.loaded": false, "identity.later~B:exports": true },
  },
  "named/carrier/no-take": {
    from: "nothing under the key: the answer's record goes in the require cache, …",
    check: { "identity.later~answered": true },
  },
  "named/moved/non-module-value-before-import": {
    from: "a value under the key that is no module, put there before the import: …",
    check: { "cache.is": "other", "identity.later~answered": true },
  },
};

// The cap hands names that Bun's own import does not derive, so its import's namespace and what reads it (a second
// import, the default) have no native equal; loader.d.ts (TableAnswer) states them: an import gets exactly the handed
// names. The guard: the cap's import holds exactly those names.
const handedNamesLabel: RsLabel = {
  fields: [
    "request",
    "importedAgain",
    "identity.default~req",
    "identity.default~A:exports",
    "identity.default~B:exports",
    "identity.default~entry:exports",
    "identity.default~answered",
    "identity.namespace~namespaceAgain",
  ],
  ruling: "loader.d.ts TableAnswer: an import gets exactly the handed names",
  guard: cap => Bun.deepEquals(cap.request, { value: { namespace: [["answer", true]] } }),
};
// A cap hook that stands where the twin has no hook (its body, or the binder case's require between import() and its
// await): the cap's hook calls are left out. The guard: the cap called the hook for its file before the first `load` of
// its key.
const hookStandsInLabel = (file: string, ruling: string): RsLabel => ({
  fields: ["hookCalls"],
  ruling,
  guard: cap => {
    const hooks = (cap.hookCalls as { path: string; ord: number }[]) ?? [];
    const loads = ((cap.tableCalls as { fn: string; key: string; ord: number }[]) ?? []).filter(
      call => call.fn === "load" && call.key === `<dir>/${file}?${Q}`,
    );
    return hooks.some(call => call.path === `<dir>/${file}` && (loads.length === 0 || call.ord < loads[0].ord));
  },
});
const BODY_TWIN = "5d02aad6: the twin of a hook whose text the table replaces is the body";
// 131f155b: no loader answers over a hook's text, so in these cells the hook answers with ES module text and still
// places B, the table forwards that answer as Oh My Pi's loadForLoad does, and the twin runs the same hook.
function rsHookEsTwin(cell: RsCell): boolean {
  return cell.route === "require" && cell.placer === "hook" && cell.moment === "before-load";
}
// A module placed before the request answers it with no table call (e874dd1a U3, spec line 62).
function rsPreTable(cell: RsCell): boolean {
  return (
    (cell.moment === "before-load" && (cell.placer === "user" || cell.placer === "publish")) ||
    cell.named === "moved/published-then-load-puts-B"
  );
}
// The twin places P under K as the cap does where P is not marked loaded, and its K run gives the names. Behaviour comes
// from a second twin that places P under P (rsFiles `plainForm`): a failed import evicts by the module's own filename,
// and the plain path is what the loader's placement stands for (fd6daf6f item 1, f97092c8).
function rsPublishTwinKeyed(cell: RsCell): boolean {
  return (
    cell.placer === "publish" && cell.loaded === false && (cell.moment === "before-load" || cell.route === "require")
  );
}
const RS_PLAIN_TWIN_FIELDS = ["cache", "cacheAtEnd", "later", "identity"];
function rsLabelOf(cell: RsCell): RsLabel | null {
  if (rsHookEsTwin(cell)) return null;
  if (cell.placer === "hook") return hookStandsInLabel(cell.moment === "nested" ? "r2.js" : "r.js", BODY_TWIN);
  if (cell.named === "moved/require-hook-puts-nothing") return hookStandsInLabel("r.js", BODY_TWIN);
  // The cap's dynamic import fetches within its import() call, so the require that comes before its load runs in the
  // import's own hook; the twin's runs between import() and its await, as in the binder case.
  if (cell.route === "import" && cell.placer === "require" && cell.moment === "before-load")
    return hookStandsInLabel(
      "r.js",
      "fdb569b3: the twin of a require before the import's load is a require between import() and its await",
    );
  if (
    cell.named === "moved/load-puts-B-handed-names-loaded" ||
    cell.named === "moved/load-puts-B-handed-names-not-loaded"
  )
    return handedNamesLabel;
  return null;
}

const RS_R =
  "globalThis.evaluations = (globalThis.evaluations ?? 0) + 1;\nglobalThis.captureA?.();\nglobalThis.atBody?.(module);\nmodule.exports = globalThis.exportsOf ? globalThis.exportsOf(module) : { answer: true };\nglobalThis.answered = module.exports;\n";
const RS_R2 = "globalThis.atNested?.(module);\nmodule.exports = { nested: true };\n";

// The user-hook helpers that RS_CHILD embeds where this text stands, kept apart so that the no-child controls can
// install the child's own hooks in-process (rsRecipe).
const RS_USER_HOOKS = String.raw`const installers = [];
// A file's hook is asked about the key itself once no live load holds its query (loader.d.ts, registerLoad), so each
// filter, written for the plain path, also matches that path with the query.
function hook(filter, answer) {
  const keyed = new RegExp(filter.source.replace(/\$$/, "(\\?" + Q + ")?$"));
  const install = () =>
    Bun.plugin({
      name: "rs " + filter,
      setup(build) {
        build.onLoad({ filter: keyed }, args => {
          S.hookCalls.push({ path: args.path, ord: ++ord });
          return answer(args);
        });
      },
    });
  installers.push(install);
  install();
}`;

const RS_CHILD = String.raw`
import Module, { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
${OBSERVER}
${observeRsMembership.toString()}
const c = workerData?.consumedLifecycle
  ? workerData.cell
  : JSON.parse(readFileSync(import.meta.dir + "/cell.json", "utf8"));
const L = c.cap ? await import("bun:loader") : null;
const require = createRequire(import.meta.url);
const dir = import.meta.dir;
const Q = "omp-context=1";
const path = c.launch === "compiled-commonjs" && c.cap ? globalThis.rsCompiled.root + "/r.js" : dir + "/r.js";
const path2 = dir + "/r2.js";
const embeddedRoot = c.launch === "compiled-commonjs" ? globalThis.rsCompiled.root : null;
const plainRoute = c.named === "carrier/consumed/fetching-pending/plain-table" ||
  c.named === "carrier/consumed/fetching-pending/no-loader" ||
  c.named === "carrier/consumed/fetching-pending/isolation-cache";
const keyed = (c.cap || c.nativeKeyedCache || c.named === "carrier/consumed/provider/keyof-claimed" ||
  c.named === "carrier/consumed/provider/owned-excluded") && !plainRoute;
const id = keyed ? path + "?" + Q : path;
const id2 = keyed ? path2 + "?" + Q : path2;
const entryId = dir + "/e.mjs" + (keyed ? "?" + Q : "");
const entry2Id = dir + "/e2.mjs" + (keyed ? "?" + Q : "");
const entry3Id = dir + "/e3.mjs" + (keyed ? "?" + Q : "");
const rel = value =>
  JSON.parse(JSON.stringify(value ?? null, (_, v) => typeof v !== "string" ? v :
    embeddedRoot ? v.replaceAll(dir, "<dir>").replaceAll(embeddedRoot, "<embedded>") : v.replaceAll(dir, "<dir>")));
function describe(value) {
  if (value === undefined) return "[undefined]";
  if (typeof value === "function") return "[function]";
  if (typeof value === "bigint" || typeof value === "symbol") return String(value);
  if (value === null || typeof value !== "object") return value;
  if (Object.prototype.toString.call(value) === "[object Module]")
    return { namespace: Object.keys(value).map(name => [name, describe(value[name])]) };
  try {
    return { json: JSON.parse(JSON.stringify(value)) };
  } catch {
    return "[not serializable]";
  }
}
function outcome(fn) {
  try {
    const value = fn();
    return { raw: value, out: { value: describe(value) } };
  } catch (error) {
    return { out: { error: describeError(error) } };
  }
}
// A request that is still pending after the deadline is recorded as such, so that a request that never settles is a
// result of the cell, not a child that the runner kills.
async function settled(promise, ms = 5000) {
  const deadline = Promise.withResolvers();
  const timer = setTimeout(() => deadline.resolve({ timeout: true }), ms);
  try {
    const result = await Promise.race([promise.then(value => ({ value }), error => ({ error })), deadline.promise]);
    if (result.timeout) return { out: { pending: "after " + ms + "ms" } };
    if ("error" in result) return { out: { error: describeError(result.error) } };
    return { raw: result.value, out: { value: describe(result.value) } };
  } finally {
    clearTimeout(timer);
  }
}
let ord = 0;
const S = {
  A: null, B: null, prior: null, inner: null, innerValue: undefined, nested: null, request: null, ns: undefined,
  def: undefined, req: undefined, outerRequiring: 0, innerRequiring: 0, hookCalls: [], tableCalls: [], extra: {},
  load: null, keyOf: null, drop: () => {}, pending: [], pendingCount: 0, hookSync: false, skipImportAgain: false,
};
const operandA = (!c.named && c.placer === "require" && c.kind === "placed" && c.route === "require") ||
  c.named?.startsWith("carrier/replaced-by-module-") || c.named?.startsWith("carrier/persistent-provider-") ||
  (c.named?.startsWith("carrier/consumed/") && /restored|\/new$|\/remove-in-|\/replace-in-|\/claimed-pending\//.test(c.named));
const prebodyOperand = c.named?.startsWith("carrier/consumed/") ||
  c.named?.startsWith("carrier/replaced-by-module-") || c.named?.startsWith("carrier/persistent-provider-");
const rsObservations = [];
const rsRealm = isMainThread ? "main" : "worker";
let capturedA = false;
let priorObserved = false;
let harnessFault;
const rsMarker = key => ({ $rsObservation: key });
const rsPrefix = () => rel({
  request: S.request, inner: S.inner, nested: S.nested, extra: S.extra,
  evaluations: globalThis.evaluations, hookCalls: S.hookCalls, tableCalls: S.tableCalls,
});
function rsStop(observation, value, entry) {
  const record = { rsStop: { ...observation, value, modules: { A: moduleOf(S.A), B: moduleOf(S.B) },
    identity: { "A~entry": pairIdentity(S.A, entry), "B~entry": pairIdentity(S.B, entry),
      "prior~entry": pairIdentity(S.prior, entry) }, observations: rsObservations } };
  if (!isMainThread) parentPort.postMessage({ rsObserverStop: rel(record) });
  else console.log(JSON.stringify({ record: rel(record), debug: Bun.version.includes("debug") }));
  process.exit(0);
}
const entryIsHeldA = entry => !!S.A && entry === S.A;
function observeRsCache(site, read, dependency = null) {
  const index = rsObservations.length;
  const key = rsRealm + ":" + index;
  const observation = { index, key, site, dependency, present: observeRsMembership(require.cache, id), prefix: rsPrefix() };
  rsObservations.push(observation);
  if (c.rsIdentityRead === key) {
    const entry = require.cache[id];
    if (dependency === "capture-A") S.A = entry ?? null;
    else if (dependency === "capture-prior") S.prior = entry ?? null;
    else S.observedEntry = entry;
  }
  if (c.rsStopAt === key) { const entry = require.cache[id]; rsStop(observation, read(entry), entry); }
  if (read === entryIsHeldA && !S.A &&
    !rsObservations.some(earlier => ["capture-A", "capture-prior", "is"].includes(earlier.dependency))) return false;
  return rsMarker(key);
}
const observedIdentity = (name, fallback) => ({ $rsIdentity: name, realm: rsRealm, fallback });
const pairIdentity = (a, b) => a == null || b == null ? null : a === b;
function rsHasMarker(value) {
  return !!value && typeof value === "object" && ("$rsObservation" in value ||
    Object.values(value).some(rsHasMarker));
}
let bodyCallback;
function atBody(module) { captureA(module); return bodyCallback?.(module); }
Object.defineProperty(globalThis, "atBody", {
  configurable: true, get: () => atBody, set: callback => { bodyCallback = callback; },
});
let refetchProbe;
globalThis.evaluations = 0;
globalThis.captureA = () => captureA();
if (c.cap && !plainRoute)
  S.drop = L.registerLoad({
    queries: [Q],
    boundModule: { default: {} },
    resolve: specifier =>
      S.answerOther && specifier === "./r.js"
        ? ((S.answerOther = false), { key: id2 })
        : specifier === "./r.js"
          ? { key: id }
          : specifier === "./r2.js"
            ? { key: id2 }
            : /^\.\/t\d+\.js$/.test(specifier)
              ? { key: dir + specifier.slice(1) + "?" + Q }
              : null,
    load(key, user, n) {
      S.tableCalls.push({ fn: "load", key, text: n, user: user ? (user.loader ?? "decision") : null, ord: ++ord });
      if (c.nullLoad) return null;
      return S.load ? S.load(key, user, n) : null;
    },
    require: key => createRequire(key.split("?")[0]),
    compiled(key, n, source, by, loader) {
      S.tableCalls.push(loader === undefined ? { fn: "compiled", key, text: n, by, ord: ++ord }
        : { fn: "compiled", key, text: n, by, loader, ord: ++ord });
    },
    keyOf(p) {
      S.tableCalls.push({ fn: "keyOf", path: p, ord: ++ord });
      return S.keyOf ? S.keyOf(p) : null;
    },
    builtin: () => false,
  });
const text = file => readFileSync(embeddedRoot && file === path ? dir + "/r.js" : file, "utf8");
function placeB(loaded = true, exports = { stale: true }, filename = id) {
  if (S.B) return S.B;
  captureA();
  if (!priorObserved) { priorObserved = true; observeRsCache("prior-before-B", entryOf, "capture-prior"); }
  const m = new Module(id);
  m.filename = filename;
  m.loaded = loaded;
  m.exports = exports;
  require.cache[id] = S.B = m;
  return m;
}
// The loader's own module of the key, as it publishes it: its filename and id are the plain path.
function placeP(loaded = true, exports = { published: true }) {
  if (S.B) return S.B;
  captureA();
  if (!priorObserved) { priorObserved = true; observeRsCache("prior-before-P", entryOf, "capture-prior"); }
  const m = new Module(id);
  m.filename = path;
  m.id = path;
  m.loaded = loaded;
  m.exports = exports;
  require.cache[id] = S.B = m;
  return m;
}
// The loader runs the file's CommonJS body itself, into the module it is given.
function runFile(file, module) {
  new Function("module", "exports", text(file))(module, module.exports);
  return module.exports;
}
function captureA(module) {
  if (capturedA || !(S.innerRequiring || S.outerRequiring)) return;
  if (!operandA) {
    if (!(id in require.cache)) return;
    capturedA = true;
    observeRsCache("capture-A", moduleOf, "capture-A");
    return;
  }
  if (!c.cap && !module && !prebodyOperand) return;
  capturedA = true;
  S.A = c.cap || !module ? require.cache[id] : module;
  if (!S.A) {
    harnessFault = "active require of " + id + " supplied no fixture module";
    throw new Error("RS harness: " + harnessFault);
  }
}
function innerRequire() {
  S.innerRequiring++;
  try {
    const o = outcome(() => require(id));
    if (S.inner === null) {
      S.inner = o.out;
      S.innerValue = o.raw;
    }
    return o;
  } finally {
    S.innerRequiring--;
  }
}
${RS_USER_HOOKS}
// A hook whose answer to an import's fetch is pending until released, its first such answer settling as "settles"
// says and every later one fulfilling; a require's own fetch, and every fetch once S.hookSync is set, gets the file's
// text at once, as a require refuses a promise. "duringRequire" runs in the require's own hook call: user code inside
// that require's fetch, at a point that both children have.
function pendingHook(filter, file, settles = "fulfill", duringRequire = null) {
  hook(filter, () => {
    const answer = { contents: text(file), loader: "js" };
    if (S.innerRequiring) {
      captureA();
      duringRequire?.();
    }
    if (S.innerRequiring || S.outerRequiring || S.hookSync) return answer;
    const p = Promise.withResolvers();
    const mode = ++S.pendingCount === 1 ? settles : "fulfill";
    if (mode !== "never") S.pending.push(() => (mode === "reject" ? p.reject(new Error("hook rejected")) : p.resolve(answer)));
    return p.promise;
  });
}
const releaseAll = () => {
  for (const release of S.pending.splice(0)) release();
};
function nextTask() {
  const { promise, resolve } = Promise.withResolvers();
  setTimeout(resolve, 0);
  return promise;
}
const answerOf = (exports, namespace) =>
  namespace === undefined ? { loader: "commonjs", exports } : { loader: "commonjs", exports, namespace };
// The names Bun's own import derives for a module.exports, as a namespace object, its getters kept.
function namesOf(exports) {
  const names = { default: exports };
  for (const name of Object.keys(exports)) {
    const d = Object.getOwnPropertyDescriptor(exports, name);
    Object.defineProperty(
      names,
      name,
      d.get ? { enumerable: true, configurable: true, get: d.get } : { enumerable: true, configurable: true, writable: true, value: d.value },
    );
  }
  return names;
}
// The load that answers each fetch of r.js with commonjs of its body, run into a module of its own.
const freshLoad = (key, user, n) => {
  if (key === id2) return answerOf(runFile(path2, { exports: {} }));
  if (key !== id) return null;
  captureA();
  return answerOf(runFile(path, { exports: {} }));
};
// Oh My Pi's loadForLoad: a user hook's decision goes back unchanged; an undecided fetch gets the table's own answer.
const forwardLoad = (key, user, n) => (user !== null ? user : freshLoad(key, user, n));
async function requestImport(meanwhile, target = id) {
  const pending = import(target);
  await meanwhile?.();
  const o = await settled(pending);
  S.request = o.out;
  S.ns = target === id ? o.raw : o.raw?.ns;
  S.def = S.ns?.default;
}
function requestRequire() {
  S.outerRequiring++;
  try {
    const o = outcome(() => require(id));
    S.request = o.out;
    S.req = o.raw;
  } finally {
    S.outerRequiring--;
  }
}

async function generated() {
  const { route, placer, moment, kind, loaded } = c;
  const hookEs = route === "require" && placer === "hook" && moment === "before-load";
  function late(ex) {
    if (S.lateDone) return;
    S.lateDone = true;
    if (placer === "user") placeB(loaded, kind === "placed" ? ex : undefined);
    else innerRequire();
  }
  globalThis.exportsOf = module => {
    let ex;
    if (kind === "placed" && (placer === "user" || placer === "hook") && moment !== "after-answer")
      ex = S.B ? S.B.exports : { answer: true };
    else if (kind === "placed" && placer === "require" && route === "require") ex = module.exports;
    else {
      ex = { answer: true };
      if (kind === "placed" && placer === "publish" && S.B) S.B.exports = ex;
    }
    if (moment === "after-answer" && route === "import")
      Object.defineProperty(ex, "late", {
        enumerable: true,
        configurable: true,
        get() {
          late(ex);
          return 1;
        },
      });
    return ex;
  };
  function duringLoad() {
    if (S.duringDone) return;
    S.duringDone = true;
    if (moment === "nested") S.nested = outcome(() => require(id2)).out;
    else if (moment === "during-load") {
      if (placer === "user") placeB(loaded);
      else if (placer === "publish" && (c.cap || kind !== "placed" || route === "require"))
        placeP(loaded, kind === "placed" ? {} : undefined);
      else if (placer === "require" && (route === "require" || c.cap)) innerRequire();
    } else if (moment === "before-load" && !c.cap && placer === "hook") placeB(loaded);
  }
  globalThis.atBody = module => {
    captureA();
    if (!c.cap && route === "import" && placer === "publish" && kind === "placed" && moment === "during-load" && !S.B)
      S.B = module;
    duringLoad();
  };
  globalThis.atNested = () => {
    if (placer === "user" || (placer === "hook" && !c.cap)) placeB(loaded);
    else if (placer === "publish") placeP(loaded, kind === "placed" ? {} : undefined);
    else if (placer === "require") innerRequire();
  };
  const withNames = exports => answerOf(exports, kind === "namespace" ? namesOf(exports) : undefined);
  S.load = (key, user, n) => {
    if (key === id2) return answerOf(runFile(path2, { exports: {} }));
    if (key !== id) return null;
    if (hookEs && user !== null) return user;
    if (S.innerRequiring) {
      captureA();
      return answerOf(runFile(path, { exports: {} }));
    }
    captureA();
    duringLoad();
    // After the answer, the table runs r.js's body once before it answers, as Oh My Pi does, so the twin is Bun's own
    // read of the CommonJS file and both sides count one body (9838d6bf).
    if (placer === "require" && route === "import")
      return withNames(kind === "placed" ? S.innerValue
        : moment === "after-answer" ? runFile(path, { exports: {} }) : globalThis.exportsOf(null));
    let m = { exports: {} };
    if (kind === "placed" && placer === "publish") m = S.B;
    else if (kind === "placed" && placer === "require") m = S.A;
    if (!(m === S.B && S.filled)) runFile(path, m);
    return withNames(m.exports);
  };
  if (moment === "before-load") {
    if (placer === "user") placeB(loaded);
    else if (placer === "publish") {
      const P = placeP(loaded, kind === "placed" ? {} : undefined);
      if (kind === "placed") {
        runFile(path, P);
        S.filled = true;
      }
    } else if (hookEs)
      hook(/\/r\.js$/, () => {
        placeB(loaded);
        return { contents: "globalThis.evaluations = (globalThis.evaluations ?? 0) + 1;\nexport const answer = true;\n", loader: "js" };
      });
    else if (placer === "hook" && c.cap)
      hook(/\/r\.js$/, () => {
        placeB(loaded);
        return { contents: text(path), loader: "js" };
      });
    else if (placer === "require" && route === "import" && c.cap)
      hook(/\/r\.js$/, () => {
        if (!S.innerRequiring && !S.tookInHook) {
          S.tookInHook = true;
          innerRequire();
        }
        return { contents: text(path), loader: "js" };
      });
  }
  if (moment === "nested" && placer === "hook" && c.cap)
    hook(/\/r2\.js$/, () => {
      placeB(loaded);
      return { contents: text(path2), loader: "js" };
    });
  if (route === "import")
    await requestImport(
      placer === "require" && !c.cap
        ? moment === "before-load" || moment === "during-load"
          ? innerRequire
          : moment === "nested"
            ? duringLoad
            : null
        : null,
    );
  else {
    requestRequire();
    if (moment === "after-answer") {
      if (placer === "user") placeB(loaded);
      else if (placer === "require") innerRequire();
    }
  }
}

// The binder case. The cap's text 1 requires the key, whose own fetch (a later text) answers; the twin's require runs
// between import() and its await, its Module._extensions handler at the point of the cap's later text.
function binderCap({ swap = false, loadedB = true, innerNull = false, between = null, names = false } = {}) {
  S.load = (key, user, n) => {
    if (key !== id) return null;
    if (!S.innerRequiring) {
      innerRequire();
      between?.();
      return answerOf(S.innerValue, names ? namesOf(S.innerValue) : undefined);
    }
    captureA();
    if (innerNull) return null;
    if (swap) placeB(loadedB);
    return answerOf(runFile(path, { exports: {} }));
  };
}
function binderTwin({ swap = false, loadedB = true } = {}) {
  const original = Module._extensions[".js"];
  Module._extensions[".js"] = function (module, filename) {
    if (filename === path) {
      captureA(module);
      if (swap) placeB(loadedB);
    }
    return original(module, filename);
  };
}
async function binder(options = {}) {
  if (c.cap) binderCap(options);
  else binderTwin(options);
  await requestImport(
    c.cap
      ? null
      : () => {
          innerRequire();
          options.between?.();
        },
  );
}
function secondBinder() {
  delete require.cache[id];
  const o = innerRequire();
  S.extra.inner2 = o.out;
  S.extra["inner2~inner"] = o.raw === S.innerValue;
}
// A fetch of the key stays in flight while its hook's answer is pending; a timer then runs the meanwhile code.
async function pendingImport({ load = freshLoad, settles = "fulfill", meanwhile = () => innerRequire(), target = id } = {}) {
  if (c.cap) S.load = load;
  pendingHook(/\/r\.js$/, path, settles);
  await requestImport(async () => {
    await nextTask();
    await meanwhile();
    releaseAll();
  }, target);
}
// A take for the static entry of the key in flight (e.mjs's import), which then settles; the settled entry is removed
// by the registry deletion of "delete require.cache[key]", maybe collected, and a later static import (e2.mjs) of the
// key makes a new entry, whose own fetch answers.
async function takeThenNewEntry(collect) {
  await pendingImport({ target: entryId });
  S.extra.first = S.request;
  delete require.cache[id];
  if (collect) for (let n = 0; n < 4; n++) Bun.gc(true);
  S.hookSync = true;
  await requestImport(null, entry2Id);
}
// Bun.plugin's module() removes the registry entry of its name whatever the entry's status (BunPlugin.cpp:161), and
// makes the name a virtual module; Bun.plugin.clearAll() then drops that module (with every hook, which go back as
// they were), so that only the entry's removal stays.
function removeEntry(name) {
  Bun.plugin({
    name: "remove " + name,
    setup(build) {
      build.module(name, () => ({ exports: { virtual: true }, loader: "object" }));
    },
  });
  Bun.plugin.clearAll();
  for (const install of installers) install();
}
async function carrierTakeAtTable(take = true, forward = false) {
  S.extra.stages = [];
  pendingHook(/\/r\.js$/, path);
  if (c.cap && forward) S.load = forwardLoad;
  else if (c.cap)
    S.load = (key, user, n) => {
      if (key !== id) return null;
      if (S.innerRequiring) return freshLoad(key, user, n);
      S.extra.stages.push({ at: "outer-load", cacheAbsent: !(id in require.cache), user: user?.loader ?? null });
      S.extra.stages.push({ at: "inside-load", cacheAbsent: !(id in require.cache) });
      if (take) innerRequire();
      else placeB(true, { answer: true });
      return answerOf({ outer: true });
    };
  await requestImport(async () => {
    await nextTask();
    S.extra.pendingStatic = S.pendingCount;
    S.extra.cacheBeforeSettle = !(id in require.cache);
    if (!c.cap || forward) {
      if (take) innerRequire();
      else placeB(true, { answer: true });
    }
    releaseAll();
  }, entryId);
}
async function carrierPendingTake(remove = false, take = true) {
  S.extra.stages = [];
  let removed = false;
  pendingHook(/\/r\.js$/, path, "fulfill", () => {
    if (!remove || removed) return;
    removed = true;
    removeEntry(id);
    S.extra.stages.push({ at: "require-hook-after-removal", cacheAbsent: !(id in require.cache) });
  });
  if (c.cap) S.load = forwardLoad;
  await requestImport(async () => {
    await nextTask();
    S.extra.pendingStatic = S.pendingCount;
    if (take) innerRequire();
    else placeB(true, { answer: true });
    S.extra.cacheAfterTake = observeRsCache("after-take", entry => entry === S.A, "A");
    delete require.cache[id];
    S.extra.cacheBeforeSettle = !(id in require.cache);
    releaseAll();
  }, entryId);
  if (remove) {
    S.extra.old = S.request;
    delete require.cache[id];
    const replacement = import(entry2Id);
    await nextTask();
    S.extra.replacementPending = S.pendingCount;
    S.extra.cacheBeforeReplacementSettle = !(id in require.cache);
    releaseAll();
    const o = await settled(replacement);
    S.extra.replacement = o.out;
    S.extra["replacement-default~req"] = o.raw?.ns?.default === S.innerValue;
    S.extra["replacement~old"] = o.raw?.ns === S.ns;
  }
}
async function carrierSyncReadForItself() {
  S.extra.stages = [];
  hook(/\/r\.js$/, () => {
    const p = Promise.withResolvers();
    S.pendingCount++;
    S.pending.push(() => p.resolve({ contents: text(path), loader: "js" }));
    return p.promise;
  });
  if (c.cap)
    S.load = (key, user, n) => {
      if (key !== id) return null;
      if (S.innerRequiring) return freshLoad(key, user, n);
      placeB(false, { readForItself: true });
      S.extra.stages.push({ at: "sync-outer-load", user: user?.loader ?? null,
        cacheIsB: observeRsCache("sync-outer-load", entry => entry === S.B), loaded: S.B?.loaded });
      delete require.cache[id];
      innerRequire();
      return answerOf({ outer: true });
    };
  const old = import(entryId);
  await nextTask();
  S.extra.pendingStatic = S.pendingCount;
  S.extra.cacheBeforeSyncFetch = !(id in require.cache);
  writeFileSync(dir + "/e2.mjs", "import * as ns from " + JSON.stringify(id) + ";\nexport { ns };\n");
  // Bun refuses a matched hook's undefined return, so the re-fetch of the key for e2.mjs's graph is undecided only
  // where no hook is registered.
  Bun.plugin.clearAll();
  const o = outcome(() => require(dir + "/e2.mjs"));
  S.request = o.out;
  S.ns = o.raw?.ns;
  S.def = S.ns?.default;
  releaseAll();
  S.extra.old = await outcomeOf(old);
}
async function consumedRequire(mode, lifetime = null) {
  S.extra.stages = [];
  S.extra.getters = {};
  const noMatchRefetch = ${JSON.stringify(RS_REFETCH_NO_MATCH)}.includes(mode);
  const fileReadControl = noMatchRefetch || mode === "fetching-pending/file-read" ||
    mode === "fetching-pending/compiled-builtin";
  if (mode === "fetching-pending/isolation-cache")
    S.extra.isolation = {
      warm: JSON.parse(readFileSync(dir + "/isolation-warm.json", "utf8")),
      warmGlobalAbsent: globalThis.rsWarmGlobal === undefined,
      cacheBefore: globalThis.rsIsolationCacheSourceType(path),
      requireCacheAbsent: !(id in require.cache),
    };
  if (mode === "fetching-pending/compiled-builtin") {
    S.extra.compiled = globalThis.rsCompiled.premise;
    const resolveFilename = Module._resolveFilename;
    Module._resolveFilename = function(specifier, ...args) {
      return specifier === id ? id : resolveFilename.call(this, specifier, ...args);
    };
  }
  if (mode.startsWith("provider/")) {
    const claims = mode !== "provider/keyof-not-claimed";
    const owned = mode === "provider/owned-excluded";
    S.extra.providerCalls = [];
    S.extra.providerAsked = false;
    S.extra.keyOfPaths = [];
    S.extra.keyOfAsked = false;
    const provider = () => {
      S.extra.providerCalls.push(path);
      S.extra.providerAsked = true;
      return { loader: "object", exports: { provider: true } };
    };
    if (owned) {
      if (c.cap) S.load = freshLoad;
      S.extra.ownedSetup = (await settled(import(entryId))).out;
      delete require.cache[id];
    }
    S.keyOf = p => {
      S.extra.keyOfPaths.push(p);
      S.extra.keyOfAsked = true;
      return claims ? id : null;
    };
    hook(/\/e2\.mjs$/, () => {
      Bun.plugin({ name: "unowned-provider", setup(build) { build.module(id, provider); } });
      S.extra.stages.push({ at: "provider-installed-in-hook" });
      return { contents: "import * as ns from " + JSON.stringify(id) + ";\nexport { ns };\n", loader: "js" };
    });
    if (c.cap && claims) S.load = freshLoad;
    const o = await settled(import(entry2Id));
    S.request = o.out; S.ns = o.raw?.ns; S.def = S.ns?.default;
    return;
  }
  const stages = S.extra.stages;
  const count = name => S.extra.getters[name] = (S.extra.getters[name] ?? 0) + 1;
  const file = { contents: text(path), loader: "js" };
  let second = Promise.withResolvers();
  let ready = Promise.withResolvers();
  let calls = 0;
  let mutated = false;
  let syncRequire = false;
  let nestedNew = false;
  let failedOuter;
  const replacements = [];
  writeFileSync(dir + "/trigger.js", "export {};\n");
  writeFileSync(dir + "/new-entry.mjs", "import " + JSON.stringify(id) + ";\n");
  let originalRelease = () => {};
  const pendingClaim = mode.startsWith("claimed-pending/");
  const observedOuter = lifetime ?? (mode === "claimed-pending/worker-terminated" ? { originalState: "pending" } : null);
  const postProvide = mode.startsWith("post-provide/") || mode === "load-own/post-provide/restored" || pendingClaim;
  const noOuter = mode.startsWith("load-own/");
  const tableAnswer = mode === "fetching-pending/table-data" ? "data" :
    mode === "fetching-pending/lazy-cjs-text" ? "text" :
    mode === "fetching-pending/lazy-cjs-throw" ? "throw" : null;
  const mutate = where => {
    if (mutated) return;
    mutated = true;
    captureA();
    removeEntry(id);
    const absent = !(id in require.cache);
    const restore = mode.includes("restored") || mode.endsWith("/new") ||
      mode.startsWith("remove-in-") || mode.startsWith("replace-in-") || pendingClaim;
    if (restore && S.A) require.cache[id] = S.A;
    if (mode.startsWith("replace-in-")) {
      const replacement = import(id);
      replacements.push(replacement);
      replacement.catch(() => {});
      stages.push({ at: "replacement-root-requested" });
    }
    if (mode.endsWith("/replaced")) placeB(true, { intervening: true });
    const cacheIdentity = observeRsCache("mutate-" + where, entry => ({
      restoredA: entry === S.A, cacheIsB: !!S.B && entry === S.B,
    }), "A");
    stages.push({ at: where, removed: absent, $rsSpread: cacheIdentity });
    if (mode.endsWith("/new") && where === "post-provide-export-getter") {
      nestedNew = true;
      S.extra.newEntry = outcome(() => require(dir + "/new-entry.mjs")).out;
      nestedNew = false;
    }
  };
  const answer = () => {
    const exports = {};
    if (mode.includes("default")) {
      exports.__esModule = true;
      Object.defineProperty(exports, "default", { enumerable: true, get() {
        count("default");
        if (mode === "default-error") throw new Error("consumed default error");
        mutate("default-getter");
        return { acquired: true };
      } });
      return { loader: "object", exports };
    }
    if (postProvide) {
      Object.defineProperty(exports, "acquired", { enumerable: true, get() {
        count("export");
        mutate("post-provide-export-getter");
        return true;
      } });
      if (!noOuter) {
        mutate("hook-before-provide");
        mutated = false;
      }
      return { loader: "object", exports };
    }
    if (mode.includes("validator")) return { contents: text(path), get loader() {
      count("loader");
      if (mode === "validator-error") throw new Error("consumed validator error");
      mutate("validator");
      return "js";
    } };
    if (mode.includes("-in-hook/")) mutate("hook");
    return file;
  };
  hook(/\/r\.js$/, () => {
    calls++;
    stages.push({ at: "hook", call: calls, requiring: !!S.innerRequiring,
      cacheIsA: observeRsCache("hook-" + calls, entryIsHeldA, "A") });
    if (nestedNew) {
      stages.push({ at: "nested-New-hook-threw" });
      throw new Error("consumed New hook");
    }
    if (calls > 1 && (pendingClaim || mode.startsWith("post-provide/") || mode.startsWith("load-own/")) && mutated) {
      if (pendingClaim && syncRequire) {
        stages.push({ at: "claimed-pending-hook", call: calls });
        return second.promise;
      }
      return file;
    }
    if (!syncRequire && !noOuter && calls === 1) {
      ready.resolve();
      if (mode === "fetch-failed") return Promise.reject(new Error("consumed initial fetch rejected"));
      if (mode === "fetching-settled" || mode === "fetched") return file;
      if (mode === "record-making") return { loader: "object", exports: { get during() {
        stages.push({ at: "record-making-export-getter" });
        syncRequire = true;
        innerRequire();
        syncRequire = false;
        return true;
      } } };
      const p = Promise.withResolvers();
      originalRelease = () => p.resolve(file);
      if (lifetime) lifetime.promises.originalHook = new WeakRef(p.promise);
      return p.promise;
    }
    if (syncRequire) {
      captureA();
      if (mode === "record-making") stages.push({ at: "require-during-record-making" });
      if (mode === "nested-same-key" && calls === 2)
        S.extra.nested = outcome(() => require(id)).out;
      if (mode === "hook-error") throw new Error("consumed hook error");
      if (mode.startsWith("fetching-pending/") && calls > 2) {
        if (fileReadControl) refetchProbe = { hookOrd: ord, hookCall: calls };
        if (tableAnswer === "data" && !c.cap) return { contents: '{ "answer": true }', loader: "json" };
        return undefined;
      }
      if (mode === "fetching-pending/no-decision") return undefined;
      if (mode === "already-settled-hook-promise") {
        const p = Promise.resolve(file);
        p.then(() => stages.push({ at: "user-then" }));
        return p;
      }
      const acquired = answer();
      if (mode === "fetching-pending/drop-before-refetch") S.drop();
      if (mode === "fetching-pending/compiled-builtin" && c.cap) {
        S.drop();
        refetchProbe = { hookOrd: ord, hookCall: calls };
      }
      // Bun refuses a matched hook's undefined return; no decision requires no matching registration.
      if (noMatchRefetch || mode === "fetching-pending/file-read") {
        Bun.plugin.clearAll();
        refetchProbe = { hookOrd: ord, hookCall: calls };
      }
      return acquired;
    }
    return file;
  });
  // The body names A as the cap's table load does, before it runs; the cap's table and the twin's r.js hold this text.
  const tableText = "globalThis.captureA?.();\n" + (tableAnswer === "throw"
    ? 'globalThis.evaluations++; module.exports = {}; throw new Error("consumed body error");\n'
    : 'globalThis.evaluations++; module.exports = { answer: true };\n');
  // The table's data has no twin of the cap's operation, since r.js is read as JavaScript.
  const tableTwin = !c.cap && (tableAnswer === "text" || tableAnswer === "throw");
  if (c.cap && tableAnswer)
    S.load = (key, user, n) => {
      if (key !== id || user !== null) return null;
      captureA();
      return tableAnswer === "data" ? { contents: '{ "answer": true }', loader: "json" } : { contents: tableText, loader: "js" };
    };
  if (mode === "fetching-pending/plain-table" && c.cap)
    L.setPlainTable({ paths: new Set([path]), resolve: () => null, load() { return null; } });
  if (mode === "fetching-pending/hijacked-extension") {
    const saved = Module._extensions[".js"];
    Module._extensions[".js"] = function(module, filename) {
      stages.push({ at: "saved-handler", filename });
      return saved(module, filename);
    };
  }
  let outer;
  if (!noOuter) {
    if (mode === "fetched") {
      const release = Promise.withResolvers();
      globalThis.consumedRelease = release.promise;
      writeFileSync(dir + "/e.mjs", 'import * as ns from "./r.js"; await globalThis.consumedRelease; export { ns };\n');
      outer = import(entryId);
      await ready.promise;
      await nextTask();
      stages.push({ at: "dependency-fetched-before-require" });
      syncRequire = true;
      innerRequire();
      syncRequire = false;
      release.resolve();
      const o = await settled(outer);
      S.request = o.out; S.ns = o.raw?.ns; S.def = S.ns?.default;
      return;
    }
    if (mode === "record-making") {
      const o = await settled(import(entryId));
      S.request = o.out; S.ns = o.raw?.ns; S.def = S.ns?.default;
      return;
    }
    if (mode === "fetching-settled") {
      writeFileSync(dir + "/e.mjs", 'import * as ns from "./r.js"; import "./trigger.js"; export { ns };\n');
      let acquisitions = 0;
      let tableLoads = 0;
      hook(/\/trigger\.js$/, () => {
        queueMicrotask(() => {
          const before = calls;
          const loadsBefore = S.tableCalls.filter(call => call.fn === "load" && call.key === id).length;
          syncRequire = true;
          innerRequire();
          syncRequire = false;
          acquisitions = calls - before;
          tableLoads = S.tableCalls.filter(call => call.fn === "load" && call.key === id).length - loadsBefore;
          stages.push({ at: "settled-entry-require-returned" });
        });
        return { contents: "export {};\n", loader: "js" };
      });
      outer = import(entryId);
      await settled(outer).then(o => {
        S.request = o.out; S.ns = o.raw?.ns; S.def = S.ns?.default;
        S.extra.settledRequire = { acquisitions, tableLoads, sameNamespace: o.raw?.ns === S.innerValue };
      });
      return;
    }
    outer = import(entryId);
    if (observedOuter) outer.then(
      () => observedOuter.originalState = "fulfilled",
      () => observedOuter.originalState = "rejected",
    );
    const entered = await Promise.race([ready.promise.then(() => true), outer.then(() => false, () => false)]);
    if (!entered) {
      const o = await settled(outer);
      S.request = o.out;
      return;
    }
  }
  if (mode === "fetch-failed") {
    failedOuter = await settled(outer);
    stages.push({ at: "initial-fetch-failed", error: failedOuter.out });
  }
  // A table-owned answer needs user null, which a matched callback cannot supply; the twin's require meets no hook
  // either, and reads the table's text from r.js.
  if (tableTwin) writeFileSync(path, tableText);
  if ((c.cap && tableAnswer) || tableTwin) Bun.plugin.clearAll();
  syncRequire = true;
  innerRequire();
  syncRequire = false;
  if (noMatchRefetch || mode === "fetching-pending/file-read" || (c.cap && tableAnswer) || tableTwin)
    for (const install of installers) install();
  if (fileReadControl) refetchProbe = { ...refetchProbe, returnedOrd: ord, hooksAtReturn: calls,
    evaluations: globalThis.evaluations, cacheAbsent: !(id in require.cache) };
  stages.push({ at: "require-returned", cacheAbsent: !(id in require.cache) });
  S.extra.requireReturned = {
    evaluations: globalThis.evaluations,
    cacheAbsent: !(id in require.cache),
    cacheIsA: observeRsCache("require-returned", entryIsHeldA, "A"),
  };
  if (pendingClaim) {
    S.extra.synchronous = S.inner;
    if (mode === "claimed-pending/worker-terminated" || lifetime) {
      const pending = {
        stages: structuredClone(stages),
        getters: { ...S.extra.getters },
        synchronous: S.extra.synchronous,
        requireReturned: { ...S.extra.requireReturned },
        cache: observeRsCache("claimed-pending-cache", entry => moduleOf(entry)),
        modules: { A: moduleOf(S.A), B: moduleOf(S.B) },
        hookCalls: [...S.hookCalls],
        tableCalls: [...S.tableCalls],
        evaluations: globalThis.evaluations,
        originalRequest: { pending: observedOuter.originalState },
      };
      if (lifetime) {
        lifetime.promises.claimedHook = new WeakRef(second.promise);
        if (lifetime.read) lifetime.inBatch = lifetime.read();
        S.extra.lifecycle = { pending };
        removeEntry(id);
        removeEntry(entryId);
        stages.push({ at: "claimed-entry-removed-for-gc", cacheAbsent: !(id in require.cache) });
        Bun.plugin.clearAll();
        installers.length = 0;
        S.pending.length = 0;
        S.load = null;
        S.keyOf = null;
        S.A = S.B = S.prior = null;
        S.innerValue = S.ns = S.def = S.req = undefined;
        second = ready = originalRelease = outer = failedOuter = null;
        replacements.length = 0;
        S.request = { pending: lifetime.originalState };
        return;
      }
      const post = pending.stages.findIndex(stage => stage.at === "post-provide-export-getter" && stage.removed &&
        (stage.restoredA || rsHasMarker(stage)));
      const hook = pending.stages.findIndex(stage => stage.at === "claimed-pending-hook");
      const refused = pending.stages.findIndex(stage => stage.at === "require-returned" && stage.cacheAbsent);
      const reached = post >= 0 && hook > post && refused > hook &&
        pending.synchronous?.error?.class?.name === "TypeError" && !(id in require.cache);
      parentPort.postMessage(rel({ ...(reached ? { reached: "claimed-pending-refused" } : { failed: "claimed-pending-premise" }),
        lifecycle: pending, rsObserver: { version: 1, realm: rsRealm, observations: rsObservations, operandA, harnessFault } }));
      const stopped = Promise.withResolvers();
      parentPort.addEventListener("message", stopped.resolve, { once: true });
      await stopped.promise;
      return;
    }
    if (mode.endsWith("/intervening-record")) placeB(true, { intervening: true });
    if (mode.endsWith("/entry-past-fetching")) S.extra.intervening = await outcomeOf(import(id));
    if (mode.endsWith("/drop-table")) S.drop();
    if (mode.endsWith("/gc-while-pending")) {
      for (let n = 0; n < 4; n++) Bun.gc(true);
      await nextTask();
      stages.push({ at: "claimed-gc-ran" });
    }
    if (mode.endsWith("/cache-deleted")) {
      delete require.cache[id];
      stages.push({ at: "claimed-cache-deleted", absent: !(id in require.cache) });
    }
    if (mode.endsWith("/realm-teardown")) {
      S.extra.unsettledAtTeardown = true;
      S.skipImportAgain = true;
      S.request = { pending: "realm teardown" };
      return;
    }
    if (mode.endsWith("/reject")) second.reject(new Error("consumed later rejection"));
    else second.resolve({ contents: 'export const later = "claimed";\n', loader: "js" });
    await nextTask();
    S.extra.afterSettlement = await outcomeOf(import(id));
  }
  let outerState = "pending";
  outer?.then(() => outerState = "fulfilled", () => outerState = "rejected");
  await nextTask();
  stages.push({ at: "before-original-release", state: outerState });
  originalRelease();
  if (outer) {
    const o = failedOuter ?? await settled(outer);
    S.request = o.out; S.ns = o.raw?.ns; S.def = S.ns?.default;
  } else S.request = S.inner;
  if (replacements.length) S.extra.replacements = await Promise.all(replacements.map(outcomeOf));
}
async function consumedUnreferenced() {
  const size = await indexSize();
  await nextTask();
  for (let n = 0; n < 4; n++) Bun.gc(true);
  const baseline = size.read?.();
  const lifetime = { read: size.read, promises: {}, originalState: "pending" };
  await consumedRequire("claimed-pending/unreferenced-continuation", lifetime);
  S.extra.lifecycle ??= {};
  S.extra.lifecycle.scopeReturned = true;
  await nextTask();
  for (let n = 0; n < 4; n++) Bun.gc(true);
  S.extra.lifecycle.hookPromisesAliveAfterGc = Object.fromEntries(
    Object.entries(lifetime.promises).map(([name, weak]) => [name, weak.deref() !== undefined]),
  );
  S.extra.lifecycle.originalStateAfterGc = lifetime.originalState;
  if (c.cap) S.sizeAssertion = size.read
    ? { status: "measured", baseline, reads: [{ inBatch: lifetime.inBatch, after: size.read() }] }
    : { status: "unavailable", reason: size.reason };
  if (c.cap) S.load = freshLoad;
  await requestImport(null, entry2Id);
}
const outcomeOf = async promise => (await settled(promise)).out;
// The size of the fork's index of keyed fetches, read through keyedFetchIndexSize of bun:internal-for-testing where the
// build exports it, which only the cap can; otherwise no reader, and the reason. The module is imported here, not
// statically, because whether it holds the export is what this decides.
async function indexSize() {
  if (!c.cap) return { read: null, reason: "the twin has no index of keyed fetches" };
  let internal;
  try {
    internal = await import("bun:internal-for-testing");
  } catch (error) {
    return { read: null, reason: "bun:internal-for-testing did not load: " + String(error?.message ?? error) };
  }
  if (typeof internal.keyedFetchIndexSize !== "function")
    return { read: null, reason: "bun:internal-for-testing has no keyedFetchIndexSize export" };
  return { read: () => internal.keyedFetchIndexSize(), reason: null };
}

const NAMED = {
  "binder/swap": () => binder({ swap: true }),
  "binder/B-not-loaded": () => binder({ swap: true, loadedB: false }),
  "binder/control": () => binder(),
  "binder/two-binders": () => binder({ between: secondBinder }),
  "binder/drop-between-take-and-record": () => binder({ between: () => S.drop() }),
  "binder/loadRequire-exit": () => binder({ innerNull: true }),
  "binder/deleted-entry-keeps-handed-names": () =>
    binder({ names: true, between: () => delete require.cache[id] }),
  async "carrier/stale-require-before-import"() {
    if (c.cap) S.load = freshLoad;
    innerRequire();
    delete require.cache[id];
    await requestImport();
  },
  "carrier/stale-earlier-import-binder": () => takeThenNewEntry(false),
  async "carrier/no-take"() {
    if (c.cap) S.load = freshLoad;
    await requestImport();
  },
  async "carrier/take-commonjs-text"() {
    if (c.cap)
      S.load = (key, user, n) => {
        if (key !== id) return null;
        if (!S.innerRequiring) {
          innerRequire();
          return answerOf({ outer: true });
        }
        captureA();
        return { contents: text(path), loader: "js" };
      };
    else binderTwin();
    await requestImport(c.cap ? null : innerRequire);
  },
  async "carrier/take-data-value"() {
    if (c.cap)
      S.load = (key, user, n) => {
        if (key !== id) return null;
        if (!S.innerRequiring) {
          innerRequire();
          return answerOf({ outer: true });
        }
        captureA();
        return { contents: '{ "data": 1 }', loader: "json" };
      };
    else {
      const original = Module._extensions[".js"];
      Module._extensions[".js"] = function (module, filename) {
        if (filename !== path) return original(module, filename);
        captureA(module);
        module.exports = { data: 1 };
      };
    }
    await requestImport(c.cap ? null : innerRequire);
  },
  async "carrier/take-replaced-handler"() {
    const original = Module._extensions[".js"];
    Module._extensions[".js"] = function (module, filename) {
      if (filename !== path) return original(module, filename);
      captureA(module);
      module.exports = { fromHandler: true };
    };
    if (c.cap)
      S.load = (key, user, n) => {
        if (key !== id) return null;
        if (!S.innerRequiring) {
          innerRequire();
          return answerOf({ outer: true });
        }
        return null;
      };
    await requestImport(c.cap ? null : innerRequire);
  },
  "carrier/pending-hook-commonjs": () => pendingImport(),
  "carrier/pending-hook-null": () => pendingImport({ load: () => null }),
  // An owned require whose options.paths resolve r.js, where resolve answers r2.js's key for that one request, asks
  // table.keyOf about r.js while the import's hook answer is pending; keyOf takes there and gives the key, whose record
  // the owned require then gets. The twin takes at the same moment and then requires the key.
  async "carrier/take-in-keyOf"() {
    if (c.cap)
      S.keyOf = p => {
        if (p !== path) return null;
        S.tookInKeyOf = S.pendingCount === 1 && S.request === null;
        innerRequire();
        return id;
      };
    await pendingImport({
      meanwhile: () => {
        let asked;
        if (c.cap) {
          S.answerOther = true;
          asked = outcome(() =>
            L.requireWithOwner(entryId, createRequire(dir + "/e.mjs"), "./r.js", () => undefined, { paths: [dir] }),
          );
        } else {
          innerRequire();
          asked = outcome(() => require(id));
        }
        S.extra.asked = asked.out;
        S.extra["asked~inner"] = asked.raw !== undefined && asked.raw === S.innerValue;
      },
    });
    S.extra.tookInKeyOf = c.cap ? !!S.tookInKeyOf : true;
  },
  async "carrier/take-for-K2-nested"() {
    let calls = 0;
    hook(/\/r2\.js$/, () => {
      const answer = { contents: text(path2), loader: "js" };
      if (++calls > 1) return answer;
      const p = Promise.withResolvers();
      S.pending.push(() => p.resolve(answer));
      return p.promise;
    });
    globalThis.atBody = () => {
      if (!c.cap && !S.nested) S.nested = outcome(() => require(id2)).out;
    };
    // K2's hook decides each of K2's fetches, in both children; K's own fetch answers commonjs.
    if (c.cap)
      S.load = (key, user, n) => {
        if (key !== id) return null;
        if (!S.nested) S.nested = outcome(() => require(id2)).out;
        return answerOf(runFile(path, { exports: {} }));
      };
    const second = import(entry3Id);
    await nextTask();
    await requestImport();
    releaseAll();
    S.extra.K2 = await outcomeOf(second);
  },
  async "carrier/typed-beside-require"() {
    if (c.cap) S.load = freshLoad;
    const typed = import(id, { with: { type: "text" } });
    innerRequire();
    const o = await settled(typed);
    S.request = o.out;
  },
  async "carrier/two-dynamic-roots"() {
    if (c.cap) S.load = freshLoad;
    pendingHook(/\/r\.js$/, path);
    const first = import(id);
    const second = import(id);
    await nextTask();
    innerRequire();
    releaseAll();
    const a = await settled(first);
    const b = await settled(second);
    S.request = a.out;
    S.ns = a.raw;
    S.def = a.raw?.default;
    S.extra.second = b.out;
    S.extra["second~first"] = a.raw !== undefined && a.raw === b.raw;
  },
  async "carrier/static-beside-dynamic-root"() {
    if (c.cap) S.load = freshLoad;
    pendingHook(/\/r\.js$/, path);
    const root = import(id);
    const viaStatic = import(entryId);
    await nextTask();
    innerRequire();
    releaseAll();
    const a = await settled(root);
    const b = await settled(viaStatic);
    S.request = a.out;
    S.ns = a.raw;
    S.def = a.raw?.default;
    S.extra.static = b.out;
    S.extra["static~root"] = a.raw !== undefined && b.raw?.ns === a.raw;
  },
  async "carrier/entry-removed-before-binder-selection"() {
    let replacement = null;
    pendingHook(/\/r\.js$/, path, "fulfill", () => {
      if (replacement) return;
      removeEntry(id);
      replacement = import(entry2Id);
    });
    if (c.cap) S.load = freshLoad;
    await requestImport(async () => {
      await nextTask();
      innerRequire();
      releaseAll();
    }, entryId);
    releaseAll();
    S.extra.replacement = replacement ? await outcomeOf(replacement) : null;
  },
  "carrier/entry-captured-before-removal": () => carrierPendingTake(true),
  "carrier/take-inside-table-load": () => carrierTakeAtTable(),
  "carrier/take-inside-answer-validation-getter": () => carrierTakeAtTable(true, true),
  "carrier/take-inside-table-load/no-take": () => carrierTakeAtTable(false),
  "carrier/pending-take-cache-absent-at-settle": () => carrierPendingTake(),
  "carrier/pending-take-cache-absent-at-settle/no-take": () => carrierPendingTake(false, false),
  "carrier/sync-no-hook-read-for-itself": () => carrierSyncReadForItself(),
  async "carrier/static-and-sync-refetch"() {
    let refetch = null;
    pendingHook(/\/r\.js$/, path, "fulfill", () => {
      refetch ??= import(id);
    });
    if (c.cap) S.load = freshLoad;
    await requestImport(async () => {
      await nextTask();
      innerRequire();
      releaseAll();
    }, entryId);
    releaseAll();
    S.extra.refetch = refetch ? await outcomeOf(refetch) : null;
  },
  // The twin of a commonjs table answer is Bun's own read of the CommonJS file (9838d6bf): here the twin requires the
  // key in the same turn as the import's start, where the cap's table load requires it before it answers.
  async "carrier/reentry-while-new"() {
    if (c.cap)
      S.load = (key, user, n) => {
        if (key !== id) return null;
        captureA();
        if (!S.innerRequiring && !S.reentered) {
          S.reentered = true;
          innerRequire();
        }
        // Once the inner require filled the module, the outer load answers its exports, as Oh My Pi's
        // evaluateGraphCommonJs returns cached.exports (consumer-c2 legacy-pi-compat.ts:5347-5349; d83acc2e).
        S.filledExports ??= runFile(path, { exports: {} });
        return answerOf(S.filledExports);
      };
    await requestImport(c.cap ? null : innerRequire, entryId);
  },
  // Oh My Pi's evaluateGraphCommonJs order: a loaded module goes under the key before the body runs into it, so the
  // body's own require of the key returns that module's exports. The twin is Bun's own read of the file (9838d6bf).
  async "carrier/reentry-record-first"() {
    // The twin's B is the module that Bun's own read holds under the key when the body starts, as the cap's B is the
    // loader's P (a9997286).
    globalThis.atBody = module => {
      if (!c.cap) S.B ??= module;
      if (S.reentered) return;
      S.reentered = true;
      innerRequire();
    };
    if (c.cap) S.load = (key, user, n) => (key === id ? answerOf(runFile(path, placeP(true, {}))) : null);
    await requestImport(null, entryId);
  },
  "carrier/drop-while-pending": () =>
    pendingImport({
      target: entryId,
      meanwhile: () => {
        innerRequire();
        S.drop();
      },
    }),
  // The table's commonjs answer stands for Bun's own read of r.js, so no hook decides the require in either role
  // (f7a47b40), as in the N2 cells.
  "carrier/abandoned-rejected": () =>
    pendingImport({
      target: entryId,
      settles: "reject",
      meanwhile: () => {
        Bun.plugin.clearAll();
        innerRequire();
        for (const install of installers) install();
      },
    }),
  "carrier/abandoned-removed": () =>
    pendingImport({
      load: forwardLoad,
      target: entryId,
      meanwhile: () => {
        innerRequire();
        removeEntry(id);
      },
    }),
  async "carrier/late-fulfill-after-replacement"() {
    await lateAfterReplacement("fulfill");
  },
  async "carrier/late-reject-after-replacement"() {
    await lateAfterReplacement("reject");
  },
  // The test keeps neither the hook's promise nor a resolver, so only the import's continuation holds the fetch; the
  // collections may destroy it while the entry stays Fetching.
  async "carrier/never-settles-continuation-collected"() {
    if (c.cap) S.load = freshLoad;
    pendingHook(/\/r\.js$/, path, "never");
    let state = "pending";
    import(entryId).then(
      () => (state = "fulfilled"),
      () => (state = "rejected"),
    );
    await nextTask();
    innerRequire();
    for (let n = 0; n < 4; n++) Bun.gc(true);
    await nextTask();
    S.request = { pending: state };
    S.skipImportAgain = true;
  },
  "carrier/never-settles-realm-teardown": () => inWorker("never"),
  "carrier/worker-terminated-mid-import": () => inWorker("later"),
  "carrier/removed-and-collected": () => takeThenNewEntry(true),
  "carrier/replaced-by-module-from-setup": () => replacedByModule(false),
  "carrier/replaced-by-module-through-kept-build": () => replacedByModule(true),
  "carrier/persistent-provider-from-setup": () => persistentProvider(false),
  "carrier/persistent-provider-through-kept-build": () => persistentProvider(true),
  // A warm-up batch, then batches, each of one static importer (bN.mjs) of the files t1.js to tM.js, whose hooks answer
  // with promises that do not settle: one pending static fetch per file, and no require takes. The hooks put their
  // resolvers in one array, which is emptied once every hook of the batch was called; then module() replaces each
  // file's entries in flight (its virtual module dropped again, the hook put back), the batch's scope is left, the
  // event loop advances and collections run. Neither the test nor its records keep a hook promise, a resolver or an
  // import's promise past that point. A later import of t1.js, answered at once, is a registration in the same realm.
  // The hook decides every fetch in both children (the cap's "load" answers null). Where the build exports
  // keyedFetchIndexSize the cap also reads the index's size: a baseline after the warm-up's collections, one read in
  // each batch while the array still holds its resolvers, and one after its collections.
  async "carrier/abandonment-without-take"() {
    const per = c.sizeFetches;
    for (let n = 1; n <= per; n++) writeFileSync(dir + "/t" + n + ".js", "export default " + n + ";\n");
    let importer = "";
    for (let n = 1; n <= per; n++) importer += 'import "./t' + n + '.js";\n';
    const resolvers = [];
    globalThis.hookCount = 0;
    const install = () =>
      Bun.plugin({
        name: "abandonment",
        setup(build) {
          build.onLoad({ filter: /\/t\d+\.js(\?omp-context=1)?$/ }, () => {
            globalThis.hookCount++;
            if (S.hookSync) return { contents: "export default 0;\n", loader: "js" };
            const { promise, resolve } = Promise.withResolvers();
            resolvers.push(resolve);
            return promise;
          });
        },
      });
    install();
    const outcomes = { fulfilled: 0, rejected: 0 };
    const size = await indexSize();
    async function batch(n) {
      const before = globalThis.hookCount;
      writeFileSync(dir + "/b" + n + ".mjs", importer);
      import(dir + "/b" + n + ".mjs" + (c.cap ? "?" + Q : "")).then(
        () => outcomes.fulfilled++,
        () => outcomes.rejected++,
      );
      for (let turn = 0; turn < 200 && globalThis.hookCount - before < per; turn++) await nextTask();
      const hookCalls = globalThis.hookCount - before;
      const inBatch = size.read ? size.read() : null;
      resolvers.length = 0;
      Bun.plugin({
        name: "replaces batch " + n,
        setup(build) {
          for (let file = 1; file <= per; file++)
            build.module(dir + "/t" + file + ".js" + (c.cap ? "?" + Q : ""), () => ({ exports: {}, loader: "object" }));
        },
      });
      Bun.plugin.clearAll();
      install();
      return { hookCalls, inBatch };
    }
    async function collect() {
      await nextTask();
      for (let n = 0; n < 4; n++) Bun.gc(true);
      return size.read ? size.read() : null;
    }
    const batches = [];
    const warmUp = await batch(0);
    const baseline = await collect();
    batches.push({ hookCalls: warmUp.hookCalls });
    const reads = [];
    for (let n = 1; n <= c.sizeBatches; n++) {
      const { hookCalls, inBatch } = await batch(n);
      const after = await collect();
      batches.push({ hookCalls });
      reads.push({ inBatch, after });
    }
    if (c.cap)
      S.sizeAssertion = size.read ? { status: "measured", baseline, reads } : { status: "unavailable", reason: size.reason };
    S.extra.batches = batches;
    S.extra.outcomes = outcomes;
    S.hookSync = true;
    writeFileSync(dir + "/later.mjs", 'import * as ns from "./t1.js";\nexport { ns };\n');
    await requestImport(null, dir + "/later.mjs" + (c.cap ? "?" + Q : ""));
  },
  async "equal-but-distinct"() {
    globalThis.atBody = () => placeB(true, { answer: true });
    if (c.cap)
      S.load = (key, user, n) => {
        if (key !== id) return null;
        placeB(true, { answer: true });
        return answerOf(runFile(path, { exports: {} }));
      };
    await requestImport();
    S.extra.valuesEqual = JSON.stringify(S.B.exports) === JSON.stringify(S.def);
  },
  async "moved/require-hook-puts-nothing"() {
    if (c.cap) {
      hook(/\/r\.js$/, () => ({ contents: text(path), loader: "js" }));
      S.load = freshLoad;
    }
    requestRequire();
  },
  "moved/require-load-puts-B-filename-not-key-loaded": () => requireFilenameNotKey(true),
  "moved/require-load-puts-B-filename-not-key-not-loaded": () => requireFilenameNotKey(false),
  async "moved/published-then-load-puts-B"() {
    const published = new Module(id);
    published.filename = id;
    require.cache[id] = published;
    S.extra.published = true;
    if (c.cap) {
      S.load = (key, user, n) => {
        if (key !== id) return null;
        placeB(true);
        return answerOf(runFile(path, { exports: {} }));
      };
    }
    await requestImport();
  },
  "moved/load-puts-B-handed-names-loaded": () => handedNames(true),
  "moved/load-puts-B-handed-names-not-loaded": () => handedNames(false),
  async "moved/non-module-value-before-import"() {
    require.cache[id] = { from: "user" };
    if (c.cap) S.load = freshLoad;
    await requestImport();
  },
};
async function persistentProvider(kept) {
  await replacedByModule(kept, true);
  S.extra.providerReach = {
    settled: !S.request?.pending && !S.extra.replacement?.pending,
    callsBefore: [...S.extra.providerCalls],
    cacheBeforeDelete: observeRsCache("provider-before-delete", entry => moduleOf(entry)),
  };
  S.hookSync = true;
  delete require.cache[id];
  S.extra.providerReach.cacheDeleted = !(id in require.cache);
  const reached = await settled(import(id));
  S.extra.providerReach.request = reached.out;
  S.extra.providerReach.callsAfter = [...S.extra.providerCalls];
  S.extra.providerReach.defaultIsInner = reached.raw?.default === S.innerValue;
  S.extra.providerReach.cache = observeRsCache("provider-after-reach", entry => moduleOf(entry));
}
async function replacedByModule(kept, persistent = false) {
  let build = null;
  if (kept)
    Bun.plugin({
      name: "kept build",
      setup(given) {
        build = given;
      },
    });
  S.extra.providerCalls = [];
  const provider = () => {
    S.extra.providerCalls.push(path);
    return { exports: { provider: true }, loader: "object" };
  };
  let replacement = null;
  pendingHook(/\/r\.js$/, path, "fulfill", () => {
    if (replacement) return;
    if (kept) build.module(id, provider);
    else
      Bun.plugin({
        name: "replaces the key",
        setup(given) {
          given.module(id, provider);
        },
      });
    S.extra.cacheAfterModule = !(id in require.cache);
    if (!persistent) {
      Bun.plugin.clearAll();
      for (const install of installers) install();
    }
    if (S.A) require.cache[id] = S.A;
    replacement = import(entry2Id);
  });
  if (c.cap) S.load = freshLoad;
  await requestImport(async () => {
    await nextTask();
    innerRequire();
    releaseAll();
  }, entryId);
  releaseAll();
  S.extra.replacement = replacement ? await outcomeOf(replacement) : null;
}
async function inWorker(mode) {
  const claimed = mode === "claimed-pending";
  const worker = new Worker(claimed ? dir + (c.cap ? "/cap.mjs" : "/twin.mjs") : dir + "/realm.mjs",
    { workerData: claimed ? { consumedLifecycle: true, cell: c } : { cap: c.cap, nullLoad: !!c.nullLoad, mode } });
  const messages = [];
  const errors = [];
  const events = [];
  let terminationRequested = false;
  let closedBeforeTermination = false;
  const reachedHook = Promise.withResolvers();
  const reported = Promise.withResolvers();
  const closed = Promise.withResolvers();
  worker.addEventListener("message", event => {
    if (event.data?.rsObserverStop) {
      console.log(JSON.stringify({ record: event.data.rsObserverStop, debug: Bun.version.includes("debug") }));
      process.exit(0);
    }
    messages.push(event.data);
    if (claimed) events.push("message:" + (event.data?.reached ?? event.data?.failed ?? "unknown"));
    (event.data?.reached || event.data?.failed ? reachedHook : reported).resolve();
  });
  worker.addEventListener("error", event => {
    if (claimed) events.push("error");
    errors.push({ message: event.message ?? null, error: event.error ? describeError(event.error) : null });
    reachedHook.resolve();
    reported.resolve();
  });
  worker.addEventListener("close", event => {
    if (claimed) events.push("close");
    closedBeforeTermination = !terminationRequested;
    reachedHook.resolve();
    reported.resolve();
    closed.resolve({ closed: true, code: event?.code ?? null });
  }, { once: true });
  try {
    // A "later" realm's import is still waiting on its hook's 500 ms timer when the report arrives.
    await (claimed ? reachedHook.promise : reported.promise);
    terminationRequested = true;
    if (claimed) events.push("terminate-requested");
    worker.terminate();
    const seen = mode === "later" ? messages.filter(message => message?.reached) : messages;
    const terminated = (await settled(closed.promise)).out;
    const closeCode = terminated.value?.json?.code;
    S.extra.realm = {
      messages: seen, errors, terminationRequested, closedBeforeTermination,
      reachedHook: messages.some(message => message?.reached === (claimed ? "claimed-pending-refused" : "hook")),
      terminated,
      ...(claimed ? { events, closeCode } : {}),
    };
  } finally {
    worker.terminate();
  }
  if (c.cap) S.load = freshLoad;
  await requestImport();
}
// The old static fetch's entry is removed while its hook's answer is pending; a new static import (e2.mjs) of the key
// makes the replacement entry, which a require binds; the old answer then settles late, before the replacement's. Oh
// My Pi's loadForLoad hands the inner require's hook decision back, so that record is no load's own and each import
// takes its own hook's answer, as natively.
async function lateAfterReplacement(settles) {
  if (c.cap) S.load = forwardLoad;
  pendingHook(/\/r\.js$/, path, settles);
  const old = import(entryId);
  await nextTask();
  removeEntry(id);
  const oldRelease = S.pending.splice(0);
  const replacement = import(entry2Id);
  await nextTask();
  innerRequire();
  for (const release of oldRelease) release();
  S.extra.old = await outcomeOf(old);
  releaseAll();
  const o = await settled(replacement);
  S.request = o.out;
  S.ns = o.raw?.ns;
  S.def = S.ns?.default;
}
function requireFilenameNotKey(loaded) {
  if (c.cap)
    S.load = (key, user, n) => {
      if (key !== id) return null;
      captureA();
      placeB(loaded, { stale: true }, path + ".b");
      return answerOf(runFile(path, { exports: {} }));
    };
  else globalThis.atBody = () => (captureA(), placeB(loaded, { stale: true }, path + ".b"));
  requestRequire();
}
async function handedNames(loaded) {
  if (c.cap)
    S.load = (key, user, n) => {
      if (key !== id) return null;
      placeB(loaded);
      return answerOf(runFile(path, { exports: {} }), { answer: true });
    };
  else globalThis.atBody = () => placeB(loaded);
  await requestImport();
}

if (c.named === "carrier/consumed/claimed-pending/worker-terminated" && isMainThread) await inWorker("claimed-pending");
else if (c.named === "carrier/consumed/claimed-pending/unreferenced-continuation") await consumedUnreferenced();
else if (c.named?.startsWith("carrier/consumed/")) await consumedRequire(c.named.slice("carrier/consumed/".length));
else if (c.named) await NAMED[c.named]();
else await generated();

const cache = observeRsCache("before-later", entryOf, "is");
function moduleOf(m) {
  if (!m || typeof m !== "object") return m === undefined ? null : describe(m);
  return {
    loaded: m.loaded,
    filename: m.filename,
    children: Array.isArray(m.children) ? m.children.map(child => child?.id ?? null) : null,
    exports: describe(m.exports),
  };
}
function entryOf(e) { return e ? { is: e === S.A ? "A" : e === S.B ? "B" : e === S.prior ? "prior" : "other", ...moduleOf(e) } : null; }
const laterO = outcome(() => require(id));
let importedAgain = { skipped: true };
let again;
if (!S.skipImportAgain) {
  const o = await settled(import(id));
  importedAgain = o.out;
  again = o.raw;
}
const terminalEntry = require.cache[id];
const entry = c.rsIdentityRead === rsObservations.find(observation => observation.site === "before-later")?.key
  ? S.observedEntry : terminalEntry;
if (c.route === "require") S.def = again?.default;
const req = c.route === "require" || c.named?.startsWith("moved/require") ? S.req : S.innerValue;
const later = laterO.raw;
const pair = (a, b) => (a === undefined || a === null || b === undefined || b === null ? null : a === b);
const identity = {
  "A~B": observedIdentity("identity.A~B", pair(S.A, S.B)),
  "A~entry": observedIdentity("identity.A~entry", pair(S.A, entry)),
  "B~entry": observedIdentity("identity.B~entry", pair(S.B, entry)),
  "req~A:exports": observedIdentity("identity.req~A:exports", pair(req, S.A?.exports)),
  "req~B:exports": pair(req, S.B?.exports),
  "default~req": pair(S.def, req),
  "default~A:exports": observedIdentity("identity.default~A:exports", pair(S.def, S.A?.exports)),
  "default~B:exports": pair(S.def, S.B?.exports),
  "default~entry:exports": observedIdentity("identity.default~entry:exports", pair(S.def, entry?.exports)),
  "default~answered": pair(S.def, globalThis.answered),
  "B:exports~answered": pair(S.B?.exports, globalThis.answered),
  "later~req": pair(later, req),
  "later~entry:exports": observedIdentity("identity.later~entry:exports", pair(later, entry?.exports)),
  "later~B:exports": pair(later, S.B?.exports),
  "later~answered": pair(later, globalThis.answered),
  "namespace~namespaceAgain": c.route === "require" ? null : pair(S.ns, again),
};
console.log(
  JSON.stringify({
    debug: Bun.version.includes("debug"),
    record: rel({
      request: S.request,
      inner: S.inner,
      nested: S.nested,
      cache,
      later: laterO.out,
      importedAgain,
      cacheAtEnd: terminalEntry ? { ...entryOf(terminalEntry), is: observedIdentity("cacheAtEnd.is", entryOf(terminalEntry).is) } : null,
      modules: { A: observedIdentity("modules.A", moduleOf(S.A)), B: moduleOf(S.B) },
      identity,
      evaluations: globalThis.evaluations,
      hookCalls: S.hookCalls,
      tableCalls: S.tableCalls,
      extra: S.extra,
      ...(refetchProbe ? { refetchProbe } : {}),
      ...(S.sizeAssertion ? { sizeAssertion: S.sizeAssertion } : {}),
      rsObserver: {
        version: 1, realm: rsRealm, observations: rsObservations, operandA,
        harnessFault,
        identityRead: c.rsIdentityRead ?? null, stopAt: c.rsStopAt ?? null,
        identity: {
          "modules.A": moduleOf(S.A),
          ...Object.fromEntries(Object.entries(identity).map(([name, value]) =>
            ["identity." + name, value && typeof value === "object" && "$rsIdentity" in value ? value.fallback : value])),
          "cacheAtEnd.is": entryOf(terminalEntry)?.is ?? null,
        },
      },
    }),
  }),
);
if (c.launch !== "test-isolate") process.exit(0);
`;

// The worker realm of inWorker: its static import of r.js waits on a hook whose answer never settles, or settles later,
// with a require of the key from a timer.
const RS_REALM = String.raw`
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { workerData, parentPort } from "node:worker_threads";
const dir = import.meta.dir;
const Q = "omp-context=1";
const path = dir + "/r.js";
const id = workerData.cap ? path + "?" + Q : path;
const require = createRequire(import.meta.url);
if (workerData.cap) {
  const { registerLoad } = await import("bun:loader");
  registerLoad({
    queries: [Q],
    boundModule: { default: {} },
    resolve: specifier => (specifier === "./r.js" ? { key: id } : null),
    load(key) {
      if (workerData.nullLoad || key !== id) return null;
      const module = { exports: {} };
      new Function("module", "exports", readFileSync(path, "utf8"))(module, module.exports);
      return { loader: "commonjs", exports: module.exports };
    },
    require: key => createRequire(key.split("?")[0]),
    compiled() {},
    keyOf: () => null,
    builtin: () => false,
  });
}
let requiring = false;
const pending = Promise.withResolvers();
if (workerData.mode === "later") setTimeout(() => pending.resolve({ contents: readFileSync(path, "utf8"), loader: "js" }), 500);
const install = () =>
  Bun.plugin({
    name: "pending",
    setup(build) {
      build.onLoad({ filter: /\/r\.js(\?omp-context=1)?$/ }, () => {
        if (requiring) return { contents: readFileSync(path, "utf8"), loader: "js" };
        parentPort.postMessage({ reached: "hook" });
        return pending.promise;
      });
    },
  });
install();
function nextTask() {
  const { promise, resolve } = Promise.withResolvers();
  setTimeout(resolve, 0);
  return promise;
}
let state = "pending";
import(dir + "/e.mjs" + (workerData.cap ? "?" + Q : "")).then(
  () => (state = "fulfilled"),
  () => (state = "rejected"),
);
await nextTask();
requiring = true;
// The cap's table answers commonjs, as Bun's own read of r.js: no hook decides the require in either role (f7a47b40).
const undecided = workerData.mode === "never";
if (undecided) Bun.plugin.clearAll();
let required;
try {
  required = { value: JSON.stringify(require(id)) };
} catch (error) {
  required = { error: { name: error?.name ?? null, message: String(error?.message ?? error).replaceAll(dir, "<dir>") } };
}
requiring = false;
if (undecided) install();
await nextTask();
// The report goes out from a later task, once this entry module has finished evaluating: the parent terminates the
// Worker on it, and a terminate() that lands inside the entry's evaluation closes with code 1 instead of 0.
const report = { state, required };
setTimeout(() => parentPort.postMessage(report), 0);
`;

/** A record's value at `path`: its first segment names the field, the rest one key of that field (a pair's name). */
function rsAt(record: Record<string, unknown>, path: string): unknown {
  const [head, ...rest] = path.split(".");
  const value = record[head] as Record<string, unknown> | undefined;
  return rest.length === 0 ? value : value?.[rest.join(".")];
}
// Carriers whose module A sits at the hand-written key with nothing that records it: no entry import's resolve
// answers ./r.js with the key, the load answers null, or the key is a registered build.module() name.
const RS_UNRECORDED_KEY: Record<string, true> = {
  "named/carrier/pending-hook-null": true,
  "named/carrier/two-dynamic-roots/load-null": true,
  "named/carrier/never-settles-realm-teardown/load-null": true,
  "named/carrier/worker-terminated-mid-import/load-null": true,
  "named/carrier/abandonment-without-take": true,
  "named/carrier/consumed/load-own/post-provide/restored": true,
  "named/carrier/consumed/provider/keyof-claimed": true,
  "named/carrier/consumed/provider/keyof-not-claimed": true,
};
function rsPlain(cell: RsCell, native: Record<string, unknown>): Record<string, unknown> {
  const roleFiles = ["file-read", "drop-before-refetch", "isolation-cache", "no-loader", "plain-table",
    "hijacked-extension", "no-decision"]
    .some(mode => cell.id === `named/carrier/consumed/fetching-pending/${mode}`) ||
    ["default-error", "hook-error", "validator-error"].some(mode => cell.id === `named/carrier/consumed/${mode}`) ||
    cell.id === "named/carrier/consumed/claimed-pending/worker-terminated" ||
    cell.id === "named/carrier/consumed/claimed-pending/unreferenced-continuation" ||
    cell.id === "named/carrier/abandoned-removed" || cell.id === "named/carrier/abandoned-removed/load-null"
    ? [{ native: "<dir>/twin.mjs", keyed: "<dir>/cap.mjs" }] : [];
  if (cell.named === "carrier/consumed/fetching-pending/plain-table" ||
      cell.named === "carrier/consumed/fetching-pending/no-loader" ||
      cell.named === "carrier/consumed/fetching-pending/isolation-cache")
    return expectedDiagnostics(structuredClone(native), roleFiles);
  const roles = ["r.js", "r2.js", "e.mjs", "e2.mjs", "e3.mjs"].map(file => ({
    native: `<dir>/${file}`, keyed: `<dir>/${file}?${Q}`,
  }));
  const want = expectedDiagnostics(structuredClone(native), [...roles, ...roleFiles]);
  const recorded = !rsHookEsTwin(cell) && !RS_UNRECORDED_KEY[cell.id];
  const moduleRoles = ["cache", "cacheAtEnd", "modules.A", "modules.B",
    "extra.providerReach.cacheBeforeDelete", "extra.providerReach.cache"];
  for (const path of moduleRoles) {
    const parts = path.split(".");
    const parent = parts.slice(0, -1).reduce<unknown>((at, part) => (at as Record<string, unknown> | undefined)?.[part], want) as Record<string, unknown> | undefined;
    const tail = parts.at(-1)!;
    const module = parent?.[tail] as Record<string, unknown> | null;
    if (!module) continue;
    // The loader's own module P keeps the plain path as its filename (a9997286), in a publish cell and in record-first.
    const published =
      (cell.placer === "publish" || cell.named === "carrier/reentry-record-first") &&
      (tail === "B" || module.is === "B");
    const userMade = (tail === "B" || module.is === "B") && !published;
    if (!published && (module.filename === "<dir>/r.js" || module.filename === `<dir>/r.js?${Q}`))
      module.filename = recorded && !userMade ? "<dir>/r.js" : `<dir>/r.js?${Q}`;
    if (Array.isArray(module.children))
      module.children = module.children.map(child => roles.find(role => role.native === child)?.keyed ?? child);
  }
  if (cell.id === "import/publish/during-load/placed/not-loaded")
    for (const path of ["cache.loaded", "cacheAtEnd.loaded", "modules.B.loaded"])
      rsCatalogSet(want, path, false);
  return want;
}
// loader.d.ts's numbering of `load` calls: each key's texts counted from 1 in call order, for the keys the cell names.
function rsTableContract(calls: { fn: string; key?: string; text?: number }[]) {
  const keys = new RegExp(`^(<dir>|<embedded>)/(r|r2|t\\d+)\\.js\\?${Q}$|^<dir>/(e|e2|e3|later|b\\d+)\\.mjs\\?${Q}$`);
  const counts = new Map<string, number>();
  const wrong: unknown[] = [];
  for (const call of calls) {
    if (call.fn !== "load") continue;
    const next = (counts.get(call.key!) ?? 0) + 1;
    counts.set(call.key!, next);
    if (!keys.test(call.key!) || call.text !== next) wrong.push(call);
  }
  return wrong;
}

const RS_COMPILED_ENTRY = String.raw`
const Module = require("node:module");
const { dirname } = require("node:path");
const { pathToFileURL } = require("node:url");
if (process.env.HOOK_MATRIX_STACK_TRACE_LIMIT) Error.stackTraceLimit = Number(process.env.HOOK_MATRIX_STACK_TRACE_LIMIT);
(async () => {
  const root = dirname(Bun.main).replaceAll("\\", "/");
  const suffix = "?omp-context=1";
  const probeId = root + "/builtin-probe.js" + suffix;
  const unreadId = root + "/unread-probe.js" + suffix;
  const priorResolve = Module._resolveFilename;
  Module._resolveFilename = function(specifier, ...args) {
    return specifier === probeId ? probeId : priorResolve.call(this, specifier, ...args);
  };
  const probe = await import(probeId);
  const required = require(probeId);
  Module._resolveFilename = priorResolve;
  const unread = new Module(unreadId);
  unread.filename = unreadId;
  unread.loaded = false;
  require.cache[unreadId] = unread;
  let unreadError = null;
  try { await import(unreadId); }
  catch (error) { unreadError = { name: error.name, message: error.message }; }
  const premise = {
    embeddedRoot: root.startsWith("/$bunfs/") || root.startsWith("B:/~BUN/"),
    probe: probe.default,
    defaultIsRequire: probe.default === required,
    unreadError,
    unreadBodyRuns: globalThis.rsUnreadBodyRuns ?? 0,
    unreadCacheAbsent: require.cache[unreadId] === undefined,
  };
  globalThis.rsCompiled = { root, premise };
  await import(pathToFileURL(process.argv.at(-1)).href);
})().catch(error => { console.error(error); process.exitCode = 1; });
`;

const RS_ISOLATION_WARM = String.raw`
import { test } from "bun:test";
import { isolatedModuleCacheSourceType } from "bun:internal-for-testing";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
test("warm CommonJS source provider", () => {
  globalThis.rsWarmGlobal = true;
  globalThis.evaluations = 0;
  const exports = require("./r.js");
  writeFileSync(import.meta.dir + "/isolation-warm.json", JSON.stringify({
    exports, evaluations: globalThis.evaluations,
    sourceType: isolatedModuleCacheSourceType(require.resolve("./r.js")),
  }));
});
`;

const RS_BODY_PATH_CHILD = String.raw`
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const config = JSON.parse(readFileSync(import.meta.dir + "/cell.json", "utf8"));
const require = createRequire(import.meta.url);
const plain = import.meta.dir + "/body.cjs";
const key = plain + "?omp-context=1";
if (config.cap) {
  const L = await import("bun:loader");
  L.registerLoad({
    queries: ["omp-context=1"], boundModule: {}, resolve: () => null, load: () => null,
    require: () => createRequire(plain), compiled() {}, keyOf: () => null, builtin: () => false,
  });
  L.runText(key, 1);
}
const requested = config.physical ? plain : key;
const value = require(requested);
const cached = require.cache[requested];
const bodyModule = globalThis.bodyModule;
const idioms = { cacheById: require.cache[bodyModule.id] === bodyModule };
delete require.cache[bodyModule.id];
require(requested);
idioms.runsAfterDelete = globalThis.bodyRuns;
console.log(JSON.stringify({ record: {
  request: { value },
  cache: { id: cached.id, filename: cached.filename, loaded: cached.loaded, exportsIsRequest: cached.exports === value },
  idioms,
} }, (_, value) => typeof value === "string" ? value.replaceAll(import.meta.dir, "<dir>") : value));
`;

// The host requires P, then the publish cells' placement (placeP) at the key, then the failed import of the key. In P
// form the key is P, so the placement takes the host's entry.
const RS_HOST_ENTRY_CHILD = String.raw`
import Module, { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const config = JSON.parse(readFileSync(import.meta.dir + "/cell.json", "utf8"));
const require = createRequire(import.meta.url);
const path = import.meta.dir + "/r.js";
const key = config.plainForm ? path : path + "?omp-context=1";
if (config.cap) {
  const L = await import("bun:loader");
  L.registerLoad({
    queries: ["omp-context=1"], boundModule: {}, resolve: () => null, load: () => null,
    require: () => createRequire(path), compiled() {}, keyOf: () => null, builtin: () => false,
  });
}
const hostExports = require(path);
const host = require.cache[path];
const placed = new Module(key);
placed.filename = path;
placed.id = path;
placed.loaded = false;
placed.exports = { published: true };
require.cache[key] = placed;
const failure = error => ({ error: { name: error?.name ?? null, message: error?.message ?? String(error) } });
let imported;
try {
  await import(key);
  imported = { fulfilled: true };
} catch (error) {
  imported = failure(error);
}
const entryOf = id =>
  !(id in require.cache) ? null : require.cache[id] === host ? "host" : require.cache[id] === placed ? "placed" : "other";
const keyEntry = entryOf(key);
const hostEntry = entryOf(path);
let requireAgain;
try {
  requireAgain = { isHostExports: require(path) === hostExports };
} catch (error) {
  requireAgain = failure(error);
}
console.log(JSON.stringify({ record: {
  import: imported,
  keyEntry,
  hostEntry,
  requireAgain,
  evaluations: globalThis.evaluations,
} }, (_, value) => typeof value === "string" ? value.replaceAll(import.meta.dir, "<dir>") : value));
`;
// R1 (spec v71 line 40) keeps the host's own record of P apart from every load: the failed import of K leaves it, and
// the host's body runs once (be723987). The P twin has one entry for both, so these fields are R1's.
const RS_HOST_ENTRY_R1 = { hostEntry: "host", requireAgain: { isHostExports: true }, evaluations: 1 };

const RS_ENTRY = 'import * as ns from "./r.js";\nexport { ns };\n';
function rsFiles(cell: RsCell, cap: boolean, physical = false, plainForm = false): Record<string, string> {
  if (cell.named === "metadata/body-paths")
    return {
      "body.cjs": "globalThis.bodyRuns = (globalThis.bodyRuns ?? 0) + 1;\nglobalThis.bodyModule = module;\nmodule.exports = { __filename, __dirname, moduleId: module.id, moduleFilename: module.filename };\n",
      "cell.json": JSON.stringify({ cap, physical }),
      [`${cap ? "cap" : "twin"}.mjs`]: RS_BODY_PATH_CHILD,
    };
  if (cell.named === RS_HOST_ENTRY)
    return {
      "package.json": "{}",
      "r.js": RS_R,
      "cell.json": JSON.stringify({ cap, plainForm }),
      [`${cap ? "cap" : "twin"}.mjs`]: RS_HOST_ENTRY_CHILD,
    };
  const files: Record<string, string> = {
    "package.json": "{}",
    "r.js": RS_R,
    "r2.js": RS_R2,
    "e.mjs":
      !cap && cell.named === "carrier/consumed/provider/owned-excluded"
        ? `import * as ns from "./r.js?${Q}";\nexport { ns };\n`
        : RS_ENTRY,
    "e2.mjs": RS_ENTRY,
    "e3.mjs": 'import * as ns from "./r2.js";\nexport { ns };\n',
    "realm.mjs": RS_REALM,
    "cell.json": JSON.stringify({
      ...cell,
      cap,
      nativeKeyedCache: !cap && !plainForm && rsPublishTwinKeyed(cell),
      sizeBatches: RS_SIZE_BATCHES,
      sizeFetches: RS_SIZE_FETCHES,
    }),
    [`${cap ? "cap" : "twin"}.mjs`]: RS_CHILD,
  };
  if (cell.launch === "compiled-commonjs") {
    files["embedded-runner.cjs"] = RS_COMPILED_ENTRY;
    files["builtin-probe.js"] = 'module.exports = { embedded: true };\n';
    files["unread-probe.js"] = 'globalThis.rsUnreadBodyRuns = (globalThis.rsUnreadBodyRuns ?? 0) + 1; module.exports = { unread: true };\n';
  }
  if (cell.launch === "test-isolate") {
    files["00-warm.test.mjs"] = RS_ISOLATION_WARM;
    files["01-observe.test.mjs"] = `import { test } from "bun:test";
import { isolatedModuleCacheSourceType } from "bun:internal-for-testing";
globalThis.rsIsolationCacheSourceType = isolatedModuleCacheSourceType;
test("observe CommonJS cached-provider refetch", async () => {
  await import(${JSON.stringify(`./${cap ? "cap" : "twin"}.mjs`)});
}, 45_000);
`;
  }
  return files;
}

/** One RS cell's exact child files for each role, and the user-hook helpers its child embeds; it builds text only. */
export function rsRecipe(id: string) {
  const cell = rsCells.find(cell => cell.id === (rsReplayAliases[id] ?? id));
  if (!cell) throw new Error(`Unknown rs cell: ${id}`);
  return {
    cap: rsFiles(cell, true), twin: rsFiles(cell, false), userHooks: RS_USER_HOOKS,
    ...(cell.named === "metadata/body-paths" ? { physicalTwin: rsFiles(cell, false, true) } : {}),
    ...(rsPublishTwinKeyed(cell) || cell.named === RS_HOST_ENTRY
      ? { plainTwin: rsFiles(cell, false, false, true) }
      : {}),
  };
}
type RsObservation = {
  index: number; key: string; site: string; dependency: string | null; present: boolean; prefix: unknown;
};
type RsObserverState = {
  version: number; realm: string; observations: RsObservation[]; operandA: boolean; harnessFault?: string;
  identity?: Record<string, unknown>;
};
type RsStopRecord = RsObservation & {
  value: unknown; modules: Record<string, unknown>; identity: Record<string, unknown>; observations: RsObservation[];
};
function rsObserverStates(value: unknown): RsObserverState[] {
  if (!value || typeof value !== "object") return [];
  if (Array.isArray(value)) return value.flatMap(rsObserverStates);
  const record = value as Record<string, unknown>;
  return [
    ...(record.rsObserver ? [record.rsObserver as RsObserverState] : []),
    ...Object.entries(record).flatMap(([key, item]) =>
      ["rsObserver", "value", "payload", "exports"].includes(key) ? [] : rsObserverStates(item)),
  ];
}
function rsIdentityFields(dependency: string | null): string[] {
  if (dependency === "capture-A") return ["modules.A", "identity.A~B", "identity.A~entry",
    "identity.req~A:exports", "identity.default~A:exports", "cacheAtEnd.is"];
  if (dependency === "capture-prior") return ["cacheAtEnd.is"];
  return ["identity.A~entry", "identity.B~entry", "identity.default~entry:exports", "identity.later~entry:exports"];
}
function rsObserverComparable(value: unknown, dependency: string | null, path = ""): unknown {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item, n) => rsObserverComparable(item, dependency, `${path}[${n}]`));
  const record = value as Record<string, unknown>;
  if ("$rsIdentity" in record && rsIdentityFields(dependency).includes(String(record.$rsIdentity))) {
    const fallback = record.$rsIdentity === "cacheAtEnd.is"
      ? record.fallback === (dependency === "capture-A" ? "A" : "prior") ? "other" : record.fallback
      : null;
    return { $rsIdentity: record.$rsIdentity, realm: record.realm, fallback };
  }
  return Object.fromEntries(Object.entries(record).filter(([field]) =>
    !(path.endsWith("rsObserver") && ["identity", "identityRead", "stopAt"].includes(field)),
  ).map(([field, item]) => [field, rsObserverComparable(item, dependency, path ? `${path}.${field}` : field)]));
}
function rsStopComparable(stop: RsStopRecord, dependency: string | null, target: string | null) {
  const out = structuredClone(stop);
  if (dependency === "capture-A") {
    delete out.modules.A;
    delete out.identity["A~entry"];
    if (target === "A") {
      if (out.value && typeof out.value === "object") {
        const value = out.value as Record<string, unknown>;
        delete value.restoredA;
      } else out.value = null;
    }
  } else delete out.identity["prior~entry"];
  if (target === "is" && out.value && typeof out.value === "object") {
    const value = out.value as Record<string, unknown>;
    if (value.is === (dependency === "capture-A" ? "A" : "prior")) value.is = "other";
  }
  return rsObserverComparable(out, dependency);
}
const rsProbeName = (role: string, stop: string | null, read: string | null = null) =>
  `observer.${role}.${stop === null ? "identity" : `stop.${stop}`}${read === null ? "" : `.read.${read}`}`;
function rsProbeFiles(files: Record<string, string>, stop: string | null, read: string | null) {
  return { ...files, "cell.json": JSON.stringify({
    ...JSON.parse(files["cell.json"]), ...(stop === null ? {} : { rsStopAt: stop }),
    ...(read === null ? {} : { rsIdentityRead: read }),
  }) };
}
function rsObservationKeys(value: unknown): string[] {
  if (!value || typeof value !== "object") return [];
  if (Array.isArray(value)) return value.flatMap(rsObservationKeys);
  const record = value as Record<string, unknown>;
  if ("$rsObservation" in record) return [String(record.$rsObservation)];
  return Object.entries(record).flatMap(([key, item]) => key === "rsObserver" ? [] : rsObservationKeys(item));
}
// Bun runs 20 concurrent tests at once, 5 under ASAN, and each child is a whole Bun process: with no cap, the largest
// rs cells together start hundreds of children, which compete for CPU and memory with the 5 s settle deadline that
// their records read.
const RS_CELL_CHILDREN = 4;
/** Starts at most `size` of the calls given to it at once, in the order given. */
function childPool(size: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(start: () => Promise<T>): Promise<T> => {
    if (active === size) {
      const slot = Promise.withResolvers<void>();
      waiting.push(slot.resolve);
      await slot.promise;
    } else active++;
    try {
      return await start();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
async function runRsObservers(
  runs: Record<string, ChildRun>,
  role: string,
  exe: string,
  files: Record<string, string>,
  pool: ReturnType<typeof childPool>,
  launch?: ChildLaunch,
) {
  const used = new Set(rsObservationKeys(runs[role].record));
  const run = (stop: string | null, read: string | null) =>
    pool(() => runChild(exe, rsProbeFiles(files, stop, read), role === "cap" ? "cap" : "twin", false, [], launch));
  const probes: [string, Promise<ChildRun>][] = [];
  for (const state of rsObserverStates(runs[role].record)) {
    const unread = new Set(
      state.observations
        .filter(observation => observation.dependency === "capture-prior" && !observation.present)
        .map(observation => observation.key),
    );
    for (const observation of state.observations) {
      if (used.has(observation.key)) {
        const stop = run(observation.key, null);
        probes.push([rsProbeName(role, observation.key), stop]);
        for (const earlier of state.observations.filter(earlier => earlier.index < observation.index &&
          (earlier.dependency === "capture-A" || earlier.dependency === "capture-prior")))
          probes.push([
            rsProbeName(role, observation.key, earlier.key),
            unread.has(earlier.key) ? stop : run(observation.key, earlier.key),
          ]);
      }
      if (["capture-A", "capture-prior", "is"].includes(observation.dependency ?? ""))
        probes.push([
          rsProbeName(role, null, observation.key),
          unread.has(observation.key) ? Promise.resolve(runs[role]) : run(null, observation.key),
        ]);
    }
  }
  const results = await Promise.all(probes.map(([, probe]) => probe));
  probes.forEach(([name], i) => (runs[name] = results[i]));
}
/** Resolves stop values and accepts an earlier identity only when its child changes no other compared field. */
export function resolveRsObservations(role: string, run: ChildRun, probes: Record<string, ChildRun>): ChildRun {
  const states = rsObserverStates(run.record);
  if (!states.length) return run;
  const category = role === "cap" ? "setup" : "twin self-check";
  const used = new Set(rsObservationKeys(run.record));
  const values = new Map<string, unknown>();
  const identities = new Map<string, Record<string, unknown>>();
  const status: Record<string, unknown>[] = [];
  const checkedProbe = (name: string) => {
    const probe = probes[name];
    same(category, `${name}.recorded`, !!probe?.record, true, "the exact observation child");
    same(category, `${name}.exitCode`, probe!.exitCode, 0, "a clean observation child");
    same(category, `${name}.signalCode`, probe!.signalCode ?? null, null, "no signal");
    return probe!;
  };
  for (const state of states) {
    same(category, `${role}.rsObserver.version`, state.version, 1, "the observation schema");
    same(category, `${role}.rsObserver.harnessFault`, state.harnessFault ?? null, null, "a module for every live operand read");
    const whole = new Map<string, ChildRun>();
    for (const observation of state.observations) {
      if (!["capture-A", "capture-prior", "is"].includes(observation.dependency ?? "")) continue;
      const child = probes[rsProbeName(role, null, observation.key)];
      let harmless = !!child?.record && child.exitCode === run.exitCode &&
        (child.signalCode ?? null) === (run.signalCode ?? null) &&
        Bun.deepEquals(rsObserverComparable(child.record, observation.dependency),
          rsObserverComparable(run.record, observation.dependency));
      const stderr = (result: ChildRun) => result.launch?.mode === "test-isolate"
        ? result.stderr.replace(/ \[[\d.]+\s?m?s\]/gm, "").replace(/^bun test v[^\n]*$/gm, "bun test <version>") : result.stderr;
      harmless &&= !!child && stderr(child) === stderr(run);
      for (const later of state.observations.filter(later => used.has(later.key) && later.index > observation.index)) {
        const baseRun = checkedProbe(rsProbeName(role, later.key));
        const candidateRun = probes[rsProbeName(role, later.key, observation.key)];
        const baseRecord = baseRun.record as unknown as { rsStop: RsStopRecord };
        const candidateRecord = candidateRun?.record as unknown as { rsStop?: RsStopRecord } | undefined;
        harmless &&= !!candidateRecord?.rsStop && candidateRun?.exitCode === 0 &&
          (candidateRun.signalCode ?? null) === null &&
          Bun.deepEquals(rsStopComparable(baseRecord.rsStop, observation.dependency, later.dependency),
            rsStopComparable(candidateRecord.rsStop, observation.dependency, later.dependency));
      }
      status.push({ read: observation.key, scope: "whole", accepted: harmless,
        ...(harmless ? {} : { reason: "no-earlier-CommonJS-identity", fallback: "terminal-entry" }) });
      if (harmless) whole.set(observation.key, child!);
    }
    let beforeIdentity: Record<string, unknown> | undefined;
    for (const observation of state.observations.filter(observation => used.has(observation.key))) {
      const name = rsProbeName(role, observation.key);
      const plain = checkedProbe(name);
      const stopRecord = plain.record as unknown as { rsStop?: RsStopRecord };
      const stop = stopRecord.rsStop;
      same(category, `${name}.site`, stop?.site, observation.site, "the same source site");
      same(category, `${name}.present`, stop?.present, observation.present, "main-run membership");
      const withoutCloseCodes = (list: RsObservation[] | undefined) =>
        list?.map(entry => ({ ...entry, prefix: rsWithoutCloseCode(entry.prefix) }));
      same(
        category,
        `${name}.prefix`,
        rsWithoutCloseCode(stop?.prefix),
        rsWithoutCloseCode(observation.prefix),
        "every main-prefix field but a Worker realm's close code",
      );
      same(
        category,
        `${name}.observations`,
        withoutCloseCodes(stop?.observations),
        withoutCloseCodes(state.observations.slice(0, observation.index + 1)),
        "the complete main observation prefix, but a Worker realm's close code",
      );
      let value = structuredClone(stop!.value);
      const stopIdentities = { ...stop!.identity };
      for (const earlier of state.observations.filter(earlier => earlier.index < observation.index &&
        (earlier.dependency === "capture-A" || earlier.dependency === "capture-prior"))) {
          const child = probes[rsProbeName(role, observation.key, earlier.key)];
          const childRecord = child?.record as unknown as { rsStop?: RsStopRecord } | undefined;
          const candidate = childRecord?.rsStop;
          const harmless = !!candidate && child?.exitCode === 0 && (child.signalCode ?? null) === null &&
            Bun.deepEquals(rsStopComparable(candidate, earlier.dependency, observation.dependency),
              rsStopComparable(stop!, earlier.dependency, observation.dependency));
          status.push({ read: earlier.key, scope: observation.key, accepted: harmless,
            ...(harmless ? {} : { reason: "no-earlier-CommonJS-identity", fallback: "terminal-entry" }) });
          if (!harmless || (observation.dependency !== "A" && observation.dependency !== "is")) continue;
          if (earlier.dependency === "capture-A") {
            if (observation.dependency === "A") value = candidate!.value;
            stopIdentities["A~entry"] = candidate!.identity["A~entry"];
            if (value && typeof value === "object" && candidate!.value && typeof candidate!.value === "object" &&
              "is" in candidate!.value && candidate!.value.is === "A") {
              const entry = value as Record<string, unknown>;
              entry.is = "A";
            }
          } else if (value && typeof value === "object" && "is" in value && value.is === "other" &&
            candidate!.identity["prior~entry"] === true) value.is = "prior";
        }
      values.set(observation.key, value);
      if (observation.site === "before-later") beforeIdentity = stopIdentities;
    }
    const resolved = { ...state.identity };
    const a = state.observations.find(observation => observation.dependency === "capture-A");
    const prior = state.observations.find(observation => observation.dependency === "capture-prior");
    const entry = state.observations.find(observation => observation.site === "before-later");
    for (const [observation, fields] of [
      [a, ["modules.A", "identity.A~B", "identity.req~A:exports", "identity.default~A:exports"]],
      [entry, ["identity.later~entry:exports", "identity.default~entry:exports"]],
    ] as const) {
      if (!observation || !whole.has(observation.key)) continue;
      const childState = rsObserverStates(whole.get(observation.key)!.record).find(child => child.realm === state.realm)!;
      for (const field of fields) resolved[field] = childState.identity?.[field];
    }
    if (beforeIdentity) {
      resolved["identity.A~entry"] = beforeIdentity["A~entry"];
      resolved["identity.B~entry"] = beforeIdentity["B~entry"];
    }
    if (resolved["cacheAtEnd.is"] === "other")
      for (const [observation, wanted] of [[a, "A"], [prior, "prior"]] as const) {
        if (!observation || !whole.has(observation.key)) continue;
        const childState = rsObserverStates(whole.get(observation.key)!.record).find(child => child.realm === state.realm)!;
        if (resolved["cacheAtEnd.is"] === "other" && childState.identity?.["cacheAtEnd.is"] === wanted)
          resolved["cacheAtEnd.is"] = wanted;
      }
    identities.set(state.realm, resolved);
  }
  const resolve = (value: unknown): unknown => {
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(resolve);
    const record = value as Record<string, unknown>;
    if ("$rsObservation" in record) {
      same(category, `${role}.observation.${record.$rsObservation}`, values.has(String(record.$rsObservation)), true,
        "a checked stop value");
      return structuredClone(values.get(String(record.$rsObservation)));
    }
    if ("$rsIdentity" in record) {
      const fields = identities.get(String(record.realm));
      return fields && Object.hasOwn(fields, String(record.$rsIdentity)) ? fields[String(record.$rsIdentity)] : record.fallback;
    }
    const spread = record.$rsSpread ? resolve(record.$rsSpread) as Record<string, unknown> : {};
    return { ...Object.fromEntries(Object.entries(record).filter(([key]) => key !== "rsObserver" && key !== "$rsSpread")
      .map(([key, item]) => [key, resolve(item)])), ...spread };
  };
  return { ...run, record: resolve(run.record) as ChildRecord, rsObservationStatus: status };
}

const RS_CARRIER_CONTRACT =
  "d6c2d5d8 and cfc3fb2b: ordinary pre-table reuse; 68d1bf7d and d67d5e8c: a qualifying CommonJS-answer take, a require's own or binder fetch taking a table's own CommonJS answer, on an exact captured JavaScript entry or provisional untyped dynamic root of a fetch that no user hook decided selects the cache module at record making, or, with an empty cache when load returns, Bun's own read of the key's file under load's text number without asking load again; an import that a user hook holds waits for that hook, and a load's own record that stands when it settles answers; 956f7990: consume each acquired require decision once, preserving native refetch";
const RS_N2_CELLS = ["carrier/consumed/fetching-pending/table-data", "carrier/consumed/fetching-pending/lazy-cjs-text",
  "carrier/consumed/fetching-pending/lazy-cjs-throw"];
const RS_N2_RULE =
  "3dd4441f (passed with e3110b04): in this operation no user hook answers the require, since Bun.plugin.clearAll() comes first and the table's text or data answers, so the waiting import stays pending until its own hook ends, as official Bun's does: the hook's answer is its value and the hook's error rejects it. Where the require's module still stands (table-data, lazy-cjs-text), R1 (131f155b exception 2) makes that module the import's value in place of the hook's answer; where none stands (lazy-cjs-throw), every field is the twin's. loader.d.ts:167-168: CommonJS text, data and handler takes do not qualify as CommonJS-answer takes, so this take sends no lease notification.";
const RS_N2_TWIN =
  "The twin runs the cap's operation (e3110b04 condition 1): Bun.plugin.clearAll() before innerRequire, r.js holding the table's text, whose first line names A as the cap's table load does, and the hooks reinstalled after the require. Official Bun 1.4.5+a7733435c records of that twin: m19-n2-removal-runs/rs-records.";
const RS_WORKER_CLOSE_RULE =
  "749ed87f, for every Worker cell (f7a47b40): the cell judges the Worker close code of the main cap run against the twin's main run, and a difference fails the cell. Each observer run's close code is recorded and not judged, because its stops change what the Worker is running when terminate() arrives. Every other realm field of a stop observer's prefix is still compared, and in the claimed-pending cell each identity-read observer's events must be in the twin's order: message:claimed-pending-refused, terminate-requested, close.";
const RS_CROSS_STAGE: Record<string, string> = {
  "carrier/replaced-by-module-from-setup": "RS_CHILD replacedByModule(false): carrier-v8 section 1 supplies acquired hook text to E2 once. N ModuleLoader.cpp:408-415,1263-1298 supplies removed E1 its own hook text as Module source: its namespace is empty and distinct from E2. W JSMicrotask.cpp:1024-1031 calls makeModule for E1, unlike the root-only record bypass (:1183-1193); wrapping E2's record via JSModuleLoader.cpp:1467-1474 is a product mismatch, not an approved default-export oracle. CommonJS.ts:132-176 leaves A unloaded with E2's empty namespace.",
  "carrier/replaced-by-module-through-kept-build": "RS_CHILD replacedByModule(true): the retained builder uses BunPlugin.cpp module()'s same cache/registry removal. Carrier-v8 section 1 supplies acquired text to E2 once; N ModuleLoader.cpp:408-415,1263-1298 and W JSMicrotask.cpp:1024-1031 independently make removed E1 from its hook source, with no exports or body run. CommonJS.ts:132-176 assigns E2's distinct empty namespace to unloaded A. Returning E2's module-loader record for removed E1 is not native-equivalent.",
  "carrier/consumed/fetching-pending/table-data": `RS_CHILD consumedRequire/table-data: ${RS_N2_RULE} carrier-v8 sections 2.1 and 5; BunLoaderKeyedLoad.cpp:1521-1531 fills A with parsed data; JSCommonJSModule.cpp:1816-1852 and populateESMExports:1077-1257 give answer/default and exact A identities without a body. The table's data has no twin of this operation, since r.js is read as JavaScript: the twin's onLoad hook stays registered and answers hook text on call 3, which native compiles as code and rejects with SyntaxError (same-K native run 0578c22d62e26121). The literal is checked against the official r.json probe of the same operation (note-n2-removal section 2, e3110b04 condition 3; m19-n2-removal-runs/twin/out/answers/data.rjson): every field with a probe counterpart equals it, except request, importedAgain and identity.default~req/default~A:exports/default~entry:exports, which R1 sets from the require's module where the probe's import takes the hook's answer.`,
  "carrier/consumed/fetching-pending/lazy-cjs-text": `RS_CHILD consumedRequire/lazy-cjs-text: ${RS_N2_RULE} carrier-v8 sections 2.2 and 5 preserve the table-owned take; BunLoaderKeyedLoad.cpp:1534-1560 and JSCommonJSModule.cpp:1692-1730 install its text into A, and the bridge at :1816-1852 runs that text once. ${RS_N2_TWIN} Every field is the twin's except request, importedAgain and identity.default~req/default~A:exports/default~entry:exports, which R1 sets from the require's module; the twin's import takes the hook's answer, an empty ES namespace.`,
  "carrier/consumed/fetching-pending/lazy-cjs-throw": `RS_CHILD consumedRequire/lazy-cjs-throw: ${RS_N2_RULE} carrier-v8 sections 2.2 and 5; JSCommonJSModule.cpp:201-230 marks A loaded before its one body throws, :1830-1843 removes A and preserves that error for the require. No record of the require stands, so the waiting import, the later require and the later import take the hook's answer, an empty ES namespace, with no later throw and no second body run. ${RS_N2_TWIN} Every field is the twin's; inner.error.stack, the require's own error, is compared by graph-file frames with the twin's (802d68ae, 3dd4441f decision 3).`,
  "carrier/consumed/provider/keyof-claimed": "2d1e0cff: a name registered at answer time serves its provider, with no later keyOf claim. Official Bun 1.4.5+a7733435c parent-virtual-provider-keyed-native/provider-keyed-native.json supplies the complete same-K provider record, including cache.filename and cacheAtEnd.filename. Spec v71 line 62 maps only the live e2 onLoad path from K to P. Native has no table: extra.keyOfPaths=[], extra.keyOfAsked=false, e2 load/compiled callbacks only, and callback order [hook:e2.mjs] are fork table-protocol test limits, not native callback observations or saved-branch literals.",
  "carrier/consumed/provider/keyof-not-claimed":
    "887d6352, 5c2c9318 and 3258ea71: Bun asks no keyOf for a registered build.module() name (loader.d.ts LoadTable.load and keyOf), so the table's keyOf answer decides nothing. servesVirtualModule (BunLoaderKeyedLoad.cpp:1260-1270) records the virtual key with no keyOf call, and the provider serves it as on official Bun. Every field is the official twin's (rsPlain of the plain-path run), extra.keyOfPaths [] and extra.keyOfAsked false included; the table calls are e2.mjs's load and compiled only, with no keyOf call for <dir>/r.js.",
  "carrier/consumed/provider/owned-excluded":
    "6a43051f B3: the key that the setup's table answer made is the load's, and the provider that e2.mjs's onLoad hook registers under it serves e2.mjs's import of it, as official Bun 1.4.5+a7733435c given K asks it (the K twin's e.mjs imports ./r.js?omp-context=1). Every field is the K twin's except the filenames, which give the recorded key's plain path <dir>/r.js; the table calls are the setup's e.mjs load and compiled and one load of the key, and e2.mjs's load and compiled, with no keyOf call and no second load of the key.",
  "carrier/consumed/claimed-pending/worker-terminated": `RS_CHILD inWorker('claimed-pending'): carrier-v8 sections 1,3,4 supplies the object once, removes/restores A in hook and export getter, refuses the new pending fetch and removes A. ObjectModule.cpp:24-40 reads acquired once; CommonJS.ts:132-140 preserves the TypeError. The serialized snapshot has three hooks, no K table call, zero bodies and pending original import. The parent realm independently loads K once with freshLoad after termination. ${RS_WORKER_CLOSE_RULE}`,
  "carrier/consumed/claimed-pending/unreferenced-continuation": "RS_CHILD consumedUnreferenced: carrier-v8 sections 1,3,4 supplies one object/export getter, then refuses the new pending source and removes A without running a body. The snapshot is captured before removeEntry and every owning handle is cleared. After its frame returns and GC, both hook WeakRefs must be dead, original import still pending, and the independent index must return to baseline where exported. A fresh e2.mjs import executes RS_R once; its namespace/default/cache share only that new exports object.",
};
const RS_REMOVED_BINDER_NATIVE =
  "22d329db: official Bun 1.4.5+a7733435c native-removed-binder/run-01 (member19-native-removed-binder-evidence-tar-gz@v1), P and K at five instrumentation levels, all exit 0 with empty stderr; P-L0 equals the saved P twin. Under keepsOwnDecision the removed captured entry E1 keeps its own hook answer, no fetch reaches the table's CommonJS-answer branch, and the cell makes native's operation, as its /load-null cell does: every record field comes from rsPlain(native P twin), including evaluations 0, two hook calls, empty r.js namespaces and the cache entry's exports identical to the require's return. Repair-plan line 239 (retained alias named/carrier/entry-replaced-during-binder) is rederived from these runs; line 240 (named/carrier/late-fulfill-after-replacement) stays held and unchanged.";
const RS_REMOVED_BINDER_LIMIT =
  "22d329db fields with no native counterpart: native has no table, so tableCalls and derived.tableCallsByKey (e.mjs and e2.mjs load and compiled, no r.js call) come from keepsOwnDecision's source walk (loadSettled skips the table for an own-decision fetch, the require serves the hook text through deliverRequireDecision, E2 gets provided text), not from a native run; sizeAssertion (keyedFetchIndexSize) is cap only; hook ord values are observation metadata, and only the count, paths and order of hook calls are compared; the hook path <dir>/r.js while the table is live is spec S62h, compared with the P twin through rsPlain, not a native K observation (native K shows the queried path).";
const RS_COMPILED_BUILTIN_LIMIT =
  "2dd97805 and bccf00c8 (Condition 1): no field is compared. The cell must run to its end with no crash and no hang: the cap prints its record with exitCode 0, empty stderr and signalCode null, and no twin runs. Native forms no such state under either naming: (1) native-embedded-single-subject-01 (member19-native-embedded-plain-records-tar-gz@v1): with plain naming, e.mjs and the require both name <embedded>/r.js; native asks no hook, runs the compiled body once and settles the import before the require, so no pending import is refetched. (2) 89ea0ded (member19-native-embedded-query-named-evidence-tar-gz@v1): with query naming, out-query-named-01's literal import fails bun build --compile (Could not resolve \"/$bunfs/root/r.js?omp-context=1\"), and out-query-named-runtime-01's runtime import rejects with ResolveMessage ERR_MODULE_NOT_FOUND and 0 hook calls. (3) diag-check-01 and diag-check-02 in the same archive isolate that: the query-named import succeeds without plugins and fails ERR_MODULE_NOT_FOUND with ANY onLoad plugin registered, even one filtering /\\.never$/. Oh My Pi's loader cannot reach the state, by its code, not its comments (cybermonklabs/oh-my-pi 6733353aab67404f3e68d10fc9608701de69ce89, packages/coding-agent/src/extensibility/plugins/legacy-pi-compat.ts, as read in member19-omp-canonical-query-routing-md@v1): resolveForLoad:6268-6291 and resolveRequireInLoad:6374-6384 answer a load key only when the load's own graph holds the target; unownedRequireAnswer:6393-6395 returns null for a target outside the graph, so Bun resolves it; and a graph holds only an extension's files on disk, which the walk reads at collectExtensionModules:7137 -> ExtensionGraphSources.read:4222-4238 (Bun.file(modulePath).text()). So the table answers no key for an embedded file.";
const RS_REENTRY_NATIVE =
  "9838d6bf and f7a47b40: the twin of a commonjs table answer is Bun's own read of the CommonJS file, so the twin imports e.mjs with no hook and requires the key in the same turn as the import's start (commonjs-answer-native-twin-probe-md@v1 part 2), where the cap's table load requires the key before it answers. Every record field is compared with that plain-path run; a field that still differs goes to INFRA-7799's architect with both records.";
const RS_RECORD_FIRST_NATIVE =
  "fdc48ccf item 4 and dc4e56fe: Oh My Pi's order. evaluateGraphCommonJs (cybermonklabs/oh-my-pi 6733353aab67404f3e68d10fc9608701de69ce89, packages/coding-agent/src/extensibility/plugins/legacy-pi-compat.ts) puts the module in require.cache[K] (:5606-5610), marks it loaded (:5615) and caches it in its context (:5616) before the body runs (:5628, :5631); a re-entrant require returns that module's exports (cached.exports :5582-5583; BunLoaderResolveOrigin.cpp:449-452, CommonJS.ts:60-84). The twin is Bun's own read of the CommonJS file whose body requires itself (9838d6bf, f7a47b40), and every record field is compared with that plain-path run.";
function rsPendingAssertions(cell: RsCell): { native: Record<string, true>; literal: Record<string, unknown> } {
  const expected = rsCarrierWant(cell);
  if (!expected) return { native: {}, literal: {} };
  const literal: Record<string, unknown> = {};
  const pending = { fields: RS_UNRESOLVED_LEAVES[cell.named ?? ""] ?? [] };
  const append = (value: unknown, path: string) => {
    if (rsUnresolved(pending, path) || rsObservedMetadata(cell, path)) return;
    if (value !== null && typeof value === "object" && Object.keys(value).length) {
      for (const [key, child] of Object.entries(value))
        append(child, Array.isArray(value) ? `${path}[${key}]` : path ? `${path}.${key}` : key);
    } else literal[path] = value;
  };
  for (const [field, value] of Object.entries(expected))
    if (field !== "tableCalls" && field !== "hookCalls") append(value, field);
  return { native: {}, literal };
}
const RS_UNRESOLVED_LEAVES: Record<string, string[]> = {};
function rsOraclePending(cell: RsCell, _cap: Record<string, unknown>, _native: Record<string, unknown>) {
  const fields = RS_UNRESOLVED_LEAVES[cell.named ?? ""];
  if (!fields || cell.nullLoad) return undefined;
  return {
    rule: RS_CARRIER_CONTRACT,
    reason: RS_CROSS_STAGE[cell.named!],
    fields,
    retainedAssertions: [...Object.keys(rsPendingAssertions(cell).literal),
      "every other recorded leaf of this cell, against its matching native operation or its stated contract literal",
      "exact callback fields and source-ordered same-key callbacks; raw ord is observation metadata",
      "cap-only index-size contract", "exitCode", "signalCode", "stderr"],
  };
}
const rsUnresolved = (pending: { fields: string[] } | undefined, path: string) =>
  !!pending?.fields.some(field => path === field || path.startsWith(`${field}.`) || path.startsWith(`${field}[`));
function rsObservedMetadata(cell: RsCell, path: string) {
  const lifecycle = cell.named === "carrier/consumed/claimed-pending/worker-terminated" ||
    cell.named === "carrier/consumed/claimed-pending/unreferenced-continuation";
  if (!lifecycle) return false;
  return /(?:hookCalls|tableCalls)\[\d+\]\.ord$/.test(path) || path === "extra.realm.terminated.value.json.code";
}
function rsCarrierWant(cell: RsCell, native?: Record<string, unknown>): Record<string, unknown> | undefined {
  const name = cell.named;
  if (!name) return undefined;
  const key = `<dir>/r.js?${Q}`;
  const value = { json: { answer: true } };
  const ns = { namespace: [["answer", true], ["default", value]] };
  const empty = { namespace: [] };
  const through = (namespace: unknown) => ({ namespace: [["ns", namespace]] });
  const result = (value: unknown) => ({ value });
  const module = (exports: unknown, loaded = true) => ({ loaded, filename: "<dir>/r.js", children: [], exports });
  const pairs = (changes: Record<string, boolean | null>) => ({
    "A~B": null, "A~entry": null, "B~entry": null,
    "req~A:exports": null, "req~B:exports": null,
    "default~req": null, "default~A:exports": null, "default~B:exports": null,
    "default~entry:exports": null, "default~answered": null, "B:exports~answered": null,
    "later~req": null, "later~entry:exports": null, "later~B:exports": null,
    "later~answered": null, "namespace~namespaceAgain": null, ...changes,
  });
  const lifecycleWorker = name === "carrier/consumed/claimed-pending/worker-terminated";
  const lifecycleUnreferenced = name === "carrier/consumed/claimed-pending/unreferenced-continuation";
  if (lifecycleWorker || lifecycleUnreferenced) {
    const synchronous = (prefix: string) => ({ error: {
      class: { constructor: "TypeError", name: "TypeError" },
      message: 'require() async module "<dir>/r.js" is unsupported. use "await import()" instead.',
      code: null, requireStack: null, specifier: null, referrer: null, position: null,
      sourceURL: "<dir>/cap.mjs",
      stack: (prefix.match(/[^.[\]]+/g) ?? []).reduce<unknown>((at, part) =>
        (at as Record<string, unknown> | undefined)?.[part], native),
    } });
    const stages = [
      { at: "hook", call: 1, requiring: false, cacheIsA: false },
      { at: "hook", call: 2, requiring: true, cacheIsA: false },
      { at: "hook-before-provide", removed: true, restoredA: true, cacheIsB: false },
      { at: "post-provide-export-getter", removed: true, restoredA: true, cacheIsB: false },
      { at: "hook", call: 3, requiring: true, cacheIsA: true },
      { at: "claimed-pending-hook", call: 3 },
      { at: "require-returned", cacheAbsent: true },
    ];
    const requireReturned = { evaluations: 0, cacheAbsent: true, cacheIsA: false };
    const pending = {
      stages, getters: { export: 1 },
      synchronous: synchronous(lifecycleWorker
        ? "extra.realm.messages[0].lifecycle.synchronous.error.stack"
        : "extra.lifecycle.pending.synchronous.error.stack"),
      requireReturned, cache: null,
      modules: { A: module({ json: {} }, false), B: null },
      hookCalls: Array.from({ length: 3 }, () => ({ path: "<dir>/r.js" })),
      tableCalls: [
        { fn: "load", key: `<dir>/e.mjs?${Q}`, text: 1, user: null },
        { fn: "compiled", key: `<dir>/e.mjs?${Q}`, text: 1, by: "import", loader: "js" },
      ],
      evaluations: 0, originalRequest: { pending: "pending" },
    };
    return {
      request: result(lifecycleWorker ? ns : through(ns)),
      inner: lifecycleWorker ? null : synchronous("inner.error.stack"), nested: null,
      cache: { is: "other", ...module(value) }, later: result(value), importedAgain: result(ns),
      cacheAtEnd: { is: "other", ...module(value) }, modules: { A: null, B: null },
      identity: pairs({ "default~entry:exports": true, "default~answered": true,
        "later~entry:exports": true, "later~answered": true, "namespace~namespaceAgain": true }),
      evaluations: 1, hookCalls: lifecycleWorker ? [] : pending.hookCalls, tableCalls: [],
      extra: lifecycleWorker ? { realm: {
        messages: [{ reached: "claimed-pending-refused", lifecycle: pending }],
        errors: [], terminationRequested: true, closedBeforeTermination: false, reachedHook: true,
        terminated: { value: { json: { closed: true } } },
        events: ["message:claimed-pending-refused", "terminate-requested", "close"],
      } } : {
        stages: [...stages, { at: "claimed-entry-removed-for-gc", cacheAbsent: true }],
        getters: { export: 1 }, requireReturned, synchronous: synchronous("extra.synchronous.error.stack"),
        lifecycle: { pending, scopeReturned: true,
          hookPromisesAliveAfterGc: { originalHook: false, claimedHook: false }, originalStateAfterGc: "pending" },
      },
    };
  }
  // Bun asks no keyOf for a registered build.module() name (887d6352), so the literal is the twin's run (RS_CROSS_STAGE).
  if (name?.startsWith("carrier/consumed/provider/")) {
    const claimed = name.endsWith("/keyof-claimed");
    const owned = name.endsWith("/owned-excluded");
    const provided = { namespace: [["provider", true]] };
    const providerName = claimed ? { filename: key } : {};
    const observed: Record<string, unknown> = native
      ? structuredClone(native)
      : {
          request: result(through(provided)),
          inner: null,
          nested: null,
          cache: { is: "other", ...module(provided), ...providerName },
          later: result(provided),
          importedAgain: result(provided),
          cacheAtEnd: { is: "other", ...module(provided, claimed), ...providerName },
          modules: { A: null, B: null },
          identity: pairs({
            "later~entry:exports": true,
            ...(owned ? { "later~answered": false } : {}),
            "namespace~namespaceAgain": true,
          }),
          evaluations: owned ? 1 : 0,
          hookCalls: [{ path: "<dir>/e2.mjs" }],
          tableCalls: [],
          extra: {
            stages: [{ at: "provider-installed-in-hook" }],
            getters: {},
            providerCalls: claimed ? ["<dir>/r.js"] : ["<dir>/r.js", "<dir>/r.js"],
            providerAsked: true,
            ...(owned ? { ownedSetup: result(through(ns)) } : {}),
          },
        };
    observed.hookCalls = (observed.hookCalls as Record<string, unknown>[]).map(call =>
      call.path === `<dir>/e2.mjs?${Q}` ? { ...call, path: "<dir>/e2.mjs" } : call,
    );
    observed.extra = { ...(observed.extra as Record<string, unknown>), keyOfPaths: [], keyOfAsked: false };
    return observed;
  }
  if (name?.startsWith("carrier/replaced-by-module-") && !cell.nullLoad) {
    const original = module(empty, false);
    return {
      request: result(through(empty)),
      inner: result(empty),
      nested: null,
      cache: { is: "A", ...original },
      later: result(empty),
      importedAgain: result(empty),
      cacheAtEnd: { is: "A", ...original },
      modules: { A: original, B: null },
      identity: pairs({
        "A~entry": true,
        "req~A:exports": true,
        "default~req": null,
        "default~A:exports": null,
        "default~entry:exports": null,
        "default~answered": null,
        "later~req": true,
        "later~entry:exports": true,
        "later~answered": null,
        "namespace~namespaceAgain": false,
      }),
      evaluations: 0,
      hookCalls: Array.from({ length: 2 }, () => ({ path: "<dir>/r.js" })),
      tableCalls: [],
      extra: { providerCalls: [], cacheAfterModule: true, replacement: result(through(empty)) },
    };
  }
  if (RS_N2_CELLS.includes(name ?? "")) {
    const data = name!.endsWith("/table-data");
    const bodyThrow = name!.endsWith("/lazy-cjs-throw");
    const stages = [
      { at: "hook", call: 1, requiring: false, cacheIsA: false },
      { at: "require-returned", cacheAbsent: bodyThrow },
      { at: "before-original-release", state: "pending" },
      ...(bodyThrow ? [{ at: "hook", call: 2, requiring: false, cacheIsA: false }] : []),
    ];
    const extra = { stages, getters: {}, requireReturned: {
      evaluations: data ? 0 : 1, cacheAbsent: bodyThrow, cacheIsA: !bodyThrow,
    } };
    if (bodyThrow) {
      const nativeInner = native?.inner as { error?: { stack?: unknown } } | undefined;
      return {
        request: result(through(empty)),
        inner: { error: {
          class: { constructor: "Error", name: "Error" }, message: "consumed body error",
          code: null, requireStack: null, specifier: null, referrer: null,
          stack: native ? graphFramesOf(nativeInner?.error?.stack) : undefined,
          sourceURL: key, position: null,
        } },
        nested: null,
        cache: { is: "other", ...module(empty) }, later: result(empty), importedAgain: result(empty),
        cacheAtEnd: { is: "other", ...module(empty, false) },
        modules: { A: module({ json: {} }), B: null },
        identity: pairs({ "A~entry": false, "later~entry:exports": true, "namespace~namespaceAgain": true }),
        evaluations: 1,
        hookCalls: Array.from({ length: 2 }, () => ({ path: "<dir>/r.js" })), tableCalls: [],
        extra,
      };
    }
    // The require's module still stands, so the import takes it where the twin's import takes the hook's answer:
    // request, importedAgain and the default~ pairs follow from that record.
    return {
      request: result(through(ns)), inner: result(value), nested: null,
      cache: { is: "A", ...module(value) }, later: result(value), importedAgain: result(ns),
      cacheAtEnd: { is: "A", ...module(value) },
      modules: { A: module(value), B: null },
      identity: pairs({
        "A~entry": true, "req~A:exports": true, "default~req": true, "default~A:exports": true,
        "default~entry:exports": true, "later~req": true, "later~entry:exports": true,
        "namespace~namespaceAgain": true,
      }),
      evaluations: data ? 0 : 1,
      hookCalls: [{ path: "<dir>/r.js" }], tableCalls: [],
      extra,
    };
  }
  const anchors = ["carrier/pending-hook-commonjs", "carrier/two-dynamic-roots",
    "carrier/stale-earlier-import-binder", "carrier/removed-and-collected",
    "carrier/static-beside-dynamic-root", "carrier/static-and-sync-refetch", "carrier/drop-while-pending",
    "carrier/never-settles-continuation-collected", "carrier/abandoned-rejected", "carrier/take-in-keyOf"];
  const tableTake = name === "carrier/take-inside-table-load";
  const noTake = name === "carrier/take-inside-table-load/no-take";
  const sync = name === "carrier/sync-no-hook-read-for-itself";
  if (!anchors.includes(name ?? "") && !tableTake && !noTake && !sync)
    return undefined;
  const carrierModule = module(value);
  const placedB = { ...carrierModule, filename: key };
  const outer = { namespace: [["default", { json: { outer: true } }], ["outer", true]] };
  const two = name === "carrier/two-dynamic-roots";
  const stale = name === "carrier/stale-earlier-import-binder" || name === "carrier/removed-and-collected";
  const beside = name === "carrier/static-beside-dynamic-root";
  const refetch = name === "carrier/static-and-sync-refetch";
  const dropped = name === "carrier/drop-while-pending";
  const never = name === "carrier/never-settles-continuation-collected";
  const rejected = name === "carrier/abandoned-rejected";
  const staticRequest = tableTake || noTake || sync || stale || refetch || dropped;
  const cacheName = stale ? "other" : noTake ? "B" : "A";
  const identity: Record<string, boolean | null> = {
    "A~B": null, "A~entry": true, "B~entry": null,
    "req~A:exports": true, "req~B:exports": null,
    "default~req": true, "default~A:exports": true, "default~B:exports": null,
    "default~entry:exports": true, "default~answered": true, "B:exports~answered": null,
    "later~req": true, "later~entry:exports": true, "later~B:exports": null,
    "later~answered": true, "namespace~namespaceAgain": true,
  };
  if (stale) Object.assign(identity, {
    "A~entry": false, "default~req": false, "default~A:exports": false, "later~req": false,
  });
  if (never || rejected) Object.assign(identity, {
    "default~req": null, "default~A:exports": null, "default~entry:exports": null,
    "default~answered": null, "namespace~namespaceAgain": null,
  });
  if (noTake) Object.assign(identity, {
    "A~entry": null, "B~entry": true, "req~A:exports": null,
    "default~req": null, "default~A:exports": null, "default~B:exports": false,
    "default~entry:exports": false, "default~answered": null, "B:exports~answered": null,
    "later~req": null, "later~B:exports": true, "later~answered": null,
  });
  if (tableTake) Object.assign(identity, {
    "default~req": false, "default~A:exports": false, "default~entry:exports": false, "default~answered": false,
  });
  if (sync) Object.assign(identity, {
    "A~B": false, "B~entry": false, "req~B:exports": false,
    "default~B:exports": false, "B:exports~answered": false, "later~B:exports": false,
  });
  let extra: Record<string, unknown> = {};
  if (two) extra = { second: result(ns), "second~first": true };
  if (stale) extra = { first: result(through(ns)) };
  if (beside) extra = { static: result(through(ns)), "static~root": true };
  if (refetch) extra = { refetch: result(ns) };
  // pending-hook-commonjs's take, made inside the keyOf of an owned require, which gets the require's record.
  if (name === "carrier/take-in-keyOf") extra = { asked: result(value), "asked~inner": true, tookInKeyOf: true };
  if (tableTake || noTake) extra = {
    stages: [
      { at: "outer-load", cacheAbsent: true, user: "js" },
      { at: "inside-load", cacheAbsent: true },
    ],
    pendingStatic: 1, cacheBeforeSettle: true,
  };
  if (sync) extra = {
    stages: [{ at: "sync-outer-load", user: null, cacheIsB: true, loaded: false }],
    pendingStatic: 1, cacheBeforeSyncFetch: true, old: result(through(ns)),
  };
  const hookCount =
    refetch || dropped || never ? 3 : stale || beside ? 4 : two ? 3 : tableTake ? 3 : noTake || sync ? 1 : 2;
  // The cap's require makes a CommonJS record, so the held import waits for its hook, as an undecided native require
  // leaves it (71bcf038, loader.d.ts:180-183): the hook's rejection fails it.
  const hookError = {
    error: {
      class: { constructor: "Error", name: "Error" },
      message: "hook rejected",
      code: null,
      requireStack: null,
      specifier: null,
      referrer: null,
      stack: [],
      sourceURL: "<dir>/cap.mjs",
      position: null,
    },
  };
  return {
    request: never
      ? { pending: "pending" }
      : rejected
        ? hookError
        : result(staticRequest ? through(noTake || tableTake ? outer : ns) : ns),
    inner: noTake ? null : result(value),
    nested: null,
    cache: { is: cacheName, ...(noTake ? placedB : carrierModule) },
    later: result(value),
    importedAgain: never ? { skipped: true } : rejected ? { pending: "after 5000ms" } :
      result(noTake || tableTake ? outer : ns),
    cacheAtEnd: { is: cacheName, ...(noTake ? placedB : carrierModule) },
    modules: {
      A: noTake ? null : carrierModule,
      B: noTake ? placedB : sync ? { ...placedB, loaded: false, exports: { json: { readForItself: true } } } : null,
    },
    identity, evaluations: noTake ? 0 : stale ? 2 : 1,
    hookCalls: Array.from({ length: hookCount }, () => ({ path: "<dir>/r.js" })),
    tableCalls: [], extra,
  };
}
function rsCarrierExpectedCalls(cell: RsCell): Record<string, unknown>[] | undefined {
  const name = cell.named;
  const key = `<dir>/r.js?${Q}`;
  // loader.d.ts compiled: an import reports the text that Bun reads after a null load answer, or the text of a user
  // hook's decision that a null answer leaves standing, under load's number, with by "import" and its loader.
  const compiled = (file: string, text = 1) => ({
    fn: "compiled",
    key: `<dir>/${file}?${Q}`,
    text,
    by: "import",
    loader: "js",
  });
  const entry = (file: string) => [{ fn: "load", key: `<dir>/${file}?${Q}`, text: 1, user: null }, compiled(file)];
  const load = (text: number, user: string | null = "js") => ({ fn: "load", key, text, user });
  // The removed captured entry keeps its own hook answer (keepsOwnDecision), the require serves that text and E2 gets
  // it as provided text, so no fetch asks `load` for r.js; this call expectation outlives the cell's record literal.
  if (name === "carrier/entry-removed-before-binder-selection" && !cell.nullLoad)
    return [...entry("e.mjs"), ...entry("e2.mjs")];
  if (name?.startsWith("carrier/persistent-provider-")) return [...entry("e.mjs"), ...entry("e2.mjs")];
  if (cell.nullLoad || !rsCarrierWant(cell)) return undefined;
  let want: unknown[];
  if (name === "carrier/consumed/claimed-pending/worker-terminated") return [load(1, null)];
  if (name === "carrier/consumed/claimed-pending/unreferenced-continuation")
    return [...entry("e.mjs"), ...entry("e2.mjs"), load(1, null)];
  if (name?.startsWith("carrier/consumed/provider/")) {
    const owned = name.endsWith("/owned-excluded");
    return [
      ...(owned ? [...entry("e.mjs"), load(1, null)] : []),
      { fn: "load", key: `<dir>/e2.mjs?${Q}`, text: 1, user: "js" },
      compiled("e2.mjs"),
    ];
  }
  if (name?.startsWith("carrier/replaced-by-module-")) return [...entry("e.mjs"), ...entry("e2.mjs")];
  if (name?.startsWith("carrier/consumed/fetching-pending/"))
    return [
      ...entry("e.mjs"),
      load(1, null),
      ...(name.endsWith("/lazy-cjs-throw") ? [load(2), compiled("r.js", 2)] : []),
    ];
  if (name === "carrier/take-in-keyOf") return [{ fn: "keyOf", path: "<dir>/r.js" }, load(1)];
  if (name === "carrier/pending-hook-commonjs" || name === "carrier/two-dynamic-roots") want = [load(1)];
  else if (name === "carrier/stale-earlier-import-binder" || name === "carrier/removed-and-collected")
    want = [...entry("e.mjs"), ...entry("e2.mjs"), load(1), load(2)];
  else if (name === "carrier/sync-no-hook-read-for-itself")
    want = [...entry("e.mjs"), load(1, null), load(2, null)];
  else if (name === "carrier/abandoned-rejected") want = [...entry("e.mjs"), load(1, null)];
  else if (
    name?.endsWith("/no-take") ||
    name === "carrier/static-beside-dynamic-root" ||
    name === "carrier/static-and-sync-refetch" ||
    name === "carrier/drop-while-pending" ||
    name === "carrier/never-settles-continuation-collected"
  )
    want = [...entry("e.mjs"), load(1)];
  else want = [...entry("e.mjs"), load(1), load(2)];
  return want as Record<string, unknown>[];
}
function rsCallbackView(calls: Record<string, unknown>[]) {
  return calls.map(({ ord: _ord, ...call }) => call);
}
function rsCallsByKey(calls: Record<string, unknown>[]) {
  const grouped: Record<string, unknown[]> = {};
  for (const call of rsCallbackView(calls))
    (grouped[String(call.key ?? call.path)] ??= []).push(call);
  return grouped;
}
function rsCarrierOrder(cell: RsCell): string[] | undefined {
  const name = cell.named ?? "";
  if (name === "carrier/consumed/claimed-pending/worker-terminated") return ["load:1"];
  if (name === "carrier/consumed/claimed-pending/unreferenced-continuation")
    return ["hook:r.js", "hook:r.js", "hook:r.js", "load:1"];
  if (name.startsWith("carrier/consumed/provider/")) {
    if (name.endsWith("/owned-excluded")) return ["load:1", "hook:e2.mjs"];
    return ["hook:e2.mjs"];
  }
  if (name.startsWith("carrier/replaced-by-module-") && !cell.nullLoad) return ["hook:r.js", "hook:r.js"];
  if (name.startsWith("carrier/persistent-provider-")) return ["hook:r.js", "hook:r.js"];
  if (RS_N2_CELLS.includes(name))
    return ["hook:r.js", "load:1", ...(name.endsWith("/lazy-cjs-throw") ? ["load:2", "compiled:2", "hook:r.js"] : [])];
}
function rsCarrierCalls(cell: RsCell, record: Record<string, unknown>) {
  const expected = rsCarrierExpectedCalls(cell);
  if (!expected) return {};
  const got = rsCallsByKey(record.tableCalls as Record<string, unknown>[]);
  const want = rsCallsByKey(expected);
  const unequal: Record<string, { cap: unknown; want: unknown }> = {};
  for (const key of new Set([...Object.keys(got), ...Object.keys(want)]))
    for (const path of differences(got[key], want[key])) {
      const parts = path === "." ? [] : path.match(/[^.[\]]+/g) ?? [];
      const at = (record: unknown) => parts.reduce<unknown>((value, part) =>
        (value as Record<string, unknown> | undefined)?.[part], record);
      unequal[`derived.tableCallsByKey[${JSON.stringify(key)}].${path}`] = {
        cap: at(got[key]), want: at(want[key]),
      };
    }
  const order = rsCarrierOrder(cell);
  if (order) {
    const r = `<dir>/r.js?${Q}`;
    const events = [
      ...(record.hookCalls as { path: string; ord: number }[]).map(call => ({
        ord: call.ord, event: `hook:${call.path.slice(call.path.lastIndexOf("/") + 1)}`,
      })),
      ...(record.tableCalls as { key?: string; path?: string; fn: string; text?: number; ord: number }[])
        .filter(call => call.key === r || (call.fn === "keyOf" && call.path === "<dir>/r.js"))
        .map(call => ({ ord: call.ord, event: call.fn === "keyOf" ? "keyOf" : `${call.fn}:${call.text}` })),
    ].sort((a, b) => a.ord - b.ord).map(call => call.event);
    if (!Bun.deepEquals(events, order))
      unequal["derived.carrierCallbackOrder"] = { cap: events, want: order };
  }
  return unequal;
}
function rsTakeOverrides(cell: RsCell): Record<string, unknown> | undefined {
  const name = cell.named;
  if (!["carrier/take-commonjs-text", "carrier/take-data-value", "carrier/take-replaced-handler"].includes(name ?? ""))
    return undefined;
  const want: Record<string, unknown> = {};
  const exports = name === "carrier/take-commonjs-text" ? { answer: true } :
    name === "carrier/take-data-value" ? { data: 1 } : { fromHandler: true };
  const module = {
    loaded: name !== "carrier/take-replaced-handler",
    filename: "<dir>/r.js",
    children: [],
    exports: { json: exports },
  };
  const outer = { value: { namespace: [["default", { json: { outer: true } }], ["outer", true]] } };
  want.request = outer;
  want.importedAgain = structuredClone(outer);
  want.cache = { is: "A", ...module };
  want.cacheAtEnd = { is: "A", ...module };
  want.modules = { A: module, B: null };
  want.later = { value: { json: exports } };
  const identity: Record<string, unknown> = {};
  Object.assign(identity, {
    "A~entry": true, "default~req": false, "default~A:exports": false,
    "default~entry:exports": false, "later~req": true, "later~entry:exports": true,
    "namespace~namespaceAgain": true,
  });
  if (name === "carrier/take-commonjs-text") identity["default~answered"] = false;
  want.identity = identity;
  return want;
}
const RS_HELD_IMPORT_R1 = ["carrier/consumed/remove-in-default/object", "carrier/consumed/replace-in-default/object"];
const RS_HELD_IMPORT_R1_RULE =
  "68d1bf7d row 2 with R1 on top at a key that a load made (522683c4), and the load's own record of a require target that a user hook's answer filled at a made key (1317f5f5, d83acc2e option A): the table's resolve made r.js's key, the require's hook answers an object with __esModule and a default, which fills A, so A is the load's own record. The import that its own hook held settles with A, so its default is A's exports, the require's value and the entry's exports; in remove-in-default the later import takes A too, while in replace-in-default the key's entry is the replacement root's, which the twin's later import also takes. Every other field is the twin's.";
function rsHeldImportR1(cell: RsCell): Record<string, unknown> | undefined {
  const name = cell.named ?? "";
  if (!RS_HELD_IMPORT_R1.includes(name)) return undefined;
  const ns = {
    namespace: [
      ["acquired", true],
      ["default", { json: { acquired: true } }],
    ],
  };
  return {
    request: { value: { namespace: [["ns", ns]] } },
    ...(name.includes("/remove-in-") ? { importedAgain: { value: ns } } : {}),
    identity: { "default~req": true, "default~A:exports": true, "default~entry:exports": true },
  };
}
function rsTakeWant(cell: RsCell, native: Record<string, unknown>) {
  const want = rsPlain(cell, native);
  const overrides = rsTakeOverrides(cell) ?? rsHeldImportR1(cell);
  if (!overrides) return want;
  return { ...want, ...overrides, identity: {
    ...want.identity as Record<string, unknown>, ...overrides.identity as Record<string, unknown>,
  } };
}
function rsWorkerGuard(cell: RsCell, run: ChildRun, category: Unequal["category"], check: typeof same = same) {
  const record = run.record as unknown as { extra: { realm: {
    errors?: unknown[]; reachedHook?: boolean; terminationRequested?: boolean; closedBeforeTermination?: boolean;
    terminated: { value?: { json?: { closed?: boolean; code?: number } } };
  } }; request?: { value?: unknown } };
  const realm = record.extra.realm;
  if (realm.errors === undefined || run.signalCode === undefined)
    throw new Unequal("setup", "Worker observation", { errors: realm.errors, signalCode: run.signalCode ?? "not-recorded" },
      "recorded Worker error events and child signal; retained records cannot prove absence", "expected");
  check(category, "extra.realm.errors", realm.errors, [], "no Worker error events");
  check(category, "extra.realm.reachedHook", realm.reachedHook, true, "the hook reached before termination");
  check(category, "extra.realm.terminationRequested", realm.terminationRequested, true, "parent-requested termination");
  check(category, "extra.realm.closedBeforeTermination", realm.closedBeforeTermination, false, "termination completed after the request");
  check(category, "extra.realm.terminated.value.json.closed", realm.terminated.value?.json?.closed, true, "completed termination");
  const code = realm.terminated.value?.json?.code;
  check(
    category,
    "extra.realm.terminated.value.json.code.domain",
    code === 0 || code === 1,
    true,
    "source-derived intentional-termination domain {0,1}",
  );
  check(category, "exitCode", run.exitCode, 0, "clean child exit");
  check(category, "signalCode", run.signalCode, null, "observed absence of a signal");
  check(category, "stderr.fatalDiagnostic", fatalDiagnostic(run.stderr), false, "no fatal diagnostic");
  check(category, "request.value", record.request?.value !== undefined, true, "a successful later parent request");
}
function rsConsumedLifecycle(cell: RsCell) {
  return cell.named === "carrier/consumed/claimed-pending/worker-terminated" ? "worker" :
    cell.named === "carrier/consumed/claimed-pending/unreferenced-continuation" ? "unreferenced" : null;
}
function rsClaimedLifecyclePremise(pending: unknown, category: Unequal["category"], prefix: string, check: typeof same = same) {
  const observed = pending as {
    stages?: { at: string; removed?: boolean; restoredA?: boolean; cacheAbsent?: boolean }[];
    synchronous?: { error?: { class?: { name?: string } } };
    requireReturned?: { cacheAbsent?: boolean; cacheIsA?: boolean };
    cache?: unknown; hookCalls?: unknown[]; tableCalls?: unknown[];
  } | undefined;
  check(category, `${prefix}.stages.recorded`, Array.isArray(observed?.stages), true, "the actual claimed-fetch stages");
  const stages = Array.isArray(observed?.stages) ? observed.stages : [];
  const removed = stages.findIndex(stage => stage.at === "post-provide-export-getter" && stage.removed && stage.restoredA);
  const pendingHook = stages.findIndex(stage => stage.at === "claimed-pending-hook");
  const refused = stages.findIndex(stage => stage.at === "require-returned" && stage.cacheAbsent);
  check(category, `${prefix}.claimed-stage-order`, removed >= 0 && pendingHook > removed && refused > pendingHook, true,
    "post-provide entry removal and A restoration, then a new pending hook, then synchronous cleanup");
  check(category, `${prefix}.synchronous.error.class.name`, observed?.synchronous?.error?.class?.name, "TypeError",
    "synchronous refusal of newly pending source");
  check(category, `${prefix}.requireReturned.cacheAbsent`, observed?.requireReturned?.cacheAbsent, true, "A was removed at the throw");
  check(category, `${prefix}.requireReturned.cacheIsA`, observed?.requireReturned?.cacheIsA, false, "no stale A in the cache");
  check(category, `${prefix}.cache`, observed?.cache, null, "cache snapshot before termination or handle release");
  check(category, `${prefix}.hookCalls.recorded`, Array.isArray(observed?.hookCalls), true, "raw hook evidence");
  check(category, `${prefix}.tableCalls.recorded`, Array.isArray(observed?.tableCalls), true, "raw table evidence");
  if (category === "twin self-check")
    check(category, `${prefix}.tableCalls`, observed?.tableCalls, [], "no native table");
  else if (Array.isArray(observed?.tableCalls))
    check(category, `${prefix}.tableCalls.contract`,
      rsTableContract(observed.tableCalls as { fn: string; key?: string; text?: number }[]), [],
      "per-key consecutive load text numbers");
}
function rsConsumedLifecycleGuard(
  cell: RsCell, run: ChildRun, category: Unequal["category"],
  unequal?: Record<string, { cap: unknown; want: unknown }>,
) {
  const kind = rsConsumedLifecycle(cell);
  if (!kind) return;
  const check: typeof same = unequal ? (...args) => {
    try { same(...args); }
    catch (error) {
      if (!(error instanceof Unequal) || error.category !== "cap") throw error;
      unequal[error.field] = { cap: error.got, want: error.want };
    }
  } : same;
  const record = run.record as unknown as Record<string, unknown>;
  const extra = record.extra as {
    lifecycle?: { pending?: unknown; scopeReturned?: boolean; hookPromisesAliveAfterGc?: Record<string, unknown> };
    stages?: { at: string; cacheAbsent?: boolean }[];
    realm?: {
      messages?: { reached?: string; lifecycle?: unknown }[];
      events?: string[];
      closeCode?: number;
      terminated?: { value?: { json?: { code?: number } } };
    };
  };
  if (kind === "worker") {
    rsWorkerGuard(cell, run, category, check);
    check(category, "extra.realm.messages.length", extra.realm?.messages?.length, 1, "one refusal handshake before termination");
    const message = extra.realm?.messages?.[0];
    check(category, "extra.realm.messages[0].reached", message?.reached, "claimed-pending-refused", "no early hook-only handshake");
    rsClaimedLifecyclePremise(message?.lifecycle, category, "extra.realm.messages[0].lifecycle", check);
    check(category, "extra.realm.events", extra.realm?.events,
      ["message:claimed-pending-refused", "terminate-requested", "close"], "refusal precedes termination and clean close");
    const code = extra.realm?.terminated?.value?.json?.code;
    check(category, "extra.realm.closeCode", extra.realm?.closeCode, code, "actual close code");
  } else {
    rsClaimedLifecyclePremise(extra.lifecycle?.pending, category, "extra.lifecycle.pending", check);
    check(category, "extra.lifecycle.scopeReturned", extra.lifecycle?.scopeReturned, true, "the promise-owning frame returned before GC");
    check(category, "extra.stages.claimed-entry-removed-for-gc",
      extra.stages?.some(stage => stage.at === "claimed-entry-removed-for-gc" && stage.cacheAbsent), true,
      "pending entries were removed before collection");
    check(category, "extra.lifecycle.hookPromisesAliveAfterGc",
      extra.lifecycle?.hookPromisesAliveAfterGc, { originalHook: false, claimedHook: false },
      "WeakRefs observe collection of the hook promises; neither promise was passed to the observer");
    const request = record.request;
    check(category, "request.value", request !== null && typeof request === "object" &&
      "value" in request && request.value !== undefined, true, "a successful later request in the same realm");
    check(category, "exitCode", run.exitCode, 0, "clean child exit");
    check(category, "signalCode", run.signalCode, null, "observed absence of a signal");
    check(category, "stderr.fatalDiagnostic", fatalDiagnostic(run.stderr), false, "no fatal diagnostic");
  }
  if (category === "twin self-check")
    for (const prefix of kind === "worker"
      ? ["extra.realm.messages[0].lifecycle.synchronous.error"]
      : ["inner.error", "extra.synchronous.error", "extra.lifecycle.pending.synchronous.error"]) {
      const stack = (prefix.match(/[^.[\]]+/g) ?? []).reduce<unknown>((at, part) =>
        (at as Record<string, unknown> | undefined)?.[part], record) as { stack?: unknown } | undefined;
      same(category, `${prefix}.stack.recorded`, !!stack &&
        (typeof stack.stack === "string" ? stack.stack.length > 0 :
          isStackPair(stack.stack) && typeof stack.stack.full === "string" && stack.stack.full.length > 0), true,
        "a complete stack from this matching native refusal prefix");
    }
}
function rsWorkerRealm(record: unknown): Record<string, unknown> | undefined {
  if (!record || typeof record !== "object" || !("extra" in record)) return undefined;
  const extra = record.extra;
  if (!extra || typeof extra !== "object" || !("realm" in extra)) return undefined;
  const realm = extra.realm;
  return realm && typeof realm === "object" ? (realm as Record<string, unknown>) : undefined;
}
// A stop observer's Worker close code is recorded and not judged: its stop changes what the Worker is running when
// terminate() arrives. The main runs' close codes are judged in rsJudge.
function rsWithoutCloseCode(prefix: unknown): unknown {
  if (!rsWorkerRealm(prefix)) return prefix;
  const copy = structuredClone(prefix);
  const realm = rsWorkerRealm(copy)!;
  delete realm.closeCode;
  const terminated = realm.terminated as { value?: { json?: { code?: number } } } | undefined;
  delete terminated?.value?.json?.code;
  return copy;
}
// An identity-read observer runs the cell to its end, so its Worker closes, while a stop observer exits at its stop.
// The identity reads' close codes stay unjudged only while their events keep the twin's order (749ed87f).
function rsWorkerObservers(cell: RsCell, runs: Record<string, ChildRun>) {
  if (rsConsumedLifecycle(cell) !== "worker") return;
  const order = rsWorkerRealm(runs.twin.record)?.events;
  for (const [name, run] of Object.entries(runs))
    if (/^observer\.(?:twin|cap)\.identity\./.test(name))
      same(
        name.startsWith("observer.cap.") ? "cap" : "twin self-check",
        `${name}.extra.realm.events`,
        rsWorkerRealm(run.record)?.events,
        order,
        "the twin's main-run order",
      );
}
function rsConsumedPremise(cell: RsCell, record: Record<string, unknown>, category: Unequal["category"]) {
  if (!cell.named?.startsWith("carrier/consumed/")) return;
  if (rsConsumedLifecycle(cell) || cell.launch === "compiled-commonjs") return;
  const mode = cell.named.slice("carrier/consumed/".length);
  if (mode.startsWith("provider/")) {
    const extra = record.extra as {
      providerCalls?: unknown[]; providerAsked?: boolean; keyOfPaths?: unknown[]; keyOfAsked?: boolean;
      stages?: { at: string }[]; ownedSetup?: { value?: unknown };
    };
    same(category, "extra.providerCalls.recorded", Array.isArray(extra.providerCalls), true, "provider invocation evidence");
    same(category, "extra.keyOfPaths.recorded", Array.isArray(extra.keyOfPaths), true, "table keyOf invocation evidence");
    same(category, "extra.keyOfAsked.recorded", typeof extra.keyOfAsked, "boolean", "table keyOf reach evidence");
    same(category, "extra.providerAsked.recorded", typeof extra.providerAsked, "boolean", "provider reach evidence");
    same(category, "extra.stages.provider-installed-in-hook",
      extra.stages?.some(stage => stage.at === "provider-installed-in-hook"), true, "provider registration in the first importer hook");
    if (mode.endsWith("owned-excluded"))
      same(category, "extra.ownedSetup.value", extra.ownedSetup?.value !== undefined, true, "the initial owned-key request succeeded");
    if (category === "twin self-check")
      same(category, "extra.providerCalls.reached", extra.providerCalls!.length > 0, true, "the registered provider was invoked");
    if (mode === "provider/keyof-claimed" && category === "twin self-check")
      for (const field of ["cache", "cacheAtEnd"])
        same(category, `${field}.filename`, (record[field] as Record<string, unknown> | null)?.filename,
          `<dir>/r.js?${Q}`, "the observed same-K provider request, not a rewritten P filename");
    return;
  }
  const extra = record.extra as {
    stages?: { at: string; removed?: boolean; restoredA?: boolean }[];
    newEntry?: { error?: { message?: string } };
    synchronous?: { error?: { class?: { name?: string } } };
    settledRequire?: { acquisitions: number; tableLoads: number; sameNamespace: boolean };
  };
  const stages = extra.stages;
  same(category, "extra.stages.recorded", Array.isArray(stages) && stages.length > 0, true, "observed acquisition stages");
  const needed = mode === "fetched" ? "dependency-fetched-before-require" :
    mode === "record-making" ? "record-making-export-getter" :
    mode === "fetching-settled" ? "settled-entry-require-returned" :
    mode.startsWith("post-provide/") || mode.startsWith("claimed-pending/") || mode.startsWith("load-own/")
      ? "post-provide-export-getter" : mode.includes("-in-hook/") ? "hook" :
    mode.includes("-in-validator/") ? "validator" : mode.includes("-in-default/") ? "default-getter" :
    mode === "fetch-failed" ? "initial-fetch-failed" : "require-returned";
  same(category, `extra.stages.${needed}`, stages!.some(stage => stage.at === needed), true, "the named source window was reached");
  if (needed === "post-provide-export-getter") {
    const mutation = stages!.find(stage => stage.at === needed)!;
    same(category, "extra.stages.entryRemoved", mutation.removed, true, "build.module removed the entry before the claimed fetch");
    if (mode.includes("restored") || mode.endsWith("/new") || mode.startsWith("claimed-pending/"))
      same(category, "extra.stages.restoredA", mutation.restoredA, true, "the same require record A was restored");
  }
  if (mode.endsWith("/new")) {
    same(category, "extra.stages.New.throw", stages!.some(stage => stage.at === "nested-New-hook-threw"), true,
      "M statically requested the removed K and its hook threw before Fetching");
    same(category, "extra.newEntry.error.message", extra.newEntry?.error?.message, "consumed New hook");
  }
  if (mode.startsWith("claimed-pending/") && category === "twin self-check") {
    same(category, "extra.stages.claimed-pending-hook",
      stages!.some(stage => stage.at === "claimed-pending-hook"), true, "the new fetch returned a pending hook answer");
    same(category, "extra.synchronous.error.class.name",
      extra.synchronous?.error?.class?.name,
      "TypeError", "native synchronous refusal of the newly pending source");
  }
  if (mode === "fetching-settled" && category === "twin self-check") {
    same(category, "extra.settledRequire", extra.settledRequire,
      { acquisitions: 1, tableLoads: 0, sameNamespace: true },
      "one require-stage acquisition, no refetch, and the exact outer entry namespace");
  }
  const observedExtra = record.extra as Record<string, unknown>;
  if (cell.launch === "test-isolate") {
    same(category, "extra.isolation", observedExtra.isolation, {
      warm: { exports: { answer: true }, evaluations: 1, sourceType: "Program" },
      warmGlobalAbsent: true, cacheBefore: "Program", requireCacheAbsent: true,
    }, "a fresh isolated global reusing the preceding global's CommonJS Program provider");
  }
}
function rsFileReadControl(
  cell: RsCell,
  record: Record<string, unknown>,
  category: Unequal["category"],
  native?: Record<string, unknown>,
) {
  const mode = cell.named?.replace("carrier/consumed/", "");
  const noMatchRefetch = RS_REFETCH_NO_MATCH.includes(mode ?? "");
  if (!noMatchRefetch && mode !== "fetching-pending/file-read") return;
  const probe = record.refetchProbe as {
    hookOrd?: number; hookCall?: number; hooksAtReturn?: number; returnedOrd?: number; evaluations?: number;
    cacheAbsent?: boolean;
  } | undefined;
  if (category !== "cap") {
    same(category, "refetchProbe.recorded", probe !== null && typeof probe === "object" && !Array.isArray(probe),
      true, "a recorded synchronous fallback probe");
    const recordedHook = Object.hasOwn(probe!, "hookCall") || Object.hasOwn(probe!, "hookOrd");
    same(category, "refetchProbe.fields", Object.keys(probe!).sort(),
      ["hooksAtReturn", "returnedOrd", "evaluations", "cacheAbsent",
        ...(recordedHook ? ["hookOrd", "hookCall"] : [])].sort(),
      "the return snapshot and both hook-reference fields only when a callback was recorded");
    const hooks = record.hookCalls as { path: string; ord: number }[];
    const extra = record.extra as {
      stages: { at: string; call?: number; requiring?: boolean; cacheIsA?: boolean; cacheAbsent?: boolean }[];
      requireReturned: { evaluations: number; cacheAbsent: boolean };
    };
    same(category, "refetchProbe.traceRecorded", Array.isArray(hooks) && Array.isArray(extra?.stages) &&
      extra.stages.every(stage => stage !== null && typeof stage === "object" && !Array.isArray(stage)) &&
      extra.requireReturned !== null && typeof extra.requireReturned === "object" &&
      !Array.isArray(extra.requireReturned) && Array.isArray(record.tableCalls),
      true, "recorded hook events, stages, table events and require-return snapshot");
    same(category, "refetchProbe.snapshotRecorded", Number.isSafeInteger(probe?.evaluations) &&
      probe!.evaluations! >= 0 && typeof probe?.cacheAbsent === "boolean", true, "recorded body and cache-return evidence");
    if (recordedHook) {
      same(category, "refetchProbe.hookReference", Number.isSafeInteger(probe?.hookCall) &&
        probe!.hookCall! > 0 && probe!.hookCall! <= hooks.length, true, "an actual numbered hook invocation");
      same(category, "refetchProbe.actualHook", hooks[probe!.hookCall! - 1]?.ord, probe!.hookOrd,
        "the probe references its recorded hook event");
    }
    same(category, "refetchProbe.hookOrder", hooks.every((hook, n) =>
      Number.isSafeInteger(hook?.ord) && hook.ord > 0 && (n === 0 || hook.ord > hooks[n - 1].ord)), true,
      "hook ordinals preserve invocation order");
    const table = record.tableCalls as { fn: string; key?: unknown; path?: unknown; ord: number }[];
    same(category, "refetchProbe.tableOrder", table.every((call, n) =>
      call !== null && typeof call === "object" && !Array.isArray(call) &&
      Number.isSafeInteger(call.ord) && call.ord > 0 && (n === 0 || call.ord > table[n - 1].ord) &&
      (call.fn === "keyOf" ? typeof call.path === "string" :
        (call.fn === "load" || call.fn === "compiled") && typeof call.key === "string")), true,
      "load/compiled key events and keyOf path events with safe positive ordinals in callback order");
    const ordinals = [...hooks, ...table].map(event => event.ord).sort((a, b) => a - b);
    same(category, "refetchProbe.eventOrder", ordinals.every((value, n) => value === n + 1), true,
      "all hook and table events share one complete incrementing counter without collisions");
    same(category, "refetchProbe.interval", Number.isSafeInteger(probe?.returnedOrd) &&
      probe!.returnedOrd! >= 0 && probe!.returnedOrd! <= ordinals.length &&
      (!recordedHook || (Number.isSafeInteger(probe?.hookOrd) &&
        probe!.hookOrd! > 0 && probe!.returnedOrd! >= probe!.hookOrd!)), true,
      "the return boundary is a recorded counter value and follows any recorded fallback hook");
    const hooksAtReturn = hooks.filter(hook => hook.ord <= probe!.returnedOrd!).length;
    same(category, "refetchProbe.returnBoundary", probe?.hooksAtReturn, hooksAtReturn,
      "the recorded hook count agrees with the actual synchronous return boundary");
    const stages = extra.stages.filter(stage => stage.at === "hook");
    same(category, "refetchProbe.hookStages", stages.map(stage => stage.call),
      hooks.map((_, n) => n + 1), "every hook invocation has its actual numbered stage");
    const requireReturn = extra.stages.findIndex(stage => stage.at === "require-returned");
    same(category, "refetchProbe.stageBoundary", requireReturn >= 0 &&
      extra.stages.filter(stage => stage.at === "require-returned").length === 1 &&
      extra.stages.slice(0, requireReturn).filter(stage => stage.at === "hook").length === hooksAtReturn, true,
      "hook stages and event ordinals agree on the unique synchronous return boundary");
    same(category, "refetchProbe.requiringStage", stages.every(stage => typeof stage.requiring === "boolean") &&
      (!recordedHook || stages[probe!.hookCall! - 1]?.requiring === true), true,
      "each hook records whether require invoked it, including any referenced fallback");
    const fallbackHooks = stages.slice(0, hooksAtReturn).flatMap((stage, n) =>
      stage.requiring && (n + 1 > 2 || noMatchRefetch || mode === "fetching-pending/file-read") ? [n + 1] : []);
    same(category, "refetchProbe.hookReached", recordedHook, fallbackHooks.length > 0,
      "hook-reference presence agrees with the callbacks that assign it in the actual trace");
    if (recordedHook)
      same(category, "refetchProbe.finalHook", probe?.hookCall, fallbackHooks.at(-1),
        "the probe references the last synchronous callback that records a fallback");
    same(category, "refetchProbe.snapshot", { evaluations: probe?.evaluations, cacheAbsent: probe?.cacheAbsent },
      { evaluations: extra.requireReturned.evaluations, cacheAbsent: extra.requireReturned.cacheAbsent },
      "the probe preserves the actual require-return snapshot");
    same(category, "refetchProbe.returnStage", extra.stages[requireReturn]?.cacheAbsent,
      probe?.cacheAbsent, "the recorded return stage and probe agree");
    return;
  }
  const twinProbe = native?.refetchProbe as typeof probe;
  const recordedCalls = record.tableCalls as { fn: string; key: string; ord: number }[];
  const calls = probe!.hookOrd === undefined ? [] :
    recordedCalls.filter(call => call.ord > probe!.hookOrd! && call.ord <= probe!.returnedOrd!);
  const checks: [string, unknown, unknown, string][] = [
    ["refetchProbe.hookCall", probe?.hookCall, twinProbe?.hookCall, "twin"],
    ["refetchProbe.hooksAtReturn", probe?.hooksAtReturn, twinProbe?.hooksAtReturn, "twin"],
    ["refetchProbe.evaluations", probe?.evaluations, twinProbe?.evaluations, "twin"],
    ["refetchProbe.cacheAbsent", probe?.cacheAbsent, twinProbe?.cacheAbsent, "twin"],
  ];
  if (mode === "fetching-pending/file-read")
    checks.push(["tableCalls.refetch.load", calls.filter(call => call.fn === "load").map(call => call.key),
      [`<dir>/r.js?${Q}`], "the contract's in-window null-table read through compileReadText and sourceCodeOf"]);
  checks.push(["tableCalls.refetch.compiled", calls.filter(call => call.fn === "compiled"), [],
    "carrier-v8 section 2.2: an import-style read leaves existing A unchanged and emits no compiled notification"]);
  const unequal: Record<string, { cap: unknown; want: unknown }> = {};
  for (const [field, got, want, against] of checks)
    try { same("cap", field, got, want, against); }
    catch (error) {
      if (!(error instanceof Unequal)) throw error;
      unequal[error.field] = { cap: error.got, want: error.want };
    }
  return unequal;
}

function rsCleanRun(cap: ChildRun) {
  same("cap", "exitCode", cap.exitCode, 0, "the cell ran to its end");
  same("cap", "stderr", cap.stderr, "", "a clean run");
  same("cap", "signalCode", cap.signalCode, null, "a recorded absence of a signal");
}
// The table calls of binder/deleted-entry-keeps-handed-names: two loads, then the compile of Bun's own read of r.js
// under load's first text number, once load(2) answered null. That read takes Bun's default loader for `.js`, `jsx`
// (src/bundler/options.rs:639, DEFAULT_LOADERS); no native record holds it, since official Bun has no table.
const RS_DELETED_ENTRY_CALLS = [
  { fn: "load", key: `<dir>/r.js?${Q}`, text: 1, user: null },
  { fn: "load", key: `<dir>/r.js?${Q}`, text: 2, user: null },
  { fn: "compiled", key: `<dir>/r.js?${Q}`, text: 1, by: "import", loader: "jsx" },
];
function rsJudge(
  cell: RsCell,
  twin: ChildRun,
  cap: ChildRun,
  physicalTwin?: ChildRun,
  messageTwin?: ChildRun,
  plainTwin?: ChildRun,
) {
  if (cell.launch === "compiled-commonjs") {
    rsCleanRun(cap);
    return;
  }
  if (cell.named === "metadata/body-paths") {
    same("twin self-check", "exit code", twin.exitCode, 0, "a clean native K exit");
    same("setup", "cap exit code", cap.exitCode, 0, "a clean cap exit");
    same("twin self-check", "physical twin recorded", physicalTwin?.record !== undefined && physicalTwin?.record !== null,
      true, "a separate native plain-path observation");
    same("twin self-check", "physical twin exit code", physicalTwin!.exitCode, 0, "a clean native P exit");
    const keyed = twin.record as unknown as {
      request: { value: Record<string, unknown> };
      cache: Record<string, unknown>;
    };
    const plain = physicalTwin!.record as unknown as typeof keyed;
    for (const [field, expected] of [["__filename", "<dir>/body.cjs"], ["__dirname", "<dir>"], ["moduleFilename", "<dir>/body.cjs"]])
      same("twin self-check", `physical.request.value.${field}`, plain.request?.value?.[field], expected,
        "native plain-path body, spec v71 line 46");
    same("twin self-check", "physical.cache.filename", plain.cache?.filename, "<dir>/body.cjs", "native plain-path record");
    for (const field of ["moduleId", "moduleFilename"])
      same("twin self-check", `request.value.${field}`, keyed.request?.value?.[field],
        "<dir>/body.cjs?omp-context=1", "native K metadata, spec v71 line 62");
    for (const [role, record] of [["keyed", keyed], ["physical", plain]] as const)
      same("twin self-check", `${role}.idioms`, (record as unknown as Record<string, unknown>).idioms,
        { cacheById: true, runsAfterDelete: 2 }, "native: require.cache[module.id] is the module, and its delete reruns the body");
    // At a key that a load made, every filename is the plain path, as with no loader (8a8b5308); module.id keeps the key.
    same("cap", "record", cap.record, {
      ...twin.record,
      request: { ...keyed.request, value: {
        ...keyed.request.value,
        __filename: plain.request.value.__filename,
        __dirname: plain.request.value.__dirname,
        moduleFilename: plain.request.value.moduleFilename,
      } },
      cache: { ...keyed.cache, filename: plain.cache.filename },
    });
    same("cap", "stderr", cap.stderr, twin.stderr);
    same("cap", "signalCode", cap.signalCode, twin.signalCode);
    return;
  }
  if (cell.named === RS_HOST_ENTRY) {
    same("twin self-check", "exit code", twin.exitCode, 0, "a clean native K exit");
    same("twin self-check", "plain twin recorded", !!plainTwin?.record, true, "the same operation in P form");
    same("twin self-check", "plain twin exit code", plainTwin!.exitCode, 0, "a clean native P exit");
    const keyed = twin.record as unknown as Record<string, unknown>;
    const plain = plainTwin!.record as unknown as Record<string, unknown>;
    same("twin self-check", "plain twin import", plain.import, keyed.import, "the same failed import in P form");
    // The premise: official Bun's eviction by filename, the planted fault, removes the host's module under K.
    same(
      "twin self-check",
      "entries after the failed import",
      [keyed.keyEntry, keyed.hostEntry, keyed.requireAgain, keyed.evaluations],
      ["placed", null, { isHostExports: false }, 2],
      "official 1.4.5 keeps K and removes the host's P (be723987)",
    );
    same(
      "cap",
      "record",
      cap.record,
      { ...keyed, keyEntry: plain.keyEntry, ...RS_HOST_ENTRY_R1 },
      "the K twin's names, the P twin's entry at the key and R1's host entry",
    );
    same("cap", "exitCode", cap.exitCode, twin.exitCode);
    same("cap", "stderr", cap.stderr, twin.stderr);
    same("cap", "signalCode", cap.signalCode, twin.signalCode);
    return;
  }
  same("twin self-check", "exit code", twin.exitCode, 0, "a clean exit");
  const t = twin.record as unknown as Record<string, unknown>;
  const k = cap.record as unknown as Record<string, unknown>;
  same("twin self-check", "table calls", t.tableCalls, [], "no table");
  rsFileReadControl(cell, t, "twin self-check");
  rsFileReadControl(cell, k, "setup");
  rsConsumedPremise(cell, t, "twin self-check");
  rsConsumedPremise(cell, k, "setup");
  rsConsumedLifecycleGuard(cell, twin, "twin self-check");
  const lifecycleUnequal: Record<string, { cap: unknown; want: unknown }> = {};
  rsConsumedLifecycleGuard(cell, cap, "cap", lifecycleUnequal);
  for (const [path, want] of Object.entries(rsMovedCells[cell.id]?.check ?? {}))
    same("twin self-check", path, rsAt(t, path), want, "the native facts of the cell it replaces");
  if (cell.named === "equal-but-distinct")
    same(
      "twin self-check",
      "equal values, distinct objects",
      [(t.extra as Record<string, unknown>).valuesEqual, rsAt(t, "identity.default~B:exports")],
      [true, false],
      "two objects equal in value that the identity pair tells apart",
    );
  if (cell.named === "carrier/take-in-keyOf") {
    same(
      "setup",
      "tableCalls.keyOf",
      (k.tableCalls as { fn: string; path?: string }[]).filter(call => call.fn === "keyOf").map(call => call.path),
      ["<dir>/r.js"],
      "one keyOf of r.js, from the owned require whose options.paths resolve it",
    );
    same(
      "setup",
      "a take inside table.keyOf",
      (k.extra as Record<string, unknown>).tookInKeyOf,
      true,
      "the take inside keyOf, before the import settles",
    );
  }
  const label = rsLabelOf(cell);
  if (label && !label.guard(k))
    same("cap", "label", { label: label.ruling, cap: k }, label.ruling, "the label's guard");
  const strip = (record: Record<string, unknown>) => {
    const { tableCalls: _tableCalls, sizeAssertion: _sizeAssertion, refetchProbe: _refetchProbe, hookCalls, ...rest } = record;
    return { ...rest, hookCalls: rsCallbackView(hookCalls as Record<string, unknown>[]) };
  };
  const got = strip(k);
  // An error's stack is compared by its graph-file frames (GRAPH_FRAME_RULING), as the twin's are.
  const graphStackField =
    cell.named === "carrier/consumed/fetching-pending/lazy-cjs-throw"
      ? "inner"
      : cell.named === "carrier/abandoned-rejected"
        ? "request"
        : null;
  const graphStack = (record: Record<string, unknown>) => {
    const outcome = graphStackField ? (record[graphStackField] as { error?: Record<string, unknown> } | null) : null;
    if (outcome?.error)
      record[graphStackField!] = { ...outcome, error: { ...outcome.error, stack: graphFramesOf(outcome.error.stack) } };
  };
  graphStack(got);
  let expected = rsPlain(cell, t);
  if (!cell.nullLoad)
    expected = rsCarrierWant(cell, rsPlain(cell, t)) ?? rsTakeWant(cell, t);
  if (rsPublishTwinKeyed(cell)) {
    same("twin self-check", "plain twin recorded", !!plainTwin?.record, true, "the same placement in P form");
    same("twin self-check", "plain twin exit code", plainTwin!.exitCode, 0, "a clean native P exit");
    const plain = rsPlain(cell, plainTwin!.record as unknown as Record<string, unknown>);
    for (const field of RS_PLAIN_TWIN_FIELDS) expected[field] = plain[field];
  }
  if (rsPendingLaterMessage(t)) {
    const message = nativeKeyMessage(messageTwin, cell.id, `<dir>/r.js?${Q}`);
    const laterError = (expected.later as { error?: { class?: { name?: string }; message?: string; stack?: unknown } } | undefined)?.error;
    if (laterError) replaceMessage(laterError, message);
  }
  const dropAfter = cell.named === "carrier/consumed/fetching-pending/drop-before-refetch" ? 2 :
    cell.named === "carrier/consumed/claimed-pending/drop-table" ? 3 : null;
  if (dropAfter !== null)
    expected.hookCalls = (expected.hookCalls as { path: string }[]).map((call, n) =>
      n < dropAfter ? call : { ...call, path: `<dir>/r.js?${Q}` });
  if (cell.named?.startsWith("carrier/persistent-provider-")) {
    const extra = k.extra as { providerCalls: string[]; providerReach?: {
      settled?: boolean; cacheDeleted?: boolean; callsBefore: string[]; callsAfter: string[];
    } };
    const nativeExtra = t.extra as typeof extra;
    same("twin self-check", "extra.providerReach.settled", nativeExtra.providerReach?.settled, true,
      "both original requests settled before deletion");
    same("twin self-check", "extra.providerReach.cacheDeleted", nativeExtra.providerReach?.cacheDeleted, true,
      "the settled record was deleted before reaching its provider");
    same("twin self-check", "extra.providerReach.providerInvoked",
      (nativeExtra.providerReach?.callsAfter.length ?? 0) > (nativeExtra.providerReach?.callsBefore.length ?? 0),
      true, "the final native reach actually invokes the persistent provider");
  }
  const worker = cell.named === "carrier/worker-terminated-mid-import" || cell.named === "carrier/never-settles-realm-teardown";
  if (worker) {
    rsWorkerGuard(cell, twin, "twin self-check");
    rsWorkerGuard(cell, cap, "cap");
    rsCatalogSet(expected, "extra.realm", structuredClone((t.extra as Record<string, unknown>).realm));
  }
  if (rsConsumedLifecycle(cell) === "worker")
    rsCatalogSet(expected, "extra.realm.closeCode", rsWorkerRealm(t)?.closeCode);
  const want = strip(expected);
  if (cell.named === "carrier/abandoned-rejected") graphStack(want);
  const left = new Set(label?.fields ?? []);
  const unequal: Record<string, { cap: unknown; want: unknown }> = { ...rsCarrierCalls(cell, k), ...lifecycleUnequal };
  const lifecycle = rsConsumedLifecycle(cell);
  if (lifecycle)
    for (const prefix of lifecycle === "worker"
      ? ["extra.realm.messages[0].lifecycle.synchronous.error"]
      : ["inner.error", "extra.synchronous.error", "extra.lifecycle.pending.synchronous.error"]) {
      const parts = prefix.match(/[^.[\]]+/g) ?? [];
      const observed = parts.reduce<unknown>((at, part) =>
        (at as Record<string, unknown> | undefined)?.[part], k) as Record<string, unknown> | undefined;
      const required = parts.reduce<unknown>((at, part) =>
        (at as Record<string, unknown> | undefined)?.[part], want) as Record<string, unknown>;
      const compared = comparisonValue(observed, required, prefix) as Record<string, unknown> | undefined;
      for (const field of ["stack", "sourceURL", "position"])
        if (!observed || !Object.hasOwn(observed, field) || !Bun.deepEquals(compared?.[field], required[field]))
          unequal[`${prefix}.${field}`] = { cap: observed?.[field], want: required[field] };
    }
  const pending = rsOraclePending(cell, k, t);
  if (pending)
    for (const [path, value] of Object.entries(rsPendingAssertions(cell).literal)) {
      if (!path.endsWith(".error.position") && !path.endsWith(".error.sourceURL")) continue;
      const observed = (path.match(/[^.[\]]+/g) ?? []).reduce<unknown>((at, key) =>
        (at as Record<string, unknown> | undefined)?.[key], k);
      if (!Bun.deepEquals(observed, value)) unequal[path] = { cap: observed, want: value };
    }
  for (const path of differences(got, want)) {
    if (rsUnresolved(pending, path) || rsObservedMetadata(cell, path)) continue;
    const parts = path.match(/[^.[\]]+/g) ?? [];
    if (left.has(parts[0]) || left.has(`${parts[0]}.${parts[1]}`)) continue;
    const read = (record: unknown) =>
      parts.reduce<unknown>((at, part) => (at as Record<string, unknown> | undefined)?.[part], record);
    unequal[path] = { cap: read(got), want: read(want) };
  }
  if (cap.exitCode !== twin.exitCode) unequal.exitCode = { cap: cap.exitCode, want: twin.exitCode };
  const stderr = (run: ChildRun) => cell.launch === "test-isolate"
    ? run.stderr.replace(/ \[[\d.]+\s?m?s\]/gm, "").replace(/^bun test v[^\n]*$/gm, "bun test <version>")
    : run.stderr;
  if (stderr(cap) !== stderr(twin)) unequal.stderr = { cap: cap.stderr, want: twin.stderr };
  if (cap.signalCode !== undefined && cap.signalCode !== null && cap.signalCode !== 0)
    unequal.signalCode = { cap: cap.signalCode, want: null };
  if (!cell.nullLoad && ["carrier/take-commonjs-text", "carrier/take-data-value", "carrier/take-replaced-handler"].includes(cell.named ?? "")) {
    const calls = k.tableCalls as { fn: string; key: string; text: number; user: unknown }[];
    const loads = calls.filter(call => call.fn === "load" && call.key === `<dir>/r.js?${Q}`);
    const gotLoads = loads.map(({ key, text, user }) => ({ key, text, user }));
    const wantLoads = [
      { key: `<dir>/r.js?${Q}`, text: 1, user: null },
      { key: `<dir>/r.js?${Q}`, text: 2, user: null },
    ];
    if (!Bun.deepEquals(gotLoads, wantLoads))
      unequal["tableCalls.r.loads"] = { cap: gotLoads, want: wantLoads };
  }
  if (cell.named === "binder/deleted-entry-keeps-handed-names") {
    const gotCalls = rsCallbackView(k.tableCalls as Record<string, unknown>[]);
    const wantCalls = RS_DELETED_ENTRY_CALLS;
    if (!Bun.deepEquals(gotCalls, wantCalls))
      unequal["tableCalls.r"] = { cap: gotCalls, want: wantCalls };
  }
  Object.assign(unequal, rsFileReadControl(cell, k, "cap", t));
  const wrongCalls = rsTableContract(k.tableCalls as { fn: string; key?: string; text?: number }[]);
  if (wrongCalls.length)
    unequal.tableCalls = { cap: wrongCalls, want: "loads of the cell's keys, numbered from 1 per key" };
  if (rsPreTable(cell)) {
    if (!Bun.deepEquals(k.tableCalls, [])) unequal.tableCalls = { cap: k.tableCalls, want: [] };
  }
  const size = rsSizeVerdict(cell, k);
  if (size.status === "failed" || size.status === "malformed") unequal.sizeAssertion = { cap: size, want: size.want };
  const fields = Object.keys(unequal);
  if (fields.length)
    throw new Unequal(
      "cap",
      fields.join(", "),
      Object.fromEntries(fields.map(field => [field, unequal[field].cap])),
      Object.fromEntries(fields.map(field => [field, unequal[field].want])),
      label ? `twin (${label.ruling}: ${label.fields.join(", ")} left out)` : RS_CARRIER_CONTRACT,
    );
  if (pending)
    throw new Unequal("disposition", "oracle", pending.fields, pending.rule,
      "a guarded per-field contract; native hook-text is not a whole-record oracle");
}

const RS_SIZE_BATCHES = 20;
const RS_SIZE_FETCHES = 64;
const RS_SIZE_ALLOWANCE = 8;
type RsSizeRead = { inBatch: unknown; after: unknown };
type RsSize = {
  status: string;
  reason?: string;
  baseline?: unknown;
  reads?: RsSizeRead[];
  want?: string;
  wrong?: unknown[];
};
function rsSizeVerdict(cell: RsCell, cap: Record<string, unknown>): RsSize {
  if (rsConsumedLifecycle(cell) === "unreferenced") {
    const size = cap.sizeAssertion as RsSize | undefined;
    const want = "one pending claimed fetch registers before handle release, then the index returns to its pre-fetch baseline after GC";
    if (size?.status === "unavailable" && typeof size.reason === "string" && !("reads" in size) && !("baseline" in size))
      return { status: "unavailable", reason: size.reason, want: "not measured" };
    if (size?.status !== "measured" || typeof size.baseline !== "number" || !Number.isInteger(size.baseline) || size.baseline < 0 ||
        !Array.isArray(size.reads) || size.reads.length !== 1)
      return { status: "malformed", reason: "no single before/release/after measurement", want };
    const { inBatch, after } = size.reads[0];
    const wrong = typeof inBatch === "number" && Number.isInteger(inBatch) && inBatch > size.baseline &&
      typeof after === "number" && Number.isInteger(after) && after >= 0 && after <= size.baseline
      ? [] : [{ baseline: size.baseline, inBatch, after }];
    return { status: wrong.length ? "failed" : "passed", baseline: size.baseline, reads: size.reads, want, wrong };
  }
  if (cell.named !== "carrier/abandonment-without-take") return { status: "not part of this cell" };
  const size = cap.sizeAssertion as RsSize | undefined;
  const want = `${RS_SIZE_BATCHES} batches, each read in the batch at least ${RS_SIZE_FETCHES - RS_SIZE_ALLOWANCE} above the size before it, and each read after its collections at most ${RS_SIZE_ALLOWANCE} above the baseline`;
  if (size?.status === "unavailable" && typeof size.reason === "string" && !("reads" in size) && !("baseline" in size))
    return { status: "unavailable", reason: size.reason, want: "not measured" };
  if (size?.status !== "measured" || !Array.isArray(size.reads) || typeof size.baseline !== "number")
    return { status: "malformed", reason: "the cap recorded neither a measurement nor its absence", want };
  const baseline = size.baseline;
  const wrong: unknown[] = [];
  let before = baseline;
  size.reads.forEach(({ inBatch, after }, n) => {
    if (typeof inBatch !== "number" || inBatch - before < RS_SIZE_FETCHES - RS_SIZE_ALLOWANCE)
      wrong.push({ batch: n + 1, inBatch, before });
    if (typeof after !== "number" || after - baseline > RS_SIZE_ALLOWANCE)
      wrong.push({ batch: n + 1, after, baseline });
    if (typeof after === "number") before = after;
  });
  if (size.reads.length !== RS_SIZE_BATCHES) wrong.push({ batches: size.reads.length });
  return { status: wrong.length ? "failed" : "passed", baseline, reads: size.reads, want, wrong };
}

function matrixNeedsArchitect(family: string, id: string, runs: Record<string, ChildRun>) {
  const cell = family === "rs" ? rsCells.find(cell => cell.id === (rsReplayAliases[id] ?? id)) : undefined;
  const pending = cell && runs.cap?.record && runs.twin?.record
    ? rsOraclePending(cell, runs.cap.record as unknown as Record<string, unknown>, runs.twin.record as unknown as Record<string, unknown>)
    : undefined;
  return pending ? { oracle: pending } : undefined;
}
/** Rejudges saved runs without writing records or starting a child runtime. Unknown cells are rejected. */
export function replayMatrixCell(family: string, id: string, input: Record<string, unknown>, options: ComparisonOptions = {}) {
  const runs = Object.fromEntries(
    Object.entries(input)
      .filter(
        ([name]) =>
          [
            "twin",
            "cap",
            "twinAlone",
            "capAlone",
            "twin-uninstrumented",
            "cap-uninstrumented",
            "message-twin",
            "record-twin",
            "failure-twin",
            "file-twin",
            "physical-twin",
            "plain-twin",
            "names-twin",
            "importer-e1-twin",
            "importer-e2-twin",
          ].includes(name) || name.startsWith("observer."),
      )
      .map(([name, run]) => [name, structuredClone(run)]),
  ) as Record<string, ChildRun>;
  const stops = input.stops ? structuredClone(input.stops) as Runs["stops"] : undefined;
  for (const [step, pair] of Object.entries(stops ?? {})) {
    for (const role of ["twin", "cap"] as const) runs[`stop.${step}.${role}`] = pair[role];
    if (pair.recordTwin) runs[`stop.${step}.record-twin`] = pair.recordTwin;
  }
  let judgement: () => void;
  let selfCheck: () => void;
  if (family === "rs") {
    const cell = rsCells.find(cell => cell.id === (rsReplayAliases[id] ?? id));
    if (!cell) throw new Error(`Unknown rs cell: ${id}`);
    judgement = () => {
      if (cell.launch === "compiled-commonjs") return rsCleanRun(runs.cap);
      rsJudge(
        cell,
        resolveRsObservations("twin", runs.twin, runs),
        resolveRsObservations("cap", runs.cap, runs),
        runs["physical-twin"],
        runs["message-twin"],
        runs["plain-twin"] && resolveRsObservations("plain-twin", runs["plain-twin"], runs),
      );
      rsWorkerObservers(cell, runs);
    };
    selfCheck = () => {
      if (cell.launch === "compiled-commonjs") {
        rsCleanRun(runs.cap);
        return;
      }
      same("twin self-check", "exitCode", runs.twin.exitCode, 0);
      if (cell.named !== "metadata/body-paths" && cell.named !== RS_HOST_ENTRY)
        same("twin self-check", "tableCalls", runs.twin.record?.tableCalls, []);
    };
  } else if (family === "rf") {
    const cell = rfCells.find(cell => cell.id === id);
    if (!cell) throw new Error(`Unknown rf cell: ${id}`);
    judgement = () => rfJudge(cell, runs.twin, runs.cap, runs["names-twin"]);
    selfCheck = () => {
      same("twin self-check", "exitCode", runs.twin.exitCode, 0);
      same("twin self-check", "tableCalls", runs.twin.record?.tableCalls, []);
    };
  } else if (family === "rv11") {
    const cell = cells.find(cell => cell.id === id);
    if (!cell) throw new Error(`Unknown rv11 cell: ${id}`);
    const program = cell.slot.program(cell);
    judgement = () => judge(cell, program, { ...runs, ...(stops ? { stops } : {}) } as Runs);
    selfCheck = () => twinSelfChecks(cell, program, runs.twin);
  } else if (["meet", "own", "native"].includes(family)) {
    const cell = recordCells.find(cell => cell.id === `${family}/${id}` || (cell.id === id && cell.family === family));
    if (!cell) throw new Error(`Unknown ${family} cell: ${id}`);
    judgement = () => recordJudge(cell, runs.twin, runs.cap, runs["message-twin"], runs["failure-twin"]);
    selfCheck = () => same("twin self-check", "exitCode", runs.twin.exitCode, 0);
  } else if (family === "re-entry") {
    const cell = reentryCells.find(cell => cell.id === id);
    if (!cell) throw new Error(`Unknown re-entry cell: ${id}`);
    judgement = () => reentryJudge(cell, runs.twin, runs.cap, runs["message-twin"]);
    selfCheck = () => same("twin self-check", "exitCode", runs.twin.exitCode, 0);
  } else if (family === "window") {
    if (!(id in WINDOW_FILES)) throw new Error(`Unknown window cell: ${id}`);
    judgement = () => windowJudge(id, runs.twin, runs.cap);
    selfCheck = () => same("twin self-check", "exitCode", runs.twin.exitCode, 0);
  } else if (family === "provenance") {
    const cell = provenanceCells.find(cell => cell.id === id);
    if (!cell) throw new Error(`Unknown provenance cell: ${id}`);
    judgement = () => provenanceJudge(cell, runs.twin, runs.cap);
    selfCheck = () => same("twin self-check", "exitCode", runs.twin.exitCode, 0);
  } else if (family === "stale-data") {
    if (!(id in STALE_DATA)) throw new Error(`Unknown stale-data cell: ${id}`);
    judgement = () => staleDataJudge(id, runs.twin, runs.cap);
    selfCheck = () => same("twin self-check", "exitCode", runs.twin.exitCode, 0);
  } else if (family === "supersede") {
    const [scenario, suffix] = id.split("/");
    if (!(scenario in SUPERSEDE_EDGES)) throw new Error(`Unknown supersede cell: ${id}`);
    const control = suffix ? supersedeControls.find(control => control.scenario === scenario && suffix === `control-${control.extra}`) : undefined;
    if (suffix && !control) throw new Error(`Unknown supersede control: ${id}`);
    judgement = () => {
      if (!control) return supersedeJudge(scenario as keyof typeof SUPERSEDE_EDGES, runs.twin, runs.cap);
      let refused: unknown;
      try {
        supersedeJudge(scenario as keyof typeof SUPERSEDE_EDGES, runs.twin, runs.cap);
      } catch (error) {
        refused = error;
      }
      same("cap", "rejected field", refused instanceof Unequal ? refused.field : null, "tableCalls", "the planted table call");
      same("cap", "refused tableCalls", refused instanceof Unequal ? refused.got : null, control.tableCalls, "the precise extra call");
    };
    selfCheck = () => same("twin self-check", "exitCode", runs.twin.exitCode, 0);
  } else if (family === "overlap") {
    const control = overlapLabelControls.find(([cell]) => cell.id === id);
    const cell = overlapCells.find(cell => cell.id === id) ?? control?.[0];
    if (!cell) throw new Error(`Unknown overlap cell: ${id}`);
    judgement = () => {
      if (!control) return overlapJudge(cell, runs.twin, runs.twinAlone, runs.cap, runs.capAlone);
      let outcome: unknown = null;
      try {
        overlapJudge(cell, runs.twin, runs.twinAlone, runs.cap, runs.capAlone);
      } catch (error) {
        outcome = error;
      }
      judgeOverlapLabelControl(cell, control[1], outcome);
    };
    selfCheck = () => {
      same("twin self-check", "exitCode", runs.twin.exitCode, 0);
      same("twin self-check", "alone exitCode", runs.twinAlone.exitCode, 0);
    };
  } else if (family === "missing-file") {
    const cell = mfCells.find(cell => cell.id === id);
    if (!cell) throw new Error(`Unknown missing-file cell: ${id}`);
    judgement = () => mfJudge(cell, runs.twin, runs.cap, [runs["importer-e1-twin"], runs["importer-e2-twin"]]);
    selfCheck = () => {
      same("twin self-check", "exitCode", runs.twin.exitCode, cell.exit ?? 0);
      const record = runs.twin.record as unknown as MfRecord;
      cell.twinCheck?.(record);
      same("twin self-check", "requests present", record.requests.length > 0, true);
    };
  } else if (family === "observer" && id === "K13-wrong-code") {
    delete runs.cap;
    judgement = selfCheck = () => {
      same("twin self-check", "exitCode", runs.twin.exitCode, 0);
      const record = runs.twin.record as unknown as { request: { error: ErrorRec } };
      same("twin self-check", "request.error.code", record.request.error.code, "ERR_MODULE_NOT_FOUND");
      const wrong = structuredClone(record);
      wrong.request.error.code = "MODULE_NOT_FOUND";
      same("cap", "unequal fields", differences(wrong, record), ["request.error.code"]);
    };
  } else if (family === "observer" && OBSERVER_QUERY_IDS.includes(id)) {
    judgement = selfCheck = () => queryCorruptionControl(id);
  } else throw new Error(`Unknown matrix family/cell: ${family}/${id}`);
  const { failure } = recordedFailure(runs, judgement, selfCheck, {
    exactStack: exactStackCell(family, id),
    debug: options.debug,
    releaseDiagnosticsPassed: options.releaseDiagnosticsPassed ?? releaseDiagnosticsPassedFor(family, id),
  });
  const needsArchitect = matrixNeedsArchitect(family, id, runs);
  return { ...verdictOf(id, failure), ...(needsArchitect ? { needsArchitect } : {}) };
}
async function runRsCell(cell: RsCell) {
  if (cell.launch === "compiled-commonjs") {
    const cap = await runChild(harness().bunExe(), rsFiles(cell, true), "cap", false, [], cell.launch);
    await judgeRecorded("rs", cell.id, { cap }, () => rsCleanRun(cap), () => rsCleanRun(cap));
    return;
  }
  const twinExe = await officialTwinExe();
  const [twin, cap] = await Promise.all([
    runChild(twinExe, rsFiles(cell, false), "twin", false, [], cell.launch),
    runChild(harness().bunExe(), rsFiles(cell, true), "cap", false, [], cell.launch),
  ]);
  const physicalTwin = cell.named === "metadata/body-paths"
    ? await runChild(twinExe, rsFiles(cell, false, true), "twin", false) : undefined;
  const messageTwin = rsPendingLaterMessage(twin.record)
    ? await runChild(twinExe, rsPendingMessageRecipe(cell.id), "twin", false) : undefined;
  const plainTwin =
    rsPublishTwinKeyed(cell) || cell.named === RS_HOST_ENTRY
      ? await runChild(twinExe, rsFiles(cell, false, false, true), "twin", false, [], cell.launch)
      : undefined;
  const runs: Record<string, ChildRun> = {
    twin,
    cap,
    ...(physicalTwin ? { "physical-twin": physicalTwin } : {}),
    ...(messageTwin ? { "message-twin": messageTwin } : {}),
    ...(plainTwin ? { "plain-twin": plainTwin } : {}),
  };
  const pool = childPool(RS_CELL_CHILDREN);
  await Promise.all(
    ["twin", "cap", ...(plainTwin ? ["plain-twin"] : [])].map(role =>
      runRsObservers(
        runs,
        role,
        role === "cap" ? harness().bunExe() : twinExe,
        rsFiles(cell, role === "cap", false, role === "plain-twin"),
        pool,
        cell.launch,
      ),
    ),
  );
  if (cap.record && (cell.named === "carrier/abandonment-without-take" || rsConsumedLifecycle(cell) === "unreferenced"))
    writeCellRecords("rs", cell.id, {
      sizeAssertion: { id: cell.id, ...rsSizeVerdict(cell, cap.record as unknown as Record<string, unknown>) },
    });
  await judgeRecorded("rs", cell.id, runs,
    () => {
      const resolvedTwin = resolveRsObservations("twin", twin, runs);
      const resolvedCap = resolveRsObservations("cap", cap, runs);
      writeCellRecords("rs", cell.id, {
        "observer-status": {
          twin: resolvedTwin.rsObservationStatus,
          cap: resolvedCap.rsObservationStatus,
        },
      });
      rsJudge(
        cell,
        resolvedTwin,
        resolvedCap,
        physicalTwin,
        messageTwin,
        plainTwin && resolveRsObservations("plain-twin", plainTwin, runs),
      );
      rsWorkerObservers(cell, runs);
    }, () => {
      same("twin self-check", "exitCode", twin.exitCode, 0);
      if (cell.named !== "metadata/body-paths" && cell.named !== RS_HOST_ENTRY)
        same("twin self-check", "tableCalls", twin.record?.tableCalls, []);
    });
}

const RS_CATALOG_NEW: Record<string, true> = {
  "carrier/entry-captured-before-removal": true, "carrier/take-inside-table-load": true,
  "carrier/take-inside-answer-validation-getter": true, "carrier/take-inside-table-load/no-take": true,
  "carrier/pending-take-cache-absent-at-settle": true, "carrier/pending-take-cache-absent-at-settle/no-take": true,
  "carrier/sync-no-hook-read-for-itself": true, "carrier/reentry-record-first": true,
};
const RS_CATALOG_CHANGED: Record<string, true> = {
  "carrier/abandoned-removed": true, "carrier/late-fulfill-after-replacement": true,
  "carrier/late-reject-after-replacement": true,
  "carrier/replaced-by-module-from-setup": true, "carrier/replaced-by-module-through-kept-build": true,
  "carrier/reentry-while-new": true,
  "carrier/take-in-keyOf": true,
};
const RS_CATALOG_NATIVE_FIELDS = ["request", "inner", "nested", "cache", "later", "importedAgain",
  "cacheAtEnd", "modules", "identity", "evaluations", "hookCalls", "extra"];
function rsCatalogSet(record: Record<string, unknown>, path: string, value: unknown) {
  const parts = path.match(/[^.[\]]+/g)!;
  let at = record as Record<string, unknown>;
  for (const [n, part] of parts.slice(0, -1).entries())
    at = (at[part] ??= /^\d+$/.test(parts[n + 1]) ? [] : {}) as Record<string, unknown>;
  at[parts.at(-1)!] = value;
}
export function oracleCatalog() {
  const contractReason = RS_CARRIER_CONTRACT;
  const rsCatalog = rsCells.map(cell => {
    const name = cell.named ?? "";
    if (name === "metadata/body-paths")
      return {
        id: cell.id, class: "native-twin", newFixture: true,
        provenance: "Spec v71 line 46: __filename/__dirname are physical; 8a8b5308: at a key that a load made module.filename is physical too; line 62: module.id retains K.",
        expectedRecord: null,
        fieldRules: [
          { field: "request.value.__filename", mode: "physical-twin", reason: "Only this field uses native require(P), spec v71 line 46." },
          { field: "request.value.__dirname", mode: "physical-twin", reason: "Only this field uses native require(P), spec v71 line 46." },
          { field: "request.value.moduleId", mode: "native-twin", reason: "Native require(K), spec v71 line 62." },
          {
            field: "request.value.moduleFilename",
            mode: "physical-twin",
            reason: "Native require(P): the plain path at a key that a load made (8a8b5308).",
          },
          {
            field: "cache.filename",
            mode: "physical-twin",
            reason: "Native require(P): the plain path at a key that a load made (8a8b5308).",
          },
          {
            field: "cache",
            mode: "native-twin",
            reason: "Native require(K), with strict exports identity; its filename as above.",
          },
          { field: "idioms", mode: "native-twin", reason: "Native require(K): module.id stays the key, the cache's own name for the module." },
          { field: "exitCode", mode: "native-twin", reason: "Both native observations and cap must exit cleanly." },
          { field: "signalCode", mode: "native-twin", reason: "Compared with the K twin." },
          { field: "stderr", mode: "native-twin", reason: "Compared with the K twin." },
        ],
        retainedAssertions: [
          "complete keyed record except the physical body paths, module.filename and cache filename",
          "exitCode",
          "signalCode",
          "stderr",
        ],
        unmatchedStageExclusions: [],
        changedObservation: {
          reason: "Independent body-path fixture records native K and plain P separately without changing existing RS fixtures.",
          newObservationRequirements: ["cap, twin (K), physical-twin (P), including both body paths, module.id/module.filename and cache identity."],
        },
      };
    if (name === RS_HOST_ENTRY) {
      const r1Reason =
        "R1 (spec v71 line 40), be723987: the host's own record of P stays apart from every load, so the failed import of K leaves it and the host's body runs once; official 1.4.5 removes it and keeps K, and a P twin has one entry for both.";
      return {
        id: cell.id,
        class: "contract-literal",
        newFixture: true,
        provenance:
          "be723987 (fd6daf6f item 1): the host requires P, then the publish cells' placement at K and the failed import of K.",
        expectedRecord: RS_HOST_ENTRY_R1,
        fieldRules: [
          { field: "import", mode: "native-twin", reason: "Official Bun's import of K; the K run gives names." },
          { field: "keyEntry", mode: "plain-twin", reason: "fd6daf6f item 1: the P run of the same operation." },
          ...Object.entries(RS_HOST_ENTRY_R1).map(([field, expected]) => ({
            field,
            mode: "contract-literal",
            expected,
            reason: r1Reason,
          })),
          { field: "exitCode", mode: "native-twin", reason: "Compared with the K twin." },
          { field: "signalCode", mode: "native-twin", reason: "Compared with the K twin." },
          { field: "stderr", mode: "native-twin", reason: "Compared with the K twin." },
        ],
        retainedAssertions: ["the K twin keeps K and removes the host's P", "exitCode", "signalCode", "stderr"],
        unmatchedStageExclusions: [],
        changedObservation: {
          reason: "New fixture/control: no retained observation exists.",
          newObservationRequirements: [
            "cap, twin (K) and plain-twin (P): the import's outcome, the entries at the key and at P after it, the host's next require of P and the body count.",
          ],
        },
      };
    }
    if (cell.launch === "compiled-commonjs")
      return {
        id: cell.id, class: "clean-run-only", newFixture: true, provenance: RS_COMPILED_BUILTIN_LIMIT,
        expectedRecord: null,
        fieldRules: [
          { field: "exitCode", mode: "contract-literal", expected: 0, reason: "The cell runs to its end (2dd97805)." },
          { field: "stderr", mode: "contract-literal", expected: "", reason: "No crash diagnostic (2dd97805)." },
          { field: "signalCode", mode: "contract-literal", expected: null, reason: "Observed absence of a signal; not-recorded is never assumed absent." },
        ],
        retainedAssertions: ["the cap prints its record", "exitCode", "stderr", "signalCode"],
        unmatchedStageExclusions: [{ field: "record.*", reason: RS_COMPILED_BUILTIN_LIMIT }],
        changedObservation: {
          reason: "Test limit (2dd97805): no twin runs and no record field is compared; the retained records with literal hook counts and the disk-subject twin no longer qualify.",
          newObservationRequirements: ["The cap's compiled run: record printed, exit code, stderr and signal, with launch.argv/stdout and the compiled build's argv/stdout/stderr/exit/signal retained."],
        },
      };
    const lifecycle = rsConsumedLifecycle(cell);
    const registeredProvider = name === "carrier/consumed/provider/keyof-claimed";
    const unclaimedProvider = name === "carrier/consumed/provider/keyof-not-claimed";
    const ownedProvider = name === "carrier/consumed/provider/owned-excluded";
    const nativeProvider = registeredProvider || unclaimedProvider || ownedProvider;
    const nativeReason = lifecycle
      ? "carrier-v8 sections 3,4,6: the same consumedRequire post-provide removal/A-restoration recipe reaches a new pending hook on both sides. rsConsumedLifecycleGuard checks serialized refusal/cache stages before Worker termination or release of every test-owned handle; no private claimed bit is asserted. Each refusal prefix's whole stack comes from that same prefix in rsPlain(native), with only exact twin.mjs-to-cap.mjs frame-location roles mapped. Position and sourceURL remain contract literals."
      : name === "carrier/entry-removed-before-binder-selection" && !cell.nullLoad
        ? RS_REMOVED_BINDER_NATIVE
      : name === "carrier/reentry-while-new"
        ? RS_REENTRY_NATIVE
      : name === "carrier/reentry-record-first"
        ? RS_RECORD_FIRST_NATIVE
      : registeredProvider
        ? "2d1e0cff; official Bun 1.4.5+a7733435c parent-virtual-provider-keyed-native/provider-keyed-native.json: complete same-K provider request/cache/later/import/identity/body/hooks/stages record, including both cache filenames. Spec v71 line 62 maps only live hookCalls[0].path from e2 K to P. Native has no table, so keyOf and derived callback expectations are separately stated protocol test limits."
      : unclaimedProvider || ownedProvider
        ? RS_CROSS_STAGE[name]
      : name.startsWith("carrier/consumed/")
      ? `consumedRequire/${name.slice("carrier/consumed/".length)}: the same named user hook acquisition and loader state on N, established by rsConsumedPremise; W JSModuleLoader.cpp:400-425 separates Pending refetch from settled reuse; carrier-v8 sections 1-4 retain this native operation and CommonJS.ts:132-176 completes require. Table-owned and provider stages use their separate field rules.`
      : name.startsWith("carrier/replaced-by-module-") || name.startsWith("carrier/persistent-provider-")
        ? `${name}: the require-stage hook removes the captured entry, then its already-acquired text is served once without a table re-acquisition (carrier-v8 section 1 deliverRequireDecision). Native provideFetch and the same synchronous source drain return the replacement entry namespace; CommonJS.ts:132-176 binds that namespace to A. E1's later continuation and provider reach are separate stages.`
        : cell.nullLoad
          ? `${name}/load-null: RS_CHILD's same hook-only lifecycle, table load always null; compare native hook order, request/cache/loaded/children/identity/body and later reaches without a CommonJS-answer substitution.`
          : rsHookEsTwin(cell)
          ? `RS_CHILD ${cell.id}: 131f155b: the same user onLoad hook on N, which answers with ES module text and places B (loaded=${cell.loaded}); the cap's table forwards the hook's answer, as Oh My Pi's loadForLoad does. Official Bun 1.4.5 (import-after-require-probe-md@v1, part 1): one hook call, the later require gets B, and the import after the require gets the first require's answer.`
          : `RS_CHILD ${cell.id}: the matching native require/body/handler operation of route=${cell.route}, placer=${cell.placer}, moment=${cell.moment}, kind=${cell.kind}, loaded=${cell.loaded}; rsPlain maps only permitted key diagnostics and explicit module filenames. Table-owned stages have separate contract rules.`;
    const pending = !!rsOraclePending(cell, {}, {});
    const carrier = !cell.nullLoad && !!rsCarrierWant(cell);
    const takes = !cell.nullLoad && !!rsTakeOverrides(cell);
    const heldR1 = !cell.nullLoad && !!rsHeldImportR1(cell);
    const worker = name === "carrier/worker-terminated-mid-import" || name === "carrier/never-settles-realm-teardown" ||
      lifecycle === "worker";
    const newFixture = !!RS_CATALOG_NEW[name] || name.startsWith("carrier/persistent-provider-") ||
      name.startsWith("carrier/consumed/");
    const u3PreTable = rsPreTable(cell);
    const u3KeyedCache = rsPublishTwinKeyed(cell);
    const u3ChangedTwin =
      (cell.placer === "publish" && cell.moment === "before-load") || name === "moved/published-then-load-puts-B";
    const requirePublishTwin =
      !u3ChangedTwin &&
      cell.route === "require" &&
      cell.placer === "publish" &&
      (cell.loaded === false || (cell.moment === "during-load" && cell.kind === "placed"));
    const u4DuringLoad = cell.id === "import/publish/during-load/placed/not-loaded";
    const removedBinder = name === "carrier/entry-removed-before-binder-selection" && !cell.nullLoad;
    const nestedBeforeBodyTwin = cell.route === "import" && cell.placer === "require" && cell.moment === "nested";
    const changed =
      !!RS_CATALOG_CHANGED[name] ||
      newFixture ||
      worker ||
      u3ChangedTwin ||
      requirePublishTwin ||
      removedBinder ||
      rsHookEsTwin(cell) ||
      nestedBeforeBodyTwin;
    const expectedRecord: Record<string, unknown> = {};
    const fieldRules: Record<string, unknown>[] = [];
    const exclusions: { field: string; reason: string }[] = [];
    const rule = (field: string, mode: string, reason: string, expected?: unknown) => {
      fieldRules.push({ field, mode, reason, provenance: mode === "native-twin" ? nativeReason : reason,
        ...(mode === "contract-literal" ? { expected } : {}) });
      if (mode === "excluded-unmatched-stage") exclusions.push({ field, reason });
    };
    if (carrier) {
      const expected = rsCarrierWant(cell)!;
      const sourceReason = RS_CROSS_STAGE[name] ?? contractReason;
      const append = (value: unknown, field: string) => {
        if (rsUnresolved(rsOraclePending(cell, {}, {}), field) || rsObservedMetadata(cell, field)) return;
        if (value === undefined) {
          rule(field, "native-twin", name === "carrier/consumed/fetching-pending/lazy-cjs-throw" && field === "inner.error.stack"
            ? GRAPH_FRAME_RULING : nativeReason);
          return;
        }
        if (value !== null && typeof value === "object" && Object.keys(value).length) {
          for (const [key, child] of Object.entries(value))
            append(child, Array.isArray(value) ? `${field}[${key}]` : field ? `${field}.${key}` : key);
          return;
        }
        const protocol = nativeProvider && (field === "extra.keyOfPaths" || field === "extra.keyOfAsked");
        rule(
          field,
          nativeProvider && !protocol ? "native-twin" : "contract-literal",
          protocol
            ? registeredProvider
              ? "2d1e0cff table-protocol test limit: a name registered at answer time serves its provider without a later keyOf claim. Native has no table or keyOf callback; no cap or saved-branch value supplies this expectation."
              : "887d6352 and 5c2c9318 table-protocol test limit: Bun asks no keyOf for a registered build.module() name. Native has no table or keyOf callback."
            : sourceReason,
          value,
        );
        rsCatalogSet(expectedRecord, field, value);
      };
      for (const [field, value] of Object.entries(expected))
        if (field !== "tableCalls" && field !== "hookCalls") append(value, field);
      const hooks = expected.hookCalls as Record<string, unknown>[];
      if (hooks.length) {
        rule("hookCalls", "excluded-unmatched-stage",
          "Observed-only raw ord metadata; rsJudge compares every other recorded hook property and exact callback count/order.");
        for (const [n, call] of hooks.entries())
          for (const [field, value] of Object.entries(call))
            rule(`hookCalls[${n}].${field}`, nativeProvider ? "native-twin" : "contract-literal", sourceReason, value);
      } else rule("hookCalls", "contract-literal", sourceReason, []);
      expectedRecord.hookCalls = hooks;
      const byKey = rsCallsByKey(rsCarrierExpectedCalls(cell)!);
      rule("tableCalls", "excluded-unmatched-stage",
        "Raw ord is observed-only metadata, not a numeric contract. Every other raw property is compared in derived.tableCallsByKey, preserving same-key order; cross-key order has no oracle.");
      rule(
        "derived.tableCallsByKey",
        "contract-literal",
        `${sourceReason} RS_CHILD registerLoad records fn/key/path/text/user, and compiled's by and loader; callback phase/step are not recorded by this fixture. rsCarrierCalls drops only ord and compares each same-key callback sequence.`,
        byKey,
      );
      rsCatalogSet(expectedRecord, "derived.tableCallsByKey", byKey);
      const order = rsCarrierOrder(cell);
      if (order) {
        rule("derived.carrierCallbackOrder", "contract-literal",
          `${sourceReason} Only the fixture's synchronous acquisition and later awaited stages impose this order. Raw ord values are retained but only their relative order is used.`, order);
        rsCatalogSet(expectedRecord, "derived.carrierCallbackOrder", order);
      }
      rule("sizeAssertion", "excluded-unmatched-stage", "Cap-only keyedFetchIndexSize; no native count or cleanup claim.");
      for (const field of rsOraclePending(cell, {}, {})?.fields ?? [])
        rule(field, "excluded-unmatched-stage", RS_CROSS_STAGE[name]);
      if (name === "carrier/consumed/claimed-pending/worker-terminated" ||
          name === "carrier/consumed/claimed-pending/unreferenced-continuation") {
        const prefix = name.endsWith("/worker-terminated") ? "extra.realm.messages[0].lifecycle" : "extra.lifecycle.pending";
        for (const array of ["hookCalls", "tableCalls"])
          rule(`${prefix}.${array}`, "excluded-unmatched-stage",
            "Only raw ord is observed-only metadata; the more specific literal rules compare every recorded callback field.");
        if (name.endsWith("/worker-terminated")) {
          rule("extra.realm.closeCode", "native-twin", RS_WORKER_CLOSE_RULE);
          rule(
            "extra.realm.terminated.value.json.code",
            "excluded-unmatched-stage",
            "The close event's own code, which rsConsumedLifecycleGuard requires to equal extra.realm.closeCode.",
          );
          rule("observer.{twin,cap}.identity.read.*.extra.realm.events", "native-twin", RS_WORKER_CLOSE_RULE);
          rule(
            "observer.{twin,cap}.identity.read.*.extra.realm.closeCode",
            "excluded-unmatched-stage",
            RS_WORKER_CLOSE_RULE,
          );
          rule(
            "observer.{twin,cap}.stop.*.prefix.extra.realm.closeCode",
            "excluded-unmatched-stage",
            RS_WORKER_CLOSE_RULE,
          );
        }
      }
    } else if (takes || heldR1) {
      const overrides = (rsTakeOverrides(cell) ?? rsHeldImportR1(cell))!;
      const reason = takes
        ? "Nonqualifying take: outer answer stays outside cached A; require-side A remains."
        : RS_HELD_IMPORT_R1_RULE;
      for (const field of RS_CATALOG_NATIVE_FIELDS) {
        if (field === "identity") {
          for (const [pair, value] of Object.entries(overrides.identity as Record<string, unknown>)) {
            rule(`identity.${pair}`, "contract-literal", reason, value);
            rsCatalogSet(expectedRecord, `identity.${pair}`, value);
          }
          rule("identity", "native-twin", nativeReason);
        } else if (field in overrides) {
          rule(field, "contract-literal", reason, overrides[field]);
          expectedRecord[field] = overrides[field];
        } else rule(field, "native-twin", nativeReason);
      }
      rule("tableCalls", "excluded-unmatched-stage", "rsTableContract: per-key consecutive load text numbers; no native table.");
      if (takes) {
        const loads = [1, 2].map(text => ({ key: `<dir>/r.js?${Q}`, text, user: null }));
        rule(
          "derived.rLoads",
          "contract-literal",
          "Derived view: raw tableCalls with fn=load and key r.js, keeping key/text/user; both nonqualifying take loads, not a carrier mark.",
          loads,
        );
        rsCatalogSet(expectedRecord, "derived.rLoads", loads);
      }
    } else {
      for (const field of RS_CATALOG_NATIVE_FIELDS) rule(field, "native-twin", nativeReason);
      rule("tableCalls", "excluded-unmatched-stage", "rsTableContract: per-key consecutive load text numbers; no native table.");
    }
    if (name.startsWith("carrier/persistent-provider-")) {
      const reason =
        "6a43051f section 4 B4 and d5180fab Group 2: native governs, so every field is the twin's. The table protocol alone is a test limit: the two entry modules load and compile once, and the registered provider serves r.js at the final reach and the later require without keyOf, load or compiled.";
      const byKey = rsCallsByKey(rsCarrierExpectedCalls(cell)!);
      rule("derived.tableCallsByKey", "contract-literal", reason, byKey);
      rsCatalogSet(expectedRecord, "derived.tableCallsByKey", byKey);
      rule("derived.carrierCallbackOrder", "contract-literal", reason, rsCarrierOrder(cell));
      rsCatalogSet(expectedRecord, "derived.carrierCallbackOrder", rsCarrierOrder(cell));
    }
    if (removedBinder) {
      const byKey = rsCallsByKey(rsCarrierExpectedCalls(cell)!);
      rule("derived.tableCallsByKey", "contract-literal", RS_REMOVED_BINDER_LIMIT, byKey);
      rsCatalogSet(expectedRecord, "derived.tableCallsByKey", byKey);
      rule("hookCalls[*].ord", "excluded-unmatched-stage", RS_REMOVED_BINDER_LIMIT);
    }
    if (u3KeyedCache) {
      const kReason =
        "fd6daf6f item 1 (f97092c8): the P run of the cap's own placement, P placed under P with filename P, gives cache, cacheAtEnd, later and the identities, since native's failed import removes a module by its own filename (N-JSCommonJSModule.cpp:1692) and the loader's placement stands for the plain path; the K run gives the names only.";
      for (const field of RS_PLAIN_TWIN_FIELDS) {
        const prior = fieldRules.findIndex(entry => entry.field === field);
        if (prior >= 0) fieldRules.splice(prior, 1);
        rule(field, "plain-twin", kReason);
      }
    }
    if (u3PreTable) {
      const prior = fieldRules.findIndex(entry => entry.field === "tableCalls");
      if (prior >= 0) fieldRules.splice(prior, 1);
      const priorExclusion = exclusions.findIndex(entry => entry.field === "tableCalls");
      if (priorExclusion >= 0) exclusions.splice(priorExclusion, 1);
      rule("tableCalls", "contract-literal",
        "e874dd1a (spec line 62): pre-table reuse or failure on an unmade key asks no table; native has no table.", []);
      rsCatalogSet(expectedRecord, "tableCalls", []);
    }
    if (name === "binder/deleted-entry-keeps-handed-names") {
      const prior = fieldRules.findIndex(entry => entry.field === "tableCalls");
      if (prior >= 0) fieldRules.splice(prior, 1);
      const priorExclusion = exclusions.findIndex(entry => entry.field === "tableCalls");
      if (priorExclusion >= 0) exclusions.splice(priorExclusion, 1);
      const wantCalls = RS_DELETED_ENTRY_CALLS;
      rule("tableCalls", "contract-literal",
        "Own keyed file read after a qualifying take empties require.cache reports compiled under load's text number without asking load again.",
        wantCalls);
      rsCatalogSet(expectedRecord, "tableCalls", wantCalls);
    }
    if (u4DuringLoad) {
      const u4Reason = "e874dd1a U4 contract (native-probe.txt hook.cjs; N-JSCommonJSModule.cpp:218,:732,:801; JSCommonJSModule.cpp:1508,:1755-1804): adoption marks a require-placed or source-holding record loaded and preserves loaded on any other record, including user-placed and makeModuleRecord records.";
      for (const field of ["cache.loaded", "cacheAtEnd.loaded", "modules.B.loaded"]) {
        rule(field, "contract-literal", u4Reason, false);
        rsCatalogSet(expectedRecord, field, false);
      }
    }
    if (!pending && !carrier) {
      rule("sizeAssertion", "excluded-unmatched-stage", "Cap-only keyedFetchIndexSize; unavailable carries no count and proves no cleanup.");
    }
    if (worker && lifecycle !== "worker")
      rule("extra.realm.terminated.value.json.code", "native-twin", RS_WORKER_CLOSE_RULE);
    if (worker)
      rule(
        "observer.{twin,cap}.stop.*.prefix.extra.realm.terminated.value.json.code",
        "excluded-unmatched-stage",
        RS_WORKER_CLOSE_RULE,
      );
    if (worker && lifecycle !== "worker") {
      if (!cell.nullLoad && name === "carrier/never-settles-realm-teardown") {
        rule("extra.realm.messages[1].required.value", "contract-literal",
          "Fork CommonJS exports serialize as {\"answer\":true}.", '{"answer":true}');
        rsCatalogSet(expectedRecord, "extra.realm.messages[1].required.value", '{"answer":true}');
      }
    }
    const label = rsLabelOf(cell);
    for (const field of label?.fields ?? []) {
      const prior = fieldRules.findIndex(rule => rule.field === field);
      if (prior >= 0) fieldRules.splice(prior, 1);
      rule(field, "excluded-unmatched-stage", label!.ruling);
    }
    if (RS_REFETCH_NO_MATCH.some(mode => name === `carrier/consumed/${mode}`) ||
        name === "carrier/consumed/fetching-pending/file-read") {
      const integrity = "rsFileReadControl treats cap probe integrity as setup and twin integrity as a native self-check. Actual numbered hook stages before the unique return stage determine whether a callback assigned hookCall/hookOrd: requiring calls after 2, or call 2 for both roles of file-read and the no-match controls. Both reference fields must be present exactly when such a callback ran and identify its last event. Table events must be load/compiled with a string key or keyOf with a string path. Hooks and table events have safe positive ordered ordinals whose merged sequence is the observer's complete shared counter; arbitrary interleaving is allowed. Event shapes and identities are validated before window filtering. The return boundary, hook count and cache/evaluation snapshot must agree with that trace.";
      rule("refetchProbe", "excluded-unmatched-stage", `Raw probe and hook/table ordinals are retained and judged by the leaf rules and relational guard, not whole-native ordinal equality. ${integrity}`);
      rule("refetchProbe.hookCall", "native-twin", `${nativeReason} ${integrity}`);
      rule("refetchProbe.hooksAtReturn", "native-twin", `${nativeReason} ${integrity}`);
      rule("refetchProbe.hookOrd", "excluded-unmatched-stage", integrity);
      rule("refetchProbe.returnedOrd", "excluded-unmatched-stage", integrity);
      rule("refetchProbe.evaluations", "native-twin", `${nativeReason} ${integrity}`);
      rule("refetchProbe.cacheAbsent", "native-twin", `${nativeReason} ${integrity}`);
      if (name.endsWith("/file-read")) {
        rule("tableCalls.refetch.load", "contract-literal",
          "Derived view: load keys with hookOrd < ord <= returnedOrd after validating all table ordinals against the shared hook/table counter. An absent fallback has no hook ordinal and an empty derived window. The required keyed null-table load remains cap behavior; absence is collected as a cap failure.",
          [`<dir>/r.js?${Q}`]);
        rsCatalogSet(expectedRecord, "tableCalls.refetch.load", [`<dir>/r.js?${Q}`]);
      }
      rule("tableCalls.refetch.compiled", "contract-literal",
        "Derived view: compiled callbacks with hookOrd < ord <= returnedOrd after shared-counter validation; an absent fallback has an empty derived window, not an invented ordinal. Carrier-v8 section 2.2 requires no notification for the import-style read of existing A; a mismatch is collected as a cap failure.", []);
      rsCatalogSet(expectedRecord, "tableCalls.refetch.compiled", []);
    }
    rule("exitCode", "native-twin", nativeReason);
    rule("stderr", "native-twin", cell.launch === "test-isolate"
      ? "Raw stderr retained; comparison removes test-run version and duration brackets only." : nativeReason);
    rule("signalCode", "contract-literal", "Observed absence of a signal; not-recorded is never assumed absent.", null);
    const provenance = RS_CROSS_STAGE[name] && (carrier || pending) ? RS_CROSS_STAGE[name] :
      carrier ? contractReason : takes ? "Nonqualifying take: no CommonJS-answer notification; outer answer distinct from cached A." :
      worker ? RS_WORKER_CLOSE_RULE : nativeReason;
    const changedObservation = changed ? {
      reason: registeredProvider
        ? "2d1e0cff corrects provider suppression from complete official P and same-K records; both cache filenames come from the same-K observation. Historical suppressed-provider records remain unchanged and must fail the corrected fields."
        : ownedProvider
        ? "6a43051f B3: the K twin supplies every field, as official Bun given K asks the provider as given P. A record of a build that never asked the provider for a key the load made must fail."
        : unclaimedProvider
        ? "3258ea71 (887d6352, 5c2c9318): every field comes from the official plain-path twin, keyOfAsked false; a record of a build before 159718ba, which asked keyOf once for <dir>/r.js, must fail."
        : name === "carrier/consumed/fetching-settled"
        ? "Changed fixture: one trigger microtask separates fulfilled Fetching from its queued record-making reaction; old synchronous-trigger records do not establish this premise."
        : name.startsWith("carrier/consumed/fetching-pending/") && RS_CROSS_STAGE[name]
          ? "Changed fixture in both roles: the cap's synchronous require meets no user hook, so its table answers undecided, and the table answers null where the hook decided; the twin's require of lazy-cjs-text and lazy-cjs-throw follows the same Bun.plugin.clearAll() and reads the table's text, which names A first, from r.js. Retained records measure a twin whose hook answered the require and an import that the require completed before originalRelease."
        : name === "carrier/consumed/fetching-pending/file-read"
          ? "Changed fixture in both roles: clear hooks inside decided call 2 and reinstall after require; rsPlain drops no native hook call and refetchProbe native fields compare with the twin."
        : removedBinder
          ? "Oracle change (22d329db): the expectation is the native P twin; the retained commit10 cap record predates keepsOwnDecision and carries the table CommonJS answer's values, so only a run of a build with keepsOwnDecision qualifies."
        : name === "carrier/reentry-while-new" || name === "carrier/reentry-record-first"
          ? "Changed twin (9838d6bf, f7a47b40): the onLoad-hook twin's values go; Bun's own read of the CommonJS file supplies every compared field."
        : name === "carrier/take-in-keyOf"
          ? "Changed fixture in both roles (a8d050ed item 1): pending-hook-commonjs's operation, whose take is made inside table.keyOf of an owned require whose options.paths resolve r.js, and which gets the require's record; the twin takes at the same moment and requires the key. Retained records measure a registered build.module() name, which Bun never offers to keyOf."
        : RS_REFETCH_NO_MATCH.some(mode => name === `carrier/consumed/${mode}`)
          ? "Changed fixture in both roles: clear hooks inside decided call 2 and reinstall after require; the refetch meets no callback. Historical refused-answer records do not establish either corrected post-ask route. Only hook-dependent fields change; every non-hook native comparison remains."
        : rsHookEsTwin(cell)
          ? "Changed fixture in both roles (131f155b): the hook answers with ES module text and places B, the table forwards the hook's answer, and the twin runs the same hook; retained records measure a table answer over a hook's text and a body twin, with hookCalls left out."
        : u3ChangedTwin
          ? "e874dd1a U3: twin runs the same pre-request placement as cap, under K for the names when unloaded with plain-path filename (Rule 3) and again under P for the behaviour (fd6daf6f item 1), and pre-table reuse/failure asserts tableCalls: []."
        : requirePublishTwin
          ? "3258ea71 (e874dd1a, fd6daf6f item 1): the twin places P as the cap's load does, the loader's own module with the plain path as filename, at the start of the require's body for during-load/placed; where P is not marked loaded, under K for the names and under P for the behaviour."
        : nestedBeforeBodyTwin
          ? "Changed twin: runs nested require(r2.js) -> require(r.js) before r.js's body runs, matching the cap's load order."
        : newFixture ? "New fixture/control: no retained observation exists." :
        worker ? "Changed Worker observer records error events, handshake, close and child signal." :
          "Changed removal-only fixture: retained records and /load-null counterparts need new observations.",
      newObservationRequirements: [
        "Complete cap and twin records: request, inner, nested, cache, later, importedAgain, cacheAtEnd, modules, identity, evaluations, hookCalls, tableCalls and extra; exitCode, signalCode and stderr.",
        ...(u3KeyedCache ? ["plain-twin: the same placement in P form, with its own observer runs, for cache, cacheAtEnd, later and the identities (fd6daf6f item 1)."] : []),
        ...(name.startsWith("carrier/consumed/") ? [
          lifecycle
            ? "rsConsumedLifecycleGuard, not the generic rsConsumedPremise, must validate the nested snapshot's removal, A restoration, pending hook, TypeError and immediate cache cleanup."
            : "rsConsumedPremise must establish the named native window; record hook/validator/default/export getters, entry removal and A restoration where applicable.",
          ...(name === "carrier/consumed/fetching-settled" ? ["extra.settledRequire: one acquisition, zero K table loads, and the exact outer namespace identity. The trigger schedules one microtask after the original fetch-promise forwarding job and before its record-making reaction; observe the changed fixture before claiming the settled-Fetching premise."] : []),
          ...(name.startsWith("carrier/consumed/provider/") ? ["First-hook provider installation, providerCalls/providerAsked, keyOfPaths/keyOfAsked and ownedSetup when applicable."] : []),
          ...(registeredProvider ? ["Reuse parent-virtual-provider-keyed-native/provider-keyed-native.json: provider registered as K and static dependency, cache read, later require and later import all request K. Both cache filenames are observed K. Only the live onLoad path maps to P; table callbacks and keyOf remain explicit protocol test limits."] : []),
          ...(name.startsWith("carrier/consumed/fetching-pending/") ? ["extra.requireReturned cache/evaluation snapshot; retain original outer settlement and all later requests."] : []),
          ...(name.startsWith("carrier/consumed/claimed-pending/") ? ["claimed-pending-hook, synchronous refusal/cache snapshot, variant action and subsequent settlement or explicit teardown."] : []),
          ...(lifecycle === "worker" ? ["Exactly one serialized refusal handshake; messages/termination/close order; raw Worker error events; the main run's close code against the twin's main run; each identity-read observer run's close code, recorded, with its events in the twin's order; successful later parent request."] : []),
          ...(lifecycle === "unreferenced" ? ["The promise/resolver-owning frame returned, hooks/installers/closures/maps released every handle, both hook WeakRefs observed after GC, later request succeeded; cap index size is measured only where exported, otherwise unavailable with no count."] : []),
          ...(cell.launch ? [
            `Explicit child launch ${cell.launch}; retain launch.argv/stdout and compiled build argv/stdout/stderr/exit/signal.`,
            "refetchProbe bounds the synchronous fallback; compiled/embed and isolation/Program premises must pass on N before cap judgment.",
          ] : []),
        ] : []),
      ],
      provenance,
    } : null;
    return {
      id: cell.id,
      class: pending ? "unresolved-cross-stage" : carrier ? "guarded-carrier-contract" :
        takes ? "nonqualifying-take" : cell.nullLoad ? "null-lifecycle" : worker ? "worker-realm" : "native-twin",
      newFixture, provenance,
      expectedRecord: Object.keys(expectedRecord).length ? expectedRecord : null,
      fieldRules,
      retainedAssertions: ["Complete raw record; no field passes through missing data.",
        "rsTableContract per-key load numbering", "exitCode", "signalCode", "stderr"],
      unmatchedStageExclusions: exclusions,
      changedObservation,
    };
  });
  const changedNonRsCells: Record<string, unknown>[] = [];
  for (const cell of mfCells) {
    if (cell.id.startsWith("K9/"))
      changedNonRsCells.push({ family: "missing-file", id: cell.id,
        reason: cell.messagePath
          ? MF_K9_DANGLING_RULING
          : "04a6375c section 3: native resolves the existing file, deletes it and requires it; every error field, including the read path, is compared. Events are not compared.",
        newObservationRequirements: ["Both requests and all diagnostics; the twin records successful resolution, deletion of only the file or link target, then the request. JSON preparation contains JSON. No wantFrom, label or referrer mapping remains."],
        provenance: "04a6375c section 3; 352d1165; needs-architect-prep/paired-old-cap-01 and parent-paired-summary.json." });
    if (cell.resolutionDiagnostics)
      changedNonRsCells.push({ family: "missing-file", id: cell.id,
        reason: "04a6375c section 1: all three diagnostics compare because the twin records hooks: []; a configured but uncalled stand-in is not an unmatched throw stage. Only stack line zero and exact Require stack requester lines use withForkReferrer; sourceURL, position and ordinary frames stay unchanged.",
        newObservationRequirements: ["Complete native/cap resolution errors and twin hooks: []. The prepared paired run passed these eight rows; the current matrix still needs its parent verification."],
        provenance: "04a6375c section 1; needs-architect-prep/dispatch-comment.md and needs-architect-26-paired-evidence.tar.gz." });
    if (cell.id === "K3/key-in-virtual-keys")
      changedNonRsCells.push({ family: "missing-file", id: cell.id,
        reason: "Native twin's alias edge now requests the same registered K; compare its complete observed provider result instead of manufacturing a request from first.",
        newObservationRequirements: ["Reuse parent-virtual-provider-native/K3/key-in-virtual-keys/same-native-K/native-run.json: first and request.ns0 are virtual:true; bodies are empty. Retain every existing compared field. Cap-only table-answer-site proof remains."],
        provenance: "2d1e0cff same-native-K observation on e676f603; 6a43051f group 1 and 5dcb39b1: matching operations need no virtual-route label." });
    const nativeKey = cell.shape.programs.twin.config.ops.some(op => op.op === "owned" && op.nativeKey);
    if (nativeKey) {
      const premise = cell.id.split("/")[2] === "none";
      changedNonRsCells.push({ family: "missing-file", id: cell.id,
        reason: cell.id.startsWith("R10/")
          ? "Harness fault: the post-drop user extension handler receives K in both roles after owner.require.resolve(written)."
          : "Two-phase native queried twin: owner.require.resolve(written, options) then owner.require(K, options).",
        newObservationRequirements: [
          "setup native-key-request with written, owner filename, resolvedWritten, requestedKey and the resolution's onResolve trace; requests, hooks with exact importers, children, identities.",
          ...(cell.id.startsWith("R9/") || cell.id.startsWith("R10/")
            ? ["The hook-drops cell widens only its existing user onResolve hook to retain written and K offers; its drop stays at the written offer. No hook registration is added to drop-between or resolve-drops. Retained hook-drops records whose filter hid K do not qualify; no-hook results keep their own native operation and child behavior."] : []),
          ...(premise ? ["A no-change present or unchanged query-dir twin without that successful setup entry fails its twin self-check."] : []),
        ],
        provenance: cell.id.startsWith("R9/") || cell.id.startsWith("R10/")
          ? "aa9d91c9: R10 queried twin; 2d1e0cff and 124b4e63: native written resolution then full require(K), both onResolve offers retained."
          : "repair-v6 section 2.8 R11 exact-key routing; e751811d owner require.resolve validation; grouped disposition two-phase native queried twins." });
    }
    if (cell.shape.programs.cap.config.requestBodyCounts)
      changedNonRsCells.push({ family: "missing-file", id: cell.id,
        reason: "Count cap-only setup bodies only when a request outcome contains the exact setup record; other cells keep cumulative counts.",
        newObservationRequirements: [
          "Cap setup keeps raw bodies and mfDecided checks one decision evaluation with no published file. Each request records servedSetup from strict in-child namespace identity or its object default-export identity, never serialized value equality.",
          "Cap request events keep their existing fields and add bodies at request start. Without a served setup record, compare the request delta; with one, compare cumulative bodies. Retained cap records without these witnesses do not qualify.",
        ],
        provenance: "bb97996a corrected K4 harness rule; setup-record identity decides whether its evaluation stands for native request evaluation." });
    if (cell.id.startsWith("paths-other/"))
      changedNonRsCells.push({ family: "missing-file", id: cell.id,
        reason: "Caller paths selects other/sub/m.js inside or outside the load graph, not the table's initial K.",
        newObservationRequirements: [
          "New fixture: no retained observation qualifies. Both roles record fileLoads file/id, values, bodies, owner children and identities; an inside-graph first reach must share its record with the paths request.",
        ],
        provenance: "aa9d91c9 caller paths naming another file: graph keyOf route or native outside-graph require." });
    if (cell.id.split("/")[1] === "query-dir" && cell.pathMap)
      changedNonRsCells.push({ family: "missing-file", id: cell.id,
        reason: "Question-free native twin: a graph subject under a ? directory is compared with native Bun's same layout without ?, through an explicit path map.",
        newObservationRequirements: ["The twin under the question-free layout: requests, user hooks, bodies, children, identities, unhandled rejections, exit code, signal and stderr. Its observation alone supplies the expectation; no retained twin or cap value stands for it."],
        provenance: "33e1c6b1 commit-1 oracle (spec v71 R1's eighth difference); repair-v6 sections 2.6 and 2.8 question-free twins with an explicit path map." });
    if (/^R11-(js|json)\/query-dir\/[^/]+\/none\//.test(cell.id))
      changedNonRsCells.push({
        family: "missing-file",
        id: cell.id,
        reason:
          "Plain-path twin: Bun's own require of the written path in the ?-free layout, with the same extension handler, gives the handler call and the recorded child; only the child's name is the catalogued K, since native cannot load a real path holding ?.",
        newObservationRequirements: [
          "The twin makes no native-key-request and calls the handler once, on the ?-free real path, and its owner records that child. Requests, user hooks, bodies, children, identities and unhandled rejections are compared through the path map.",
        ],
        provenance:
          "7690eebc (the R11-js query-dir rows: a new plain-path twin with the same handler, by f97092c8's rule; the 9 query-dir rows' name is the catalogued K); 15659f19 (the R11-json query-dir twin with the user wrapper); 6d8798f1; member19-not-explained-67-same-k-evidence.tar.gz@v1.",
      });
    if (cell.id.startsWith("R11-canonical/"))
      changedNonRsCells.push({
        family: "missing-file",
        id: cell.id,
        reason:
          "Canonical saved-handler control: requireStep/requireUnderKey on the real-path key containing physical ?.",
        newObservationRequirements: [
          "loadKeys canonical key; extension hook real-path filename; requests, bodies; the child's id and its require.cache key.",
        ],
        provenance:
          "repair-v6 section 2.8 R11 canonical saved-handler controls; OMP canonical query routing account; 7690eebc check 1: module.id, the cache key and the child id compared for .js and .json.",
      });
    if (cell.family === "flag-twin")
      changedNonRsCells.push({ family: "missing-file", id: cell.id,
        reason: "New --preserve-symlinks twin for file onLoad hook paths.",
        newObservationRequirements: ["hooks onLoad path under --preserve-symlinks; requests, bodies, exit and stderr."],
        provenance: "repair-v6 section 2.6 file onLoad hook paths flag twins." });
    if (cell.id.startsWith("admitted-"))
      changedNonRsCells.push({ family: "missing-file", id: cell.id,
        reason: ["admitted-revisit/R1/vanish", "admitted-revisit/R7/vanish"].includes(cell.id)
          ? "Changed fixture: public Bun.resolveSync uses the directory base before deletion; old unresolved pre-resolution records do not establish an admitted read."
          : "Keyed cleanup admitted revisit/delivery/root control.",
        newObservationRequirements: ["first and second requests, nested outcome, hook trace, admitted read failure provenance.",
          ...(["admitted-revisit/R1/vanish", "admitted-revisit/R7/vanish"].includes(cell.id)
            ? [cell.id === "admitted-revisit/R1/vanish"
              ? 'Pre-resolution succeeds from <dir> to <dir>/sub/m.js before deletion; both static-importer requests reject with BuildMessage and exact ENOENT reading "<dir>/sub/m.js", with no body execution. The rewrite precedes the second request and the user onResolve from <dir>/e2.mjs; the second rejection follows that resolution.'
              : "Pre-resolution succeeds from <dir> to <dir>/sub/m.js before deletion; the actual request resolves from <dir>/e1.mjs, fails with admitted ENOENT reading, and the fresh root recovers after rewrite."] : [])],
        provenance: "repair-v6 section 2.8 accepted keyed cleanup source design controls." });
  }
  for (const cell of rfCells) {
    if (cell.ownLayout)
      changedNonRsCells.push({ family: "rf", id: cell.id,
        reason: "7df844ce: no table answered K and the cell records no key (record is false: K's plain path holds no ?), so the load made no key and spec line 46's exception applies. The ?-free P twin is replaced by official Bun 1.4.5 runs in the cap's own ? layout: require(P) gives behaviour and require(K) gives names (f97092c8). Every expected value, tableCalls [] included, comes from those runs; no path map applies. This replaces repair-plan line 272 for this cell only.",
        newObservationRequirements: ["Twin require(P) and names-twin require(K) in the cap's layout (link/m.js -> real/q?x/m.js): result, error (class, message, code, requireStack, specifier, referrer, stack, sourceURL, position), calls, tableCalls, exit and stderr. rf-qdir-require-native-01 P.json and K.json both observed BuildMessage ENOENT reading \"<dir>/real/q\" with code, stack, sourceURL and position null."],
        provenance: "7df844ce; f97092c8; rf-qdir-require-native-01 (official Bun 1.4.5+a7733435c, P.json and K.json)." });
    if (cell.id.startsWith("answer-without-loader/table/") && cell.route === "require")
      changedNonRsCells.push({ family: "rf", id: cell.id,
        reason: "Loader-less table require answers the resolved target key that direct require asks for.",
        newObservationRequirements: ["tableServed intended text exactly once; result, calls, tableCalls, exit and stderr."],
        provenance: "repair-v6 section 2.6 loader-less answers at a link, table text file-read twin." });
    if ((cell.id.startsWith("loader-rule/hook-answer-loader/") ||
         cell.id.startsWith("answer-without-loader/")) && cell.flags?.length)
      changedNonRsCells.push({ family: "rf", id: cell.id,
        reason: "New --preserve-symlinks counterpart for hook-answer loader selection.",
        newObservationRequirements: ["calls hook path, result/error, tableServed, exit and stderr under --preserve-symlinks."],
        provenance: "repair-v6 section 2.6 loader selection at a symlinked path, flag-specific twins." });
  }
  for (const cell of cells)
    if (cell.slot.id === "M4-require-dropped-record" && cell.mode === "pending")
      changedNonRsCells.push({ family: "rv11", id: cell.id,
        reason: "Twin setup step[0] imports K, matching cap's plain-table record redirect. Later record-reuse hook counts come from the twin, not a literal one.",
        newObservationRequirements: ["Complete twin and cap records (instrumented and uninstrumented), including the setup namespace, all four outcomes, later namespace identities and each hook count. Corrected code-bad/null rows observed four value outcomes and zero hooks on both roles."],
        provenance: "1128960b setup alignment; 9a7a96ee: targeted-old-binary-records-01/dropped-m4-setup-final-kmcbx-01 code-bad/null saved replays establish zero hooks on both roles." });
  for (const cell of cells.filter(cell => cell.expected.family === "U2"))
    changedNonRsCells.push({ family: "rv11", id: cell.id,
      reason: "Separate table-only promise control: the native onLoad stand-in throws TypeError synchronously instead of returning an accepted Promise. Cap operations are unchanged.",
      newObservationRequirements: [
        "Fresh native stand-in and cap records, instrumented and uninstrumented. The request fails with TypeError and no key or plain-path cache entry; every later step, error diagnostic, cache field, hook acquisition, getter read, unhandled error and natural-run field uses the corrected native record.",
        "Retained successful native Promise answers from targeted-old-binary-records-01/cache-reaches-final-kmcbx-01 do not qualify. For later-reach error.stack only (8b312b1f; member19-table-promise-runtime-evidence-tar-gz@v1), remove from twin only the verified first produce frame at the harness.mjs stand-in throw site, reject any produce frame in cap, and compare every other line, sourceURL and position unchanged.",
      ],
      provenance: "9a7a96ee-f0ff-4151-9c15-83024e7f535f; 8b312b1f-b643-4700-a860-4e7a7ef25a81; loader.d.ts:263,413 in the ruling, current source :284,442." });
  for (const cell of cells)
    if (fileTwinOf(cell, cell.slot.program(cell)))
      changedNonRsCells.push({
        family: "rv11",
        id: cell.id,
        reason:
          "A table's own answer stands for the file, so the later reaches that meet the record it made ask no table, where Bun's own require asks a hook again. At each reach that a reuse rule judges, the outcome, reads.bun and identity with the value or error of the step whose record it meets come from Bun's own read of a file in the answer's place, with no hook. Every other field keeps the stand-in twin.",
        newObservationRequirements: [
          "file-twin: official Bun 1.4.5 running the cell's steps with no hook over a file that throws while it runs (getter kinds) or that runs (read-once): exit code 0, and each reach's outcome, reads.bun and error or value identity labels.",
        ],
        provenance: "b5e2aadb; kept-error-and-transpiler-probe-md@v1 part 1.",
      });
  changedNonRsCells.push({
    family: "stale-data", id: "code",
    reason: "D16: a plain table's own code answer yields to an already-fetched ES module before parsing, matching native Bun (same rule as data loaders). All five stale-data cells compare cap.stderr to twin.stderr (native empty).",
    newObservationRequirements: [
      "Frozen-P control native-01/1a92622e0074f5ab establishes imported, required and identity ({'namespace~required': true}), with same-K 1cd2584d41333360 agreement.",
      "Observed release RED d16-control-old-cap-01 (43a5ac2e) and stale-code-final-control-kmcbx-red-01 recorded cap throwing BuildMessage before the fix; native empty stderr is compared on all five stale-data cells.",
    ],
    provenance: "74602193; record 1b38462a-3f40-4158-a38c-07dc4e4ac774; frozen-P native-01/1a92622e0074f5ab; same-K 1cd2584d41333360; release RED d16-control-old-cap-01 (43a5ac2e) and stale-code-final-control-kmcbx-red-01.",
  });
  for (const cell of recordCells) {
    const scenario = cell.of ?? cell;
    if (cell.family === "meet" && ["waiting-mocked", "finished-mocked"].includes(cell.state))
      changedNonRsCells.push({ family: "meet", id: cell.id.replace(/^meet\//, ""),
        reason: "475ddd3b Release 3 (5), 6a43051f section 4 D3: every behaviour field comes from the plain-path twin, including request, identity and user hook calls. No waiting-mocked literal or record-reuse label/exclusion remains; table calls alone follow the table protocol.",
        newObservationRequirements: ["Complete plain-path twin and cap records for the same mock/handler order; no same-K recipe whose handler never runs substitutes for this operation."],
        provenance: "475ddd3b; 6a43051f section 4 D3; f97092c8." });
    if (Object.keys(recordTwinEnv(cell)).length)
      changedNonRsCells.push({
        family: "meet",
        id: cell.id.replace(/^meet\//, ""),
        reason:
          "The cap compiles the module that the waiting handler's import binds on the calling thread, so the import settles inside the handler's drainMicrotasks() with that frame on its error. The twin is official Bun with BUN_FEATURE_FLAG_DISABLE_ASYNC_TRANSPILER=1, which compiles there too; every field, sourceURL and stack included, comes from that run.",
        newObservationRequirements: [
          "Twin on official Bun 1.4.5 with BUN_FEATURE_FLAG_DISABLE_ASYNC_TRANSPILER=1: request (error class, message, stack, sourceURL), cache, identity, hooks, exit code.",
        ],
        provenance: "b5e2aadb; kept-error-and-transpiler-probe-md@v1 part 3.",
      });
    if (cell.family === "meet" && cell.state === "imported-mocked")
      changedNonRsCells.push({
        family: "meet",
        id: cell.id.replace(/^meet\//, ""),
        reason:
          "ab8e2a93 Group 4, the limit of the D3 fix: where an ES record of the key already stands, native keeps it. Every field comes from the plain-path twin: identity imported~namespace shows that the import after mock.module() gets the first import's namespace, and `required` is what native's require gives after the mock; table calls follow the table protocol.",
        newObservationRequirements: [
          "Complete plain-path twin and cap records of the same import, mock.module(), import and require order, for .cjs and .json.",
        ],
        provenance: "ab8e2a93 Group 4; mock-and-es-entry-probe-md@v1.",
      });
    if (scenario.family === "own" && scenario.route === "R13" &&
        (scenario.table === "live" || scenario.table === "dropped") && refusedDecision(scenario.decision))
      changedNonRsCells.push({ family: cell.family, id: cell.id.replace(new RegExp(`^${cell.family}/`), ""),
        reason: scenario.table === "dropped"
          ? "Dropped own/R13 refused-hook twin requests K. Only live setup hook paths map K-to-P; stack-frame filenames <dir>/cap.mjs and <dir>/twin.mjs map to <dir>/harness.mjs because they are the fixture's two launch roles. Function, line, column, every other frame and every other field remain compared (69bbdc78)."
          : "Live own/R13 refused-hook twin requests K for the complete record; only exact subject K hook paths map to P under the live table.",
        newObservationRequirements: [
          "Official Bun 1.4.5 K twin retains complete request, inflight, cache, children, bodies, hooks, identity, unhandled, exit, signal and stderr.",
          "0fbbd4db authorizes only hooks[*].path K-to-P while the table is live (spec v71 line 62). Message, stack first line and post-drop hook paths stay native K (lines 46 and 84). Retained P-input twins do not qualify.",
        ],
        provenance: "aa9d91c9, 0fbbd4db, 6a43051f A9, cb648884 H7; spec v71 lines 46, 62 and 84." });
  }
  const comparatorOnly: Record<string, unknown>[] = [];
  for (const cell of recordCells)
    if (recordLiveR13(cell))
      comparatorOnly.push({ family: "own", id: cell.id.replace(/^own\//, ""), fields: ["hooks[*].path"],
        reason: "Only the corrected twin's exact subject K onLoad hook path maps to P while the table is live; the whole K diagnostic and every other field remain native.",
        provenance: "0fbbd4db; spec v71 line 62 live graph-file onLoad path; line 46 native requested-id message/stack; line 84 preserves post-drop K." });
  for (const cell of recordCells)
    if (recordDroppedR13(cell))
      comparatorOnly.push({ family: "own", id: cell.id.replace(/^own\//, ""), fields: ["hooks[0].path"],
        reason: "Only the live-table setup onLoad hook path maps K-to-P under spec line 62; post-drop hook paths and request.error.message come natively from the K twin.",
        provenance: "0fbbd4db, 6a43051f A9, cb648884 H7; spec v71 lines 46, 62 and 84." });
  for (const cell of mfCells) {
    const config = cell.shape.programs.cap.config;
    if (cell.id.startsWith("R14/") && config.table &&
        !config.ops.some(op => op.op === "drop") &&
        !config.hooks.some(hook => hook.hook === "onResolve" && hook.mode === "drop"))
      comparatorOnly.push({ family: "missing-file", id: cell.id, fields: ["hooks[*].path"],
        reason: "Live typed-require table: onLoad hook path is plain P, not keyed K.",
        provenance: "repair-v6 section 2.7 R14 provenance-specific hook path mapping." });
    if (cell.messagePath)
      comparatorOnly.push({ family: "missing-file", id: cell.id, fields: ["requests[0].error.message"],
        reason: MF_K9_DANGLING_RULING,
        provenance: "352d1165; spec v71 line 46; loader.d.ts:518 and :542 in the ruling (current source :554 and :583-584)." });
    if (GRAPH_FRAME_CELLS[cell.id])
      comparatorOnly.push({ family: "missing-file", id: cell.id, fields: ["requests[*].error.stack"],
        reason: GRAPH_FRAME_RULING, provenance: "802d68ae; graph-frame-saved-census/census.json (saved records only)." });
  }
  for (const cell of rsCells)
    if (!cell.nullLoad && !rsCatalog.find(row => row.id === cell.id)!.changedObservation &&
        (rsCarrierWant(cell) || rsTakeOverrides(cell)))
      comparatorOnly.push({ family: "rs", id: cell.id,
        fields: ["request", "cache", "identity", "tableCalls", "extra"],
        reason: "Per-ID/per-field carrier oracle correction; rejudge retained records without rerun.",
        provenance: RS_CARRIER_CONTRACT });
  comparatorOnly.push({
    family: "rs", id: "import/publish/during-load/placed/not-loaded",
    fields: ["cache.loaded", "cacheAtEnd.loaded", "modules.B.loaded"],
    reason: "e874dd1a U4: adoption preserves loaded on a user-placed sourceless record; twin uses Bun's own loaded module.",
    provenance: "e874dd1a; native-probe.txt hook.cjs; N-JSCommonJSModule.cpp:218,:732,:801; JSCommonJSModule.cpp:1508,:1755-1804.",
  });
  comparatorOnly.push({ family: "rv11", id: "O19-owned-cycle-own-module-throw/no-hook/settled/no-hook",
    fields: ["steps[*].error.stack"], reason: GRAPH_FRAME_RULING,
    provenance: "802d68ae; graph-frame-saved-census/census.json (saved records only)." });
  comparatorOnly.push({ family: "rs", id: "named/carrier/consumed/fetching-pending/lazy-cjs-throw",
    fields: ["inner.error.stack"], reason: GRAPH_FRAME_RULING,
    provenance: "802d68ae; 3dd4441f decision 3: the reference is the require's own error in the twin of the same operation (official Bun 1.4.5+a7733435c, m19-n2-removal-runs/rs-records)." });
  const offlineControls = OBSERVER_QUERY_IDS.map(id => ({ family: "observer", id,
    reason: "Pure planted-fault comparator control; no child runtime.",
    provenance: id === "observer/R13-live-plain-message"
      ? "0fbbd4db; spec v71 line 46 native K pending message and line 62 live P hook path."
      : Object.hasOwn(DEBUG_EXEMPT_CONTROLS, id)
        ? "2c67d840; d10aa86f; fa321560: native first located frame and the same family:id passing in release."
        : "repair-v6 sections 2.1 and 2.7 comparator controls." }));
  return {
    schemaVersion: 1,
    pendingRequests: pendingRequestCatalog(),
    s11TwinSetup: {
      slot: "S11-step-underkey-made",
      capOperation: "step[0]: L.requireUnderKey(K, L.requireStep(P)) before the hook is installed",
      requestOperation:
        "Oh My Pi's supplier form (legacy-pi-compat.ts requireUnderKeyOf and evaluateGraphCommonJs, design v2 section 2.3): requireWithOwner(entryKey, req, './v.mjs', loadKey), whose loadKey runs load.requireUnderKey(K, (type, referrer) => L.requireStep(P, type, referrer)). Bun's require map holds K, so requireWithOwner answers it as Bun's own require before it calls loadKey (BunLoaderResolveOrigin.cpp:434-443), and requireUnderKey reads that map before it calls a supplier (BunLoaderUserLoadHooks.cpp:465-476, 501-516). Every field is compared with the aligned twin: no hook call, and the record's value.",
      twinOperation:
        "step[0]: req(T(x)) (native require(P), leaving P in require.cache with loaded: false and namespace exports); step[request]: req('./v.mjs'), a hit of that entry",
      eagerCell: {
        id: "S11-step-underkey-made-map-first/hook/settled/code-bad",
        operation: "L.requireUnderKey(K, L.requireStep(P)) at step[request]",
        allowedBy:
          "loader.d.ts:559-566 (requireStep gives { decision }, { handler } or { loader }) and loader.d.ts:569, 601-604 (requireUnderKey serves the step that requireStep gave)",
        records:
          "requireStep's one hook call, on P, and that the standing record answered: step[request] has outcome value and is step[0].value",
        reference:
          "No native run is its reference: official Bun has no requireStep, and its cached require(P) runs no hook. step[request] is judged by these literals alone; step[0] and the reaches keep the aligned twin.",
      },
      heldOtherCell: {
        id: "S11-step-underkey-made-held-other/hook/settled/code-es",
        operation:
          "requireWithOwner(entryKey, req, './w.mjs', loadKey), whose loadKey, given K:w.mjs, runs load.requireUnderKey(K, (type, referrer) => L.requireStep(P, type, referrer)) for K = K:v.mjs",
        route:
          "Oh My Pi's held === 'other' path (legacy-pi-compat.ts evaluateGraphCommonJs): an OwnedLoad of another requested key reaches requireUnderKey(metadata.key, supplier) while Bun's require map holds that key. K:w.mjs is not in the map, so requireWithOwner calls loadKey (BunLoaderResolveOrigin.cpp:434-443, 459), and requireUnderKey's own map read answers K before any supplier (BunLoaderUserLoadHooks.cpp:465-476, 501-516).",
        expected:
          "The aligned twin's step[request], req('./v.mjs'): a hit of P in require.cache, where official Bun asks no hook (ab8e2a93 part 1). No hook call, and the record's value, step[0].value. The setup proof requires one loadKey call, for K:w.mjs.",
      },
      ruling: "ab8e2a93; d5180fab; 3a7dab96 item 1; 749ed87f; 7b6ad2e4",
    },
    s13KeyOfSetup: {
      slot: "S13-step-underkey-during-import-keyOf",
      capOperation: "Hold static import(K:v.mjs); requireWithOwner(entryKey, req, './v.mjs', callback, { paths: [dir] }). resolve answers entry.mjs's key, but native paths resolution gives v.mjs, so table.keyOf(v.mjs) runs requireStep(P)+requireUnderKey(K).",
      twinOperation: "Hold the same static import(P:v.mjs); native require(P:v.mjs).",
      setupProof: "Both roles require hookEntered:true, parentSettled:false and zero probe hooks/table calls; cap additionally requires one keyOf(v.mjs). No virtual name is registered.",
      source: "loader.d.ts:349-356; BunLoaderResolveOrigin.cpp:348-356,256-283; BunLoaderKeyedLoad.cpp:1379-1395",
      ruling: "d5180fab; runtime observation required",
    },
    reentryKeyOfSetup: {
      cells:
        "re-entry matrix [keyOf/<does>/<route>/<state>/pending/null/none/<file>], the five keyOf/<does>/<route>/decided/none/null/none/subject.json cells, and rs matrix [named/carrier/take-in-keyOf]",
      capOperation:
        "Hold import(K) at its pending hook answer; with no hook, make the request just before import(K). fill, fill-make and make-fill: requireWithOwner(requirer.cjs?Q, requirer.require, './<file>', () => undefined, { paths: [dir] }), whose resolve answers <dir>/other.<ext>?Q for that one request, so native paths resolution gives the subject and Bun asks table.keyOf(<dir>/<file>), which runs the cell's code and gives K; the owned require then gets the record under K. make: the saved builtin (.js for a .cjs file) called with the record of <dir>/other.<ext>?Q, which a replaced handler finished, and the subject's path, so Bun asks table.keyOf(<dir>/<file>) too. take-in-keyOf: pending-hook-commonjs's take, made inside that keyOf.",
      twinOperation:
        "Hold the same import(P); run the cell's code at the same moment, then requirer.require('./<file>') (the rs cell: require(P)), or the saved builtin with the record of <dir>/other.<ext> and P.",
      setupProof:
        "The cap records exactly one keyOf(<dir>/<file>), asked while the import's hook has entered and the import has not settled (with no hook: in the setup, before the import), and the cell's code ran there (rs: tableCalls keyOf [r.js] and tookInKeyOf). No virtual name is registered.",
      source:
        "loader.d.ts:120-124,275-279,391-398; BunLoaderResolveOrigin.cpp:239-271 (ownedIdOfTarget); BunLoaderCompileCommonJS.cpp:141-160; JSCommonJSExtensions.cpp:131-137 (no .cjs builtin)",
      ruling: "a8d050ed item 1; f7a47b40 (the five no-hook .json cells)",
    },
    r1StandingRecordReuse: {
      esRequire:
        "official Bun, same steps and same hook; only synchronous obj-esm-default answers omit their __esModule property, and in a sync-dependency slot (SY5s-keyed) only the answer at reach[require], since step[request]'s answer is a static import's. Every value field, cache entry, loaded flag, hook call, getter, error and later effect comes from that run; values retain identity with the load's own record.",
      cjsImport: "record-twin: official Bun without a hook on the reuse import, after an identical complete CommonJS cache snapshot. Full value/identity/payload, stop caches, terminal caches and children come from record-twin; hook calls, paths, hook-answer reads/errors and aftermath remain with twin.",
      unresolved: "M13 direct-import and O19 require-then-import-made-after keep their hooked twins and strict red aliases: removing or reordering a held fetch does not reproduce the same native state.",
      ruling: "ab8e2a93 (edited 2026-12-27T11:17:01Z); f97092c8; 83ec1b77",
    },
    cacheObservation: {
      family: "rv11",
      midStep: "steps[*].inCache contains key/path membership, flight state and step-derived plain provenance only",
      earlierValues: "stops[step].{cap,twin}.record.terminalCache is read once by the same program stopped at that step",
      terminalValues: "record.terminalCache is read once after the last operation and final answer settlement",
      legacy: "live replay rejects legacy full mid-step snapshots; explicit control-only conversion labels comparator fixtures",
      reuseAliases: "only the reach whose value a record-reuse rule replaced is omitted from export is/defaultIs and nested payload is arrays",
      provenance: "49fda135; 5c2c9318 section 1; 88df0a40; ceb6be98",
    },
    rsObservation: {
      raw: "cache observations are membership-plus-prefix markers; observer.<role>.stop.<realm>:<index> supplies the terminal read",
      unheldA: "a hook or require-returned read of whether the entry is A, reached while S.A is null and before any capture-A, capture-prior or is observation of its realm, is false in every child of that role and records false with no stop",
      operands: "one live module read only during require of the exact key, only for an original fixture operand, null is a harness fault; body-supplied modules stay the source where available",
      identity: "one earlier read per whole-program identity child; every other compared field and later stop value must equal that role's no-read main run",
      prior: "a prior-identity child of the pre-later stop prefix has one earlier prior read and one terminal read; all other prefix fields equal the plain stop, whose prefix equals main",
      fallback: "a differing identity child records no-earlier-CommonJS-identity and compares later require against the terminal entry",
      provenance: "49fda135; a36b268f; 3914c9f8",
    },
    stackComparison: {
      ordinary: "exact graph-file frame list; harness, loader and Bun frames remain recorded",
      retainedExactControls: "8b312b1f table-promise and 69bbdc78 dropped-R13 passing controls retain their exact checks",
      cut: "at the recorded default frame limit, rerun both roles at 1000; record the applied limit and raw companion, compare full graph frames exactly and default prefixes at least as far as native",
      sourceURL: "only exact <dir>/twin.mjs maps to <dir>/cap.mjs",
      debug: "only debug + native top located frame + same family:id present in BUN_LOADER_RELEASE_DIAGNOSTICS_FILE exempts stack/sourceURL",
      provenance: "802d68ae; e0cf289c; 2c67d840; 5c2c9318 section 4",
    },
    pendingMessageRoutes: [
      {
        family: "missing-file",
        ids: ["R14/present/none/onload-pending/one/none", "R14/absent/none/onload-pending/one/none"],
        sourceClass: "literal-key", caller: "MF_CHILD req(ref(op.x, op.same), { type: op.type }); same:true",
        target: "K:sub/d.json", messageSource: "existing K twin", otherFieldsSource: "existing twin",
      },
      {
        family: "own", ids: recordCells.filter(cell => cell.family === "own" && cell.route === "R13" &&
          cell.decision === "hook-pending").map(cell => cell.id),
        sourceClass: "literal-key", caller: "RECORD_CHILD requirer.load(id); requirer.cjs require(id)",
        messageSource: "existing K twin", otherFieldsSource: "existing twin",
      },
      {
        family: "own",
        ids: recordCells.filter(recordKeyMessage).map(cell => cell.id),
        sourceClass: "literal-key",
        caller: "RECORD_CHILD L.requireUnderKey(id, L.requireStep(plain)); id is the key",
        messageSource: "message-twin: native require(K)",
        otherFieldsSource: "existing P twin",
        provenance: "0f1ddc3e; 3258ea71",
      },
      {
        family: "re-entry",
        ids: reentryCells.filter(reentryKeyMessage).map(cell => cell.id),
        sourceClass: "literal-key",
        caller: "REENTRY_CHILD routeRequire requirer.load(id); requirer.cjs require(id)",
        messageSource: "message-twin: native require(K)",
        otherFieldsSource: "existing P twin",
        provenance: "0f1ddc3e; 3258ea71",
      },
      {
        family: "own",
        ids: recordCells
          .filter(cell => cell.family === "own" && cell.route === "SB" && refusedDecision(cell.decision))
          .map(cell => cell.id),
        sourceClass: "ordinary-specifier",
        caller: "RECORD_CHILD own(require.cache[id], plain); the saved builtin handler is given the plain filename",
        messageSource: "existing P twin",
        otherFieldsSource: "existing P twin",
        provenance: "0f1ddc3e; 3258ea71",
      },
      {
        family: "real-consumer", sourceClass: "ordinary-specifier",
        caller: "CommonJS require('./v.mjs') of a TLA module with no plain-table record remap",
        messageSource: "existing P twin",
        distinction: "Already names P on kmcbx; unlike the five M9 PlainTable.record remap cells.",
        provenance: "818a7707-379d-45e4-a89b-827763eeb096",
      },
    ],
    replayAliases: Object.entries(rsReplayAliases).map(([fromId, toId]) => ({ family: "rs", fromId, toId,
      reason: "Renamed scenario accurately: entry removed before binder selection; original retained ID preserved." })),
    allFamilyIds: {
      rs: rsCells.map(cell => cell.id),
      "missing-file": mfCells.map(cell => cell.id),
      rf: rfCells.map(cell => cell.id),
      rv11: cells.map(cell => cell.id),
      own: recordCells.filter(cell => cell.family === "own").map(cell => cell.id.replace(/^own\//, "")),
      meet: recordCells.filter(cell => cell.family === "meet").map(cell => cell.id.replace(/^meet\//, "")),
      native: recordCells.filter(cell => cell.family === "native").map(cell => cell.id.replace(/^native\//, "")),
      "re-entry": reentryCells.map(cell => cell.id),
      window: Object.keys(WINDOW_FILES),
      provenance: provenanceCells.map(cell => cell.id),
      "stale-data": Object.keys(STALE_DATA),
      supersede: [...Object.keys(SUPERSEDE_EDGES), ...supersedeControls.map(control => `${control.scenario}/control-${control.extra}`)],
      overlap: [...overlapCells.map(cell => cell.id), ...overlapLabelControls.map(([cell]) => cell.id)],
      observer: ["K13-wrong-code", ...OBSERVER_QUERY_IDS],
    },
    rsCells: rsCatalog,
    rsDropped,
    tablePromiseControls: cells.filter(cell => cell.expected.family === "U2").map(cell => ({
      family: "rv11", id: cell.id,
      request: {
        class: { constructor: "TypeError", name: "TypeError" },
        cache: "key and plain-path entries absent; no load in flight",
        reason: "9a7a96ee cites loader.d.ts:263 and 413; current source lines 284 and 442 require synchronous refusal with TypeError and nothing loaded. Request message wording is fork API text, not a native comparison.",
      },
      nativeStandIn: {
        kind: "table-promise-refusal", mode: "settled", errorClass: "TypeError",
        message: "table.load must return contents or null, not a promise",
        reason: "Independently authored onLoad TypeError text isolates later behavior; it is not an oracle for the request's API wording. No message or stack headline is rewritten from either role.",
      },
      laterReaches: {
        source: "corrected runtime native stand-in record",
        fields: ["complete step", "error", "inCache presence", "stop-child cache values", "terminalCache", "hook acquisitions", "getter reads", "unhandled", "uninstrumented run"],
      },
      diagnostics: "later-reach error.stack removes only twin's first produce frame at the harness.mjs stand-in throw site after twin self-check; cap must contain no produce frame; all other lines, sourceURL and position are compared unchanged",
      provenance: "9a7a96ee-f0ff-4151-9c15-83024e7f535f; 8b312b1f-b643-4700-a860-4e7a7ef25a81",
    })),
    harnessTestLimits: [
      {
        family: "rv11", fields: ["*.load calls of the key"],
        reason: "nothingServed requires zero table loads of the key; native Bun has no table callback (C1/C6 item 4).",
      },
      {
        family: "rv11",
        ids: cells.filter(cell => cell.expected.family === "U2").map(cell => cell.id),
        fields: ["request.error.message", "request.error.code", "request.error.requireStack", "request.error.specifier",
          "request.error.referrer", "request.error.is", "request.error.stack", "request.error.sourceURL", "request.error.position"],
        reason: "9a7a96ee & 8b312b1f: the request is a table-only contract control for TypeError and nothing loaded (loader.d.ts:263,413 in the ruling; current source :284,442). Fork API wording and the validator's other request-error fields have no native table counterpart. On later-reach error.stack only (member19-table-promise-runtime-evidence-tar-gz@v1), twin removes only the verified first produce frame at the harness.mjs stand-in throw site while cap rejects any produce frame; every other stack line, sourceURL, position and later error field remain compared unchanged.",
      },
      {
        family: "rv11",
        ids: cells.filter(cell => cell.expected.family === "U2").map(cell => cell.id),
        fields: ["tableCalls", "hookCalls", "logAt[*].ord"],
        reason: "Native has no table callback. Cap has no user hook; each load acquisition is compared with a native stand-in onLoad at the same step. Request table calls retain their existing exact rule; later fn/key/user/text follow the table protocol and native stand-in acquisition index. Native hook role/n/ord/sync/pendingAtEnd and event ordinals do not equal table events; hook path, phase and step select the matched acquisition.",
      },
      {
        family: "rs", id: "named/carrier/consumed/fetching-pending/compiled-builtin",
        fields: ["record.*"],
        reason: RS_COMPILED_BUILTIN_LIMIT,
      },
      {
        family: "rs", id: "named/carrier/entry-removed-before-binder-selection",
        fields: ["tableCalls", "derived.tableCallsByKey", "sizeAssertion", "hookCalls[*].ord", "hookCalls[*].path"],
        reason: RS_REMOVED_BINDER_LIMIT,
      },
      {
        family: "stale-data",
        ids: Object.keys(STALE_DATA),
        fields: ["loads"],
        reason: "74602193 / 1b38462a-3f40-4158-a38c-07dc4e4ac774: native Bun has no plain table callback. Table-only protocol under 6a43051f section 3 requires loads to equal exactly two { path: '<dir>/<file>', user: null } entries ({ path: '<dir>/v.mjs', user: null } twice for code, and the matching v.{json,toml,yaml,xml} twice for the four data loaders).",
      },
      ...rfCells.filter(cell => cell.limit).map(cell => ({
        family: "rf", id: cell.id,
        fields: ["result", "error.code", "error.requireStack", "error.specifier", "error.referrer", "error.stack",
          "error.sourceURL", "error.position", "calls", "exitCode", "stderr"],
        reason: cell.limit!.reason, provenance: cell.limit!.provenance,
      })),
    ],
    changedNonRsCells,
    comparatorOnly,
    offlineControls,
  };
}

export const rsMatrixCellList: readonly RsCell[] = rsCells;
export const rsMatrixDropped: readonly { combination: string; rule: string }[] = rsDropped;

/** Registers one test per RS cell, named `rs matrix [<cell id>]`. */
export function rsMatrixCells() {
  for (const cell of rsCells)
    test.concurrent(`rs matrix [${cell.id}]`, () => runRsCell(cell), cell.launch === "compiled-commonjs" ? 120_000 : 60_000);
}

// ---------- Family RF: the resolved file ----------
//
// Cells named `rf matrix [<group>/<case>/<route>]`. A request of a key whose plain path reaches its file through a
// symlink, a `?` in a directory, a query, or a loader rule, under a table whose `load` answers null unless the cell
// says otherwise. The cap requests the key: an import from e.mjs under the key (whose import of the path the table's
// resolve answers with the key), a require of that ES module, a require of the key, or requireUnderKey with
// requireStep's step; the twin, on official Bun 1.4.5, makes the same request of what the cap's request wrote, with no
// table. requireUnderKey refuses a file's own CommonJS body, so its route compares the kind of module each gives, as
// the earlier link cells did. A layout whose path holds a literal `?` compares with Bun's own load of the same layout
// without it, since Bun's own load cuts a path at its first `?`: the twin's paths are mapped to the cap's before the
// comparison. Where the cap's request makes no key, Bun's own require of the cap's own layout is the twin instead,
// require(P) for behaviour and require(K) for names. Each child makes its links before its first request; a cell with
// flags runs its child again under them. For a cell with a recorded limit of the test, the twin is Bun's own require
// of the link by its name from inside its directory, in the cap's own layout: it gives the error's class and message,
// and the rest of the cap's record must stay the one that the limit names.

type RfRoute = "import" | "esm-require" | "require" | "require-step" | "compile" | "cjs-answer";
interface RfCell {
  id: string;
  route: RfRoute;
  files: Record<string, string>;
  links: Record<string, string>;
  /** The path the twin's request writes, relative to the child's directory. */
  at: string;
  capAt?: string;
  capFiles?: Record<string, string>;
  capLinks?: Record<string, string>;
  /** The cap's key, relative: `<capAt>?<query>` unless given. */
  key?: string;
  queries?: string[];
  attr?: string | null;
  flags?: string[];
  hook?: { contents: string; loader?: string } | null;
  table?: { contents: string; loader?: string } | null;
  handler?: string | null;
  /** The cap's require-step route takes this loader for requireUnderKey in place of requireStep's step. */
  stepLoader?: string;
  compile?: { source: string; loader: string | null; twinAt: string; capHandler?: boolean };
  leave?: "published" | "nothing";
  /** Twin path fragments and the cap's, for a layout whose cap paths hold `?`. */
  pathMap?: [string, string][];
  /** The twins run in the cap's own layout: require(P) gives behaviour and require(K) gives names. */
  ownLayout?: boolean;
  /** A recorded limit of the test: why, its sources, and the cap's record apart from the error's class and message. */
  limit?: { reason: string; provenance: string; record: RfRecord };
}

const rfNeutral = "globalThis.ran.push(typeof arguments);\n";
const rfPkg = (name: string, type: string | null) => JSON.stringify(type ? { name, type } : { name });
const rfPackages = (from: string | null, to: string | null, target: string, body = rfNeutral) => ({
  "link/package.json": rfPkg("link", from),
  "real/package.json": rfPkg("real", to),
  [`real/${target}`]: body,
});
const rfCells: RfCell[] = [];
const rfDropped: { combination: string; rule: string }[] = [];
const rfAdd = (cell: RfCell) => rfCells.push(cell);
const RF_ROUTES = ["import", "esm-require", "require", "require-step"] as const;

// A link to a file of another loader, with and without --preserve-symlinks, on each route; the `d.json` to `c.toml`
// link also with a type attribute, the link's and the target's, on the two import routes.
const RF_LINKS: Record<string, { target: string; body: string; at: string }> = {
  "m.js-to-d.json": { target: "d.json", body: '{ "from": "file" }\n', at: "link/m.js" },
  "d.json-to-m.js": { target: "m.js", body: rfNeutral, at: "link/d.json" },
  "d.json-to-c.toml": { target: "c.toml", body: 'from = "file"\n', at: "link/d.json" },
};
for (const [name, link] of Object.entries(RF_LINKS))
  for (const flags of [[], ["--preserve-symlinks"]])
    for (const route of RF_ROUTES)
      for (const attr of name === "d.json-to-c.toml" ? [null, "json", "toml"] : [null]) {
        const id = `link-loader/${name}${flags.length ? "/preserve-symlinks" : ""}/${route}${attr ? `/type-${attr}` : ""}`;
        if (attr && (route === "require" || route === "require-step")) {
          rfDropped.push({ combination: id, rule: "a require writes no type attribute" });
          continue;
        }
        rfAdd({
          id,
          route,
          files: rfPackages("module", "module", link.target, link.body),
          links: { [link.at]: `real/${link.target}` },
          at: link.at,
          attr,
          flags,
        });
      }

// A link to a target under `real/q?x/`, and a link that itself sits under a `?` directory, both under type: commonjs
// packages, the target's own package of type module; the twin's layout has no `?`. A direct require of the first link's
// key records no key (its plain path holds no `?`), so no load made a key and line 46's exception gives native's own
// read of the cap's layout (7df844ce).
const RF_QUESTION: Record<string, Omit<RfCell, "id" | "route">> = {
  "link-to-target-under-q?x": {
    files: { ...rfPackages("commonjs", "commonjs", "qx/m.js"), "real/qx/package.json": rfPkg("qx", "module") },
    links: { "link/m.js": "real/qx/m.js" },
    at: "link/m.js",
    capFiles: { "real/q?x/package.json": rfPkg("qx", "module"), "real/q?x/m.js": rfNeutral },
    capLinks: { "link/m.js": "real/q?x/m.js" },
    pathMap: [["<dir>/real/qx/", "<dir>/real/q?x/"]],
  },
  "link-under-q?y-to-target-under-q?x": {
    files: {
      "qy/package.json": rfPkg("qy", "commonjs"),
      "real/package.json": rfPkg("real", "commonjs"),
      "real/qx/package.json": rfPkg("qx", "module"),
      "real/qx/m.js": rfNeutral,
    },
    links: { "qy/m.js": "real/qx/m.js" },
    at: "qy/m.js",
    capAt: "q?y/m.js",
    capFiles: {
      "q?y/package.json": rfPkg("qy", "commonjs"),
      "real/q?x/package.json": rfPkg("qx", "module"),
      "real/q?x/m.js": rfNeutral,
    },
    capLinks: { "q?y/m.js": "real/q?x/m.js" },
    pathMap: [
      ["<dir>/real/qx/", "<dir>/real/q?x/"],
      ["<dir>/qy/", "<dir>/q?y/"],
    ],
  },
};
const RF_QUESTION_REQUIRE_LIMIT: NonNullable<RfCell["limit"]> = {
  reason: "ec7477ab Design 4, agreed in 826d3caf point 2: a limit of the test, because the first trigger of e256c4cf's posted gate fires: \"the read needs a change beyond that shared reader change\", the reader change that R11-json/query-dir already has. The cap records K = <dir>/q?y/m.js?omp-context=1 (L.runText) and requires K; no table answers. Bun's resolution splits the recorded K at its final ?, follows the link and gives R = <dir>/real/q?x/m.js?omp-context=1, the target with K's query. R equals no recorded key, so Bun splits it at its first ? (loader.d.ts:379-382), reads <dir>/real/q and throws BuildMessage ENOENT. Official Bun 1.4.5 gives the same error for its own read of this layout (f1102df3), so the limit is against the fork's own text only: loader.d.ts:379 says that a recorded key's path ends at its final ?, and here the reader cuts the linked target at its first. K is not discarded: requireResolved passes originalId = K (CommonJS.ts:133, :139), and K reaches both fetch sites as originalSpecifier (ModuleLoader.cpp:767, :797, :1545). A fix through originalSpecifier at those two sites is possible, but it is a change beyond that shared reader change, as recording R or splitting R at its final ? would be. The twin is that official read in the cap's own layout: createRequire inside q?y, then require(\"./m.js\"); the cap's error class and message are compared with its error. Official Bun has no table and no hook, so calls and tableCalls stay [], and the rest of the cap's record keeps its fail-first values: exit code 0, empty stderr, no signal, result null, and error code, requireStack, specifier, referrer, stack, sourceURL and position null.",
  provenance: "ec7477ab Design 4; 826d3caf point 2; e256c4cf posted gate, first trigger; f1102df3 (INFRA-7799's architect): the twin, and official Bun 1.4.5+a7733435c's record of this layout, one fresh process a line: require(\"./m.js\") from createRequire inside q?y, inside link or inside real/q?x, and an import or require of <dir>/link/m.js, each throw BuildMessage ENOENT reading \"<dir>/real/q\"; an import or require of <dir>/q?y/m.js or ./q?y/m.js throws ResolveMessage Cannot find module. Trace: member19-post-42mn8-short-designs-md@v1 section 6. Fail-first: saved run m19-6kkfg-corrected-suites-wi_s83wy, rf-matrix/records/record-matrix/103143360-1798356195000/rf/question-directory/link-under-q?y-to-target-under-q?x/require.{verdict,cap,twin}.json (the verdict fails on result, error); the 42mn8 release run commit10-suite/release-rf-matrix/records/record-matrix/103147456-1798374026111 holds the same cap record.",
  record: {
    result: null,
    error: { code: null, requireStack: null, specifier: null, referrer: null, stack: null, sourceURL: null, position: null },
    calls: [],
    tableCalls: [],
  },
};
for (const [name, layout] of Object.entries(RF_QUESTION))
  for (const route of RF_ROUTES) {
    const { pathMap, ...rest } = layout;
    const ownLayout = name === "link-to-target-under-q?x" && route === "require";
    const limit = name === "link-under-q?y-to-target-under-q?x" && route === "require";
    rfAdd({ id: `question-directory/${name}/${route}`, route, ...rest,
      ...(ownLayout ? { ownLayout } : limit ? { limit: RF_QUESTION_REQUIRE_LIMIT } : { pathMap }) });
  }

// The package type through a link: a commonjs answer whose module.exports carries __esModule, read through a link in
// a type: commonjs package to r.cjs in a directory q?x of a type: module package, the answer handing no namespace;
// `load` leaves a module that it published, marked loaded, or nothing in Bun's require map.
const RF_MARKED =
  'Object.defineProperty(exports, "__esModule", { value: true });\nexports.default = "chosen";\nexports.named = 1;\n';
const RF_MARKED_FILE = `globalThis.evaluations = (globalThis.evaluations ?? 0) + 1;\n${RF_MARKED}`;
for (const route of ["import", "esm-require"] as const)
  for (const leave of ["published", "nothing"] as const)
    rfAdd({
      id: `package-type/commonjs-answer-through-link-to-q?x/${route}/${leave}`,
      route: "cjs-answer",
      files: {
        "link/package.json": rfPkg("link", "commonjs"),
        "real/package.json": rfPkg("real", "commonjs"),
        "real/qx/package.json": rfPkg("qx", "module"),
        "real/qx/r.cjs": RF_MARKED_FILE,
        "how.json": JSON.stringify(route),
      },
      links: { "link/r.cjs": "real/qx/r.cjs" },
      at: "link/r.cjs",
      capFiles: { "real/q?x/package.json": rfPkg("qx", "module"), "real/q?x/r.cjs": RF_MARKED_FILE },
      capLinks: { "link/r.cjs": "real/q?x/r.cjs" },
      leave,
      pathMap: [["<dir>/real/qx/r.cjs", "<dir>/link/r.cjs"]],
    });

// Loader selection at a symlinked path, one cell per native rule.
const RF_XYZ_BODY = "globalThis.ran.push(typeof arguments);\nmodule.exports = { body: true };\n";
for (const [name, link, target] of [
  ["xyz-link-to-js", "link/m.xyz", "real/m.js"],
  ["js-link-to-xyz", "link/m.js", "real/m.xyz"],
] as const)
  for (const handler of [".xyz", null])
    rfAdd({
      id: `loader-rule/${handler ? "extension-handler" : "unknown-extension"}/${name}/require`,
      route: "require",
      files: {
        "link/package.json": rfPkg("link", null),
        "real/package.json": rfPkg("real", null),
        [target]: RF_XYZ_BODY,
      },
      links: { [link]: target },
      at: link,
      handler,
    });
// compileCommonJS compiles under the key with the loader it is given, or with a null loader the loader map's pick for
// the key's plain path, never the extension registry (loader.d.ts, compileCommonJS); the twin is Bun's own require of
// a file of that loader's extension holding the same text.
const RF_TS_SOURCE = "const n: number = 1;\nmodule.exports = { n: n + 1 };\n";
for (const [name, loader, twinAt, capHandler, key] of [
  ["explicit-ts", "ts", "t/m.ts", false, null],
  ["explicit-js", "js", "t/m.js", false, null],
  ["null-loader", null, "t/m.ts", false, null],
  ["null-loader-with-a-ts-extension-handler", null, "t/m.ts", true, null],
  ["null-loader-of-a-raw-key", null, "t/m.ts", false, "link/m.ts?raw"],
] as const)
  rfAdd({
    id: `loader-rule/compileCommonJS/${name}`,
    route: "compile",
    files: { "link/package.json": rfPkg("link", null), "real/m.js": RF_TS_SOURCE, [twinAt]: RF_TS_SOURCE },
    links: { "link/m.ts": "real/m.js" },
    at: "link/m.ts",
    ...(key ? { key, queries: ["raw"] } : {}),
    compile: { source: RF_TS_SOURCE, loader, twinAt, capHandler },
    // The twin's file stands for the key, whose plain path Bun names in messages (loader.d.ts, registerLoad).
    pathMap: [[`<dir>/${twinAt}`, "<dir>/link/m.ts"]],
  });
for (const route of ["import", "require"] as const)
  for (const flags of [[], ["--preserve-symlinks"]])
    rfAdd({
      id: `loader-rule/hook-answer-loader/d.json-to-m.js${flags.length ? "/preserve-symlinks" : ""}/${route}`,
      route,
      flags,
      files: rfPackages("module", "module", "m.js"),
      links: { "link/d.json": "real/m.js" },
      at: "link/d.json",
      hook: { contents: '{ "from": "hook" }', loader: "json" },
    });

// A key whose resolution returns its own plain path unchanged, which counts as resolved: a file with no link, in a
// type: commonjs package, and one in a directory whose name holds `?`.
for (const route of RF_ROUTES) {
  rfAdd({
    id: `unchanged-resolution/plain-file/${route}`,
    route,
    files: { "real/package.json": rfPkg("real", "commonjs"), "real/m.js": rfNeutral },
    links: {},
    at: "real/m.js",
  });
  rfAdd({
    id: `unchanged-resolution/file-under-q?x/${route}`,
    route,
    files: { "qx/package.json": rfPkg("q", "commonjs"), "qx/m.js": rfNeutral },
    links: {},
    at: "qx/m.js",
    capAt: "q?x/m.js",
    capFiles: { "q?x/package.json": rfPkg("q", "commonjs"), "q?x/m.js": rfNeutral },
    pathMap: [["<dir>/qx/", "<dir>/q?x/"]],
  });
}

// A link whose hook or table answers text with no loader: the twin's hook answers the same; the twin of a table
// answer is the target file holding the answered text.
const RF_TEXTS: Record<string, { target: string; at: string; text: string }> = {
  "d.json-to-m.js": {
    target: "m.js",
    at: "link/d.json",
    text: 'globalThis.ran.push("answered");\nexport default "answered";\n',
  },
  "m.js-to-d.json": { target: "d.json", at: "link/m.js", text: '{ "from": "answer" }\n' },
};
for (const [name, link] of Object.entries(RF_TEXTS))
  for (const by of ["hook", "table"] as const)
    for (const route of ["import", "require"] as const)
      for (const flags of [[], ["--preserve-symlinks"]])
        rfAdd({
          id: `answer-without-loader/${by}/${name}${flags.length ? "/preserve-symlinks" : ""}/${route}`,
          route,
          flags,
          files: rfPackages("module", "module", link.target, by === "table" ? link.text : rfNeutral),
          capFiles: { [`real/${link.target}`]: rfNeutral },
          links: { [link.at]: `real/${link.target}` },
          at: link.at,
          ...(by === "hook" ? { hook: { contents: link.text } } : { table: { contents: link.text } }),
        });

// The request query (N3): N's own `P?raw` loads text; the cap's key K = P?raw is a key of a load that registered the
// query `raw`, whose `load` answers null; a symlink reached with that query; a path whose directory name holds a literal
// `?raw`, which stays path data, compared with the same layout without it; a type attribute and an explicit loader,
// each over the query.
const RF_RAW_FILES = {
  "package.json": "{}",
  "d.json": '{ "from": "file" }\n',
  "m.js": rfNeutral,
  "c.toml": 'from = "file"\n',
  "real/d.json": '{ "from": "real" }\n',
  "real/m.js": rfNeutral,
};
for (const file of ["d.json", "m.js"])
  for (const route of ["import", "require"] as const)
    rfAdd({
      id: `query/keyed-raw/${file}/${route}`,
      route,
      files: RF_RAW_FILES,
      links: {},
      at: `${file}?raw`,
      key: `${file}?raw`,
      queries: ["raw"],
    });
for (const [link, target] of [
  ["link.json", "real/d.json"],
  ["link.js", "real/m.js"],
] as const)
  for (const route of ["import", "require"] as const)
    rfAdd({
      id: `query/symlink-raw/${link}/${route}`,
      route,
      files: RF_RAW_FILES,
      links: { [link]: target },
      at: `${link}?raw`,
      key: `${link}?raw`,
      queries: ["raw"],
    });
for (const route of ["import", "require-step"] as const)
  rfAdd({
    id: `query/literal-raw-directory/${route}`,
    route,
    files: { "package.json": "{}", "qraw/m.js": rfNeutral },
    links: {},
    at: "qraw/m.js",
    capAt: "q?raw/m.js",
    capFiles: { "q?raw/m.js": rfNeutral },
    pathMap: [["<dir>/qraw/", "<dir>/q?raw/"]],
  });
for (const [file, attr] of [
  ["d.json", "json"],
  ["c.toml", "toml"],
] as const)
  rfAdd({
    id: `query/type-attribute-over-raw/${file}/import`,
    route: "import",
    files: RF_RAW_FILES,
    links: {},
    at: `${file}?raw`,
    key: `${file}?raw`,
    queries: ["raw"],
    attr,
  });
// requireUnderKey given an explicit loader: its twin is Bun's own require of the plain path, whose extension gives
// that loader.
rfAdd({
  id: "query/explicit-loader-over-raw/d.json/require-step",
  route: "require-step",
  files: RF_RAW_FILES,
  links: {},
  at: "d.json",
  key: "d.json?raw",
  queries: ["raw"],
  stepLoader: "json",
});

const RF_CHILD = String.raw`
import Module, { createRequire } from "node:module";
import { readFileSync, symlinkSync } from "node:fs";
${OBSERVER}
const c = JSON.parse(readFileSync(import.meta.dir + "/cell.json", "utf8"));
const dir = import.meta.dir;
const require = createRequire(import.meta.url);
const rel = value =>
  JSON.parse(JSON.stringify(value ?? null, (_, v) => (typeof v === "string" ? v.replaceAll(dir, "<dir>") : v)));
function describe(value) {
  if (value === undefined) return "[undefined]";
  if (typeof value === "function") return "[function]";
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Uint8Array) return { bytes: value.length };
  try {
    return { json: JSON.parse(JSON.stringify(value)) };
  } catch {
    return "[not serializable]";
  }
}
for (const [link, target] of Object.entries(c.links)) symlinkSync(dir + "/" + target, dir + "/" + link);
const at = dir + "/" + c.at;
const key = dir + "/" + c.key;
const written = "./" + c.written;
const kindOf = value => (Object.prototype.toString.call(value) === "[object Module]" ? "ES module" : "CommonJS module");
const calls = [];
const tableCalls = [];
const tableServed = [];
globalThis.ran = [];
globalThis.evaluations = 0;
let L = null;
if (c.cap) {
  L = await import("bun:loader");
  L.registerLoad({
    queries: c.queries,
    boundModule: { default: {} },
    resolve(specifier, referrer, type) {
      tableCalls.push({ fn: "resolve", specifier, type });
      return specifier === written ? { key } : null;
    },
    load(k, user, n) {
      tableCalls.push({ fn: "load", key: k, text: n, user: user ? (user.loader ?? "decision") : null });
      const target = c.links[c.at];
      const targetKey = target ? dir + "/" + target + key.slice(key.lastIndexOf("?")) : null;
      if (k !== key && !(c.table && k === targetKey)) return null;
      if (c.table) {
        tableServed.push({ key: k, contents: c.table.contents });
        return c.table.loader ? { contents: c.table.contents, loader: c.table.loader } : { contents: c.table.contents };
      }
      if (c.leave) return commonjsAnswer();
      return null;
    },
    require: k => createRequire(k.slice(0, k.lastIndexOf("?"))),
    compiled(k, n) {
      tableCalls.push({ fn: "compiled", key: k, text: n });
    },
    keyOf: () => null,
    builtin: () => false,
  });
}
if (c.hook)
  Bun.plugin({
    name: "answers the link",
    setup(build) {
      build.onLoad({ filter: /\/(link\/d\.json|link\/m\.js|real\/m\.js|real\/d\.json)$/ }, args => {
        calls.push({ hook: args.path });
        return c.hook.loader ? { contents: c.hook.contents, loader: c.hook.loader } : { contents: c.hook.contents };
      });
    },
  });
if (c.handler && !c.compile)
  Module._extensions[c.handler] = function (module, filename) {
    calls.push({ handler: c.handler, filename });
    module.exports = { handled: c.handler };
  };
// The loader's own module of the key, published before it runs the body, or none.
let placed = null;
function commonjsAnswer() {
  const path = at;
  let exports;
  if (c.leave === "published") {
    let module = require.cache[key];
    if (!module) {
      module = new Module(key);
      module.filename = path;
      module.id = key;
      require.cache[key] = module;
    }
    module.loaded = true;
    new Function("module", "exports", readFileSync(path, "utf8"))(module, module.exports);
    exports = module.exports;
    placed = module;
  } else {
    const module = { exports: {} };
    new Function("module", "exports", readFileSync(path, "utf8"))(module, module.exports);
    exports = module.exports;
  }
  return { loader: "commonjs", exports };
}
const entry = dir + "/e.mjs" + (c.cap ? "?" + c.queries[0] : "");
const viaEntry = ns => ({ ran: globalThis.ran, names: Object.keys(ns), default: describe(ns.default) });
// A key whose plain path holds "?" is split at its final "?" only once it is recorded, as a key given to a bun:loader
// function is (loader.d.ts, registerLoad); a direct request of it needs that first.
if (c.cap && c.record) L.runText(key, 1);
async function request() {
  switch (c.route) {
    case "import":
      if (!c.viaEntry) return viaEntry(await import(c.cap ? key : at, c.attr ? { with: { type: c.attr } } : undefined));
      return viaEntry((await import(entry)).ns);
    case "esm-require":
      return viaEntry(require(entry).ns);
    case "require": {
      // Bun's own require cuts a path that holds "?" at its first "?" and stops at the resolve, so a limit's twin
      // requires the link by its name from inside its directory, which reaches Bun's own read of the link's target.
      const name = at.lastIndexOf("/");
      const value = c.cap || c.requestKey ? require(key)
        : c.limit ? createRequire(at.slice(0, name) + "/caller.js")("./" + at.slice(name + 1))
        : require(at);
      return { ran: globalThis.ran, kind: kindOf(value), value: describe(value) };
    }
    // requireUnderKey refuses a file's own CommonJS body, so this route compares the kind of module each gives; with
    // an explicit loader the step gives a value, which is compared too.
    case "require-step": {
      if (!c.cap) {
        const value = require(at);
        return c.stepLoader ? { kind: kindOf(value), value: describe(value) } : { kind: kindOf(value) };
      }
      try {
        const value = L.requireUnderKey(key, c.stepLoader ? { loader: c.stepLoader } : L.requireStep(at));
        return c.stepLoader ? { kind: kindOf(value), value: describe(value) } : { kind: kindOf(value) };
      } catch (error) {
        if (!/: Bun compiles it as a CommonJS module$/.test(error?.message)) throw error;
        return { kind: "CommonJS module" };
      }
    }
    case "compile": {
      if (!c.cap) return { value: describe(require(dir + "/" + c.compile.twinAt)) };
      if (c.compile.capHandler)
        Module._extensions[".ts"] = function () {
          throw new Error("the extension registry was asked");
        };
      const compiled = L.compileCommonJS({ key, source: c.compile.source, loader: c.compile.loader, reach: "require", wrapper: null });
      const module = { exports: {} };
      compiled.fn.call(module.exports, module.exports, require, module, at, dir);
      return { value: describe(module.exports) };
    }
    case "cjs-answer": {
      const how = JSON.parse(readFileSync(dir + "/how.json", "utf8"));
      const ns = how === "import" ? (await import(entry)).ns : require(entry).ns;
      const required = c.cap ? require.cache[key]?.exports : require(at);
      const cacheKey = c.cap ? key : require.resolve(at);
      const cached = require.cache[cacheKey];
      return {
        namespace: Object.keys(ns).map(name => [name, describe(ns[name]), ns[name] === required]),
        required: describe(required),
        cache: cached ? { id: cached.id, filename: cached.filename, loaded: cached.loaded, exportsAreRequired: cached.exports === required, children: cached.children.length } : null,
        evaluations: globalThis.evaluations,
        ...(c.cap ? { same: placed === null || require.cache[key] === placed } : {}),
      };
    }
  }
}
let result = null;
let error = null;
try {
  result = await request();
} catch (thrown) {
  error = describeError(thrown);
}
console.log(JSON.stringify({ record: rel({ result, error, calls, tableCalls, ...(c.table ? { tableServed } : {}) }) }));
`;

// The cap's key and written specifier, and each child's files.
function rfConfig(cell: RfCell, cap: boolean, requestKey = false) {
  const capAt = cell.capAt ?? cell.at;
  const queries = cell.queries ?? [Q];
  const viaEntry =
    cell.route === "esm-require" || cell.route === "cjs-answer" || (cell.route === "import" && !cell.key);
  const key = cell.key ?? `${capAt}?${queries[0]}`;
  const own = cap || !!cell.ownLayout || !!cell.limit;
  return {
    ...cell,
    cap,
    requestKey,
    at: own ? capAt : cell.at,
    key,
    written: capAt,
    links: own ? (cell.capLinks ?? cell.links) : cell.links,
    queries,
    flags: cell.flags ?? [],
    hook: cell.hook ?? null,
    table: cell.table ?? null,
    handler: cell.handler ?? null,
    viaEntry,
    record: !viaEntry && key.slice(0, key.lastIndexOf("?")).includes("?"),
  };
}
function rfFiles(cell: RfCell, cap: boolean, requestKey = false): Record<string, string> {
  const config = rfConfig(cell, cap, requestKey);
  const from = `./${config.at}`;
  const attr = cell.attr ? ` with { type: ${JSON.stringify(cell.attr)} }` : "";
  return {
    ...cell.files,
    ...(cap || cell.ownLayout || cell.limit ? cell.capFiles : {}),
    "e.mjs": `import * as ns from ${JSON.stringify(from)}${attr};\nexport { ns };\n`,
    "cell.json": JSON.stringify(config),
    [`${cap ? "cap" : "twin"}.mjs`]: RF_CHILD,
  };
}
/** One RF cell's exact child files for each role; it builds text only. */
export function rfRecipe(id: string) {
  const cell = rfCells.find(cell => cell.id === id);
  if (!cell) throw new Error(`Unknown rf cell: ${id}`);
  return {
    cap: rfFiles(cell, true), twin: rfFiles(cell, false),
    ...(cell.ownLayout ? { namesTwin: rfFiles(cell, false, true) } : {}),
  };
}

function rfWant(cell: RfCell, twin: Record<string, unknown>) {
  const { tableCalls: _tableCalls, tableServed: _tableServed, ...want } = structuredClone(twin);
  const config = rfConfig(cell, true);
  const roles = [
    { native: "<dir>/e.mjs", keyed: `<dir>/e.mjs?${config.queries[0]}` },
    { native: `<dir>/${cell.at}`, keyed: `<dir>/${config.key}` },
  ];
  const mapped = (value: unknown) => {
    if (typeof value !== "string") return value;
    let path = value;
    for (const [from, to] of cell.pathMap ?? []) if (path.startsWith(from)) path = to + path.slice(from.length);
    return path;
  };
  if (Array.isArray(want.calls))
    want.calls = want.calls.map(call => ({
      ...call,
      ...(call.hook === undefined ? {} : { hook: mapped(call.hook) }),
      ...(call.filename === undefined ? {} : { filename: mapped(call.filename) }),
    }));
  if (cell.route === "cjs-answer" && want.result && typeof want.result === "object") {
    const result = want.result as Record<string, unknown>;
    result.same = true;
    if (result.cache && typeof result.cache === "object") {
      const cache = result.cache as Record<string, unknown>;
      const nativeFilename = cache.filename;
      cache.filename = `<dir>/${config.at}`;
      if (cell.leave === "published" || cache.id === nativeFilename) cache.id = `<dir>/${config.key}`;
    }
  }
  if (want.error && typeof want.error === "object") {
    const error = { ...want.error } as Record<string, unknown>;
    if (cell.compile && typeof error.message === "string") {
      const aggregate = /^(\d+ errors? building )"([^"]+)"$/.exec(error.message);
      if (aggregate?.[2] === `<dir>/${cell.compile.twinAt}`)
        error.message = `${aggregate[1]}"${mapped(aggregate[2])}"`;
    }
    if (cell.id === "loader-rule/compileCommonJS/explicit-js")
      error.stack = mapStack(error.stack, stack => {
        const lines = stack.split("\n");
        const aggregate = /^(AggregateError: \d+ errors? building )"([^"]+)"$/.exec(lines[0]);
        if (aggregate?.[2] === `<dir>/${cell.compile!.twinAt}`)
          lines[0] = `${aggregate[1]}"${mapped(aggregate[2])}"`;
        return lines.join("\n");
      });
    for (const field of ["referrer", "sourceURL"]) if (field in error) error[field] = mapped(error[field]);
    if (error.position && typeof error.position === "object" && "file" in error.position)
      error.position = { ...error.position, file: mapped(error.position.file) };
    // A request of a link runs its target, which the load names by its real path with the load's query (6d8798f1).
    const target = config.links[config.at] ?? config.links[config.at.slice(0, config.at.lastIndexOf("?"))];
    const query = config.key.slice(config.key.lastIndexOf("?"));
    const targetNames = new Map(target ? [[`<dir>/${target}`, `<dir>/${target}${query}`]] : []);
    const loader = cell.hook?.loader ?? cell.table?.loader ?? cell.attr ?? mfLoader(target ?? config.at);
    want.error = expectedError(codeFileNamed(error, targetNames, !["json", "toml", "text"].includes(loader)), roles);
  }
  return want;
}
// loader.d.ts: `load` is asked only for a request with no type attribute, each key's texts numbered from 1; `resolve`
// only for what the entry wrote. A direct request of a link's key is asked under the key of the path that Bun's own
// resolution gives, the target's (as the kept "which Bun's own resolution gives the target's key" cells have it).
function rfTableContract(cell: RfCell, calls: { fn: string; key?: string; text?: number; specifier?: string }[]) {
  const config = rfConfig(cell, true);
  const query = config.key.slice(config.key.lastIndexOf("?"));
  const keys = new Set([`<dir>/${config.key}`, `<dir>/e.mjs?${config.queries[0]}`]);
  const target = config.links[config.at] ?? config.links[config.at.slice(0, config.at.lastIndexOf("?"))];
  if (target) keys.add(`<dir>/${target}${query}`);
  const counts = new Map<string, number>();
  const wrong: unknown[] = [];
  for (const call of calls) {
    if (call.fn === "resolve") {
      if (!config.viaEntry || call.specifier !== `./${config.written}`) wrong.push(call);
      continue;
    }
    if (call.fn !== "load") continue;
    const next = (counts.get(call.key!) ?? 0) + 1;
    counts.set(call.key!, next);
    if (!keys.has(call.key!) || call.text !== next || (call.key === `<dir>/${config.key}` && cell.attr))
      wrong.push(call);
  }
  return wrong;
}

type RfRecord = { result: unknown; error: Record<string, unknown> | null; calls: unknown[]; tableCalls: unknown[] };
// Behaviour from Bun's own require(P) of the cap's layout and names (the error message) from its require(K) (f97092c8).
function rfOwnLayoutWant(plain: RfRecord, names: ChildRun | undefined) {
  same("twin self-check", "names-twin.recorded", !!names?.record, true, "a native require(K) in the cap's own layout");
  same("twin self-check", "names-twin.exitCode", names!.exitCode, 0, "a clean exit");
  const keyed = names!.record as unknown as RfRecord;
  same("twin self-check", "names-twin.tableCalls", keyed.tableCalls, [], "no table");
  same("twin self-check", "names-twin.error.class", keyed.error?.class, plain.error?.class, "require(P)'s operation");
  const { tableCalls: _tableCalls, ...want } = structuredClone(plain);
  return want.error ? { ...want, error: { ...want.error, message: keyed.error!.message } } : want;
}
function rfJudge(cell: RfCell, twin: ChildRun, cap: ChildRun, names?: ChildRun) {
  same("twin self-check", "exit code", twin.exitCode, 0, "a clean exit");
  const t = twin.record as unknown as Record<string, unknown>;
  const k = cap.record as unknown as Record<string, unknown>;
  same("twin self-check", "table calls", t.tableCalls, [], "no table");
  if (cell.limit) return rfLimitJudge(cell, t as unknown as RfRecord, cap);
  const { tableCalls: _tableCalls, tableServed, ...got } = k;
  const want = cell.ownLayout ? rfOwnLayoutWant(t as unknown as RfRecord, names) : rfWant(cell, t);
  const unequal: Record<string, { cap: unknown; want: unknown }> = {};
  for (const path of differences(got, want)) {
    const parts = path.match(/[^.[\]]+/g) ?? [];
    const read = (record: unknown) =>
      parts.reduce<unknown>((at, part) => (at as Record<string, unknown> | undefined)?.[part], record);
    unequal[path] = { cap: read(got), want: read(want) };
  }
  if (cap.exitCode !== twin.exitCode) unequal.exitCode = { cap: cap.exitCode, want: twin.exitCode };
  if (cell.ownLayout && !Bun.deepEquals(k.tableCalls, t.tableCalls)) unequal.tableCalls = { cap: k.tableCalls, want: t.tableCalls };
  if (cap.stderr !== twin.stderr) unequal.stderr = { cap: cap.stderr, want: twin.stderr };
  const wrongCalls = rfTableContract(cell, k.tableCalls as { fn: string; key?: string; text?: number }[]);
  if (wrongCalls.length) unequal.tableCalls = { cap: wrongCalls, want: "loader.d.ts's resolve and load calls" };
  if (cell.table) {
    if (!Array.isArray(tableServed))
      unequal.tableServed = { cap: tableServed, want: "a recorded served table answer; new observation required" };
    else {
      if (tableServed.length !== 1)
        unequal.tableServed = { cap: tableServed, want: "exactly one intended table answer" };
      for (const [n, served] of tableServed.entries())
        if (served.contents !== cell.table.contents)
          unequal[`tableServed[${n}].contents`] = { cap: served.contents, want: cell.table.contents };
    }
  }
  if (cap.signalCode !== undefined && cap.signalCode !== null && cap.signalCode !== 0)
    unequal.signalCode = { cap: cap.signalCode, want: null };
  const fields = Object.keys(unequal);
  if (fields.length)
    throw new Unequal(
      "cap",
      fields.join(", "),
      Object.fromEntries(fields.map(field => [field, unequal[field].cap])),
      Object.fromEntries(fields.map(field => [field, unequal[field].want])),
      "twin",
    );
}
// The limit's record, with the error's class and message from Bun's own read in the cap's layout.
function rfLimitJudge(cell: RfCell, twin: RfRecord, cap: ChildRun) {
  same("twin self-check", "error", twin.error !== null, true, "an error from Bun's own read");
  rsCleanRun(cap);
  const { record } = cell.limit!;
  const error = { ...record.error, class: twin.error!.class, message: twin.error!.message };
  same("cap", "record", cap.record, { ...record, error }, "the limit's record and the twin's error class and message");
}

async function runRfCell(cell: RfCell) {
  const twinExe = await officialTwinExe();
  const [twin, cap, names] = await Promise.all([
    runChild(twinExe, rfFiles(cell, false), "twin", false, cell.flags),
    runChild(harness().bunExe(), rfFiles(cell, true), "cap", false, cell.flags),
    ...(cell.ownLayout ? [runChild(twinExe, rfFiles(cell, false, true), "twin", false, cell.flags)] : []),
  ]);
  await judgeRecorded("rf", cell.id, { twin, cap, ...(names ? { "names-twin": names } : {}) },
    () => rfJudge(cell, twin, cap, names), () => {
      same("twin self-check", "exitCode", twin.exitCode, 0);
      same("twin self-check", "tableCalls", twin.record?.tableCalls, []);
    });
}

export const rfMatrixCellList: readonly RfCell[] = rfCells;
export const rfMatrixDropped: readonly { combination: string; rule: string }[] = rfDropped;

/** Registers one test per RF cell of `routes`, named `rf matrix [<cell id>]`. */
export function rfMatrixCells(routes: readonly RfRoute[]) {
  for (const cell of rfCells)
    if (routes.includes(cell.route)) test.concurrent(`rf matrix [${cell.id}]`, () => runRfCell(cell), 60_000);
}

/** Registers one test per overlap cell and label control, named `overlap matrix [<cell id>]`. */
export function overlapMatrixCells() {
  for (const cell of overlapCells) test.concurrent(`overlap matrix [${cell.id}]`, () => runOverlapCell(cell), 60_000);
  for (const [cell, makings] of overlapLabelControls)
    test.concurrent(`overlap matrix [${cell.id}]`, () => runOverlapLabelControl(cell, makings), 60_000);
}

// ---------- A plain table's data answer to a `require` of a path whose ES module the loader already fetched ----------
//
// Cells named `stale data [<loader>]`. A static import of a path that a plain table's own data answer serves is fetched
// with its importer's other imports, and a module that runs before it requires the path; the table answers that
// `require` with text that does not parse. Its twin overwrites the file with that text before the `require`: Bun's own
// `require` binds the ES module that the loader already fetched, without reading the file, so it gets that module's
// namespace. The table is still asked for the `require`, and its answer gives way to that ES module before it is
// parsed, for data loaders and `code` alike. Bun's validator accepts no jsonc or text loader in an answer; xml is a
// data loader in official Bun 1.4.5, whose import of an XML file gives its parsed value.

const STALE_DATA: Record<string, { file: string; loader: string; valid: string; malformed: string }> = {
  json: { file: "v.json", loader: "json", valid: '{ "from": "table" }\n', malformed: '{ "from": \n' },
  toml: { file: "v.toml", loader: "toml", valid: 'from = "table"\n', malformed: "from = [\n" },
  yaml: { file: "v.yaml", loader: "yaml", valid: "from: table\n", malformed: "from: [\n" },
  xml: { file: "v.xml", loader: "xml", valid: "<from>table</from>\n", malformed: "<from>\n" },
  code: { file: "v.mjs", loader: "js", valid: 'export default { from: "table" };\n', malformed: "export default {\n" },
};

const STALE_CHILD = String.raw`
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const c = JSON.parse(readFileSync(import.meta.dir + "/cell.json", "utf8"));
const L = c.cap ? await import("bun:loader") : null;
const require = createRequire(import.meta.url);
const dir = import.meta.dir;
const id = dir + "/" + c.file;
const rel = value =>
  JSON.parse(JSON.stringify(value ?? null, (_, v) => (typeof v === "string" ? v.replaceAll(dir, "<dir>") : v)));
${OBSERVER}
const failure = error => ({ error: rel(describeError(error)) });
${SEE_IDENTITY}
const loads = [];
if (c.cap)
  L.setPlainTable({
    paths: new Set([id]),
    load(path, user) {
      loads.push({ path: rel(path), user });
      return { contents: loads.length === 1 ? c.valid : c.malformed, loader: c.loader };
    },
    resolve: () => null,
  });
const { ns } = await import("./parent.mjs");
see("namespace", ns);
const stale = globalThis.stale;
const required = "error" in stale ? failure(stale.error) : { value: rel(see("required", stale.value)) };
console.log(JSON.stringify({ record: { imported: { value: rel(ns.default) }, required, identity: identity(), loads } }));
`;
// Runs before the path's module, whose entry the loader fetched with parent.mjs's other imports.
const STALE_FIRST = String.raw`
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
if (process.env.HOOK_MATRIX_STACK_TRACE_LIMIT) Error.stackTraceLimit = Number(process.env.HOOK_MATRIX_STACK_TRACE_LIMIT);
const c = JSON.parse(readFileSync(import.meta.dir + "/cell.json", "utf8"));
const id = import.meta.dir + "/" + c.file;
if (!c.cap) writeFileSync(id, c.malformed);
try {
  globalThis.stale = { value: createRequire(import.meta.url)(id) };
} catch (error) {
  globalThis.stale = { error };
}
`;

async function runStaleDataCell(name: string) {
  const spec = STALE_DATA[name];
  const files = (role: "cap" | "twin") => ({
    [spec.file]: spec.valid,
    "first.mjs": STALE_FIRST,
    "parent.mjs": `import "./first.mjs";\nimport * as ns from "./${spec.file}";\nexport { ns };\n`,
    "cell.json": JSON.stringify({ ...spec, cap: role === "cap" }),
    [`${role}.mjs`]: STALE_CHILD,
  });
  const [twin, cap] = await Promise.all([
    runChild(await officialTwinExe(), files("twin"), "twin", false),
    runChild(harness().bunExe(), files("cap"), "cap", false),
  ]);
  await judgeRecorded("stale-data", name, { twin, cap }, () => staleDataJudge(name, twin, cap));
}
function staleDataJudge(name: string, twin: ChildRun, cap: ChildRun) {
    const spec = STALE_DATA[name];
    same("twin self-check", "exit code", twin.exitCode, 0, "a clean exit");
    same("cap", "exit code", cap.exitCode, 0, "a clean exit");
    same("twin self-check", "stderr", twin.stderr, "", "native empty stderr");
    same("cap", "stderr", cap.stderr, twin.stderr);
    const { record: t } = twin;
    same("twin self-check", "required", t?.identity, { "namespace~required": true }, "the fetched module's namespace");
    const loads = [
      { path: `<dir>/${spec.file}`, user: null },
      { path: `<dir>/${spec.file}`, user: null },
    ];
    same("cap", "record", cap.record, { ...t, loads });
}

/** Registers one test per stale-data cell, named `stale data [<loader>]`. */
export function staleDataCells() {
  for (const name of Object.keys(STALE_DATA)) test.concurrent(`stale data [${name}]`, () => runStaleDataCell(name));
}

// ---------- The observer's wrong-code control (K13) ----------
//
// Test named `observer control [K13: wrong code]`. Official Bun 1.4.5's import of an ES module whose static import
// names no file fails with ERR_MODULE_NOT_FOUND. A copy of that record that is right except for its `code`
// (MODULE_NOT_FOUND, `require`'s code) must fail the comparison on the code field alone, both where a family lists
// every unequal field and where it stops at the first one.

const K13_CHILD = String.raw`
${OBSERVER}
const dir = import.meta.dir;
let request;
try {
  await import(dir + "/e.mjs");
  request = { value: "loaded" };
} catch (error) {
  request = { error: describeError(error) };
}
console.log(JSON.stringify({ record: { request } }, (_, v) => (typeof v === "string" ? v.replaceAll(dir, "<dir>") : v)));
`;

async function runWrongCodeControl() {
  const twin = await runChild(
    await officialTwinExe(),
    { "e.mjs": 'import "./m.mjs";\n', "twin.mjs": K13_CHILD },
    "twin",
    false,
  );
  const record = twin.record as unknown as { request: { error: ErrorRec } } | null;
  const wrong = record && { request: { error: { ...record.request.error, code: "MODULE_NOT_FOUND" } } };
  await judgeRecorded("observer", "K13-wrong-code", { twin }, () => {
    same("twin self-check", "exit code", twin.exitCode, 0, "a clean exit");
    same(
      "twin self-check",
      "request",
      { error: Object.fromEntries(Object.entries(record!.request.error).filter(([key]) => !["stack", "sourceURL", "position"].includes(key))) },
      {
        error: {
          class: { constructor: "ResolveMessage", name: "ResolveMessage" },
          message: "Cannot find module './m.mjs' imported from <dir>/e.mjs",
          code: "ERR_MODULE_NOT_FOUND",
          requireStack: "[undefined]",
          specifier: "./m.mjs",
          referrer: "<dir>/e.mjs",
        },
      },
      "Bun's own import failure",
    );
    same("cap", "unequal fields", differences(wrong, record), ["request.error.code"], "the code field alone");
    const step = (error: ErrorRec) => ({ outcome: "rejection", error: { ...error, is: [] } }) as unknown as StepRec;
    const first = (() => {
      try {
        compareRefusal("step[request]", step(wrong!.request.error), step(record!.request.error));
      } catch (error) {
        if (error instanceof Unequal) return error.field;
        throw error;
      }
      return null;
    })();
    same("cap", "first unequal field", first, "step[request].error.code", "the code field alone");
  });
}

const DEBUG_EXEMPT_LISTED_ID = "S12-step-underkey/hook/settled/null";
const DEBUG_EXEMPT_UNLISTED_ID = "S12-step-underkey/hook/pending/null";
const DEBUG_EXEMPT_CONTROLS: Record<string, { id: string; frames: string[]; native: boolean; exempt: boolean }> = {
  "observer/debug-exempt-harness-located-frame": {
    id: DEBUG_EXEMPT_LISTED_ID,
    frames: ["at anonymous (unknown)", "at requireStep (unknown)", "at <anonymous> (<dir>/harness.mjs:807:79)",
      "at <anonymous> (native:53:27)"],
    native: false,
    exempt: false,
  },
  "observer/debug-exempt-unlisted-id": {
    id: DEBUG_EXEMPT_UNLISTED_ID,
    frames: ["at anonymous (unknown)", "at <anonymous> (native:53:27)", "at require (unknown)"],
    native: true,
    exempt: false,
  },
  "observer/debug-exempt-native-listed": {
    id: DEBUG_EXEMPT_LISTED_ID,
    frames: ["at unknown", "at anonymous (unknown)", "at <anonymous> (native:53:27)", "at require (unknown)"],
    native: true,
    exempt: true,
  },
};
function debugExemptControl(id: string) {
  const control = DEBUG_EXEMPT_CONTROLS[id];
  const error = (frames: string[], sourceURL: string | null) => ({
    class: { constructor: "TypeError", name: "TypeError" },
    message: "onLoad() expects an object returned",
    code: null, requireStack: null, specifier: null, referrer: null, is: [],
    stack: ["TypeError: onLoad() expects an object returned", ...frames,
      "at syncStep (<dir>/harness.mjs:685:13)", "at main (<dir>/harness.mjs:958:10)"].join("\n    "),
    sourceURL,
    position: null,
  });
  const twin = { steps: [{ error: error(["at anonymous (unknown)"], "<dir>/harness.mjs") }] };
  const cap = { steps: [{ error: error(control.frames, null) }] };
  using dir = harness().tempDir("debug-exempt-control", {
    "release.json": JSON.stringify([`rv11:${DEBUG_EXEMPT_LISTED_ID}`, `rs:${DEBUG_EXEMPT_UNLISTED_ID}`]),
  });
  const { failure } = recordedFailure({}, () => {
    same("cap", "native top located frame", topFrameIsNative(cap.steps[0].error.stack), control.native);
    same("cap", "unequal fields", differences(cap, twin), control.exempt ? [] : ["steps[0].error.sourceURL"],
      control.exempt ? "the exempt debug sourceURL" : "the compared debug sourceURL");
  }, undefined, {
    debug: true,
    releaseDiagnosticsPassed: releaseDiagnosticsPassedFor("rv11", control.id, join(String(dir), "release.json")),
  });
  if (failure) throw failure;
}
const OBSERVER_QUERY_IDS = [
  "observer/plain-importer-missing-query", "observer/source-written-query-erased",
  "observer/R13-dropped-plain-message", "observer/R13-live-plain-message", "observer/R14-keyed-hook-path",
  ...Object.keys(DEBUG_EXEMPT_CONTROLS),
];
function queryCorruptionControl(id: string) {
  if (Object.hasOwn(DEBUG_EXEMPT_CONTROLS, id)) return debugExemptControl(id);
  if (id === "observer/R14-keyed-hook-path") {
    const cell = mfCells.find(cell => cell.id === "R14/present/none/onload-serves/one/none")!;
    const key = `<dir>/${cell.subject}?${Q}`;
    const want = { hooks: [{ hook: "onLoad", path: mfHookPath(cell, "onLoad", key) }] };
    same("cap", "live R14 hook path", want.hooks[0].path, `<dir>/${cell.subject}`);
    const wrong = { hooks: [{ hook: "onLoad", path: key }] };
    same("cap", "unequal fields", differences(wrong, want), ["hooks[0].path"]);
    return;
  }
  if (id.startsWith("observer/R13-")) {
    const dropped = id === "observer/R13-dropped-plain-message";
    const cell = recordCells.find(cell => cell.family === "own" && cell.route === "R13" &&
      cell.file === "subject.cjs" && cell.key === "made" && cell.state === "filled" &&
      cell.decision === "hook-pending" && !!recordConfig(cell, "cap").dropBefore === dropped)!;
    const plain = 'require() async module "<dir>/subject.cjs" is unsupported. use "await import()" instead.';
    const keyed = `require() async module "<dir>/subject.cjs?${Q}" is unsupported. use "await import()" instead.`;
    const want = { request: { error: { message: recordPendingMessage(cell, keyed) } } };
    same("cap", "requested-id message", want.request.error.message, keyed);
    const wrong = { request: { error: { message: plain } } };
    same("cap", "unequal fields", differences(wrong, want), ["request.error.message"]);
    return;
  }
  const role = { native: "<dir>/e.mjs", keyed: `<dir>/e.mjs?${Q}` };
  const native = {
    request: { error: {
      class: { constructor: "ResolveMessage", name: "ResolveMessage" },
      message: "Cannot find module './missing.mjs?v=1?omp-context=1' imported from <dir>/e.mjs",
      code: "ERR_MODULE_NOT_FOUND", requireStack: null,
      specifier: "./missing.mjs?v=1?omp-context=1", referrer: "<dir>/e.mjs",
    } },
  };
  const want = expectedDiagnostics(native, [role]);
  const wrong = structuredClone(want);
  const field = id.endsWith("plain-importer-missing-query") ? "referrer" : "specifier";
  wrong.request.error[field] = field === "referrer" ? role.native : "./missing.mjs?v=1";
  same("cap", "unequal fields", differences(wrong, want), [`request.error.${field}`], "the planted field alone");
  let failure: unknown;
  try {
    same("cap", `request.error.${field}`, wrong.request.error[field], want.request.error[field]);
  } catch (error) {
    failure = error;
  }
  same("cap", "rejected field", failure instanceof Unequal ? failure.field : null, `request.error.${field}`, "the exact corrupted field");
  same("cap", "native source-written query", want.request.error.specifier, "./missing.mjs?v=1?omp-context=1", "unchanged source text");
}
/** Registers the observer's native wrong-code control and its no-child query-corruption and debug-exemption controls. */
export function observerControlCells() {
  test.concurrent("observer control [K13: wrong code]", runWrongCodeControl);
  for (const id of OBSERVER_QUERY_IDS)
    test(id, () => queryCorruptionControl(id));
}

// ---------- Family MF: missing files ----------
//
// Cells named `missing-file matrix [<id>]`. A table maps a written specifier to a key K of a file under `sub/`, in one
// of six file states, by one of the request routes R1-R14; the twin is official Bun 1.4.5 with the written specifier
// in place of the table's mapping, and where only a table or a hook gives an answer for a file that exists, the twin's
// file holds the answered text. Each cell runs one child on the build under test and one on official Bun, and compares
// every request's outcome (its value, or its error as OBSERVER records it), the user hooks' calls, each module's body
// count, an owner's children and identity pairs. The twin's text changes in two ways: a keyed importer's plain path
// becomes its key (withForkReferrer), and a graph subject under a `?` directory, whose twin layout has no `?`, gets its
// physical path (pathMap). The table's calls have no native equal: for a request that the fork
// must reject at resolution (K an absolute file key, Bun's resolution of K's plain path and of the written specifier
// both failing), no `load`, `compiled`, `loadKey` or `onLoad` call follows the table's `resolve`.

const MF_CHILD = String.raw`
import Module, { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
${OBSERVER}
const dir = import.meta.dir;
const c = JSON.parse(readFileSync(dir + "/cell.json", "utf8"));
const L = c.cap ? await import("bun:loader") : null;
const Q = "omp-context=1";
const at = name => dir + "/" + name;
const keyOf = name => at(name) + "?" + Q;
const plainOf = key => (key.endsWith("?" + Q) ? key.slice(0, -Q.length - 1) : key);
const req = createRequire(at("main.mjs"));
// "K:<name>" is the name's key in the cap and its plain path in the twin, or its key in both with same; "P:<name>" the
// plain path; anything else is written as it is.
const ref = (x, same) =>
  x.startsWith("K:") ? (c.cap || same ? keyOf(x.slice(2)) : at(x.slice(2))) : x.startsWith("P:") ? at(x.slice(2)) : x;
for (const name of c.dirs) mkdirSync(at(name), { recursive: true });
for (const [link, target] of c.links) {
  mkdirSync(dirname(at(link)), { recursive: true });
  symlinkSync(at(target), at(link));
}
globalThis.bodies = {};
let ord = 0;
const events = [];
const event = (what, detail = {}) => events.push({ ord: ++ord, what, ...detail });
const requests = [];
const setup = [];
const setupRecords = [];
const requestEvent = name => event("request", { name, ...(c.requestBodyCounts ? { bodies: { ...globalThis.bodies } } : {}) });
if (c.observeFileLoads) globalThis.fileLoads = [];
const hookCalls = [];
const tableCalls = [];
const loadKeyCalls = [];
const unhandled = [];
const children = {};
const cacheKeys = {};
const seen = new Map();
process.on("unhandledRejection", error => unhandled.push(describeError(error)));
class HookError extends Error {}
HookError.prototype.name = "HookError";
class LoadError extends Error {}
LoadError.prototype.name = "LoadError";
class LoadKeyError extends Error {}
LoadKeyError.prototype.name = "LoadKeyError";
class ResolveError extends Error {}
ResolveError.prototype.name = "ResolveError";

function valueOf(value) {
  const visited = new Set();
  const plain = (v, depth) => {
    if (v === undefined) return "[undefined]";
    if (typeof v === "function") return "[function]";
    if (v === null || typeof v !== "object") return typeof v === "bigint" || typeof v === "symbol" ? String(v) : v;
    if (depth > 4 || visited.has(v)) return "[seen]";
    visited.add(v);
    const out = Array.isArray(v) ? [] : Object.prototype.toString.call(v) === "[object Module]" ? { "[namespace]": true } : {};
    for (const key of Object.keys(v)) {
      let field;
      try {
        field = v[key];
      } catch {
        field = "[throws]";
      }
      out[key] = plain(field, depth + 1);
    }
    return out;
  };
  return plain(value, 0);
}
// op.see names the request's value, or with op.seeAt one export of it, for the identity pairs.
function settle(name, outcome, op = {}) {
  const { raw, ...recorded } = outcome;
  const selected = op.setupRecordAt ? op.setupRecordAt.reduce((value, field) => value?.[field], raw) : raw;
  requests.push({ name, ...recorded, ...(c.requestBodyCounts ? {
    servedSetup: setupRecords.map(record => outcome.outcome === "value" &&
      selected !== null && typeof selected === "object" &&
      (selected === record.namespace || (record.default !== null && typeof record.default === "object" &&
        selected.default === record.default))),
  } : {}) });
  if (op.see && "raw" in outcome) seen.set(op.see, op.seeAt ? raw?.[op.seeAt] : raw);
  event("settled", { name });
}
function outcomeOf(fn) {
  try {
    const value = fn();
    if (value && typeof value.then === "function")
      return value.then(
        v => ({ outcome: "value", value: valueOf(v), raw: v }),
        error => ({ outcome: "rejection", error: describeError(error) }),
      );
    return { outcome: "value", value: valueOf(value), raw: value };
  } catch (error) {
    return { outcome: "throw", error: describeError(error) };
  }
}
async function request(name, fn, op) {
  requestEvent(name);
  settle(name, await outcomeOf(fn), op);
}
function identity() {
  const names = [...seen.keys()].sort();
  const pairs = {};
  for (let a = 0; a < names.length; a++)
    for (let b = a + 1; b < names.length; b++) pairs[names[a] + "~" + names[b]] = seen.get(names[a]) === seen.get(names[b]);
  return pairs;
}
function printRecord(exiting) {
  const record = {
    requests,
    setup,
    hooks: hookCalls,
    table: tableCalls,
    loadKeys: loadKeyCalls,
    bodies: globalThis.bodies,
    ...(c.observeFileLoads ? { fileLoads: globalThis.fileLoads } : {}),
    ...(c.observeCacheKeys ? { cacheKeys } : {}),
    children,
    unhandled,
    identity: identity(),
    events,
    exiting,
  };
  console.log(JSON.stringify({ record }, (_, v) => (typeof v === "string" ? v.replaceAll(dir, "<dir>") : v)));
}

const owners = {};
const owner = name => (owners[name] ??= req("./" + name));
const optionsOf = options =>
  options === undefined
    ? []
    : [JSON.parse(JSON.stringify(options), (_, v) => (v === "@dir" ? dir : typeof v === "string" && v.startsWith("@") ? at(v.slice(1)) : v))];

let drop = () => {};
function dropTable(where) {
  if (!c.cap) return;
  event("drop", { where });
  drop();
}
// An owned require of another specifier that the table maps to the same key, made inside the request.
function reenter(spec) {
  const outcome = outcomeOf(() => L.requireWithOwner(keyOf("o.cjs"), owner("o.cjs").require, spec, (k, load) => loadKeys.step(k, load)));
  delete outcome.raw;
  tableCalls.push({ fn: "inner", spec, ...outcome });
}
const MADE = new Error("made by resolve");
const loadKeys = {
  step: (k, load) => load.requireUnderKey(k, (type, referrer) => L.requireStep(plainOf(k), type, referrer)),
  "saved-step": (k, load) => load.requireUnderKey(k, (type, referrer) => L.requireStep(plainOf(k), type, referrer)),
  "throw-own": () => {
    throw new LoadKeyError("loadKey's own");
  },
  "throw-resolution": k => req(plainOf(k)),
  "make-target": (k, load) => {
    try {
      return loadKeys.step(k, load);
    } finally {
      writeFileSync(at(c.makeTarget), "");
      event("written", { path: c.makeTarget });
    }
  },
  value: () => ({ fromLoadKey: true }),
  reentry: (k, load) => {
    reenter(c.reentry);
    return loadKeys[c.loadKeyBase](k, load);
  },
  "drop-then": (k, load) => {
    dropTable("loadKey");
    return loadKeys[c.loadKeyBase](k, load);
  },
  made: () => {
    throw MADE;
  },
};
const loadKeyOf = mode => (k, load) => {
  loadKeyCalls.push(k);
  event("loadKey", { key: k });
  return loadKeys[mode](k, load);
};

const answerOf = h => ({ contents: h.contents, loader: h.loader });
// The change hook's own Bun.resolveSync runs the hooks again; that nested call answers nothing.
let changing = false;
// R13's hook holds the subject's fetch until the child dropped the table, then answers the file's own text.
const heldEntered = Promise.withResolvers();
const held = Promise.withResolvers();
let preResolving = false;
function onResolve(h, args) {
  const role = preResolving && h.mode === "observe" ? "pre-resolution" : h.role;
  hookCalls.push({ hook: "onResolve", path: args.path, importer: args.importer ?? null, role });
  event("onResolve", { path: args.path, importer: args.importer ?? null, role });
  switch (h.mode) {
    case "observe":
      return undefined;
    case "drop":
      if (!h.dropPath || args.path === h.dropPath) dropTable("onResolve");
      return undefined;
    case "throw":
      throw new ({ HookError, ResolveError }[h.error ?? "HookError"])(h.message ?? "onResolve threw");
    case "invalid":
      return { path: 42 };
    case "terminate":
      event("terminating");
      printRecord(true);
      process.exit(7);
    case "namespace":
      return { namespace: h.namespace, path: h.path };
    case "change": {
      if (changing) return undefined;
      changing = true;
      try {
        const path = at(h.path);
        try {
          Bun.resolveSync(path, dir);
          event("resolved", { in: "onResolve" });
        } catch {
          event("unresolved", { in: "onResolve" });
        }
        if (existsSync(path)) {
          rmSync(path);
          event("changed", { how: "deleted" });
        } else {
          writeFileSync(path, h.contents);
          event("changed", { how: "created" });
        }
        return { path };
      } finally {
        changing = false;
      }
    }
    case "create":
      if (!existsSync(at(h.path))) {
        writeFileSync(at(h.path), h.contents);
        event("changed", { how: "created" });
      }
      return undefined;
    default:
      return { path: at(h.path) };
  }
}
let activeLoadFailure = null;
let loadFailureCalls = 0;
let nestedLoad = false;
function onLoad(h, args) {
  hookCalls.push({ hook: "onLoad", path: args.path, namespace: args.namespace, role: h.role });
  event("onLoad", { path: args.path });
  const mode = h.mode === "controlled" ? activeLoadFailure : h.mode;
  const failure = () => {
    const ErrorClass = { HookError, LoadError, LoadKeyError, ResolveError }[h.error ?? (h.role === "stand-in" ? "LoadError" : "HookError")];
    return new ErrorClass((h.message ?? "onLoad failed") + (h.mode === "controlled" ? ":" + ++loadFailureCalls : ""));
  };
  switch (mode) {
    case "throw":
      throw failure();
    case "invalid-answer":
      return { loader: "invalid-loader", contents: h.contents };
    case "getter-throws":
      return { get contents() { throw failure(); }, loader: "js" };
    case "reject":
      return Promise.reject(failure());
    case "pending-reject":
      return (async () => {
        await null;
        throw failure();
      })();
    case "nested":
      if (nestedLoad) throw failure();
      nestedLoad = true;
      try {
        settle("nested", outcomeOf(() => req(c.cap ? keyOf(h.path) : at(h.path))));
      } finally {
        nestedLoad = false;
      }
      return answerOf(h);
    case null:
      return answerOf(h);
    case "pending":
      return (async () => {
        await null;
        return answerOf(h);
      })();
    case "held":
      heldEntered.resolve();
      return held.promise.then(() => ({ contents: readFileSync(plainOf(args.path), "utf8"), loader: h.loader }));
    default:
      return answerOf(h);
  }
}
for (const [extension, kind] of Object.entries(c.extensions)) {
  const saved = Module._extensions[extension];
  Module._extensions[extension] = function (module, filename) {
    hookCalls.push({ hook: "extension", path: filename, role: "user" });
    if (kind === "saved") return saved.call(this, module, filename);
    globalThis.bodies.handler = (globalThis.bodies.handler ?? 0) + 1;
    module.exports = { handled: readFileSync(filename, "utf8") };
  };
}
if (c.hooks.length)
  Bun.plugin({
    name: "missing-file matrix",
    setup(build) {
      for (const h of c.hooks) {
        const options = { filter: new RegExp(h.filter), ...(h.in ? { namespace: h.in } : {}) };
        if (h.hook === "onResolve") build.onResolve(options, args => onResolve(h, args));
        else build.onLoad(options, args => onLoad(h, args));
      }
    },
  });
for (const v of c.virtual)
  Bun.plugin({
    name: "missing-file matrix virtual",
    setup(build) {
      build.module(ref(v.name, true), () => ({ exports: v.exports, loader: "object" }));
    },
  });
if (c.cap && c.table) {
  const t = c.table;
  drop = L.registerLoad({
    queries: [Q],
    boundModule: { default: { bound: true } },
    resolve(specifier, referrer, type, user, mode) {
      tableCalls.push({ fn: "resolve", specifier, referrer, type, user, mode });
      event("table.resolve", { specifier });
      const a = t.map[specifier];
      if (!a) return null;
      if (a.drops) dropTable("resolve");
      if (a.throws) throw new ResolveError("resolve threw");
      if (a.publish) {
        writeFileSync(at(a.publish), t.text);
        event("written", { path: a.publish });
      }
      if (a.bound) return { boundModule: true };
      if (a.namespace) return { key: a.namespace };
      return a.key ? { key: keyOf(a.key) } : null;
    },
    load(key, user, text) {
      tableCalls.push({ fn: "load", key, user: user == null ? null : "decision", text });
      event("table.load", { key });
      if (plainOf(key) !== at(t.subject)) return user;
      switch (t.load) {
        case "null":
          return null;
        case "text":
          return { contents: t.text, loader: t.loader };
        case "object":
          return { exports: { from: "table" }, loader: "object" };
        case "commonjs":
          return { loader: "commonjs", exports: { from: "table" } };
        case "throw":
          throw new LoadError("load threw");
        case "reentry":
          reenter(c.reentry);
          return user;
        case "create-file":
          writeFileSync(plainOf(key), t.text);
          event("written", { path: t.subject });
          return user;
        case "register-provider":
          Bun.plugin({
            name: "late provider",
            setup(build) {
              build.module(key, () => ({ exports: { from: "late" }, loader: "object" }));
            },
          });
          event("registered");
          return user;
        default:
          return user;
      }
    },
    require(key) {
      tableCalls.push({ fn: "require", key });
      return createRequire(plainOf(key));
    },
    compiled(key, text, source, by, loader) {
      tableCalls.push({ fn: "compiled", key, text, by: by ?? null, loader: loader ?? null });
      event("table.compiled", { key });
    },
    builtin() {
      return false;
    },
    keyOf(path) {
      tableCalls.push({ fn: "keyOf", path });
      const target = t.keys?.[path.startsWith(dir + "/") ? path.slice(dir.length + 1) : path];
      return target ? keyOf(target) : null;
    },
  });
}

function start(op) {
  switch (op.op) {
    case "import":
      return () => (op.type ? import(ref(op.x, op.same), { with: { type: op.type } }) : import(ref(op.x, op.same)));
    case "require":
      return () => (op.type ? req(ref(op.x, op.same), { type: op.type }) : req(ref(op.x, op.same)));
    case "call":
      return async () => {
        const module = await import(ref(op.x));
        return op.arg === undefined ? module[op.fn]() : module[op.fn](op.arg);
      };
    case "raw":
      // An import() whose options N refuses before resolution (K6).
      return () => import(ref(op.x, op.same), op.options);
    case "owned":
      return () => {
        if (c.cap)
          return L.requireWithOwner(keyOf(op.owner), owner(op.owner).require, op.spec, loadKeyOf(op.loadKey), ...optionsOf(op.options));
        if (op.nativeKey) {
          // The owner's require.resolve gives onResolve hooks the owner's filename as importer, as the cap's owned request does.
          const hooksBefore = hookCalls.length;
          const resolvedWritten = owner(op.owner).require.resolve(op.spec, ...optionsOf(op.options));
          const requestedKey = keyOf(op.nativeKey);
          setup.push({
            op: "native-key-request", written: op.spec, owner: owner(op.owner).module.filename, resolvedWritten, requestedKey,
            onResolve: hookCalls.slice(hooksBefore).filter(call => call.hook === "onResolve"),
            ...(op.nativeDropStage ? { capDropStage: op.nativeDropStage } : {}),
          });
          if (op.nativeReentry) {
            const innerResolved = owner(op.owner).require.resolve(c.reentry, ...optionsOf(op.options));
            const inner = outcomeOf(() => owner(op.owner).require(requestedKey, ...optionsOf(op.options)));
            delete inner.raw;
            setup.push({ op: "native-reentry", written: c.reentry, owner: owner(op.owner).module.filename,
              resolvedWritten: innerResolved, requestedKey, ...inner });
          }
          return owner(op.owner).require(requestedKey, ...optionsOf(op.options));
        }
        return owner(op.owner).require(op.spec, ...optionsOf(op.options));
      };
    case "step":
      return () => (c.cap ? L.requireUnderKey(keyOf(op.path), L.requireStep(at(op.path))) : req(at(op.path)));
    case "step-handler":
      // requireStep's handler step: user code calls the Module._extensions handler on a module of the key itself.
      return () => {
        if (!c.cap) return req(at(op.path));
        const step = L.requireStep(at(op.path));
        if (typeof step.handler !== "function") throw new Error("requireStep gave no handler step: " + Object.keys(step));
        const module = new Module(keyOf(op.path));
        module.filename = at(op.path);
        step.handler(module, at(op.path));
        return module.exports;
      };
  }
  throw new Error("no request op " + op.op);
}
async function run(op) {
  if (op.twin && c.cap) return;
  switch (op.op) {
    case "hook-mode":
      activeLoadFailure = op.mode;
      event("hook-mode", { mode: op.mode });
      return;
    case "settled": {
      op.ops.forEach(o => requestEvent(o.name));
      const outcomes = await Promise.all(op.ops.map(o => outcomeOf(start(o))));
      outcomes.forEach((outcome, n) => settle(op.ops[n].name, outcome, op.ops[n]));
      return;
    }
    case "resolve-delete":
      try {
        preResolving = true;
        const base = op.owner ? at(op.owner) : dir;
        const resolved = Bun.resolveSync(op.spec, base);
        event("resolved", { spec: op.spec, base, resolved, type: op.type ?? null });
      } catch {
        event("unresolved", { spec: op.spec });
      } finally {
        preResolving = false;
      }
      rmSync(at(op.path), { force: true });
      event("deleted", { path: op.path });
      return;
    case "write":
      writeFileSync(at(op.path), op.contents.replaceAll("@dir", dir));
      event("written", { path: op.path });
      return;
    case "refresh":
      new Bun.FileSystemRouter({ style: "nextjs", dir: at(op.dir) }).reload();
      event("refreshed", { dir: op.dir });
      return;
    case "drop":
      dropTable("op");
      return;
    case "make": {
      if (!c.cap) return;
      const outcome = outcomeOf(() => L.requireWithOwner(keyOf(op.owner), owner(op.owner).require, op.spec, loadKeyOf("made")));
      delete outcome.raw;
      setup.push({ op: "make", madeByResolve: outcome.error?.message === MADE.message, loadKeys: [...loadKeyCalls] });
      loadKeyCalls.length = 0;
      return;
    }
    case "decision": {
      if (!c.cap) return;
      const outcome = outcomeOf(() => L.requireUnderKey(keyOf(op.path), { decision: { contents: op.contents, loader: "js" } }));
      if (op.see) seen.set(op.see, outcome.raw);
      if (outcome.outcome === "value")
        setupRecords.push({ namespace: outcome.raw, default: outcome.raw?.default });
      delete outcome.raw;
      setup.push({ op: "decision", ...outcome, file: existsSync(at(op.path)), bodies: { ...globalThis.bodies } });
      return;
    }
    case "children":
      children[op.owner] = owner(op.owner).module.children.map(child => child.id);
      if (c.observeCacheKeys)
        cacheKeys[op.owner] = owner(op.owner).module.children.map(child =>
          Object.keys(req.cache).filter(key => req.cache[key] === child));
      return;
    case "place": {
      const module = new Module(keyOf(op.path));
      module.exports = { from: "placed" };
      module.loaded = true;
      req.cache[keyOf(op.path)] = module;
      seen.set(op.see, module.exports);
      return;
    }
    case "entry":
      seen.set(op.see, req.cache[keyOf(op.path)]?.exports);
      return;
    case "held-import": {
      requestEvent(op.name);
      const pending = outcomeOf(start({ op: "import", x: op.x }));
      const entered = await Promise.race([heldEntered.promise.then(() => true), Promise.resolve(pending).then(() => false)]);
      if (entered) {
        dropTable("held");
        event("release");
        held.resolve();
      }
      settle(op.name, await pending, op);
      return;
    }
    default:
      return request(op.name, start(op), op);
  }
}
for (const op of c.ops) await run(op);
await Bun.sleep(0);
printRecord(false);
`;

type MfState = "present" | "absent" | "dangling" | "non-js" | "query-dir" | "directory";
type MfChange = "none" | "vanish" | "in-hook";
type MfUser =
  | "none"
  | "hook-drops"
  | "onload-serves"
  | "onload-throws"
  | "onload-pending"
  | "load-null"
  | "load-text"
  | "load-throws"
  | "resolve-drops"
  | "reentry"
  | "drop-between";
type MfSeveral = "one" | "two-specifiers" | "two-modules" | "sequential" | "concurrent" | "direct-sequence";
type MfPaths = "none" | "lacking" | "holding" | "empty";
type MfKind =
  | "static"
  | "dynamic"
  | "computed"
  | "mixed-static"
  | "mixed-dynamic"
  | "require-importer"
  | "owned"
  | "direct-import"
  | "resolved-before-drop"
  | "typed-require";
type MfRoute = {
  subject: string;
  kind: MfKind;
  type?: "json" | "text";
  loadKey?: string;
  extension?: [string, "user" | "saved"];
};
// R4, R5, R6 and R11 each name two requests, run as two routes.
const MF_ROUTES: Record<string, MfRoute> = {
  R1: { subject: "m.js", kind: "static" },
  R2: { subject: "m.js", kind: "dynamic" },
  R3: { subject: "m.js", kind: "computed" },
  "R4-json": { subject: "d.json", kind: "static", type: "json" },
  "R4-text": { subject: "t.txt", kind: "static", type: "text" },
  "R5-json": { subject: "d.json", kind: "dynamic", type: "json" },
  "R5-text": { subject: "t.txt", kind: "dynamic", type: "text" },
  "R6-static": { subject: "d.json", kind: "mixed-static" },
  "R6-dynamic": { subject: "d.json", kind: "mixed-dynamic" },
  R7: { subject: "m.js", kind: "require-importer" },
  R9: { subject: "m.js", kind: "owned", loadKey: "step" },
  R10: { subject: "m.mfx", kind: "owned", loadKey: "step", extension: [".mfx", "user"] },
  "R11-js": { subject: "m.js", kind: "owned", loadKey: "step", extension: [".js", "saved"] },
  "R11-json": { subject: "d.json", kind: "owned", loadKey: "step", extension: [".json", "saved"] },
  R12: { subject: "m.js", kind: "direct-import" },
  R13: { subject: "m.js", kind: "resolved-before-drop" },
  R14: { subject: "d.json", kind: "typed-require", type: "json" },
};
const MF_STATES: MfState[] = ["present", "absent", "dangling", "non-js", "query-dir", "directory"];
const MF_CHANGES: MfChange[] = ["none", "vanish", "in-hook"];
const MF_USERS: MfUser[] = [
  "none",
  "hook-drops",
  "onload-serves",
  "onload-throws",
  "onload-pending",
  "load-null",
  "load-text",
  "load-throws",
  "resolve-drops",
  "reentry",
  "drop-between",
];
const MF_SEVERAL: MfSeveral[] = ["one", "two-specifiers", "two-modules", "sequential", "concurrent", "direct-sequence"];
const MF_PATHS: MfPaths[] = ["none", "lacking", "holding", "empty"];
const MF_STATIC_KINDS = new Set<MfKind>(["static", "mixed-static", "require-importer", "resolved-before-drop"]);
const MF_DYNAMIC_KINDS = new Set<MfKind>(["dynamic", "computed", "mixed-dynamic"]);
const MF_IMPORTER_KINDS = new Set<MfKind>([...MF_STATIC_KINDS, ...MF_DYNAMIC_KINDS]);

type MfOp = {
  op: string;
  name?: string;
  x?: string;
  same?: boolean;
  type?: string;
  fn?: string;
  arg?: string;
  owner?: string;
  spec?: string;
  loadKey?: string;
  nativeKey?: string;
  nativeReentry?: boolean;
  nativeDropStage?: "loadKey" | "onResolve" | "resolve";
  mode?: string | null;
  options?: unknown;
  ops?: MfOp[];
  see?: string;
  seeAt?: string;
  setupRecordAt?: string[];
  path?: string;
  contents?: string;
  dir?: string;
};
type MfHook = {
  hook: "onResolve" | "onLoad";
  filter: string;
  in?: string;
  mode: string;
  role: "user" | "stand-in";
  path?: string;
  namespace?: string;
  contents?: string;
  loader?: string;
  message?: string;
  /** The class a throwing hook throws, by name: HookError by default, LoadError for a stand-in. */
  error?: string;
  dropPath?: string;
};
type MfAnswer = { key?: string; drops?: true; throws?: true; publish?: string; bound?: true; namespace?: string };
type MfConfig = {
  cap: boolean;
  dirs: string[];
  links: [string, string][];
  ops: MfOp[];
  hooks: MfHook[];
  extensions: Record<string, "user" | "saved">;
  virtual: { name: string; exports: unknown }[];
  table: { map: Record<string, MfAnswer>; subject: string; load: string; text?: string; loader?: string; keys?: Record<string, string> } | null;
  reentry?: string;
  loadKeyBase?: string;
  makeTarget?: string;
  requestBodyCounts?: boolean;
  observeFileLoads?: boolean;
  observeCacheKeys?: boolean;
};
type MfProgram = { config: MfConfig; files: Record<string, string> };
type MfRole = "cap" | "twin";

const mfEscape = (text: string) => text.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
/** A hook filter for the subject's specifiers, paths and keys. */
const mfFilter = (subject: string) => `${mfEscape(subject)}(\\?omp-context=1)?$`;
const mfBody = (from: string) =>
  `globalThis.bodies[${JSON.stringify(from)}] = (globalThis.bodies[${JSON.stringify(from)}] ?? 0) + 1;\nexport default { from: ${JSON.stringify(from)} };\n`;
/** A file of `file`'s extension whose content says where it came from. */
function mfText(file: string, from: string) {
  switch (extensionOf(file)) {
    case ".json":
      return `{ "from": "${from}" }\n`;
    case ".toml":
      return `from = "${from}"\n`;
    case ".txt":
    case ".mfx":
      return `from ${from}\n`;
  }
  return mfBody(from);
}
const mfLoader = (file: string) =>
  ({ ".json": "json", ".toml": "toml", ".txt": "text" })[extensionOf(file) as ".json" | ".toml" | ".txt"] ?? "js";
// The cap's own copy of a subject whose text a table or hook answers: reading it fails.
const mfUnread = (file: string) =>
  extensionOf(file) === ".json" ? '{ "the cap read its file": \n' : 'throw new Error("the cap read its file");\n';
const MF_OWNER = "module.exports = { require, module };\n";

// R1's eighth difference loads a graph file at its whole real path, which holds `?`, where native Bun reads a module
// path only up to its first `?`. So a graph subject's twin uses the same layout without the `?`, and the cell's pathMap
// maps the twin's paths to the physical ones.
const MF_QUESTION_DIR = "real/q?x";
const MF_NATIVE_QUESTION_DIR = "real/qx";

/** The files and links of a subject `sub/<name>` in `state`, holding `contents` where it is a file. */
function mfLayout(state: MfState, name: string, contents: string, questionDir = MF_QUESTION_DIR) {
  const at = `sub/${name}`;
  const files: Record<string, string> = {};
  const links: [string, string][] = [];
  switch (state) {
    case "present":
      files[at] = contents;
      break;
    case "dangling":
      links.push([at, `real/${name}`]);
      break;
    case "non-js": {
      const other = name.endsWith(".json") ? "c.toml" : "d.json";
      files[`real/${other}`] = mfText(other, "file");
      links.push([at, `real/${other}`]);
      break;
    }
    case "query-dir":
      files[`${questionDir}/${name}`] = contents;
      links.push([at, `${questionDir}/${name}`]);
      break;
    case "directory":
      files[`${at}/inner.txt`] = "inner\n";
      break;
  }
  return { files, links };
}

/** An importer's text for `specs` on `route`; with `tla`, its dynamic requests run as it evaluates. */
function mfImporter(route: MfRoute, specs: string[], tla: boolean) {
  const q = JSON.stringify;
  const attribute = route.type ? ` with { type: ${q(route.type)} }` : "";
  const option = route.type ? `, { with: { type: ${q(route.type)} } }` : "";
  const typed = ', { with: { type: "json" } }';
  const lines: string[] = [];
  switch (route.kind) {
    case "static":
    case "require-importer":
    case "resolved-before-drop":
      specs.forEach((s, i) => lines.push(`import * as ns${i} from ${q(s)}${attribute};`));
      lines.push(`export { ${specs.map((_, i) => `ns${i}`).join(", ")} };`);
      break;
    case "mixed-static":
      specs.forEach((s, i) =>
        lines.push(`import a${i} from ${q(s)};`, `import b${i} from ${q(s)} with { type: "json" };`),
      );
      lines.push(`export { ${specs.map((_, i) => `a${i}, b${i}`).join(", ")} };`);
      break;
    case "dynamic":
      specs.forEach((s, i) =>
        lines.push(
          tla
            ? `export const ns${i} = await import(${q(s)}${option});`
            : `export const load${i} = () => import(${q(s)}${option});`,
        ),
      );
      break;
    case "computed":
      if (tla)
        specs.forEach((s, i) =>
          lines.push(`const spec${i} = [${q(s)}][0];`, `export const ns${i} = await import(spec${i});`),
        );
      else lines.push("export const load = spec => import(spec);");
      break;
    case "mixed-dynamic":
      specs.forEach((s, i) =>
        lines.push(
          ...(tla
            ? [`export const a${i} = await import(${q(s)});`, `export const b${i} = await import(${q(s)}${typed});`]
            : [
                `export const load${i} = () => import(${q(s)});`,
                `export const typed${i} = () => import(${q(s)}${typed});`,
              ]),
        ),
      );
      break;
  }
  return lines.join("\n") + "\n";
}
/** The requests that load or call the importer `x`, named `<name>` or `<name>-<n>`. */
function mfImporterOps(route: MfRoute, x: string, specs: string[], name: string): MfOp[] {
  const named = (i: number) => (specs.length > 1 ? `${name}-${i}` : name);
  switch (route.kind) {
    case "require-importer":
      return [{ op: "require", name, x }];
    case "dynamic":
      return specs.map((_, i) => ({ op: "call", name: named(i), x, fn: `load${i}` }));
    case "computed":
      return specs.map((s, i) => ({ op: "call", name: named(i), x, fn: "load", arg: s }));
    case "mixed-dynamic":
      return specs.map((_, i) => ({
        op: "settled",
        ops: [
          { op: "call", name: `${named(i)}-untyped`, x, fn: `load${i}` },
          { op: "call", name: `${named(i)}-typed`, x, fn: `typed${i}` },
        ],
      }));
  }
  return [{ op: route.kind === "resolved-before-drop" ? "held-import" : "import", name, x }];
}

type MfAxes = { route: string; state: MfState; change: MfChange; user: MfUser; several: MfSeveral; paths: MfPaths };
/** What the generic program of a cell is, beyond its two programs. */
type MfShape = {
  programs: Record<MfRole, MfProgram>;
  referrers: string[];
  site: boolean;
  capSpecs: string[];
};

/** Whether a cell's request reaches a table-answer site, where the load answers its written specifier with K. */
function mfSite(axes: MfAxes) {
  const kind = MF_ROUTES[axes.route].kind;
  return kind !== "direct-import" && kind !== "typed-require" && axes.user !== "hook-drops";
}
/** For a graph subject under a `?` directory, each twin file path with the cap's physical path; otherwise none. */
function mfQuestionPathMap(axes: MfAxes): [string, string][] | undefined {
  if (axes.state !== "query-dir" || !mfSite(axes)) return undefined;
  const name = MF_ROUTES[axes.route].subject;
  return [[`<dir>/${MF_NATIVE_QUESTION_DIR}/${name}`, `<dir>/${MF_QUESTION_DIR}/${name}`]];
}

/** The generic programs of a cell of MF-a to MF-d. */
function mfPrograms(axes: MfAxes): MfShape {
  const route = MF_ROUTES[axes.route];
  const subject = `sub/${route.subject}`;
  const written = [`./${subject}`, `./sub/./${route.subject}`];
  const site = mfSite(axes);
  const twinQuestionDir = mfQuestionPathMap(axes) ? MF_NATIVE_QUESTION_DIR : MF_QUESTION_DIR;
  // On the fork, a request after the file vanished is a table-only alias to K, which no native resolution finds.
  const alias = axes.change === "vanish" && route.kind !== "direct-import" && route.kind !== "typed-require";
  const capWritten = alias ? [`./alias/${route.subject}`, `./alias/./${route.subject}`] : written;
  const referrers: string[] = [];
  const build = (role: MfRole): MfProgram => {
    const cap = role === "cap";
    const all = cap ? capWritten : written;
    const specs = axes.several === "two-specifiers" ? all : [all[0]];
    const loadText = axes.user === "load-text";
    const contents = loadText
      ? cap
        ? mfUnread(route.subject)
        : mfText(route.subject, "table")
      : mfText(route.subject, "file");
    const layout = mfLayout(axes.state, route.subject, contents, cap ? MF_QUESTION_DIR : twinQuestionDir);
    const files: Record<string, string> = {
      "main.mjs": MF_CHILD,
      [`${role}.mjs`]: 'import "./main.mjs";\n',
      "o.cjs": MF_OWNER,
      "o1.cjs": MF_OWNER,
      "o2.cjs": MF_OWNER,
      "sub/.keep": "",
      "real/.keep": "",
      "away/.keep": "",
      ...layout.files,
    };
    const map: Record<string, MfAnswer> = {};
    for (const s of capWritten) map[s] = { key: subject, ...(axes.user === "resolve-drops" ? { drops: true } : {}) };
    const hooks: MfHook[] = [];
    // Only R12 and R14 write the key itself; elsewhere a key in a hook's path is a request that the cell's own user
    // code (loadKey's require) makes, which the twin does not.
    const writesKey = route.kind === "direct-import" || route.kind === "typed-require";
    const filter = writesKey ? mfFilter(route.subject) : `${mfEscape(route.subject)}$`;
    const served = { contents: mfText(route.subject, "hook"), loader: mfLoader(route.subject) };
    if (axes.user === "hook-drops") hooks.push({ hook: "onResolve", filter, mode: "drop", role: "user" });
    if (axes.user === "onload-serves") hooks.push({ hook: "onLoad", filter, mode: "serve", role: "user", ...served });
    if (axes.user === "onload-pending")
      hooks.push({ hook: "onLoad", filter, mode: "pending", role: "user", ...served });
    if (axes.user === "onload-throws")
      hooks.push({ hook: "onLoad", filter, mode: "throw", role: "user", message: "onLoad threw" });
    // A throw that only a table can cause has as its twin the same request failing natively with the same error at
    // the next user hook call that it makes (the record matrix's rule).
    if (axes.user === "load-throws" && !cap)
      hooks.push({ hook: "onLoad", filter, mode: "throw", role: "stand-in", message: "load threw" });
    if (axes.change === "in-hook")
      hooks.push({
        hook: "onResolve",
        // R12's own setup resolves the written specifier; only its request of the key is the change's.
        filter: route.kind === "direct-import" ? `${mfEscape(route.subject)}\\?omp-context=1$` : filter,
        mode: "change",
        role: "user",
        path: subject,
        contents: mfText(route.subject, "file"),
      });
    const ops: MfOp[] = [];
    if (axes.change === "vanish") ops.push({ op: "resolve-delete", spec: `./${subject}`, path: subject });
    // R13: no user code runs between an import's resolution and its fetch, so its scheduling point is a hook that
    // holds the fetch it began: the child drops the table while the hook holds it, then lets it answer.
    if (route.kind === "resolved-before-drop")
      hooks.push({ hook: "onLoad", filter, mode: "held", role: "user", loader: mfLoader(route.subject) });
    const importer = (tla: boolean) => mfImporter(route, specs, tla);
    const dynamicTla = MF_DYNAMIC_KINDS.has(route.kind);
    if (MF_IMPORTER_KINDS.has(route.kind)) {
      switch (axes.several) {
        case "one":
        case "two-specifiers":
          files["e.mjs"] = importer(false);
          ops.push(...mfImporterOps(route, "K:e.mjs", specs, "request"));
          if (cap) referrers.push("e.mjs");
          break;
        case "two-modules":
          files["e1.mjs"] = importer(dynamicTla);
          files["e2.mjs"] = importer(dynamicTla);
          files["root.mjs"] = 'import * as e1 from "./e1.mjs";\nimport * as e2 from "./e2.mjs";\nexport { e1, e2 };\n';
          map["./e1.mjs"] = { key: "e1.mjs" };
          map["./e2.mjs"] = { key: "e2.mjs" };
          ops.push({ op: route.kind === "require-importer" ? "require" : "import", name: "request", x: "K:root.mjs" });
          if (cap) referrers.push("root.mjs", "e1.mjs", "e2.mjs");
          break;
        case "sequential":
          files["e1.mjs"] = importer(false);
          files["e2.mjs"] = importer(false);
          ops.push(
            ...mfImporterOps(route, "K:e1.mjs", specs, "request-e1"),
            ...mfImporterOps(route, "K:e2.mjs", specs, "request-e2"),
          );
          if (cap) referrers.push("e1.mjs", "e2.mjs");
          break;
        case "concurrent":
          if (MF_STATIC_KINDS.has(route.kind)) {
            files["e1.mjs"] = importer(false);
            files["e2.mjs"] = importer(false);
            ops.push({
              op: "settled",
              ops: [
                ...mfImporterOps(route, "K:e1.mjs", specs, "request-e1"),
                ...mfImporterOps(route, "K:e2.mjs", specs, "request-e2"),
              ],
            });
            if (cap) referrers.push("e1.mjs", "e2.mjs");
          } else {
            files["e.mjs"] = importer(false);
            const one = mfImporterOps(route, "K:e.mjs", specs, "request-1");
            const two = mfImporterOps(route, "K:e.mjs", specs, "request-2");
            ops.push({ op: "settled", ops: [...one, ...two].flatMap(o => (o.op === "settled" ? o.ops! : [o])) });
            if (cap) referrers.push("e.mjs");
          }
          break;
        case "direct-sequence":
          files["e.mjs"] = importer(false);
          ops.push(
            ...mfImporterOps(route, "K:e.mjs", specs, "request-1"),
            ...mfImporterOps(route, "K:e.mjs", specs, "request-2"),
          );
          if (cap) referrers.push("e.mjs");
          break;
      }
    } else if (route.kind === "owned") {
      const options =
        axes.paths === "lacking"
          ? { paths: ["@away"] }
          : axes.paths === "holding"
            ? { paths: ["@dir"] }
            : axes.paths === "empty"
              ? { paths: [] }
              : undefined;
      const loadKey = axes.user === "reentry" ? "reentry" : axes.user === "drop-between" ? "drop-then" : route.loadKey!;
      const owned = (name: string, owner: string, spec: string): MfOp => ({
        op: "owned",
        name,
        owner,
        spec,
        loadKey,
        options,
      });
      const owners = axes.several === "two-modules" ? ["o1.cjs", "o2.cjs"] : ["o.cjs"];
      if (axes.several === "two-specifiers")
        ops.push(owned("request-0", "o.cjs", specs[0]), owned("request-1", "o.cjs", specs[1]));
      else if (axes.several === "two-modules")
        ops.push(owned("request-o1", "o1.cjs", specs[0]), owned("request-o2", "o2.cjs", specs[0]));
      else ops.push(owned("request", "o.cjs", specs[0]));
      for (const name of owners) ops.push({ op: "children", owner: name });
    } else if (route.kind === "direct-import") {
      const k = (name: string): MfOp => ({ op: "import", name, x: `K:${subject}`, same: true });
      const setup: MfOp[] = [{ op: "make", owner: "o.cjs", spec: `./${subject}` }];
      if (axes.change === "vanish") ops.unshift(...setup);
      else ops.push(...setup);
      ops.push({ op: "drop" });
      if (axes.several === "concurrent") ops.push({ op: "settled", ops: [k("request-1"), k("request-2")] });
      else if (axes.several === "direct-sequence") ops.push(k("request-1"), k("request-2"));
      else ops.push(k("request"));
    } else ops.push({ op: "require", name: "request", x: `K:${subject}`, same: true, type: route.type });
    if (axes.user === "reentry") map[`./sub/../${subject}`] = { key: subject };
    const load =
      axes.user === "load-null"
        ? "null"
        : loadText
          ? "text"
          : axes.user === "load-throws"
            ? "throw"
            : axes.user === "reentry" && route.kind !== "owned"
              ? "reentry"
              : "forward";
    return {
      files,
      config: {
        cap,
        dirs: [],
        links: layout.links,
        ops,
        hooks,
        extensions: route.extension ? { [route.extension[0]]: route.extension[1] } : {},
        virtual: [],
        table: {
          map,
          subject,
          load,
          ...(loadText ? { text: mfText(route.subject, "table"), loader: mfLoader(route.subject) } : {}),
        },
        reentry: `./sub/../${subject}`,
        loadKeyBase: route.loadKey ?? "step",
      },
    };
  };
  const programs = { twin: build("twin"), cap: build("cap") };
  return { programs, referrers, site, capSpecs: capWritten };
}

type MfRequest = { name: string; outcome: string; value?: unknown; error?: Record<string, unknown>; servedSetup?: boolean[] };
type MfRecord = {
  requests: MfRequest[];
  setup: Record<string, unknown>[];
  hooks: { hook: string; path: string; role: string; [field: string]: unknown }[];
  table: { fn: string; key?: string; specifier?: string; [field: string]: unknown }[];
  loadKeys: string[];
  bodies: Record<string, number>;
  fileLoads?: { file: string; id: string }[];
  cacheKeys?: Record<string, string[][]>;
  children: Record<string, string[]>;
  unhandled: Record<string, unknown>[];
  identity: Record<string, boolean>;
  events: { ord: number; what: string; [field: string]: unknown }[];
  exiting: boolean;
};
type MfCell = {
  id: string;
  family: string;
  shape: MfShape;
  /** K's path under the child's directory, whose key the cap's table answers. */
  subject: string | null;
  /**
   * Before any run, the first two conditions for rejecting a request at resolution hold for the cell's requests (or
   * for `rejects`, the named ones): K is a file key whose plain path names no file when the request is made.
   */
  keyAbsent: boolean;
  rejects?: string[];
  /** A difference from the twin that a decision allows: its name, that decision, and the guard the cap's record must pass. */
  label: { name: string; ruling: string; guard: (cap: MfRecord) => boolean } | null;
  /** A labelled cell's requests whose twin is another request of the twin (cap name to twin name). */
  twinOf?: Record<string, string>;
  /** Requests that only the twin makes, which its self-check reads. */
  twinOnly?: string[];
  twinCheck?: (twin: MfRecord) => void;
  /** What the cap's record, beside the twin's, must show before it counts as a result (a setup failure otherwise). */
  proofs: ((cap: MfRecord, twin: MfRecord) => string | null)[];
  /** A contract's expected requests, written before the run, in place of the twin's of the same name. */
  wantFrom?: (twin: MfRecord) => MfRequest[];
  /** Further fields the cell checks against its contract, with the value each wants. */
  extra?: (cap: MfRecord) => Record<string, { cap: unknown; want: unknown }>;
  /** A replacement cell's properties of the removed capability that it keeps. */
  keeps?: string[];
  exit?: number;
  flags?: string[];
  pathMap?: [string, string][];
  /** A resolution failure's stack maps only its first line and its `Require stack` lines (04a6375c section 1). */
  resolutionDiagnostics?: boolean;
  /** The path native reads and the path the cap reads, replaced in the expected error message only (352d1165). */
  messagePath?: [string, string];
};

const MF_RULES = {
  nothingToVanish: "the file can vanish only after a resolution of it succeeded; this state names no file to resolve",
  directoryInHook: "a directory is neither deleted nor created as a file inside the onResolve hook",
  noTable: "R12 drops the table before its request: no table is asked, so no load, resolve or drop of its own",
  noSite:
    "a direct require of the key reaches no table-answer site, so no resolve answers it and no load or loadKey runs for a reentry",
  typedNoLoad:
    "a typed request asks no load (loader.d.ts LoadTable.load: Bun asks only for a request with no type attribute)",
  stepNoLoad:
    "requireUnderKey reads the plain path from requireStep's step and asks no load (loader.d.ts requireUnderKey)",
  mixedLoad:
    "the mixed form's typed request asks no load while its untyped request does, so no one twin file stands for load's text, and no one stand-in hook for its throw",
  handlerLoadText:
    "a user Module._extensions handler reads the twin's file itself, where load's text is served as a hook's answer (loader.d.ts LoadTable.load), so no twin file stands for that text",
  noGapImport:
    "no user code runs between an import's resolution and its fetch: a static import is resolved and fetched before the next import of its module is resolved, and an import() fetches right after its resolution",
  r13Drops: "R13's request already drops its table while its fetch is held",
  r13Hook:
    "R13's fetch is held by its own onLoad hook, which a user onLoad hook of the same path would answer in its place",
  r13NoLoad: "R13's table is dropped before its held fetch would ask load, so no load runs, nor a reentry in it",
  r13DroppedFirst:
    "R13 drops its table while its fetch is held; user code that drops the table before that (an onResolve hook, or table.resolve) leaves the held fetch no table to drop",
  directNoImporter:
    "R12's request is the child's own import(K): it has no importer module, so no second specifier in one module, no graph and no static imports",
  ownedNoStatic:
    "an owned require has no static import; its requests one after another are the two-specifiers and two-modules cells",
  dynamicSequential:
    "sequential names static imports in modules loaded one after another; a dynamic route's calls one after another are direct-sequence",
  syncNotConcurrent: "a require is synchronous: no two of its requests are in flight at once",
  noImportCall: "the route makes no import() call for direct-sequence to repeat",
};
const MF_ABSENT_STATES = new Set<MfState>(["absent", "dangling", "directory"]);
/** The rule that drops a generated combination, or null for a cell. */
function mfDrop(axes: MfAxes): string | null {
  const route = MF_ROUTES[axes.route];
  const kind = route.kind;
  const loads = axes.user === "load-null" || axes.user === "load-text" || axes.user === "load-throws";
  if (axes.change === "vanish" && MF_ABSENT_STATES.has(axes.state)) return MF_RULES.nothingToVanish;
  if (axes.change === "in-hook" && axes.state === "directory") return MF_RULES.directoryInHook;
  if (
    kind === "direct-import" &&
    (loads || ["hook-drops", "resolve-drops", "reentry", "drop-between"].includes(axes.user))
  )
    return MF_RULES.noTable;
  if (kind === "typed-require" && ["resolve-drops", "reentry", "drop-between"].includes(axes.user))
    return MF_RULES.noSite;
  if (route.type && (loads || axes.user === "reentry")) return MF_RULES.typedNoLoad;
  if (route.loadKey === "step" && loads) return MF_RULES.stepNoLoad;
  if (
    (kind === "mixed-static" || kind === "mixed-dynamic") &&
    (axes.user === "load-text" || axes.user === "load-throws")
  )
    return MF_RULES.mixedLoad;
  if (route.extension && axes.user === "load-text") return MF_RULES.handlerLoadText;
  if (kind === "resolved-before-drop" && axes.user.startsWith("onload-")) return MF_RULES.r13Hook;
  if (kind === "resolved-before-drop" && (loads || axes.user === "reentry")) return MF_RULES.r13NoLoad;
  if (kind === "resolved-before-drop" && (axes.user === "hook-drops" || axes.user === "resolve-drops"))
    return MF_RULES.r13DroppedFirst;
  if (axes.user === "drop-between" && MF_IMPORTER_KINDS.has(kind))
    return kind === "resolved-before-drop" ? MF_RULES.r13Drops : MF_RULES.noGapImport;
  switch (axes.several) {
    case "two-specifiers":
    case "two-modules":
      return kind === "direct-import" ? MF_RULES.directNoImporter : null;
    case "sequential":
      if (kind === "direct-import") return MF_RULES.directNoImporter;
      if (kind === "owned") return MF_RULES.ownedNoStatic;
      return MF_DYNAMIC_KINDS.has(kind) ? MF_RULES.dynamicSequential : null;
    case "concurrent":
      return kind === "require-importer" || kind === "owned" ? MF_RULES.syncNotConcurrent : null;
    case "direct-sequence":
      return MF_DYNAMIC_KINDS.has(kind) || kind === "direct-import" ? null : MF_RULES.noImportCall;
  }
  return null;
}

/** Whether `whats` occur in `events` in that order, each after the one before. */
function mfOrdered(events: MfRecord["events"], whats: ((e: MfRecord["events"][number]) => boolean)[]) {
  let at = 0;
  for (const what of whats) {
    const found = events.findIndex((e, n) => n >= at && what(e));
    if (found < 0) return false;
    at = found + 1;
  }
  return true;
}
const mfReachedSite = (specs: string[]) => (cap: MfRecord) =>
  cap.table.some(call => call.fn === "resolve" && specs.includes(String(call.specifier)))
    ? null
    : "the request reached no table-answer site: no table.resolve of its written specifier";
// Where the twin's held fetch began, the cap's request was resolved and its fetch began before the drop, and asked
// table.load of its key only after it.
const mfHeldOverDrop = (specs: string[], key: string) => (cap: MfRecord, twin: MfRecord) => {
  if (!twin.events.some(e => e.what === "onLoad")) return null;
  if (
    !mfOrdered(cap.events, [
      e => e.what === "table.resolve" && specs.includes(String(e.specifier)),
      e => e.what === "onLoad",
      e => e.what === "drop",
    ])
  )
    return "no table.resolve of the written specifier, then the held onLoad call, then the drop";
  const dropped = cap.events.findIndex(e => e.what === "drop");
  if (cap.events.slice(0, dropped).some(e => e.what === "table.load" && e.key === key))
    return "the request's fetch asked table.load before the drop";
  return null;
};
const mfChangedInHook = (cap: MfRecord) =>
  mfOrdered(cap.events, [e => e.what === "onResolve", e => e.what === "changed", e => e.what === "settled"])
    ? null
    : "the change inside the onResolve hook came after its request settled";

const mfCells: MfCell[] = [];
const mfDropped: { family: string; id: string; rule: string }[] = [];
const mfFamilies = new Map<string, string>();
function mfAdd(family: string, axes: MfAxes) {
  const id = [axes.route, axes.state, axes.change, axes.user, axes.several, axes.paths].join("/");
  const rule = mfDrop(axes);
  if (rule) return void mfDropped.push({ family, id, rule });
  const first = mfFamilies.get(id);
  if (first) return void mfDropped.push({ family, id, rule: `the same cell as ${first}'s` });
  mfFamilies.set(id, family);
  const shape = mfPrograms(axes);
  const route = MF_ROUTES[axes.route];
  const subject = `sub/${route.subject}`;
  const key = `<dir>/${subject}?omp-context=1`;
  const proofs: MfCell["proofs"] = [];
  if (shape.site) proofs.push(mfReachedSite(shape.capSpecs));
  if (route.kind === "resolved-before-drop") proofs.push(mfHeldOverDrop(shape.capSpecs, key));
  if (axes.change === "in-hook") proofs.push(mfChangedInHook);
  const vanishes = axes.change === "vanish" && shape.site;
  const pathMap = mfQuestionPathMap(axes);
  mfCells.push({
    id,
    family,
    shape,
    subject,
    keyAbsent: shape.site && axes.change === "none" && MF_ABSENT_STATES.has(axes.state),
    label: vanishes
      ? {
          name: "unchanged",
          ruling:
            "2459cad7 'Unchanged': a file that vanishes after its request resolved keeps the fetch's read error; the twin requests the path that the alias maps to",
          guard: cap =>
            mfOrdered(cap.events, [e => e.what === "resolved", e => e.what === "deleted", e => e.what === "request"]),
        }
      : null,
    proofs,
    ...(pathMap ? { pathMap } : {}),
  });
}
const MF_ROUTE_NAMES = Object.keys(MF_ROUTES);
for (const route of MF_ROUTE_NAMES)
  for (const state of MF_STATES)
    for (const change of MF_CHANGES)
      mfAdd("MF-a", { route, state, change, user: "none", several: "one", paths: "none" });
for (const route of MF_ROUTE_NAMES)
  for (const user of MF_USERS)
    for (const state of ["absent", "present"] as const)
      mfAdd("MF-b", { route, state, change: "none", user, several: "one", paths: "none" });
const MF_C_ROUTES = MF_ROUTE_NAMES.filter(route => /^R[1-79](-|$)|^R12$/.test(route));
for (const several of MF_SEVERAL)
  for (const route of MF_C_ROUTES)
    for (const state of ["absent", "present"] as const)
      mfAdd("MF-c", { route, state, change: "none", user: "none", several, paths: "none" });
for (const paths of MF_PATHS)
  for (const state of ["absent", "present"] as const)
    mfAdd("MF-d", { route: "R9", state, change: "none", user: "none", several: "one", paths });
for (const base of [
  "R13/dangling/in-hook/none/one/none",
  "R13/query-dir/none/none/one/none",
]) {
  const cell = mfCells.find(cell => cell.id === base);
  if (cell) mfCells.push({ ...cell, id: `${base}/preserve-symlinks`, family: "flag-twin", flags: ["--preserve-symlinks"] });
}

// ---------- MF's controls K1-K12 and the removed capabilities with their replacements ----------
//
// Each is a generated program that a tweak changes per role, or a name for a generated cell (mfAliases).

const MF_W = "./sub/m.js";
const mfAliases: { name: string; cell: string }[] = [];
const mfAxes = (route: string, state: MfState, user: MfUser = "none"): MfAxes => ({
  route,
  state,
  change: "none",
  user,
  several: "one",
  paths: "none",
});
function mfAlias(name: string, cell: string) {
  if (!mfFamilies.has(cell)) throw new Error(`${name} names no generated cell ${cell}`);
  mfAliases.push({ name, cell });
}
function mfVariant(
  id: string,
  family: "control" | "capability",
  axes: MfAxes,
  tweak: (program: MfProgram, role: MfRole, shape: MfShape) => void,
  more: Partial<MfCell> = {},
) {
  const shape = mfPrograms(axes);
  const pathMap = mfQuestionPathMap(axes);
  for (const role of ["twin", "cap"] as const) tweak(shape.programs[role], role, shape);
  mfFamilies.set(id, family);
  mfCells.push({
    id,
    family,
    shape,
    subject: `sub/${MF_ROUTES[axes.route].subject}`,
    keyAbsent: false,
    label: null,
    proofs: [],
    ...(pathMap ? { pathMap } : {}),
    ...more,
  });
}
const mfOutcome = (record: MfRecord, name: string) => record.requests.find(r => r.name === name);
const mfTwinValue = (name: string) => (twin: MfRecord) =>
  same("twin self-check", `${name}.outcome`, mfOutcome(twin, name)?.outcome, "value", "a value");
const mfTwinUnresolved = (name: string) => (twin: MfRecord) =>
  same(
    "twin self-check",
    `${name}.error.class`,
    mfOutcome(twin, name)?.error?.class,
    { constructor: "ResolveMessage", name: "ResolveMessage" },
    "Bun's own resolution failure",
  );
const mfDecided = (cap: MfRecord) => {
  const decision = cap.setup.find(step => step.op === "decision");
  return decision?.outcome === "value" && decision.file === false && Bun.deepEquals(decision.bodies, { decision: 1 })
    ? null
    : "the decision step made no record under K, published a file, or did not execute its setup body exactly once";
};
const mfImports = (spec: string) => `import * as ns0 from ${JSON.stringify(spec)};\nexport { ns0 };\n`;
const mfOwned = (name: string, spec: string, loadKey = "step", owner = "o.cjs"): MfOp => ({
  op: "owned",
  name,
  owner,
  spec,
  loadKey,
});
const MF_UNCHANGED =
  "2459cad7 'Unchanged': a request whose written specifier resolves natively, or whose file vanished after its resolution, keeps the fetch's read error, which the twin gives for K's plain path";
const mfEarlierValue = (name: string) => (cap: MfRecord) => mfOutcome(cap, name)?.outcome === "value";
const mfAsked = (specs: string[]) => (cap: MfRecord) =>
  cap.table.some(call => call.fn === "resolve" && specs.includes(String(call.specifier)));

// K1: a new direct import(K) after drop() names K and its own importer.
mfAlias("K1/absent", "R12/absent/none/none/one/none");
mfAlias("K1/onLoad", "R12/absent/none/onload-serves/one/none");
mfVariant("K1/onResolve-onLoad", "control", mfAxes("R12", "absent"), p => {
  p.config.hooks = [
    {
      hook: "onResolve",
      filter: `${mfEscape("m.js")}\\?omp-context=1$`,
      mode: "answer",
      path: "sub/m.js",
      role: "user",
    },
    { hook: "onLoad", filter: mfFilter("m.js"), mode: "serve", role: "user", contents: mfBody("hook"), loader: "js" },
  ];
});
// K2: a request admitted before drop() keeps its fetch-time outcome.
mfAlias("K2/present", "R13/present/none/none/one/none");
mfAlias("K2/link", "R13/query-dir/none/none/one/none");
// K3: virtual-module names.
mfVariant(
  "K3/key-in-virtual-keys",
  "control",
  mfAxes("R1", "absent"),
  (p, role) => {
    p.config.virtual = [{ name: "K:sub/m.js", exports: { virtual: true } }];
    if (role === "twin") p.config.table = null;
    const first: MfOp = { op: "import", name: "first", x: "K:sub/m.js", same: true };
    p.config.ops = role === "twin" ? [
      { op: "write", path: "e.mjs", contents: mfImports("@dir/sub/m.js?omp-context=1") },
      first,
      { op: "import", name: "request", x: "K:e.mjs", same: true },
    ] : [first, ...p.config.ops];
  },
  {
    twinCheck: twin => {
      same("twin self-check", "requests", twin.requests, [
        { name: "first", outcome: "value", value: { "[namespace]": true, virtual: true } },
        { name: "request", outcome: "value", value: { "[namespace]": true, ns0: { "[namespace]": true, virtual: true } } },
      ], "the observed same-registered-K native record");
      same("twin self-check", "bodies", twin.bodies, {}, "the native provider executes no file body");
    },
    proofs: [mfReachedSite([MF_W])],
  },
);
mfVariant(
  "K3/written-specifier-registered",
  "control",
  mfAxes("R1", "absent"),
  p => {
    p.config.virtual = [{ name: "mf-virtual", exports: { virtual: true } }];
    p.files["e.mjs"] = mfImports("mf-virtual");
  },
  {
    // BunLoaderKeyedLoad.cpp:1301-1303 answers a registered written specifier before the table is asked.
    extra: cap =>
      mfAsked(["mf-virtual"])(cap)
        ? { table: { cap: cap.table.filter(call => call.fn === "resolve"), want: "no table.resolve of mf-virtual" } }
        : {},
  },
);
for (const [id, name, imported] of [
  ["K3/key-registered", "K:sub/m.js", "@dir/sub/m.js?omp-context=1"],
  ["K3/plain-path-registered", "P:sub/m.js", "@dir/sub/m.js"],
] as const)
  mfVariant(
    id,
    "control",
    mfAxes("R1", "absent"),
    (p, role) => {
      p.config.virtual = [{ name, exports: { virtual: true } }];
      // The twin is official Bun's import of the registered name.
      if (role === "twin")
        p.config.ops = [{ op: "write", path: "e.mjs", contents: mfImports(imported) }, ...p.config.ops];
    },
    { proofs: [mfReachedSite([MF_W])] },
  );
mfVariant(
  "K3/neither-registered",
  "control",
  mfAxes("R1", "absent"),
  p => {
    p.config.virtual = [{ name: "P:other-virtual.js", exports: { virtual: true } }];
  },
  { keyAbsent: true, proofs: [mfReachedSite([MF_W])] },
);
// K4: a record that never had a file, reached by a table-only alias.
mfVariant(
  "K4/import",
  "control",
  mfAxes("R1", "absent"),
  (p, role) => {
    p.files["e.mjs"] = mfImports("./alias/m.js");
    p.config.table!.map["./alias/m.js"] = { key: "sub/m.js" };
    if (role === "cap")
      p.config.ops = [{ op: "decision", path: "sub/m.js", contents: mfBody("decision") }, ...p.config.ops];
  },
  { keyAbsent: true, proofs: [mfReachedSite(["./alias/m.js"]), mfDecided] },
);
mfVariant(
  "K4/require",
  "control",
  mfAxes("R9", "absent"),
  (p, role) => {
    p.config.table!.map["./alias/m.js"] = { key: "sub/m.js" };
    p.config.ops = [
      ...(role === "cap" ? [{ op: "decision", path: "sub/m.js", contents: mfBody("decision") }] : []),
      mfOwned("request", "./alias/m.js"),
      { op: "children", owner: "o.cjs" },
    ];
  },
  { keyAbsent: true, proofs: [mfReachedSite(["./alias/m.js"]), mfDecided] },
);
// K5a: P loaded through K, deleted, then reached by a spelling that Bun's resolver cache still resolves.
for (const [id, file, text, spec] of [
  ["K5a/another-spelling", "e2.mjs", mfImports("./sub/./m.js"), "./sub/./m.js"],
  ["K5a/importer-in-directory", "sub/e3.mjs", mfImports("./m.js"), "./m.js"],
] as const)
  mfVariant(
    id,
    "control",
    mfAxes("R1", "present"),
    (p, role, shape) => {
      p.files[file] = text;
      p.config.table!.map[spec] = { key: "sub/m.js" };
      p.config.ops = [
        { op: "import", name: "first", x: "K:e.mjs", see: "first", seeAt: "ns0" },
        { op: "resolve-delete", spec: MF_W, path: "sub/m.js" },
        { op: "import", name: "second", x: `K:${file}`, see: "second", seeAt: "ns0" },
      ];
      if (role === "cap") shape.referrers.push(file);
    },
    { proofs: [mfReachedSite([spec])] },
  );
// K5b: P loaded through K, deleted, then a table-only alias to K: record reuse, compared with official Bun reaching
// cached P through a resolvable spelling, where official Bun fails the alias itself.
const MF_REUSE = {
  name: "record-reuse",
  ruling:
    "2459cad7 with loader.d.ts registerLoad (record reuse): an alias that B admits from P's resolver cache reaches K's record; the twin reaches cached P through a resolvable spelling",
  guard: mfEarlierValue("first"),
};
for (const [id, file, capText, twinText, aliasFile, aliasText, aliasSpec] of [
  [
    "K5b/import",
    "ea.mjs",
    mfImports("./alias/m.js"),
    mfImports(MF_W),
    "eb.mjs",
    mfImports("./alias/m.js"),
    "./alias/m.js",
  ],
  [
    "K5b/another-importer",
    "sub/e3.mjs",
    mfImports("./alias-m.js"),
    mfImports("./m.js"),
    "sub/e4.mjs",
    mfImports("./alias-m.js"),
    "./alias-m.js",
  ],
] as const)
  mfVariant(
    id,
    "control",
    mfAxes("R1", "present"),
    (p, role, shape) => {
      p.files[file] = role === "cap" ? capText : twinText;
      p.files[aliasFile] = aliasText;
      p.config.table!.map[aliasSpec] = { key: "sub/m.js" };
      p.config.ops = [
        { op: "import", name: "first", x: "K:e.mjs", see: "first", seeAt: "ns0" },
        { op: "resolve-delete", spec: MF_W, path: "sub/m.js" },
        { op: "import", name: "second", x: `K:${file}`, see: "second", seeAt: "ns0" },
        { op: "import", name: "alias", x: `K:${aliasFile}`, twin: true },
      ];
      if (role === "cap") shape.referrers.push(file);
    },
    {
      label: MF_REUSE,
      twinOnly: ["alias"],
      twinCheck: mfTwinUnresolved("alias"),
      proofs: [mfReachedSite([aliasSpec])],
    },
  );
mfVariant(
  "K5b/require",
  "control",
  mfAxes("R1", "present"),
  (p, role) => {
    p.config.table!.map["./alias/m.js"] = { key: "sub/m.js" };
    p.config.ops = [
      { op: "import", name: "first", x: "K:e.mjs", see: "first", seeAt: "ns0" },
      { op: "resolve-delete", spec: MF_W, path: "sub/m.js" },
      { ...mfOwned("second", role === "cap" ? "./alias/m.js" : MF_W), see: "second" },
      { ...mfOwned("alias", "./alias/m.js", "step", "o2.cjs"), twin: true },
    ];
  },
  {
    label: MF_REUSE,
    twinOnly: ["alias"],
    twinCheck: mfTwinUnresolved("alias"),
    proofs: [mfReachedSite(["./alias/m.js"])],
  },
);
mfVariant(
  "K5b/cache-refreshed",
  "control",
  mfAxes("R1", "present"),
  (p, _, shape) => {
    p.files["ea.mjs"] = mfImports("./alias/m.js");
    p.config.table!.map["./alias/m.js"] = { key: "sub/m.js" };
    p.config.ops = [
      { op: "import", name: "first", x: "K:e.mjs" },
      { op: "resolve-delete", spec: MF_W, path: "sub/m.js" },
      { op: "refresh", dir: "sub" },
      { op: "import", name: "second", x: "K:ea.mjs" },
    ];
    if (!shape.referrers.includes("ea.mjs")) shape.referrers.push("ea.mjs");
  },
  { keyAbsent: true, rejects: ["second"], proofs: [mfReachedSite(["./alias/m.js"])] },
);
// K6: an import's options that official Bun refuses before resolution, on an absent K; a static import's is a
// non-string attribute value. A require takes any options: official Bun refuses none of them.
const MF_K6_OPTIONS = ["1", "{ with: 1 }", "{ with: { type: 1 } }"];
for (const [route, text] of [
  ["R1", 'import * as ns0 from "./sub/m.js" with { type: 1 };\nexport { ns0 };\n'],
  ["R4-json", 'import * as ns0 from "./sub/d.json" with { type: 1 };\nexport { ns0 };\n'],
  [
    "R6-static",
    'import a0 from "./sub/d.json";\nimport b0 from "./sub/d.json" with { type: 1 };\nexport { a0, b0 };\n',
  ],
  ["R7", 'import * as ns0 from "./sub/m.js" with { type: 1 };\nexport { ns0 };\n'],
] as const)
  mfVariant(`K6/${route}/type-1`, "control", mfAxes(route, "absent"), p => {
    p.files["e.mjs"] = text;
  });
for (const [n, options] of MF_K6_OPTIONS.entries())
  for (const [route, text] of [
    ["R2", `export const load0 = () => import("./sub/m.js", ${options});\n`],
    ["R3", `export const load = spec => import(spec, ${options});\n`],
    ["R5-json", `export const load0 = () => import("./sub/d.json", ${options});\n`],
    [
      "R6-dynamic",
      `export const load0 = () => import("./sub/d.json");\nexport const typed0 = () => import("./sub/d.json", ${options});\n`,
    ],
  ] as const)
    mfVariant(`K6/${route}/options-${n + 1}`, "control", mfAxes(route, "absent"), p => {
      p.files["e.mjs"] = text;
    });
for (const route of ["R9", "R10", "R11-js", "R11-json", "R14"])
  mfDropped.push({
    family: "K6",
    id: `K6/${route}`,
    rule: "official Bun refuses no option of a require before resolution: require('./absent.js', { type: 1 }) and require('./absent.js', 1) fail with MODULE_NOT_FOUND",
  });
// K7: the written specifier resolves natively to another file, so B admits the request. An import keeps the fetch's
// read error of K's absent file. An owned require resolves K again as Bun's own require does: a missing file throws
// Bun's resolution error, and a file that appeared meanwhile loads. With K's file present the request loads K.
const MF_OTHER = 'export default { from: "other" };\n';
mfVariant(
  "K7/import",
  "control",
  mfAxes("R1", "absent"),
  (p, role) => {
    p.files["other.js"] = MF_OTHER;
    p.files["e.mjs"] = mfImports("./other.js");
    p.files["ek.mjs"] = mfImports(MF_W);
    p.config.table!.map = { "./other.js": { key: "sub/m.js" } };
    p.config.ops =
      role === "cap"
        ? [{ op: "import", name: "request", x: "K:e.mjs" }]
        : [
            { op: "import", name: "written", x: "K:e.mjs" },
            { op: "write", path: "sub/m.js", contents: mfBody("file") },
            { op: "resolve-delete", spec: MF_W, path: "sub/m.js" },
            { op: "import", name: "read", x: "K:ek.mjs" },
          ];
  },
  {
    label: { name: "unchanged", ruling: MF_UNCHANGED, guard: mfAsked(["./other.js"]) },
    twinOf: { request: "read" },
    twinOnly: ["written"],
    twinCheck: mfTwinValue("written"),
    proofs: [mfReachedSite(["./other.js"])],
  },
);
/** An owned require of ./other.cjs, which Bun's own resolution finds, while the table answers the absent sub/m.js. */
function mfK7Owned(p: MfProgram, role: MfRole) {
  p.files["other.cjs"] = 'module.exports = { from: "other" };\n';
  p.config.table!.map = { "./other.cjs": { key: "sub/m.js" } };
  p.config.ops =
    role === "cap"
      ? [mfOwned("request", "./other.cjs"), { op: "children", owner: "o.cjs" }]
      : [
          { ...mfOwned("request", "./other.cjs"), nativeKey: "sub/m.js" },
          { op: "children", owner: "o.cjs" },
        ];
}
mfVariant("K7/requireUnderKey", "control", mfAxes("R9", "absent"), mfK7Owned, {
  label: {
    name: "unchanged",
    ruling:
      "spec v71 line 62: the selected native operation uses the owner's require of K, including its missing-file resolution error",
    guard: mfAsked(["./other.cjs"]),
  },
  proofs: [mfReachedSite(["./other.cjs"])],
});
mfVariant(
  "K7/appears-in-onResolve",
  "control",
  mfAxes("R9", "absent"),
  (p, role) => {
    mfK7Owned(p, role);
    p.config.hooks = [
      {
        hook: "onResolve",
        filter: `${mfEscape("m.js")}\\?omp-context=1$`,
        mode: "create",
        role: "user",
        path: "sub/m.js",
        contents: mfBody("file"),
      },
    ];
  },
  { proofs: [mfReachedSite(["./other.cjs"])] },
);
mfVariant(
  "K7/placed-never-existed",
  "control",
  mfAxes("R9", "absent"),
  (p, role) => {
    mfK7Owned(p, role);
    p.config.ops = [
      { op: "place", path: "sub/m.js", see: "placed" },
      ...p.config.ops,
      { op: "entry", path: "sub/m.js", see: "after" },
    ];
  },
  {
    proofs: [mfReachedSite(["./other.cjs"])],
    extra: cap => {
      const calls = { load: cap.table.filter(call => call.fn === "load"), loadKeys: cap.loadKeys };
      return calls.load.length || calls.loadKeys.length
        ? { calls: { cap: calls, want: "no load and no loadKey call" } }
        : {};
    },
  },
);
mfVariant(
  "K7/placed-loaded-then-deleted",
  "control",
  mfAxes("R9", "present"),
  (p, role) => {
    p.files["other.cjs"] = 'module.exports = { from: "other" };\n';
    p.config.table!.map["./other.cjs"] = { key: "sub/m.js" };
    const owned = (op: MfOp): MfOp => (role === "cap" ? op : { ...op, nativeKey: "sub/m.js" });
    p.config.ops = [
      owned({ ...mfOwned("first", MF_W), see: "first" }),
      { op: "resolve-delete", spec: MF_W, path: "sub/m.js" },
      owned({ ...mfOwned("second", "./other.cjs"), see: "second" }),
      { op: "children", owner: "o.cjs" },
    ];
  },
  { proofs: [mfReachedSite(["./other.cjs"])] },
);
mfVariant(
  "K7/present",
  "control",
  mfAxes("R1", "present"),
  (p, role) => {
    p.files["other.js"] = MF_OTHER;
    p.files["e.mjs"] = mfImports("./other.js");
    p.files["ek.mjs"] = mfImports(MF_W);
    p.config.table!.map = { "./other.js": { key: "sub/m.js" } };
    p.config.ops =
      role === "cap"
        ? [{ op: "import", name: "request", x: "K:e.mjs" }]
        : [
            { op: "import", name: "written", x: "K:e.mjs" },
            { op: "import", name: "k", x: "K:ek.mjs" },
          ];
  },
  {
    label: {
      name: "table answer",
      ruling:
        "loader.d.ts LoadTable.resolve: the table's key answers the request; the twin requests the key's plain path",
      guard: mfAsked(["./other.js"]),
    },
    twinOf: { request: "k" },
    twinOnly: ["written"],
    twinCheck: mfTwinValue("written"),
    proofs: [mfReachedSite(["./other.js"])],
  },
);
// K8: the resolved-then-vanished requests keep their BuildMessage.
mfVariant("K8/import", "control", mfAxes("R12", "present"), p => {
  p.config.ops = [
    { op: "resolve-delete", spec: MF_W, path: "sub/m.js" },
    { op: "import", name: "request", x: "K:sub/m.js", same: true },
  ];
});
mfVariant("K8/requireUnderKey", "control", mfAxes("R12", "present"), p => {
  p.config.ops = [
    { op: "resolve-delete", spec: MF_W, path: "sub/m.js" },
    { op: "step", name: "request", path: "sub/m.js" },
  ];
});
// K9: requireStep and requireUnderKey resolve nothing (loader.d.ts requireUnderKey); each twin is native's read of the
// same missing file (04a6375c section 3): it resolves while the file or the link's target exists, deletes only that file,
// then requires. Through a dangling link native reads the resolved target, while the cap reads the link itself, which no
// native operation reads, so only the message's path is the cap's (352d1165).
const MF_K9_DANGLING_RULING =
  '352d1165: spec line 46 says "Every other Bun message names a file as native Bun\'s does: an error from reading a file names the path that Bun reads". requireUnderKey is "Bun\'s own `require` of the key\'s plain path" and "does not resolve a written specifier. A failed file read keeps Bun\'s original read error" (loader.d.ts:518 and :542 in the ruling; current source :554 and :583-584), so the cap reads <dir>/sub/<name>, the link itself. "As native Bun\'s does" gives no value here: no native operation reads the link. Native require resolves first; with the link already dangling it fails at resolution, and resolved while the target exists it reads the resolved real path <dir>/real/<name>. So requests[0].error.message names <dir>/sub/<name>, every other error field keeps its comparison with the native twin, and events (only the twin resolves and deletes) are not compared.';
for (const [route, state] of [
  ["R1", "dangling"],
  ["R1", "absent"],
  ["R4-json", "dangling"],
  ["R4-json", "absent"],
] as const) {
  const name = MF_ROUTES[route].subject;
  mfVariant(
    `K9/${state}/${name}`,
    "control",
    mfAxes(route, state),
    (p, role, shape) => {
      const path = `sub/${name}`;
      p.config.ops = [{ op: "step", name: "request", path }];
      if (role === "twin") {
        const target = state === "dangling" ? `real/${name}` : path;
        p.files[target] = mfText(name, "file");
        p.config.ops.unshift({ op: "resolve-delete", spec: `./${path}`, path: target });
      }
      shape.referrers.length = 0;
    },
    {
      twinCheck: twin => {
        same("twin self-check", "read preparation", mfOrdered(twin.events, [
          e => e.what === "resolved" && e.spec === `./sub/${name}`,
          e => e.what === "deleted" && e.path === (state === "dangling" ? `real/${name}` : `sub/${name}`),
          e => e.what === "request" && e.name === "request",
        ]), true, "native resolution, deletion of the read file, then the same require");
        if (state === "dangling")
          same("twin self-check", "request.error.message", String(mfOutcome(twin, "request")?.error?.message)
            .includes(`"<dir>/real/${name}"`), true, "native reads the link's resolved target");
      },
      ...(state === "dangling" ? { messagePath: [`<dir>/real/${name}`, `<dir>/sub/${name}`] as [string, string] } : {}),
    },
  );
}
// K10: bound-module and namespace keys with no file, and the mixed form's fallback.
mfVariant(
  "K10/bound-module",
  "control",
  mfAxes("R1", "absent"),
  (p, role) => {
    if (role === "cap") p.config.table!.map[MF_W] = { bound: true };
  },
  {
    label: {
      name: "bound module",
      ruling:
        "plan v2 2.3 K10: a bound-module answer keeps its contract (loader.d.ts LoadTable.boundModule), which B does not change",
      guard: mfAsked([MF_W]),
    },
    wantFrom: () => [
      {
        name: "request",
        outcome: "value",
        value: { "[namespace]": true, ns0: { "[namespace]": true, default: { bound: true } } },
      },
    ],
  },
);
mfVariant("K10/namespace", "control", mfAxes("R1", "absent"), (p, role) => {
  p.config.hooks = [
    {
      hook: "onLoad",
      filter: ".*",
      in: "mfns",
      mode: "serve",
      role: "user",
      contents: mfBody("namespace"),
      loader: "js",
    },
    // The cap's table answers the namespace key; the twin's resolution gets it from a stand-in hook.
    ...(role === "twin"
      ? [
          {
            hook: "onResolve",
            filter: `${mfEscape("sub/m.js")}$`,
            mode: "namespace",
            namespace: "mfns",
            path: "m",
            role: "stand-in",
          } as MfHook,
        ]
      : []),
  ];
  if (role === "cap") p.config.table!.map[MF_W] = { namespace: "mfns:m" };
});
mfVariant("K10/mixed-fallback", "control", mfAxes("R6-static", "absent"), (p, role) => {
  if (role === "cap") p.config.table!.map["./sub/d.json"] = { bound: true };
});
// K11: the user's onResolve throw, invalid answer and termination pass through; so does a throw of load, loadKey or
// an onLoad hook on an admitted request.
for (const mode of ["throw", "invalid", "terminate"])
  mfVariant(
    `K11/onResolve-${mode}`,
    "control",
    mfAxes("R1", "absent"),
    p => {
      p.config.hooks = [{ hook: "onResolve", filter: `${mfEscape("m.js")}$`, mode, role: "user" }];
    },
    mode === "terminate" ? { exit: 7 } : {},
  );
mfVariant("K11/load-throws-admitted", "control", mfAxes("R1", "absent"), (p, role) => {
  p.files["other.js"] = MF_OTHER;
  p.files["e.mjs"] = mfImports("./other.js");
  p.config.table!.map = { "./other.js": { key: "sub/m.js" } };
  p.config.table!.load = "throw";
  if (role === "twin")
    p.config.hooks = [
      { hook: "onLoad", filter: "other\\.js$", mode: "throw", role: "stand-in", message: "load threw" },
    ];
});
const mfLoadKeyStandIn = (file: string): MfHook => ({
  hook: "onLoad", filter: `${mfEscape(file)}$`, mode: "throw", role: "stand-in",
  error: "LoadKeyError", message: "loadKey's own",
});
mfVariant("K11/loadKey-throws-admitted", "control", mfAxes("R9", "absent"), (p, role) => {
  p.files["other.cjs"] = 'module.exports = { from: "other" };\n';
  p.config.table!.map = { "./other.cjs": { key: "sub/m.js" } };
  p.config.ops = [mfOwned("request", "./other.cjs", "throw-own"), { op: "children", owner: "o.cjs" }];
  if (role === "twin") p.config.hooks = [mfLoadKeyStandIn("other.cjs")];
});
mfAlias("K11/onLoad-throws-admitted", "R1/present/none/onload-throws/one/none");
// K12: a failed owned require adds no child edge.
mfAlias("K12/R9", "R9/absent/none/none/one/none");

// The removed capabilities: each variant shows the capability gone, native's resolution
// error with its callback not called; each replacement shows what it keeps.
const MF_NAMESPACE_KEEPS =
  "none of the file key's metadata, typed-file assets, per-load identity, CommonJS cache semantics or loadKey call";
// Row 1: table.load serves text, data or an object for a key with no file.
mfAlias("row1/gone/text", "R1/absent/none/load-text/one/none");
mfVariant(
  "row1/gone/data",
  "capability",
  mfAxes("R1", "absent"),
  p => {
    Object.assign(p.config.table!, { load: "text", text: '{ "from": "table" }\n', loader: "json" });
  },
  { keyAbsent: true, proofs: [mfReachedSite([MF_W])] },
);
mfVariant(
  "row1/gone/object",
  "capability",
  mfAxes("R1", "absent"),
  p => {
    p.config.table!.load = "object";
  },
  { keyAbsent: true, proofs: [mfReachedSite([MF_W])] },
);
mfVariant(
  "row1/namespace-provider",
  "capability",
  mfAxes("R1", "absent"),
  p => {
    p.config.hooks = [
      {
        hook: "onResolve",
        filter: `${mfEscape("m.js")}$`,
        mode: "namespace",
        namespace: "mfns",
        path: "m",
        role: "user",
      },
      {
        hook: "onLoad",
        filter: ".*",
        in: "mfns",
        mode: "serve",
        role: "user",
        contents: mfBody("namespace"),
        loader: "js",
      },
    ];
  },
  { keeps: [MF_NAMESPACE_KEEPS] },
);
mfVariant(
  "row1/published-in-resolve",
  "capability",
  mfAxes("R1", "present", "load-text"),
  (p, role) => {
    if (role !== "cap") return;
    delete p.files["sub/m.js"];
    p.config.table!.map[MF_W] = { key: "sub/m.js", publish: "sub/m.js" };
  },
  {
    keeps: [
      "the table protocol: resolve answers the key, load is asked for it and compiled told of its text",
      "the key's identity per load",
    ],
    proofs: [mfReachedSite([MF_W])],
    extra: cap =>
      cap.table.some(call => call.fn === "load" && call.key === "<dir>/sub/m.js?omp-context=1")
        ? {}
        : { table: { cap: cap.table, want: "a load call of the published key" } },
  },
);
mfAlias("row6/replacement", "row1/published-in-resolve");
// Row 2: a commonjs answer under a key with no file; its replacement publishes the file before resolution.
mfVariant(
  "row2/gone",
  "capability",
  mfAxes("R1", "absent"),
  p => {
    p.config.table!.load = "commonjs";
  },
  { keyAbsent: true, proofs: [mfReachedSite([MF_W])] },
);
mfVariant(
  "row2/published",
  "capability",
  mfAxes("R1", "present"),
  (p, role) => {
    p.files["sub/m.js"] = `module.exports = { from: "${role === "cap" ? "file" : "table"}" };\n`;
    if (role === "cap") p.config.table!.load = "commonjs";
  },
  { keeps: ["the commonjs answer as the key's record"], proofs: [mfReachedSite([MF_W])] },
);
// Row 3: an onLoad hook serves, throws or stays pending for such a key; the replacement is an onResolve answer that
// official Bun accepts, mapped to the hook's target.
for (const [mode, user] of [
  ["serve", "onload-serves"],
  ["throw", "onload-throws"],
  ["pending", "onload-pending"],
] as const) {
  mfAlias(`row3/gone/${mode}`, `R1/absent/none/${user}/one/none`);
  mfVariant(
    `row3/onResolve-answer/${mode}`,
    "capability",
    mfAxes("R1", "absent"),
    p => {
      p.config.hooks = [
        { hook: "onResolve", filter: `${mfEscape("m.js")}$`, mode: "answer", path: "sub/m.js", role: "user" },
        {
          hook: "onLoad",
          filter: `${mfEscape("m.js")}$`,
          mode,
          role: "user",
          contents: mfBody("hook"),
          loader: "js",
          message: "onLoad threw",
        },
      ];
    },
    { keeps: ["the hook's answer for the key's plain path"], proofs: [mfReachedSite([MF_W])] },
  );
}
// Row 4: loadKey returns a value or throws its own error; replacements: a virtual module, or a file published before
// resolution, whose loadKey result is the result (loader.d.ts requireWithOwner).
for (const [mode, loadKey] of [
  ["value", "value"],
  ["throw", "throw-own"],
] as const) {
  mfVariant(
    `row4/gone/${mode}`,
    "capability",
    mfAxes("R9", "absent"),
    p => {
      p.config.ops = [mfOwned("request", MF_W, loadKey), { op: "children", owner: "o.cjs" }];
    },
    { keyAbsent: true, proofs: [mfReachedSite([MF_W])] },
  );
  mfVariant(
    `row4/published/${mode}`,
    "capability",
    mfAxes("R9", "present"),
    (p, role) => {
      // loadKey's own value has no native equal; its own throw has the K11 stand-in twin (04a6375c section 4).
      p.config.ops = role === "cap" || mode === "throw" ? [mfOwned("request", MF_W, loadKey)] : [];
      if (role === "twin" && mode === "throw") p.config.hooks = [mfLoadKeyStandIn("m.js")];
    },
    {
      ...(mode === "value" ? {
        label: {
          name: "loadKey result",
          ruling:
            "loader.d.ts requireWithOwner: a key of a file in a load is given to loadKey, whose result is the result and any other throw is thrown as it is",
          guard: (cap: MfRecord) => cap.loadKeys.includes("<dir>/sub/m.js?omp-context=1"),
        },
        wantFrom: () => [{ name: "request", outcome: "value", value: { fromLoadKey: true } }],
      } : {}),
      keeps: ["the loadKey call and its result"],
      proofs: [mfReachedSite([MF_W])],
    },
  );
}
mfVariant(
  "row4/virtual-module",
  "capability",
  mfAxes("R9", "absent"),
  (p, role) => {
    p.config.virtual = [{ name: "P:sub/m.js", exports: { fromVirtual: true } }];
    if (role === "cap") p.config.table!.map = {};
  },
  { keeps: [MF_NAMESPACE_KEEPS] },
);
// Row 5: a Module._extensions handler runs for such a key; replacements: the file published before resolution, and
// requireStep's split handler call.
mfAlias("row5/gone", "R10/absent/none/none/one/none");
mfAlias("row5/published", "R10/present/none/none/one/none");
mfVariant(
  "row5/split-step",
  "capability",
  mfAxes("R10", "present"),
  p => {
    p.config.ops = [{ op: "step-handler", name: "request", path: "sub/m.mfx" }];
  },
  { keeps: ["the user handler's call, through requireStep's step"] },
);
// Row 6: a callback creates the file or registers a provider late.
mfVariant(
  "row6/gone/load-creates",
  "capability",
  mfAxes("R1", "absent"),
  p => {
    Object.assign(p.config.table!, { load: "create-file", text: mfBody("created") });
  },
  { keyAbsent: true, proofs: [mfReachedSite([MF_W])] },
);
mfVariant(
  "row6/gone/loadKey-creates",
  "capability",
  mfAxes("R9", "absent"),
  p => {
    p.config.makeTarget = "sub/m.js";
    p.config.ops = [mfOwned("request", MF_W, "make-target"), { op: "children", owner: "o.cjs" }];
  },
  { keyAbsent: true, proofs: [mfReachedSite([MF_W])] },
);
mfVariant(
  "row6/gone/registers-provider",
  "capability",
  mfAxes("R1", "absent"),
  p => {
    p.config.table!.load = "register-provider";
  },
  { keyAbsent: true, proofs: [mfReachedSite([MF_W])] },
);
// Row 7: a live generated record reached through an unresolved alias; replacements: a virtual or a file-backed
// resolution.
mfAlias("row7/gone/import", "K4/import");
mfAlias("row7/gone/require", "K4/require");
mfVariant(
  "row7/virtual",
  "capability",
  mfAxes("R1", "absent"),
  p => {
    p.config.virtual = [{ name: "mf-alias", exports: { fromVirtual: true } }];
    p.files["e.mjs"] = mfImports("mf-alias");
  },
  { keeps: [MF_NAMESPACE_KEEPS] },
);
mfVariant(
  "row7/file-backed",
  "capability",
  mfAxes("R1", "absent"),
  (p, role) => {
    const write: MfOp = { op: "write", path: "sub/m.js", contents: mfBody("decision") };
    p.config.ops = [
      ...(role === "cap" ? [{ op: "decision", path: "sub/m.js", contents: mfBody("decision") }] : []),
      write,
      ...p.config.ops,
    ];
  },
  { keeps: ["the generated record, which its resolution now reaches"], proofs: [mfReachedSite([MF_W]), mfDecided] },
);
// Row 8: the error or side effects of load or loadKey replace native's error; replacements: a throw from onResolve
// or from table.resolve.
mfAlias("row8/gone/load-throws", "R1/absent/none/load-throws/one/none");
mfAlias("row8/gone/loadKey-throws", "row4/gone/throw");
mfAlias("row8/gone/side-effects", "R1/absent/none/reentry/one/none");
mfAlias("row8/onResolve-throws", "K11/onResolve-throw");
mfVariant(
  "row8/resolve-throws",
  "capability",
  mfAxes("R1", "absent"),
  (p, role) => {
    if (role === "cap") p.config.table!.map[MF_W] = { throws: true };
    // The twin's resolution throws the same error from a stand-in hook.
    else
      p.config.hooks = [
        {
          hook: "onResolve",
          filter: `${mfEscape("m.js")}$`,
          mode: "throw",
          role: "stand-in",
          error: "ResolveError",
          message: "resolve threw",
        },
      ];
  },
  { keeps: ["the user's own error for the request"], proofs: [mfReachedSite([MF_W])] },
);

const mfRevisitControls: {
  id: string; route: "R1" | "R7" | "R6-static"; mode: string; root?: "import" | "require";
}[] = [];
for (const route of ["R1", "R7"] as const)
  for (const mode of ["throw", "invalid-answer", "getter-throws", "reject", "pending-reject", "pending", "nested", "vanish"])
    mfRevisitControls.push({ id: `admitted-revisit/${route}/${mode}`, route, mode });
for (const mode of ["throw", "invalid-answer", "getter-throws", "reject", "pending-reject", "pending"])
  mfRevisitControls.push({ id: `admitted-delivery/R6-static/${mode}`, route: "R6-static", mode });
for (const root of ["import", "require"] as const)
  mfRevisitControls.push({ id: `admitted-root/${root}/throw`, route: "R1", mode: "throw", root });
function mfR1VanishOrder(record: MfRecord) {
  const ordered = [
    record.events.find(event => event.what === "resolved"),
    record.events.find(event => event.what === "deleted" && event.path === "sub/m.js"),
    record.events.find(event => event.what === "request" && event.name === "first"),
    record.events.find(event => event.what === "onResolve" && event.role === "user" &&
      event.path === "./sub/m.js" && event.importer === "<dir>/e1.mjs"),
    record.events.find(event => event.what === "settled" && event.name === "first"),
    record.events.find(event => event.what === "written" && event.path === "sub/m.js"),
    record.events.find(event => event.what === "request" && event.name === "second"),
    record.events.find(event => event.what === "onResolve" && event.role === "user" &&
      event.path === "./sub/m.js" && event.importer === "<dir>/e2.mjs"),
    record.events.find(event => event.what === "settled" && event.name === "second"),
  ];
  return ordered.every((event, index) =>
    event !== undefined && Number.isSafeInteger(event.ord) && event.ord > 0 &&
    (index === 0 || event.ord > (ordered[index - 1]?.ord ?? Infinity)));
}
for (const control of mfRevisitControls) {
  mfVariant(control.id, "control", mfAxes(control.route, "present"), (p, role, shape) => {
    const file = MF_ROUTES[control.route].subject;
    const spec = `./sub/${file}`;
    const source = mfImporter(MF_ROUTES[control.route], [spec], false);
    p.files["e1.mjs"] = source;
    p.files["e2.mjs"] = source;
    const op = control.root ?? (control.route === "R7" ? "require" : "import");
    const request1: MfOp = { op, name: "first", x: control.root ? `K:sub/${file}` : "K:e1.mjs" };
    const request2: MfOp = { op, name: "second", x: control.root ? `K:sub/${file}` : "K:e2.mjs" };
    const body = mfText(file, "file");
    if (control.mode === "vanish") {
      p.config.hooks = [{ hook: "onResolve", filter: mfFilter(file), mode: "observe", role: "user" }];
      p.config.ops = [
        { op: "resolve-delete", spec, path: `sub/${file}` },
        request1,
        { op: "write", path: `sub/${file}`, contents: body },
        request2,
      ];
    } else {
      p.config.hooks = [{
        hook: "onLoad", filter: mfFilter(file), mode: "controlled", role: "user",
        path: `sub/${file}`, contents: body, loader: mfLoader(file), message: "admitted hook",
      }];
      p.config.ops = [
        { op: "hook-mode", mode: control.mode },
        request1,
        { op: "hook-mode", mode: null },
        request2,
      ];
    }
    if (role === "cap") {
      shape.referrers.splice(0, shape.referrers.length, ...(control.root ? [] : ["e1.mjs", "e2.mjs"]));
      shape.capSpecs = [spec];
    }
  }, {
    keyAbsent: false,
    twinCheck: twin => {
      const first = twin.requests.find(request => request.name === "first");
      const second = twin.requests.find(request => request.name === "second");
      if (control.route === "R1" && control.mode === "vanish") {
        for (const request of [first, second]) {
          same("twin self-check", `${request?.name}.outcome`, request?.outcome, "rejection");
          same("twin self-check", `${request?.name}.error.class`, request?.error?.class,
            { constructor: "BuildMessage", name: "BuildMessage" });
          same("twin self-check", `${request?.name}.error.message`, request?.error?.message,
            'ENOENT reading "<dir>/sub/m.js"');
        }
        same("twin self-check", "bodies", twin.bodies, {}, "neither admitted read executes the subject");
        same("twin self-check", "second.onResolve", twin.hooks.some(call =>
          call.hook === "onResolve" && call.role === "user" && call.path === "./sub/m.js" &&
          call.importer === "<dir>/e2.mjs"), true, "the second static importer reaches the user's resolver");
        same("twin self-check", "revisit.order", mfR1VanishOrder(twin), true,
          "resolve, delete, first request and settlement, rewrite, second request, e2 resolution and settlement");
      } else if (["vanish", "nested"].includes(control.mode))
        same("twin self-check", "second.outcome", second?.outcome, "value", "a fresh request after recovery");
      if (control.mode === "throw") {
        same("twin self-check", "first.error.class", first?.error?.class,
          { constructor: "HookError", name: "HookError" }, "the immediate onLoad CALL throw");
        same("twin self-check", "first.error.message", first?.error?.message, "admitted hook:1");
      }
      if (control.mode === "vanish") {
        const readError = first?.error;
        const errorClass = readError?.class as { name?: string } | undefined;
        same("twin self-check", "first.admittedRead", errorClass?.name !== "ResolveMessage" &&
          typeof readError?.message === "string" && /ENOENT reading/.test(readError.message) &&
          readError.message.includes("<dir>/sub/m.js"), true, "an admitted native read failure, not resolution refusal");
        const resolved = twin.events.find(event => event.what === "resolved");
        same("twin self-check", "pre-resolution", resolved && {
          spec: resolved.spec, base: resolved.base, resolved: resolved.resolved, type: resolved.type,
        }, { spec: "./sub/m.js", base: "<dir>", resolved: "<dir>/sub/m.js", type: null });
        same("twin self-check", "resolution.trace", twin.events.some(event =>
          event.what === "onResolve" && event.role === "user" && event.path === "./sub/m.js" &&
          event.importer === "<dir>/e1.mjs" &&
          event.ord > (twin.events.find(event => event.what === "request" && event.name === "first")?.ord ?? Infinity)),
          true, "the admitted request itself resolved the identical written specifier and importer base");
      } else if (control.mode === "nested") {
        same("twin self-check", "first.outcome", first?.outcome, "value", "the outer root survives the caught inner failure");
        same("twin self-check", "nested.outcome", twin.requests.find(request => request.name === "nested")?.outcome,
          "throw", "the inner same-key synchronous request fails inside the outer hook");
      }
    },
    proofs: [
      cap => cap.requests.some(request => request.name === "first") && cap.requests.some(request => request.name === "second")
        ? null : "both static-importer requests were not observed",
      ...(control.route === "R1" && control.mode === "vanish"
        ? [(cap: MfRecord) => mfR1VanishOrder(cap) ? null :
          "R1 read revisit did not resolve, delete, finish the first request, rewrite, request e2, resolve in the user hook and settle in order"]
        : []),
    ],
  });
}
for (const route of ["R9"]) {
  for (const graph of ["inside-graph", "outside-graph"]) {
    const target = "other/sub/m.js";
    mfVariant(`paths-other/${route}/${graph}`, "control", mfAxes(route, "present"), p => {
      p.config.observeFileLoads = true;
      for (const [file, from] of [["sub/m.js", "file"], [target, "other"]])
        p.files[file] = `globalThis.fileLoads.push({ file: ${JSON.stringify(file)}, id: import.meta.url });\n${mfBody(from)}`;
      const request = { ...mfOwned("request", MF_W, MF_ROUTES[route].loadKey), options: { paths: ["@other"] }, see: "request" };
      p.config.ops = [
        ...(graph === "inside-graph"
          ? [{ ...mfOwned("first", `./${target}`, MF_ROUTES[route].loadKey), see: "first" }] : []),
        request,
        { op: "children", owner: "o.cjs" },
      ];
      if (graph === "inside-graph") {
        p.config.table!.map[`./${target}`] = { key: target };
        p.config.table!.keys = { [target]: target };
      }
    }, { proofs: [mfReachedSite([MF_W])],
      twinCheck: twin => {
        same("twin self-check", "bodies", twin.bodies, { other: 1 }, "one evaluation of the other file");
        same("twin self-check", "fileLoads", twin.fileLoads, [{
          file: target, id: `file://<dir>/${target}`,
        }], "the native selected file's own module id");
        if (graph === "inside-graph")
          same("twin self-check", "identity", twin.identity, { "first~request": true }, "the preloaded other-file record");
      },
    });
  }
}
for (const cell of mfCells) {
  const config = cell.shape.programs.cap.config;
  if (config.ops.some(op => op.op === "decision")) {
    config.requestBodyCounts = true;
    for (const op of config.ops)
      if (op.op === "import") op.setupRecordAt = ["ns0"];
  }
}
for (const route of ["R9"]) {
  const cell = mfCells.find(cell => cell.id === `${route}/present/none/reentry/one/none`)!;
  for (const op of cell.shape.programs.twin.config.ops)
    if (op.op === "owned") {
      op.nativeKey = cell.subject!;
      op.nativeReentry = true;
    }
}
for (const cell of mfCells) {
  const [route, state, change, user] = cell.id.split("/");
  const savedHandler = ["R11-js", "R11-json"].includes(route);
  const postDropRoute = ["R9", "R10"].includes(route);
  if (!savedHandler && !postDropRoute) continue;
  if (savedHandler && state === "query-dir" && user === "none") {
    // The twin is Bun's own require of the written path in the ?-free layout with the same extension handler, which
    // runs on the file's real path and records that child (7690eebc); only the child's name is the catalogued K.
    const real = `<dir>/${cell.shape.programs.twin.config.links.find(([link]) => link === cell.subject)![1]}`;
    cell.twinCheck = twin => {
      same("twin self-check", "setup", twin.setup, [], "Bun's own require of the written path, with no request of K");
      same(
        "twin self-check",
        "hooks.extension",
        twin.hooks.filter(call => call.hook === "extension"),
        [{ hook: "extension", path: real, role: "user" }],
        "the handler runs on the file's real path",
      );
      same("twin self-check", "children", twin.children, { "o.cjs": [real] }, "the owner records that child");
    };
    continue;
  }
  const dropped = state === "present" && change === "none" && ["drop-between", "hook-drops", "resolve-drops"].includes(user);
  if (!dropped) continue;
  const ops = cell.shape.programs.twin.config.ops;
  const dropStage = postDropRoute && dropped
    ? ({ "drop-between": "loadKey", "hook-drops": "onResolve", "resolve-drops": "resolve" } as const)[user] : undefined;
  if (dropStage === "onResolve")
    for (const role of ["cap", "twin"] as const)
      for (const hook of cell.shape.programs[role].config.hooks)
        if (hook.hook === "onResolve" && hook.mode === "drop") {
          hook.filter = mfFilter(MF_ROUTES[route].subject);
          hook.dropPath = `./${cell.subject}`;
        }
  for (const op of ops) if (op.op === "owned") {
    op.nativeKey = cell.subject!;
    if (dropStage) op.nativeDropStage = dropStage;
  }
  if (dropStage) cell.proofs.push(cap => {
    const written = `./${cell.subject}`;
    const key = `<dir>/${cell.subject}?${Q}`;
    const stage = dropStage === "onResolve"
      ? [(e: MfRecord["events"][number]) => e.what === "onResolve" && e.path === written &&
          e.importer === "<dir>/o.cjs" && e.role === "user"]
      : [(e: MfRecord["events"][number]) => e.what === "table.resolve" && e.specifier === written,
        ...(dropStage === "loadKey" ? [(e: MfRecord["events"][number]) => e.what === "loadKey" && e.key === key] : [])];
    return cap.events.filter(e => e.what === "drop").length === 1 && mfOrdered(cap.events, [
      e => e.what === "request" && e.name === "request", ...stage,
      e => e.what === "drop" && e.where === dropStage,
      e => e.what === "settled" && e.name === "request",
    ]) ? null : `the request did not drop its table at ${dropStage} before settling`;
  });
  if (change !== "none") continue;
  const twinTarget = cell.shape.programs.twin.config.links.find(([link]) => link === cell.subject)?.[1];
  const premise = ops.filter(op => op.op === "owned").map(op => ({
    op: "native-key-request", written: op.spec, owner: `<dir>/${op.owner}`,
    resolvedWritten: `<dir>/${twinTarget ?? cell.subject}`, requestedKey: `<dir>/${cell.subject}?${Q}`,
    ...(dropStage ? { capDropStage: dropStage } : {}),
  }));
  cell.twinCheck = twin => {
    same("twin self-check", "setup", twin.setup.map(({ onResolve: _, ...entry }) => entry), premise,
      "the successful native-key-request of the written specifier");
    if (dropStage) {
      const written = { hook: "onResolve", path: `./${cell.subject}`, importer: "<dir>/o.cjs", role: "user" };
      same("twin self-check", "setup.onResolve", twin.setup.map(entry => entry.onResolve),
        [dropStage === "onResolve" ? [written] : []],
        "the written request's native owner-resolution hook trace");
      if (route === "R9" && dropStage === "onResolve")
        same("twin self-check", "hooks.onResolve", twin.hooks.filter(call => call.hook === "onResolve"),
          [written, { ...written, path: `<dir>/${cell.subject}?${Q}` }],
          "the recorded native hook-held written resolution followed by require(K)");
    }
  };
}
for (const route of ["R11-js", "R11-json"]) {
  const file = MF_ROUTES[route].subject;
  mfVariant(
    `R11-canonical/${file}/physical-question-mark`,
    "control",
    mfAxes(route, "present"),
    (p, role, shape) => {
      const physical = role === "cap" ? `real/q?x/${file}` : `real/qx/${file}`;
      p.files[physical] = mfText(file, "canonical");
      p.config.table!.subject = physical;
      p.config.table!.map[`./sub/${file}`] = { key: physical };
      p.config.ops = [mfOwned("request", `./sub/${file}`, "saved-step"), { op: "children", owner: "o.cjs" }];
      p.config.observeCacheKeys = true;
      if (role === "twin")
        p.config.ops = [
          { op: "owned", name: "request", owner: "o.cjs", spec: `./${physical}`, loadKey: "saved-step" },
          { op: "children", owner: "o.cjs" },
        ];
      if (role === "cap") shape.capSpecs = [`./sub/${file}`];
    },
    {
      subject: `real/q?x/${file}`,
      pathMap: [[`<dir>/real/qx/${file}`, `<dir>/real/q?x/${file}`]],
      proofs: [
        cap =>
          cap.loadKeys.includes(`<dir>/real/q?x/${file}?${Q}`) &&
          cap.hooks.some(call => call.hook === "extension" && call.path === `<dir>/real/q?x/${file}`)
            ? null
            : "the canonical saved-handler route did not receive the real-path key and filename",
      ],
    },
  );
}
for (const route of ["R1", "R2", "R3", "R7"]) {
  const absent = mfCells.find(cell => cell.id === `${route}/absent/none/load-throws/one/none`)!;
  const prior = absent.twinCheck;
  absent.resolutionDiagnostics = true;
  absent.twinCheck = twin => {
    prior?.(twin);
    same("twin self-check", "hooks", twin.hooks, [], "resolution fails before any stand-in call");
  };
}
function mfHookPath(cell: MfCell, hook: string, path: string) {
  const config = cell.shape.programs.cap.config;
  const liveTyped = cell.id.startsWith("R14/") && config.table &&
    !config.ops.some(op => op.op === "drop") &&
    !config.hooks.some(hook => hook.hook === "onResolve" && hook.mode === "drop");
  return liveTyped && hook === "onLoad" && path === `<dir>/${cell.subject}?${Q}`
    ? `<dir>/${cell.subject}` : path;
}
/**
 * `error` with each twin path of `pathMap` replaced by the cap's physical path in the fields that name a file: the read
 * message, stack frames, `sourceURL`, `referrer`, `requireStack` and `position.file`. In a `file:` URL the physical
 * path's `?` is `%3F`. `specifier` is what a source wrote, so it stays as the twin recorded it.
 */
function mfPhysicalError(error: Record<string, unknown>, pathMap: readonly [string, string][]) {
  if (!pathMap.length) return error;
  const mapped = (value: unknown) => {
    if (typeof value !== "string") return value;
    let text = value;
    for (const [from, to] of pathMap)
      text = text.replace(new RegExp(`(file://)?${mfEscape(from)}(?![\\w./-])`, "g"),
        (_, url: string | undefined) => (url ? url + to.replaceAll("?", "%3F") : to));
    return text;
  };
  const out = { ...error };
  for (const field of ["message", "stack", "sourceURL", "referrer"])
    if (field in out) out[field] = field === "stack" ? mapStack(out[field], stack => mapped(stack) as string) : mapped(out[field]);
  if (Array.isArray(out.requireStack)) out.requireStack = out.requireStack.map(mapped);
  const position = out.position;
  if (position && typeof position === "object" && "file" in position) out.position = { ...position, file: mapped(position.file) };
  return out;
}
/** The compared part of a record: requests, user hook calls, body counts, owners' children, identities, rejections. */
function mfCompared(cell: MfCell, record: MfRecord, category: "setup" | "twin self-check") {
  let bodies = record.bodies;
  if (cell.shape.programs.cap.config.requestBodyCounts && category === "setup") {
    const baseline = record.events.find(event => event.what === "request")?.bodies;
    const counts = (value: unknown): value is Record<string, number> => value !== null && typeof value === "object" &&
      !Array.isArray(value) && Object.values(value).every(count => typeof count === "number" && Number.isInteger(count) && count >= 0);
    same(category, "request.bodies", counts(baseline) && counts(record.bodies),
      true, "nonnegative integer body counts at request start and at completion");
    const decisions = record.setup.filter(step => step.op === "decision");
    for (const request of record.requests)
      same(category, "request.servedSetup", Array.isArray(request.servedSetup) &&
        request.servedSetup.length === decisions.length && request.servedSetup.every(served =>
          typeof served === "boolean" && (!served || request.outcome === "value")),
        true, "strict in-child setup-record identity witnesses on each request outcome");
    const served = record.requests.some(request => request.servedSetup?.some(sameRecord => sameRecord));
    if (!served) {
      const before = baseline as Record<string, number>;
      bodies = Object.fromEntries([...new Set([...Object.keys(record.bodies), ...Object.keys(before)])]
        .map(from => [from, (record.bodies[from] ?? 0) - (before[from] ?? 0)] as const)
        .filter(([, count]) => count !== 0));
    }
  }
  return {
    requests: record.requests.map(({ servedSetup: _, ...request }) => request),
    hooks: record.hooks.filter(call => call.role === "user").map(({ role: _, ...call }) => call),
    bodies,
    ...(cell.shape.programs.cap.config.observeFileLoads ? { fileLoads: record.fileLoads } : {}),
    ...(cell.shape.programs.cap.config.observeCacheKeys ? { cacheKeys: record.cacheKeys } : {}),
    children: record.children,
    identity: record.identity,
    unhandled: record.unhandled,
  };
}
/**
 * A static root whose two dependencies import the same missing file: official Bun transpiles both on its worker pool,
 * so either importer's rejection can come first, and the cap's error must equal one whole native importer error.
 */
function mfHasCompetingStaticImporters(cell: MfCell) {
  return ["R1", "R4-json", "R4-text", "R6-static"].some(
    route => cell.id === `${route}/absent/none/none/two-modules/none`,
  );
}
/**
 * The names that a file the cap's table answers with `key` gets: K for the key's own path, and for the twin's link
 * target, its real path with the load's query. Native cannot represent a real path holding `?`, so that target keeps
 * the catalogued K.
 */
function mfAnswerNames(cell: MfCell, key: string, physical: (path: string) => string): [string, string][] {
  const keyPath = `<dir>/${key}`;
  const names: [string, string][] = [[keyPath, `${keyPath}?${Q}`]];
  const target = cell.shape.programs.twin.config.links.find(([link]) => link === key)?.[1];
  if (target) {
    const targetPath = physical(`<dir>/${target}`);
    names.push([targetPath, targetPath.includes("?") ? `${keyPath}?${Q}` : `${targetPath}?${Q}`]);
  }
  return names;
}
/**
 * Whether Bun's own parse of the subject reads it as code: by the loader that a user onLoad hook or the table answers,
 * else by its extension's.
 */
function mfSubjectParsedAsCode(cell: MfCell) {
  const config = cell.shape.programs.cap.config;
  const answered = config.hooks.find(hook => hook.hook === "onLoad" && hook.role === "user" && hook.loader)?.loader;
  return !["json", "toml", "text"].includes(answered ?? config.table?.loader ?? mfLoader(cell.subject ?? ""));
}
function mfJudge(cell: MfCell, twinRun: ChildRun, capRun: ChildRun, importerTwins: (ChildRun | undefined)[] = []) {
  const twin = twinRun.record as unknown as MfRecord;
  const cap = capRun.record as unknown as MfRecord;
  same("twin self-check", "exit code", twinRun.exitCode, cell.exit ?? 0, "the cell's exit");
  cell.twinCheck?.(twin);
  for (const proof of cell.proofs) {
    const failed = proof(cap, twin);
    if (failed) throw new Unequal("setup", "proof", failed, "the cell's setup", "expected");
  }
  const roles = cell.shape.referrers.map(r => ({ native: `<dir>/${r}`, keyed: `<dir>/${r}?${Q}` }));
  const physical = (path: string) => cell.pathMap?.find(([from]) => from === path)?.[1] ?? path;
  const subjectNames = new Map(cell.subject ? mfAnswerNames(cell, cell.subject, physical) : []);
  const subjectAsCode = mfSubjectParsedAsCode(cell);
  const referred = (error: Record<string, unknown>) => {
    const physicalError = codeFileNamed(mfPhysicalError(error, cell.pathMap ?? []), subjectNames, subjectAsCode);
    if (!cell.resolutionDiagnostics) return expectedError(physicalError, roles);
    let mapped = physicalError;
    for (const role of roles) {
      mapped = withForkReferrer(mapped, role.native, role.keyed);
      mapped = { ...mapped, stack: mapStack(mapped.stack, stack => {
        let requireStack = false;
        return stack.split("\n").map((line, n) => {
          if (n === 0) return withForkReferrer({ message: line }, role.native, role.keyed).message;
          if (line === "Require stack:") requireStack = true;
          else if (requireStack && !line.startsWith("- ")) requireStack = false;
          return requireStack && line === `- ${role.native}` ? `- ${role.keyed}` : line;
        }).join("\n");
      }) };
    }
    return mapped;
  };
  const want = mfCompared(cell, twin, "twin self-check");
  const twinName = Object.fromEntries(Object.entries(cell.twinOf ?? {}).map(([c, t]) => [t, c]));
  want.requests = twin.requests
    .filter(r => !cell.twinOnly?.includes(r.name))
    .map(r => ({ ...r, name: twinName[r.name] ?? r.name, ...(r.error ? { error: referred(r.error) } : {}) }))
    .map(r => cell.messagePath && typeof r.error?.message === "string" ? { ...r, error: { ...r.error,
      message: r.error.message.replaceAll(`"${cell.messagePath[0]}"`, `"${cell.messagePath[1]}"`) } } : r);
  for (const contract of cell.wantFrom?.(twin) ?? []) {
    const at = want.requests.findIndex(r => r.name === contract.name);
    if (at < 0) want.requests.push(contract);
    else want.requests[at] = contract;
  }
  want.unhandled = twin.unhandled.map(referred);
  const wanted = structuredClone(want);
  wanted.hooks = wanted.hooks.map(call => call.hook === "onResolve" ? call :
    { ...call, path: mfHookPath(cell, call.hook, physical(call.path)) });
  const childKeys = new Map<string, string>();
  for (const answer of Object.values(cell.shape.programs.cap.config.table?.map ?? {}))
    if (answer.key) for (const [path, name] of mfAnswerNames(cell, answer.key, physical)) childKeys.set(path, name);
  if (cell.shape.programs.cap.config.observeFileLoads)
    for (const [path, key] of Object.entries(cell.shape.programs.cap.config.table?.keys ?? {}))
      childKeys.set(`<dir>/${path}`, `<dir>/${key}?${Q}`);
  for (const [owner, children] of Object.entries(wanted.children))
    wanted.children[owner] = children.map(child => {
      const path = physical(child);
      return childKeys.get(path) ?? path;
    });
  if (wanted.fileLoads)
    wanted.fileLoads = wanted.fileLoads.map(load => {
      const url = load.id.startsWith("file://") ? "file://" : "";
      const path = url ? load.id.slice(url.length) : load.id;
      return { ...load, id: url + (childKeys.get(path) ?? path) };
    });
  for (const [owner, keys] of Object.entries(wanted.cacheKeys ?? {}))
    wanted.cacheKeys![owner] = keys.map(entry => entry.map(key => childKeys.get(physical(key)) ?? physical(key)));
  const got = mfCompared(cell, cap, "setup");
  if (mfHasCompetingStaticImporters(cell)) {
    const candidates = importerTwins.map((run, index) => {
      const importer = `<dir>/e${index + 1}.mjs`;
      same("twin self-check", `importer-e${index + 1}.recorded`, !!run?.record, true,
        "an independent native error from each root dependency");
      same("twin self-check", `importer-e${index + 1}.exitCode`, run!.exitCode, 0, "a completed native observation");
      const record = run!.record as unknown as MfRecord;
      const request = record.requests.find(request => request.name === "request");
      same("twin self-check", `importer-e${index + 1}.error.referrer`, request?.error?.referrer, importer,
        "the native error of this importer");
      same("twin self-check", `importer-e${index + 1}.outcome`, request?.outcome, "rejection");
      return referred(request!.error!);
    });
    const observed = got.requests[0]?.error;
    const matched = candidates.find(candidate => Bun.deepEquals(comparisonValue(observed, candidate, "requests[0].error"), candidate));
    same("cap", "requests[0].error.native-alternative", !!matched, true,
      "one complete native error, never fields selected from different importers");
    wanted.requests[0] = { ...wanted.requests[0], error: matched! };
  }
  if (GRAPH_FRAME_CELLS[cell.id])
    for (const requests of [got.requests, wanted.requests])
      for (const request of requests)
        if (request.error) request.error = { ...request.error, stack: graphFramesOf(request.error.stack) };
  const fields: Record<string, { cap: unknown; want: unknown }> = {};
  for (const [path, c, w] of mfLeaves(got, wanted)) fields[path] = { cap: c, want: w };
  if (capRun.exitCode !== twinRun.exitCode) fields.exitCode = { cap: capRun.exitCode, want: twinRun.exitCode };
  if (capRun.stderr !== twinRun.stderr) fields.stderr = { cap: capRun.stderr, want: twinRun.stderr };
  if (capRun.signalCode !== undefined && capRun.signalCode !== null && capRun.signalCode !== 0)
    fields.signalCode = { cap: capRun.signalCode, want: null };
  if (cell.label && !cell.label.guard(cap))
    fields.label = { cap: cap.events, want: `the guard of label ${cell.label.name}` };
  Object.assign(fields, cell.extra?.(cap));
  // The table-call contract, written before any run: a request that the fork must reject at resolution gets no load,
  // compiled, loadKey or onLoad call after its resolution. It must reject where conditions 1 and 2 hold when the
  // request is made and Bun's own resolution of the written specifier fails, as the twin's resolution error shows
  // (condition 3).
  const named = cell.rejects ?? twin.requests.map(r => r.name);
  const rejected =
    cell.keyAbsent &&
    named.length > 0 &&
    named.every(name => {
      const error = twin.requests.find(r => r.name === name)?.error;
      return (error?.class as { name?: string } | undefined)?.name === "ResolveMessage";
    });
  if (rejected && cell.subject) {
    const key = `<dir>/${cell.subject}?omp-context=1`;
    const plain = `<dir>/${cell.subject}`;
    const from = cap.events.findIndex(e => e.what === "request" && named.includes(String(e.name)));
    const after = cap.events
      .slice(Math.max(from, 0))
      .filter(
        e =>
          ((e.what === "table.load" || e.what === "table.compiled" || e.what === "loadKey") && e.key === key) ||
          (e.what === "onLoad" && (e.path === plain || e.path === key)),
      )
      .map(({ ord: _, ...e }) => e);
    if (after.length) fields.table = { cap: after, want: [] };
  }
  const paths = Object.keys(fields);
  if (paths.length)
    throw new Unequal(
      "cap",
      paths.join(", "),
      Object.fromEntries(paths.map(p => [p, fields[p].cap])),
      Object.fromEntries(paths.map(p => [p, fields[p].want])),
      cell.label ? `the twin under label ${cell.label.name}` : "twin",
    );
}
/** `differences`, with each unequal leaf's two values. */
function mfLeaves(got: unknown, want: unknown, path = ""): [string, unknown, unknown][] {
  got = comparisonValue(got, want, path);
  if (Bun.deepEquals(got, want)) return [];
  const composite = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object";
  if (
    !composite(got) ||
    !composite(want) ||
    Array.isArray(got) !== Array.isArray(want) ||
    (Array.isArray(got) && got.length !== (want as unknown[]).length)
  )
    return [[path || ".", got, want]];
  return [...new Set([...Object.keys(got), ...Object.keys(want)])].flatMap(key =>
    mfLeaves(got[key], want[key], Array.isArray(got) ? `${path}[${key}]` : path ? `${path}.${key}` : key),
  );
}

async function runMfCell(cell: MfCell) {
  const files = (role: MfRole) => ({
    ...cell.shape.programs[role].files,
    "cell.json": JSON.stringify(cell.shape.programs[role].config),
  });
  const twinExe = await officialTwinExe();
  const [twin, cap] = await Promise.all([
    runChild(twinExe, files("twin"), "twin", false, cell.flags),
    runChild(harness().bunExe(), files("cap"), "cap", false, cell.flags),
  ]);
  const importerTwins: ChildRun[] = [];
  if (mfHasCompetingStaticImporters(cell))
    for (const importer of ["e1.mjs", "e2.mjs"]) {
      const nativeFiles = files("twin");
      nativeFiles["cell.json"] = JSON.stringify({
        ...cell.shape.programs.twin.config,
        ops: [{ op: "import", name: "request", x: `K:${importer}` }],
      });
      importerTwins.push(await runChild(twinExe, nativeFiles, "twin", false, cell.flags));
    }
  await judgeRecorded("missing-file", cell.id, { twin, cap,
    ...(importerTwins.length ? { "importer-e1-twin": importerTwins[0], "importer-e2-twin": importerTwins[1] } : {}),
  }, () => mfJudge(cell, twin, cap, importerTwins), () => {
    same("twin self-check", "exit code", twin.exitCode, cell.exit ?? 0, "the cell's exit");
    cell.twinCheck?.(twin.record as unknown as MfRecord);
    const record = twin.record as unknown as MfRecord;
    same("twin self-check", "requests present", record.requests.length > 0, true, "at least one observed request");
  });
}

export const missingFileMatrixCellList: readonly MfCell[] = mfCells;

/**
 * Registers the cell list, named `missing-file matrix [cell list]`, which prints every cell and every dropped
 * combination with its rule, and one test per cell, named `missing-file matrix [<cell id>]`.
 */
export function missingFileMatrixCells() {
  test("missing-file matrix [cell list]", () => {
    const generated = { "MF-a": 0, "MF-b": 0, "MF-c": 0, "MF-d": 0 } as Record<string, number>;
    for (const { family } of [...mfCells, ...mfDropped]) if (family in generated) generated[family]++;
    console.log(
      JSON.stringify(
        {
          cells: mfCells.map(cell => ({
            id: cell.id,
            family: cell.family,
            label: cell.label?.name ?? null,
            keeps: cell.keeps ?? null,
          })),
          aliases: mfAliases,
          dropped: mfDropped,
        },
        null,
        1,
      ),
    );
    const routes = MF_ROUTE_NAMES.length;
    same(
      "setup",
      "generated combinations",
      generated,
      {
        "MF-a": routes * MF_STATES.length * MF_CHANGES.length,
        "MF-b": routes * MF_USERS.length * 2,
        "MF-c": MF_SEVERAL.length * MF_C_ROUTES.length * 2,
        "MF-d": MF_PATHS.length * 2,
      },
      "every combination of the axes, as a cell or dropped by a named rule",
    );
  });
  for (const cell of mfCells) test.concurrent(`missing-file matrix [${cell.id}]`, () => runMfCell(cell));
}
