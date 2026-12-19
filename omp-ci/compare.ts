#!/usr/bin/env node
/**
 * The test jobs' comparison, by the rule omp-ci/README.md states. It runs a list of Bun's own tests through the tree's
 * scripts/runner.node.ts, first with official Bun 1.4.5 (the base side), then with the build (the build side), on the
 * same runner and checkout; reruns what passes at the base and fails on the build; and judges every listed file, and
 * every test of a file that fails on both sides, matching tests by their position in the file's test list.
 *
 *   node compare.ts run --tree <dir> --base <bun> --build <bun> --list <file> --out <dir> [--earlier <dir>]
 *   node compare.ts self-check --tree <dir> --base <bun> --build <bun> --out <dir>
 *
 * `run` exits 0 when the job passes. `--earlier` holds the verdicts of this job's earlier attempts in the run: a file
 * one of them refused stays refused. `self-check` plants eight files under <tree>/test, judges them the same way,
 * removes them, and exits 0 when each got the verdict it was planted for.
 *
 * <out> keeps everything the runner wrote: each call's --results-json file, JUnit directory and log, and verdict.json
 * and verdict.md, which say what was judged and why. Runs on the Node.js that runs the runner (24.2 or newer: it
 * imports the tree's scripts/agent.ts).
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

/** BUN-CAP: the capability tests, which fail on official Bun by design and are judged on the build alone. */
const capDirectory = "js/bun/loader/";
const freshReruns = 5;
const moreReruns = 20;
const significance = 0.01;

type Side = "base" | "build";
const sides: readonly Side[] = ["base", "build"];

interface Outcome {
  ok: boolean;
  error?: string;
}

type TestStatus = "pass" | "fail" | "skip";

/**
 * One `<testcase>` of a file's JUnit. `scope` is its describe path; `line` the line Bun says it was declared on;
 * `failure` the message and source location of a failure.
 */
interface TestCase {
  scope: string;
  name: string;
  line: number;
  status: TestStatus;
  failure?: string;
}

/**
 * Tests matched as one unit: a single test, or the tests of one describe path declared on one line whose names are
 * equal once digits are masked (`test.each`, a loop, a name with a random port), which nothing tells apart from run to
 * run. `scope` and `name` are masked.
 */
interface TestGroup {
  scope: string;
  name: string;
  line: number;
  members: TestCase[];
}

/**
 * One call of the runner. `outcomes` is null when it wrote no --results-json. `hooks` holds each file's failed
 * beforeAll and afterAll hooks, which are not tests and are kept out of `tests`.
 */
interface Call {
  side: Side;
  label: string;
  outcomes: Map<string, Outcome> | null;
  tests: Map<string, TestGroup[]>;
  hooks: Map<string, TestCase[]>;
  problems: string[];
}

interface Context {
  tree: string;
  out: string;
  bun: Record<Side, string>;
  env: Record<string, string>;
  tests: string[];
  skipped: Record<Side, (file: string) => boolean>;
  calls: { label: string; side: Side; problems: string[] }[];
}

interface Counts {
  runs: number;
  base: number;
  build: number;
  p: number;
}

type Verdict =
  | "pass"
  | "cap-pass"
  | "base-only-fail"
  | "both-fail"
  | "skipped"
  | "flaky"
  | "refused"
  | "no-result";

interface TestVerdict {
  test: string;
  verdict: Verdict;
  reason: string;
  counts?: Counts;
}

interface FileVerdict {
  file: string;
  entry: string;
  kind: "listed" | "cap";
  base: string;
  build: string;
  verdict: Verdict;
  reason: string;
  counts?: Counts;
  tests: TestVerdict[];
}

/**
 * A file, or one test group of a file that fails on both sides, that passed at the base and failed on the build. A
 * group is its position in the file's list of test groups (see readJunit).
 */
interface Candidate {
  file: string;
  test?: number;
  testName?: string;
  fails: Record<Side, boolean[]>;
  missing?: string;
  noResult?: string;
  verdict?: Verdict;
  reason?: string;
  counts?: Counts;
}

interface Judgement {
  entries: string[];
  files: FileVerdict[];
  refused: { file: string; test?: string; reason: string }[];
  noResult: { file: string; reason: string }[];
  problems: string[];
}

// ─── The runner's own rules, which it does not export ───────────────────────────────────────────────────────────

/** The test files the runner finds under `test/`, relative to it: getTests and isTest (runner.node.ts:2464-2524). */
function listTests(testsDir: string): string[] {
  const isJavaScript = (path: string) => /\.(c|m)?(j|t)sx?$/.test(basename(path));
  const isTestStrict = (path: string) => isJavaScript(path) && /\.test|spec\./.test(basename(path));
  const isNodeTest = (path: string) =>
    !(process.platform === "darwin" && process.arch === "x64") &&
    isJavaScript(path) &&
    (path.includes("js/node/test/parallel/") ||
      path.includes("js/node/test/sequential/") ||
      path.includes("js/bun/test/parallel/"));
  const isClusterTest = (path: string) => path.includes("js/node/cluster/test-") && path.endsWith(".ts");
  const isHidden = (path: string) => /node_modules|node.js/.test(dirname(path)) || /^\./.test(basename(path));
  const found: string[] = [];
  const walk = (path: string) => {
    for (const entry of readdirSync(join(testsDir, path), { withFileTypes: true })) {
      const file = path ? `${path}/${entry.name}` : entry.name;
      if (isHidden(file)) continue;
      if (entry.isFile() && (isNodeTest(file) || isClusterTest(file) || isTestStrict(file))) found.push(file);
      else if (entry.isDirectory()) walk(file);
    }
  };
  walk("");
  return found.sort();
}

/**
 * Whether test/expectations.txt takes a file out of the run for this Bun on this machine: the modifiers of
 * getTestModifiers and STABLE (runner.node.ts:592-630, :721-727), the parse of getTestExpectations (:455-506) and
 * the filter of getRelevantTests (:2732-2746). The platform comes from the tree's own scripts/agent.ts.
 */
async function expectationsSkip(tree: string, bun: string): Promise<(file: string) => boolean> {
  // A dynamic import, because the tree is chosen at run time: its agent.ts is the platform detection its runner uses.
  const agent = await import(pathToFileURL(join(tree, "scripts", "agent.ts")).href);
  const modifiers = basename(bun, extname(bun))
    .split("-")
    .filter(value => value !== "bun");
  const os: string = agent.getOs();
  const arch: string = agent.getArch();
  modifiers.push(os, arch, `${os}-${arch}`);
  const distro: string | undefined = agent.getDistro();
  if (distro) {
    modifiers.push(distro, `${os}-${distro}`, `${os}-${arch}-${distro}`);
    const version: string | undefined = agent.getDistroVersion();
    if (version) {
      modifiers.push(version, `${distro}-${version}`, `${os}-${distro}-${version}`, `${os}-${arch}-${distro}-${version}`);
    }
  }
  const abi: string | undefined = agent.getAbi();
  if (abi) {
    modifiers.push(abi, `${os}-${abi}`, `${os}-${arch}-${abi}`);
    const version: string | undefined = agent.getAbiVersion();
    if (version) {
      modifiers.push(version, `${abi}-${version}`, `${os}-${abi}-${version}`, `${os}-${arch}-${abi}-${version}`);
    }
  }
  const upper = modifiers.map(value => value.toUpperCase());
  const revision = spawnSync(bun, ["--revision"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, BUN_DEBUG_QUIET_LOGS: "1" },
  }).stdout.trim();
  if (/^\d+\.\d+\.\d+(\+|$)/.test(revision)) upper.push("STABLE");

  const path = join(tree, "test", "expectations.txt");
  const filters: string[] = [];
  for (const line of existsSync(path) ? readFileSync(path, "utf8").split(/\r?\n/) : []) {
    let rest = line.trim();
    if (!rest || rest.startsWith("#")) continue;
    if (rest.includes("#")) rest = rest.slice(0, rest.indexOf("#")).trim();
    let lineModifiers: string[] = [];
    const modifierMatch = rest.match(/^\[(.*?)\]/);
    if (modifierMatch) {
      lineModifiers = modifierMatch[1]!.trim().split(/\s+/);
      rest = rest.slice(modifierMatch[0].length).trim();
    }
    const expectationMatch = rest.match(/\[(.*?)\]$/);
    if (expectationMatch) rest = rest.slice(0, rest.length - expectationMatch[0].length).trim();
    if (rest && (!lineModifiers.length || upper.some(modifier => lineModifiers.includes(modifier)))) {
      filters.push(rest.replace("test/", ""));
    }
  }
  return file => filters.some(filter => file.includes(filter));
}

// ─── One call of the runner ─────────────────────────────────────────────────────────────────────────────────────

const xmlEntities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function attribute(attributes: string, name: string): string | undefined {
  const value = new RegExp(`\\b${name}="([^"]*)"`).exec(attributes)?.[1];
  return value?.replace(/&(#x?[0-9a-fA-F]+|\w+);/g, (whole, entity: string) =>
    entity.startsWith("#x")
      ? String.fromCodePoint(parseInt(entity.slice(2), 16))
      : entity.startsWith("#")
        ? String.fromCodePoint(Number(entity.slice(1)))
        : (xmlEntities[entity] ?? whole),
  );
}

function testCases(xml: string): TestCase[] {
  return [...xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)].map(match => {
    const body = match[2] ?? "";
    const failure = /<(?:failure|error)\b([^>]*)>?/.exec(body);
    const message = failure && attribute(failure[1]!, "message");
    const location = /\bat (?:\S+ \()?([^\s()&]+:\d+:\d+)/.exec(body)?.[1];
    return {
      scope: attribute(match[1]!, "classname") ?? "",
      name: attribute(match[1]!, "name") ?? "",
      line: Number(attribute(match[1]!, "line") ?? 0),
      status: failure ? "fail" : /<skipped\b/.test(body) ? "skip" : "pass",
      ...(failure ? { failure: [location && `at ${location}`, message].filter(Boolean).join(": ") } : {}),
    };
  });
}

/**
 * Bun reports a beforeAll or afterAll hook only when it fails (src/runtime/test_runner/Execution.rs:661-672), as a
 * test case named "(unnamed)", since a hook has no name (bun_test.rs:1870-1882, test_command.rs:1243), and with no
 * line, which the reporter writes only for a test (test_command.rs:719-721). It does not say which kind of hook.
 */
const isFailedHook = (test: TestCase) => test.name === "(unnamed)" && test.line === 0 && test.status === "fail";

function hookNames(hooks: TestCase[]): string {
  return hooks
    .map(
      hook =>
        `a beforeAll or afterAll hook ${hook.scope ? `in describe "${hook.scope}"` : "at the top level"}` +
        (hook.failure ? ` (${hook.failure})` : ""),
    )
    .join("; ");
}

/** A name with every run of digits masked: a test name can hold a port, a path or a time that changes between runs. */
const masked = (text: string) => text.replace(/\d+/g, "#");

/**
 * Each file's tests from one call's JUnit directory, as groups (see TestGroup), with its failed hooks apart (see
 * isFailedHook): `test-<sha1 of test/<file>>.xml` for
 * each file `bun test` ran (runner.node.ts:2184-2194), and one suite per file in non-bun-test-results.xml, one test
 * each, for the rest (:1408-1430). A group's position in the list is its identity: its describe path, then the line
 * Bun says its tests were declared on, then its masked name. Bun writes a test case when the test finishes
 * (src/runtime/cli/test_command.rs:1257-1362, called per finished test from src/runtime/test_runner/Execution.rs:503-556),
 * so the tests of a `test.concurrent` group are written in an order that changes from run to run; the line
 * (test_command.rs:719-721) does not.
 */
function readJunit(dir: string, files: string[]): { groups: Map<string, TestGroup[]>; hooks: Map<string, TestCase[]> } {
  const byHash = new Map(files.map(file => [createHash("sha1").update(`test/${file}`).digest("base64url"), file]));
  const tests = new Map<string, TestCase[]>();
  const walk = (path: string): string[] =>
    readdirSync(path, { withFileTypes: true }).flatMap(entry =>
      entry.isDirectory() ? walk(join(path, entry.name)) : entry.name.endsWith(".xml") ? [join(path, entry.name)] : [],
    );
  for (const path of existsSync(dir) ? walk(dir) : []) {
    const xml = readFileSync(path, "utf8").replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "");
    const suites: [file: string | undefined, xml: string][] =
      basename(path) === "non-bun-test-results.xml"
        ? [...xml.matchAll(/<testsuite\b([^>]*)>([\s\S]*?)<\/testsuite>/g)].map(suite => [
            fileOf(attribute(suite[1]!, "name") ?? ""),
            suite[2]!,
          ])
        : [[byHash.get(/^test-(.+)\.xml$/.exec(basename(path))?.[1] ?? ""), xml]];
    for (const [file, cases] of suites) {
      if (file) tests.set(file, [...(tests.get(file) ?? []), ...testCases(cases)]);
    }
  }
  const groups = new Map<string, TestGroup[]>();
  const hooks = new Map<string, TestCase[]>();
  for (const [file, list] of tests) {
    const byKey = new Map<string, TestGroup>();
    for (const test of list) {
      if (isFailedHook(test)) {
        hooks.set(file, [...(hooks.get(file) ?? []), test]);
        continue;
      }
      const scope = masked(test.scope);
      const name = masked(test.name);
      const key = `${scope}\0${test.line}\0${name}`;
      const group = byKey.get(key) ?? byKey.set(key, { scope, name, line: test.line, members: [] }).get(key)!;
      group.members.push(test);
    }
    groups.set(
      file,
      [...byKey.values()].sort((a, b) => a.scope.localeCompare(b.scope) || a.line - b.line || a.name.localeCompare(b.name)),
    );
  }
  return { groups, hooks };
}

function testName(test: TestCase): string {
  return test.scope ? `${test.scope} > ${test.name}` : test.name;
}

function groupName(group: TestGroup | undefined): string {
  if (!group) return "(none)";
  if (group.members.length === 1) return testName(group.members[0]!);
  return `${group.scope ? `${group.scope} > ` : ""}${group.name} (${group.members.length} tests on line ${group.line})`;
}

/** A group passes in a run when every member passes there. */
const groupPassed = (group: TestGroup | undefined) => !!group && group.members.every(test => test.status === "pass");

/** A group fails in a run when any member fails there, and when it is missing. */
const groupFailed = (group: TestGroup | undefined) => !group || group.members.some(test => test.status === "fail");

/**
 * Why two lists of one file's test groups cannot be matched by position, or undefined when they can: they must be as
 * long as each other, and each group must have the same describe path, line and masked name, and as many members.
 */
function listMismatch(one: TestGroup[], other: TestGroup[], oneLabel: string, otherLabel: string): string | undefined {
  const key = (group: TestGroup | undefined) =>
    group && `${group.scope}\0${group.line}\0${group.name}\0${group.members.length}`;
  const at = Array.from({ length: Math.max(one.length, other.length) }, (_, i) => i).find(
    i => !one[i] || key(one[i]) !== key(other[i]),
  );
  if (at === undefined) return undefined;
  return (
    `the ${oneLabel} lists ${one.length} and the ${otherLabel} ${other.length} tests (a group of tied tests counting ` +
    `once); number ${at + 1} is "${groupName(one[at])}" and "${groupName(other[at])}"`
  );
}

/** A results-json `testPath` as a path relative to `test/`, or undefined for the runner's `bun install` steps. */
function fileOf(testPath: string): string | undefined {
  return testPath.startsWith("test/") && !testPath.endsWith("package.json") ? testPath.slice("test/".length) : undefined;
}

async function runCall(context: Context, side: Side, label: string, files: string[]): Promise<Call> {
  const results = join(context.out, `${label}.results.json`);
  const junitName = `omp-${label}-${randomBytes(4).toString("hex")}-`;
  const argv = [
    join(context.tree, "scripts", "runner.node.ts"),
    ...["--exec-path", context.bun[side], "--retries=0", "--vendor=false"],
    ...["--results-json", results, "--junit", "--junit-temp-dir", junitName],
    ...files,
  ];
  console.log(`\n=== ${label}: node ${argv.join(" ")}`);
  let log = "";
  const { promise, resolve: done, reject } = Promise.withResolvers<string>();
  const child = spawn(process.execPath, argv, {
    cwd: context.tree,
    env: { ...process.env, CI: "true", OMP_CI_SIDE: side, ...context.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk: Buffer) => {
    log += chunk.toString();
    process.stdout.write(chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    log += chunk.toString();
    process.stderr.write(chunk);
  });
  child.on("error", reject);
  child.on("close", (code, signal) => done(signal ?? `exit code ${code}`));
  const exit = await promise;
  writeFileSync(join(context.out, `${label}.log`), log);

  // The runner makes its JUnit directory with mkdtemp under its tmpdir(), /tmp on Linux and macOS
  // (scripts/agent.ts:134-160; runner.node.ts:385-387).
  const tmp = existsSync("/tmp") ? "/tmp" : tmpdir();
  const junit = join(context.out, `${label}.junit`);
  for (const name of readdirSync(tmp).filter(name => name.startsWith(junitName))) {
    cpSync(join(tmp, name), junit, { recursive: true });
    rmSync(join(tmp, name), { recursive: true, force: true });
  }

  const problems: string[] = [];
  if (!log.includes("test/parallel-allowlist.json not loaded")) {
    problems.push(`${label}: the log lacks "test/parallel-allowlist.json not loaded", so the runner read an allowlist`);
  }
  const batch = /\d+ files in parallel \(\d+×\)|parallel bucket: retrying/.exec(log);
  if (batch) problems.push(`${label}: the runner ran its parallel batch ("${batch[0]}")`);

  let outcomes: Map<string, Outcome> | null = null;
  if (existsSync(results)) {
    outcomes = new Map();
    for (const result of JSON.parse(readFileSync(results, "utf8")) as { testPath: string; ok: boolean; error?: string }[]) {
      const file = fileOf(result.testPath);
      if (file) outcomes.set(file, { ok: result.ok, ...(result.error ? { error: result.error } : {}) });
    }
  } else {
    console.log(`=== ${label}: the runner wrote no --results-json (${exit})`);
  }
  context.calls.push({ label, side, problems });
  const { groups, hooks } = readJunit(junit, context.tests);
  return { side, label, outcomes, tests: groups, hooks, problems };
}

// ─── The rule ───────────────────────────────────────────────────────────────────────────────────────────────────

function choose(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let value = 1;
  for (let i = 1; i <= k; i++) value = (value * (n - k + i)) / i;
  return value;
}

/** One-sided Fisher exact test: the chance of `build` or more failures on the build side, given the total. */
function fisher(build: number, base: number, runs: number): number {
  const failures = build + base;
  let p = 0;
  for (let x = build; x <= Math.min(failures, runs); x++) p += choose(failures, x) * choose(2 * runs - failures, runs - x);
  return p / choose(2 * runs, runs);
}

function describe(outcome: Outcome | undefined, skipped: boolean): string {
  if (outcome) return outcome.ok ? "pass" : `fail${outcome.error ? ` (${outcome.error})` : ""}`;
  return skipped ? "skipped by test/expectations.txt" : "no outcome";
}

/**
 * Reruns the candidates `rounds` times on each side, numbering the calls on from `done`. A rerun's test list of a
 * file must match the first run's on that side, or the file gives no result.
 */
async function rerun(
  context: Context,
  first: Record<Side, Call>,
  candidates: Candidate[],
  rounds: number,
  done: number,
): Promise<void> {
  for (let round = done + 1; round <= done + rounds; round++) {
    const live = candidates.filter(candidate => !candidate.missing && !candidate.noResult);
    if (!live.length) return;
    const files = [...new Set(live.map(candidate => candidate.file))];
    for (const side of sides) {
      const call = await runCall(context, side, `${side}-rerun-${round}`, files);
      for (const candidate of live) {
        const outcome = call.outcomes?.get(candidate.file);
        if (!outcome) {
          candidate.missing ??= `no outcome in ${call.label}`;
          continue;
        }
        const list = call.tests.get(candidate.file);
        const firstList = first[side].tests.get(candidate.file);
        const mismatch = list && firstList && listMismatch(firstList, list, `first ${side} run`, call.label);
        if (mismatch) {
          candidate.noResult ??= mismatch;
          continue;
        }
        candidate.fails[side].push(candidate.test === undefined ? !outcome.ok : groupFailed(list?.[candidate.test]));
      }
    }
  }
}

function count(candidate: Candidate, runs: number): Counts {
  const base = candidate.fails.base.slice(0, runs).filter(Boolean).length;
  const build = candidate.fails.build.slice(0, runs).filter(Boolean).length;
  return { runs, base, build, p: fisher(build, base, runs) };
}

/**
 * Five fresh reruns on each side, the pair of runs that picked the candidate left out; refused when a one-sided
 * Fisher exact test of the build side's failures against the base side's gives p < 0.01; when the build side failed
 * more often without that, twenty more reruns on each side and the same test on all twenty-five; otherwise flaky.
 */
async function decide(context: Context, first: Record<Side, Call>, candidates: Candidate[]): Promise<void> {
  const settle = (candidate: Candidate, runs: number) => {
    const counts = count(candidate, runs);
    candidate.counts = counts;
    const tally = `${counts.build}/${runs} build-side failures, ${counts.base}/${runs} base-side, p = ${counts.p.toPrecision(3)}`;
    const earlier = candidate.reason ? `${candidate.reason}; then ` : "";
    if (counts.p < significance) {
      candidate.verdict = "refused";
      candidate.reason = `passed at the base and failed on the build; ${earlier}${tally}`;
    } else if (counts.build > counts.base && runs === freshReruns) {
      candidate.reason = `undecided at ${tally}`;
      return true;
    } else {
      candidate.verdict = "flaky";
      candidate.reason = `${earlier}${tally}`;
    }
    return false;
  };
  /** Settles a candidate whose reruns stopped, and says whether they did. */
  const stopped = (candidate: Candidate) => {
    if (candidate.noResult) {
      candidate.verdict = "no-result";
      candidate.reason = candidate.noResult;
    } else if (candidate.missing) {
      candidate.verdict = "refused";
      candidate.reason = candidate.missing;
    }
    return candidate.noResult !== undefined || candidate.missing !== undefined;
  };
  await rerun(context, first, candidates, freshReruns, 0);
  const undecided = candidates.filter(candidate => !stopped(candidate) && settle(candidate, freshReruns));
  if (!undecided.length) return;
  await rerun(context, first, undecided, moreReruns, freshReruns);
  for (const candidate of undecided) {
    if (!stopped(candidate)) settle(candidate, freshReruns + moreReruns);
  }
}

async function judge(context: Context, entries: string[]): Promise<Judgement> {
  const given = new Map<string, string>();
  const empty: string[] = [];
  for (const entry of entries) {
    const files = context.tests.filter(file => file.includes(entry));
    if (!files.length) empty.push(entry);
    for (const file of files) if (!given.has(file)) given.set(file, entry);
  }

  const first: Record<Side, Call> = {
    base: await runCall(context, "base", "base", entries),
    build: await runCall(context, "build", "build", entries),
  };

  const files: FileVerdict[] = [];
  const candidates: Candidate[] = [];
  for (const [file, entry] of given) {
    const outcome = { base: first.base.outcomes?.get(file), build: first.build.outcomes?.get(file) };
    const skipped = {
      base: !outcome.base && context.skipped.base(file),
      build: !outcome.build && context.skipped.build(file),
    };
    const kind = file.startsWith(capDirectory) ? "cap" : "listed";
    const verdict: FileVerdict = {
      file,
      entry,
      kind,
      base: describe(outcome.base, skipped.base),
      build: describe(outcome.build, skipped.build),
      verdict: "pass",
      reason: "",
      tests: [],
    };
    files.push(verdict);
    const lists = { base: first.base.tests.get(file), build: first.build.tests.get(file) };
    const hooks = { base: first.base.hooks.get(file) ?? [], build: first.build.hooks.get(file) ?? [] };
    // A capability test is judged on the build alone, and official Bun cannot load it, so its lists differ by design. A
    // failed beforeAll leaves its tests out of the list, so a side whose hook failed has no list to match.
    const mismatch =
      kind === "listed" && !hooks.base.length && !hooks.build.length && lists.base && lists.build
        ? listMismatch(lists.base, lists.build, "base side", "build side")
        : undefined;
    const lacking = sides.find(side => !outcome[side] && !skipped[side]);
    if (skipped.base && skipped.build) {
      verdict.verdict = "skipped";
      verdict.reason = "test/expectations.txt takes it out of the run on this platform";
    } else if (lacking || skipped.base || skipped.build) {
      verdict.verdict = "refused";
      verdict.reason = lacking ? `no outcome on the ${lacking} side` : "skipped by test/expectations.txt on one side only";
    } else if (kind === "listed" && hooks.build.length && !hooks.base.length) {
      verdict.verdict = "no-result";
      verdict.reason = `${hookNames(hooks.build)} fails on the build side only`;
    } else if (kind === "listed" && hooks.build.length) {
      // A hook that fails on both sides is most likely the machine's, not the build's: judging it would fail every run.
      verdict.verdict = "both-fail";
      verdict.reason = `fails on both sides because ${hookNames(hooks.build)} fails on both; it decides nothing`;
    } else if (mismatch) {
      verdict.verdict = "no-result";
      verdict.reason = mismatch;
    } else if (kind === "cap") {
      verdict.verdict = outcome.build!.ok ? "cap-pass" : "refused";
      verdict.reason = outcome.build!.ok ? "BUN-CAP file, judged on the build alone" : "BUN-CAP file fails on the build";
    } else if (outcome.base!.ok && outcome.build!.ok) {
      verdict.verdict = "pass";
    } else if (outcome.base!.ok) {
      candidates.push({ file, fails: { base: [], build: [] } });
    } else if (outcome.build!.ok) {
      verdict.verdict = "base-only-fail";
      verdict.reason = hooks.base.length
        ? `${hookNames(hooks.base)} fails on the base side alone; recorded, not rerun`
        : "fails on the base side alone; recorded, not rerun";
    } else if (hooks.base.length) {
      const failing = (lists.build ?? [])
        .flatMap(group => group.members)
        .filter(test => test.status === "fail")
        .map(testName);
      verdict.verdict = "no-result";
      verdict.reason =
        `${hookNames(hooks.base)} fails on the base side, so the build side's failure has no base result to compare ` +
        `with (${failing.length ? `failing on the build: ${failing.join(", ")}` : `build: ${describe(outcome.build, false)}`})`;
    } else {
      verdict.verdict = "both-fail";
      verdict.reason = "fails on both sides; its tests are compared by position";
      lists.base?.forEach((group, at) => {
        const built = lists.build?.[at];
        if (!groupPassed(group) || !groupFailed(built)) return;
        const members = (of: TestGroup | undefined) => (of?.members ?? []).map(test => test.name).join(", ");
        const testName =
          group.members.length === 1
            ? `${at + 1}: ${groupName(group)}`
            : `${at + 1}: ${groupName(group)}; base: ${members(group)}; build: ${members(built)}`;
        candidates.push({ file, test: at, testName, fails: { base: [], build: [] } });
      });
    }
  }
  for (const entry of empty) {
    files.push({
      file: entry,
      entry,
      kind: entry.startsWith(capDirectory) ? "cap" : "listed",
      base: "no outcome",
      build: "no outcome",
      verdict: "refused",
      reason: "the entry names no file the runner runs, so neither side has an outcome for it",
      tests: [],
    });
  }

  await decide(context, first, candidates);
  for (const candidate of candidates) {
    const verdict = files.find(file => file.file === candidate.file)!;
    if (candidate.verdict === "no-result") {
      verdict.verdict = "no-result";
      verdict.reason = candidate.reason!;
      verdict.tests = [];
    } else if (verdict.verdict === "no-result") {
      continue;
    } else if (candidate.test === undefined) {
      verdict.verdict = candidate.verdict!;
      verdict.reason = candidate.reason!;
      if (candidate.counts) verdict.counts = candidate.counts;
    } else {
      verdict.tests.push({
        test: candidate.testName!,
        verdict: candidate.verdict!,
        reason: candidate.reason!,
        ...(candidate.counts ? { counts: candidate.counts } : {}),
      });
    }
  }

  const refused: Judgement["refused"] = [];
  const noResult: Judgement["noResult"] = [];
  for (const file of files) {
    if (file.verdict === "no-result") noResult.push({ file: file.file, reason: file.reason });
    if (file.verdict === "refused") refused.push({ file: file.file, reason: file.reason });
    for (const test of file.tests) {
      if (test.verdict === "refused") refused.push({ file: file.file, test: test.test, reason: test.reason });
    }
  }
  return { entries, files, refused, noResult, problems: context.calls.flatMap(call => call.problems) };
}

// ─── Records ────────────────────────────────────────────────────────────────────────────────────────────────────

interface Evidence {
  workflow: string;
  job: string;
  checkRun: string;
  runId: string;
  attempt: number;
  headSha: string;
}

function evidence(): Evidence {
  const env = process.env;
  return {
    workflow: env.GITHUB_WORKFLOW ?? "",
    job: env.GITHUB_JOB ?? "",
    checkRun: env.OMP_CHECK_RUN ?? "",
    runId: env.GITHUB_RUN_ID ?? "",
    attempt: Number(env.GITHUB_RUN_ATTEMPT ?? "1"),
    headSha: env.GITHUB_SHA ?? "",
  };
}

function markdown(title: string, record: Evidence, judgement: Judgement, extra: string[]): string {
  const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\s+/g, " ").slice(0, 300);
  const lines = [
    `### ${title}`,
    "",
    `${record.workflow} / ${record.checkRun || record.job}, run ${record.runId} attempt ${record.attempt}, head ${record.headSha}`,
    "",
  ];
  const tally = new Map<Verdict, number>();
  for (const file of judgement.files) tally.set(file.verdict, (tally.get(file.verdict) ?? 0) + 1);
  lines.push(`Files: ${[...tally].map(([verdict, n]) => `${n} ${verdict}`).join(", ") || "none"}.`, "");
  if (judgement.problems.length) lines.push("**Problems:**", ...judgement.problems.map(problem => `- ${problem}`), "");
  lines.push(...extra);
  if (judgement.noResult.length) {
    lines.push(
      "**No result, a failed setup: these files cannot be compared, and fail the job:**",
      ...judgement.noResult.map(item => `- \`${item.file}\`: ${item.reason}`),
      "",
    );
  }
  const rows = judgement.files.flatMap(file => [
    ...(file.verdict === "pass" || file.verdict === "cap-pass" || file.verdict === "no-result"
      ? []
      : [`| \`${file.file}\` | | ${file.verdict} | ${cell(file.base)} | ${cell(file.build)} | ${cell(file.reason)} |`]),
    ...file.tests.map(
      test => `| \`${file.file}\` | ${cell(test.test)} | ${test.verdict} | | | ${cell(test.reason)} |`,
    ),
  ]);
  if (rows.length) lines.push("| File | Test | Verdict | Base | Build | Why |", "| --- | --- | --- | --- | --- | --- |", ...rows, "");
  lines.push(judgement.refused.length ? `**Refused: ${judgement.refused.length}.**` : "Nothing refused.", "");
  return lines.join("\n");
}

function write(out: string, name: string, record: object, md: string): void {
  writeFileSync(join(out, `${name}.json`), JSON.stringify(record, null, 2) + "\n");
  writeFileSync(join(out, `${name}.md`), md);
  console.log(`\n${md}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
}

/** The refusals recorded by this job's earlier attempts in the run, from their verdict.json files under `dir`. */
function earlierRefusals(dir: string, attempt: number): { attempt: number; file: string; test?: string; reason: string }[] {
  const found: { attempt: number; file: string; test?: string; reason: string }[] = [];
  const walk = (path: string) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(path, entry.name));
      else if (entry.name === "verdict.json") {
        const record = JSON.parse(readFileSync(join(path, entry.name), "utf8")) as {
          attempt: number;
          refused: { file: string; test?: string; reason: string }[];
        };
        if (record.attempt < attempt) found.push(...record.refused.map(item => ({ attempt: record.attempt, ...item })));
      }
    }
  };
  if (existsSync(dir)) walk(dir);
  return found.sort((a, b) => a.attempt - b.attempt);
}

// ─── Commands ───────────────────────────────────────────────────────────────────────────────────────────────────

const planted = "js/omp-ci-self-check";

/** The self-check's planted files, which act only under OMP_CI_SELF_CHECK, a directory that only the self-check sets. */
const plants: Record<string, string> = {
  "always-fails.test.ts": `import { expect, test } from "bun:test";

test("fails on every build-side run", () => {
  expect(process.env.OMP_CI_SELF_CHECK, "a planted file runs only in the self-check").toBeTruthy();
  expect(process.env.OMP_CI_SIDE).not.toBe("build");
});
`,
  "first-run-fails.test.ts": `import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

test("fails on the first build-side run only", () => {
  const state = process.env.OMP_CI_SELF_CHECK;
  expect(state, "a planted file runs only in the self-check").toBeTruthy();
  const side = process.env.OMP_CI_SIDE;
  const counter = join(state!, \`first-run-fails.\${side}\`);
  const run = (existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0) + 1;
  writeFileSync(counter, String(run));
  expect(side === "build" && run === 1).toBe(false);
});
`,
  "no-outcome.ts": `// A listed file that the runner does not take for a test, so that neither side has an outcome for it.
throw new Error("planted by omp-ci/compare.ts self-check; never run");
`,
  "renamed-test.test.ts": `import { expect, test } from "bun:test";

test(\`named after the \${process.env.OMP_CI_SIDE} side\`, () => {
  expect(process.env.OMP_CI_SELF_CHECK, "a planted file runs only in the self-check").toBeTruthy();
});
`,
  "extra-test.test.ts": `import { expect, test } from "bun:test";

test("registered on both sides", () => {
  expect(process.env.OMP_CI_SELF_CHECK, "a planted file runs only in the self-check").toBeTruthy();
});

if (process.env.OMP_CI_SIDE === "build") {
  test("registered on the build side only", () => {
    expect(process.env.OMP_CI_SELF_CHECK, "a planted file runs only in the self-check").toBeTruthy();
  });
}
`,
  "group-member-regressed.test.ts": `import { expect, test } from "bun:test";

test("fails on both sides", () => {
  expect(process.env.OMP_CI_SELF_CHECK, "a planted file runs only in the self-check").toBeTruthy();
  expect("planted").toBe("failing on both sides");
});

for (let i = 0; i < 3; i++) test(\`case \${Math.floor(Math.random() * 1e6)}\`, () => {
  expect(process.env.OMP_CI_SELF_CHECK, "a planted file runs only in the self-check").toBeTruthy();
  expect(i === 1 && process.env.OMP_CI_SIDE === "build").toBe(false);
});
`,
  "hook-build-only.test.ts": `import { beforeAll, expect, test } from "bun:test";

beforeAll(() => {
  if (process.env.OMP_CI_SIDE === "build") throw new Error("planted beforeAll failure on the build side");
});

test("passes when its beforeAll passes", () => {
  expect(process.env.OMP_CI_SELF_CHECK, "a planted file runs only in the self-check").toBeTruthy();
});
`,
  "hook-base-only-build-fails.test.ts": `import { beforeAll, expect, test } from "bun:test";

beforeAll(() => {
  if (process.env.OMP_CI_SIDE === "base") throw new Error("planted beforeAll failure on the base side");
});

test("fails on the build side", () => {
  expect(process.env.OMP_CI_SELF_CHECK, "a planted file runs only in the self-check").toBeTruthy();
  expect(process.env.OMP_CI_SIDE).not.toBe("build");
});
`,
};

type PlantedCounts = Pick<Counts, "runs" | "base" | "build">;

/** Each planted file's verdict, and the verdicts of the tests it gets compared on. */
const expected: Record<string, { verdict: Verdict; counts?: PlantedCounts; tests?: { verdict: Verdict; counts: PlantedCounts }[] }> = {
  [`${planted}/always-fails.test.ts`]: { verdict: "refused", counts: { runs: freshReruns, base: 0, build: freshReruns } },
  [`${planted}/first-run-fails.test.ts`]: { verdict: "flaky", counts: { runs: freshReruns, base: 0, build: 0 } },
  [`${planted}/no-outcome.ts`]: { verdict: "refused" },
  [`${planted}/renamed-test.test.ts`]: { verdict: "no-result" },
  [`${planted}/extra-test.test.ts`]: { verdict: "no-result" },
  [`${planted}/group-member-regressed.test.ts`]: {
    verdict: "both-fail",
    tests: [{ verdict: "refused", counts: { runs: freshReruns, base: 0, build: freshReruns } }],
  },
  [`${planted}/hook-build-only.test.ts`]: { verdict: "no-result" },
  [`${planted}/hook-base-only-build-fails.test.ts`]: { verdict: "no-result" },
};

async function main(): Promise<number> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      tree: { type: "string" },
      base: { type: "string" },
      build: { type: "string" },
      list: { type: "string" },
      out: { type: "string" },
      earlier: { type: "string" },
    },
  });
  const command = positionals[0];
  const usage = "usage: compare.ts run|self-check --tree <dir> --base <bun> --build <bun> --out <dir> [--list <file>]";
  if ((command !== "run" && command !== "self-check") || !values.tree || !values.base || !values.build || !values.out) {
    throw new Error(usage);
  }
  if (command === "run" && !values.list) throw new Error(usage);
  const tree = resolve(values.tree);
  const out = resolve(values.out);
  mkdirSync(out, { recursive: true });
  const bun = { base: resolve(values.base), build: resolve(values.build) };
  const context: Context = {
    tree,
    out,
    bun,
    env: {},
    tests: [],
    skipped: { base: await expectationsSkip(tree, bun.base), build: await expectationsSkip(tree, bun.build) },
    calls: [],
  };
  const record = evidence();

  if (command === "self-check") {
    const dir = join(tree, "test", planted);
    mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries(plants)) writeFileSync(join(dir, name), text);
    const state = mkdtempSync(join(tmpdir(), "omp-ci-self-check-"));
    context.env.OMP_CI_SELF_CHECK = state;
    let judgement: Judgement;
    try {
      context.tests = listTests(join(tree, "test"));
      judgement = await judge(context, Object.keys(expected));
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(state, { recursive: true, force: true });
    }
    const mismatches: string[] = [];
    const pick = (counts: Counts | undefined) => counts && { runs: counts.runs, base: counts.base, build: counts.build };
    for (const [file, want] of Object.entries(expected)) {
      const got = judgement.files.find(verdict => verdict.file === file);
      const wanted = JSON.stringify({ verdict: want.verdict, counts: want.counts, tests: want.tests ?? [] });
      const found = JSON.stringify({
        verdict: got?.verdict,
        counts: pick(got?.counts),
        tests: (got?.tests ?? []).map(test => ({ verdict: test.verdict, counts: pick(test.counts) })),
      });
      if (found !== wanted) mismatches.push(`- \`${file}\`: expected ${wanted}, got ${found}`);
    }
    const extra = mismatches.length
      ? ["**The planted files did not get the verdicts they were planted for:**", ...mismatches, ""]
      : [
          "Each planted file got the verdict it was planted for: refused, accepted as flaky, refused, no result, no result, " +
            "a refused group in a file that fails on both sides, no result, no result.",
          "",
        ];
    write(out, "self-check", { ...record, mode: "self-check", ...judgement, mismatches }, markdown("Self-check", record, judgement, extra));
    return mismatches.length || judgement.problems.length ? 1 : 0;
  }

  const entries = readFileSync(values.list!, "utf8")
    .split("\n")
    .map(line => line.replace(/#.*/, "").trim())
    .filter(Boolean);
  if (existsSync(join(tree, "test", capDirectory)) && !entries.includes(capDirectory)) entries.push(capDirectory);
  context.tests = listTests(join(tree, "test"));
  const judgement = await judge(context, entries);
  const earlier = values.earlier ? earlierRefusals(values.earlier, record.attempt) : [];
  for (const item of earlier) {
    judgement.refused.push({
      file: item.file,
      ...(item.test === undefined ? {} : { test: item.test }),
      reason: `refused in attempt ${item.attempt}: ${item.reason}`,
    });
  }
  const extra = earlier.length
    ? [
        "**Earlier attempts of this job in this run refused these, and a later attempt does not replace that:**",
        ...earlier.map(item => `- attempt ${item.attempt}: \`${item.file}\`${item.test ? ` / ${item.test}` : ""}: ${item.reason}`),
        "",
      ]
    : [];
  const calls = context.calls.map(call => ({
    ...call,
    results: relative(out, join(out, `${call.label}.results.json`)),
    junit: relative(out, join(out, `${call.label}.junit`)),
    log: relative(out, join(out, `${call.label}.log`)),
  }));
  write(out, "verdict", { ...record, mode: "run", bun, ...judgement, calls }, markdown("Comparison", record, judgement, extra));
  return judgement.refused.length || judgement.noResult.length || judgement.problems.length ? 1 : 0;
}

process.exitCode = await main();
