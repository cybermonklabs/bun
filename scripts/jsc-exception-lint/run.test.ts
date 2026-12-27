import { expect, test } from "bun:test";
import { bunEnv, bunExe, tempDir } from "../../test/harness";
import { chmodSync, existsSync, readFileSync, readdirSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const runner = readFileSync(join(import.meta.dirname, "run.ts"), "utf8");
const summaryReader = readFileSync(join(import.meta.dirname, "rust-externs.ts"), "utf8");
const repo = resolve(import.meta.dirname, "../..");
const explicitChecker = process.env.JSC_EXCEPTION_LINT_BIN;
const checker = explicitChecker ?? join(repo, "build/debug/jsc-exception-lint/jsc-exception-lint");
const skipWithoutChecker = !explicitChecker && !existsSync(checker);

const finding = {
  file: "/fixture/src/example.cpp",
  line: 3,
  col: 5,
  function: "fixture",
  callee: "mayThrow",
  kind: "pending-call",
  message: "call while an exception check is pending",
};

const fakeToolScript = `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const args = process.argv.slice(2);
const ccDir = args[args.indexOf("-p") + 1];
const isJson = args.includes("--json");
const phase = isJson ? "analysis" : ccDir.endsWith("/webkit") ? "webkit round 1" : "bun summaries";
const onlyUnder = args.find(a => a.startsWith("--only-under="))?.slice("--only-under=".length) ?? "";
const exportUnders = args.filter(a => a.startsWith("--export-under=")).map(a => a.slice("--export-under=".length));
const exportSummaries = args.find(a => a.startsWith("--export-summaries="))?.slice("--export-summaries=".length);
const exportedFilesOut = args.find(a => a.startsWith("--exported-files-out="))?.slice("--exported-files-out=".length);
const analyzedOut = args.find(a => a.startsWith("--analyzed-out="))?.slice("--analyzed-out=".length);

const files: string[] = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "-p") {
    i++;
    continue;
  }
  if (a.startsWith("--")) continue;
  files.push(a);
}

type Entry = { file: string; arguments?: string[] };
const db: Entry[] = JSON.parse(readFileSync(join(ccDir, "compile_commands.json"), "utf8"));
const byFile = new Map(db.map(e => [resolve(e.file), e]));

function parseFlags(entryArgs: string[]) {
  const includeDirs: string[] = [];
  const forceIncludes: string[] = [];
  for (let i = 0; i < entryArgs.length; i++) {
    const a = entryArgs[i];
    if (a.startsWith("-I") && a.length > 2) includeDirs.push(a.slice(2));
    else if (a === "-I" && i + 1 < entryArgs.length) includeDirs.push(entryArgs[++i]);
    else if (a === "-include" && i + 1 < entryArgs.length) forceIncludes.push(entryArgs[++i]);
  }
  return { includeDirs, forceIncludes };
}

function resolveInclude(inc: string, quoted: boolean, fromFile: string, includeDirs: string[]): string | undefined {
  if (quoted) {
    const local = resolve(dirname(fromFile), inc);
    if (existsSync(local)) return local;
  }
  for (const dir of includeDirs) {
    const candidate = resolve(dir, inc);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function checkIncludes(file: string, includeDirs: string[], visited: Set<string>, includedSources: Set<string>): string | undefined {
  const abs = resolve(file);
  if (visited.has(abs)) return undefined;
  visited.add(abs);
  const text = readFileSync(abs, "utf8");
  for (const line of text.split(/\\r?\\n/)) {
    const m = line.match(/^\\s*#include\\s*([<"])([^>"]+)[>"]/);
    if (!m) continue;
    const quoted = m[1] === '"';
    const target = m[2];
    const resolved = resolveInclude(target, quoted, abs, includeDirs);
    if (!resolved) return \`\${abs}: fatal error: '\${target}' file not found\\n\`;
    if (target.endsWith(".cpp")) includedSources.add(resolved);
    const nested = checkIncludes(resolved, includeDirs, visited, includedSources);
    if (nested) return nested;
  }
  return undefined;
}

let exitCode = 0;
const exportedFiles = new Set<string>();
const analyzedFiles = new Set<string>();
const failFile = process.env.LINT_CONTROL_FAIL_FILE;
const skipAnalyzedFile = process.env.LINT_CONTROL_SKIP_ANALYZED_FILE;
const dropUnifiedExport = process.env.LINT_CONTROL_DROP_UNIFIED_EXPORT === "1";

for (const rawFile of files) {
  const file = resolve(rawFile);
  const entry = byFile.get(file);
  if (!entry) {
    process.stderr.write(\`Skipping \${file}. Compile command not found.\\n\`);
    exitCode = 2;
    continue;
  }
  if (failFile && file === resolve(failFile)) {
    if (process.env.LINT_CONTROL_WRITE_PARTIAL_TSV === "1" && exportSummaries) {
      appendFileSync(exportSummaries, "broken\\tbroken/0\\tnothrow\\t1\\t0\\tpartial\\n");
    }
    process.stderr.write(\`\${file}:1:1: error: planted compile failure\\nError while processing \${file}.\\n\`);
    exitCode = 1;
    continue;
  }
  const { includeDirs, forceIncludes } = parseFlags(entry.arguments ?? []);
  const visited = new Set<string>();
  const includedSources = new Set<string>();
  let includeErr: string | undefined;
  for (const fi of forceIncludes) {
    if (!existsSync(fi)) {
      includeErr = \`fatal error: '\${fi}' file not found\\n\`;
      break;
    }
    includeErr = checkIncludes(fi, includeDirs, visited, includedSources);
    if (includeErr) break;
  }
  if (!includeErr) includeErr = checkIncludes(file, includeDirs, visited, includedSources);
  if (includeErr) {
    process.stderr.write(includeErr);
    exitCode = 1;
    continue;
  }

  if (exportSummaries) {
    appendFileSync(exportSummaries, "fixture\\tfixture/0\\tnothrow\\t1\\t0\\tbody\\n");
    const candidates = dropUnifiedExport ? [file] : [file, ...includedSources];
    for (const c of candidates) {
      if (exportUnders.some(u => c.includes(u))) exportedFiles.add(c);
    }
  }
  if (analyzedOut && (!skipAnalyzedFile || file !== resolve(skipAnalyzedFile))) {
    const matchedIncluded = [...includedSources].filter(c => onlyUnder && c.includes(onlyUnder));
    for (const c of matchedIncluded) analyzedFiles.add(c);
    if ((onlyUnder && file.includes(onlyUnder)) || matchedIncluded.length > 0) analyzedFiles.add(file);
  }
}

if (exportedFilesOut && exportedFiles.size > 0) {
  writeFileSync(exportedFilesOut, [...exportedFiles].join("\\n") + "\\n");
}
if (analyzedOut && analyzedFiles.size > 0) {
  writeFileSync(analyzedOut, [...analyzedFiles].join("\\n") + "\\n");
}
if (isJson) process.stdout.write(${JSON.stringify(JSON.stringify(finding) + "\n")});
if (process.env.LINT_CONTROL_STDERR) process.stderr.write(process.env.LINT_CONTROL_STDERR);
if (phase === process.env.LINT_CONTROL_FAIL_PHASE) exitCode = 7;
process.exit(exitCode);
`;

const fakeToolWrapper = `#!/bin/sh
exec "$LINT_CONTROL_BUN" "$LINT_CONTROL_TOOL_SCRIPT" "$@"
`;

function fixtureFiles(extra: Record<string, string> = {}) {
  return {
    "scripts/jsc-exception-lint/run.ts": runner,
    "scripts/jsc-exception-lint/jsc-exception-lint.cpp": "",
    "fake-tool.ts": fakeToolScript,
    "build/debug/jsc-exception-lint/jsc-exception-lint": fakeToolWrapper,
    "webkit-abc123/include/JavaScriptCore/NodeType.h":
      "#pragma once\nstruct NodeType { static constexpr int value = 42; };\n",
    "vendor/WebKit/Source/JavaScriptCore/JavaScriptCorePrefix.h":
      "#pragma once\nnamespace JSC { struct CCallHelpers { struct JumpList {}; }; }\n",
    "vendor/WebKit/Source/JavaScriptCore/Sources.txt": "// library sources\nruntime/Fixture.cpp\n",
    "vendor/WebKit/Source/JavaScriptCore/bytecode/InlineCacheCompiler.h":
      "#pragma once\nnamespace JSC { class CCallHelpers; struct InlineCacheCompiler { static CCallHelpers::JumpList emit(); }; }\n",
    "vendor/WebKit/Source/JavaScriptCore/dfg/NodeType.h":
      "#pragma once\nstruct NodeType { static constexpr int value = 0; };\n",
    "vendor/WebKit/Source/JavaScriptCore/runtime/OnlySource.h": "#pragma once\nstruct OnlySource {};\n",
    "vendor/WebKit/Source/JavaScriptCore/wasm/js/Nested.h": "#pragma once\nstruct Nested {};\n",
    "vendor/WebKit/Source/JavaScriptCore/runtime/Fixture.cpp": `#include "NodeType.h"
#include "dfg/NodeType.h"
#include <JavaScriptCore/dfg/NodeType.h>
#include "OnlySource.h"
#include "runtime/OnlySource.h"
#include "wasm/js/Nested.h"
#include "InlineCacheCompiler.h"
static_assert(NodeType::value == 42);
void fixture() {}
`,
    "vendor/WebKit/Source/JavaScriptCore/llint/LLIntOffsetsExtractor.cpp":
      '#include "LLIntDesiredOffsets.h"\nint main() { return 0; }\n',
    "src/jsc/bindings/bindings.cpp": "void fixture() {}\n",
    ...extra,
  };
}

type DbEntry = { directory: string; arguments: string[]; file: string; output?: string };

function prepare(root: string, extraEntries: DbEntry[] = []) {
  const buildDir = join(root, "build/debug");
  const outDir = join(buildDir, "jsc-exception-lint");
  const source = join(root, "src/jsc/bindings/bindings.cpp");
  chmodSync(join(outDir, "jsc-exception-lint"), 0o755);
  utimesSync(join(root, "scripts/jsc-exception-lint/jsc-exception-lint.cpp"), 0, 0);
  utimesSync(join(outDir, "jsc-exception-lint"), 1, 1);
  const entries: DbEntry[] = [
    {
      directory: root,
      output: "obj/bindings.o",
      arguments: ["clang++", "-std=c++17", `-I${join(root, "webkit-abc123/include")}`, "-c", source, "-o", "obj/bindings.o"],
      file: source,
    },
    ...extraEntries,
  ];
  writeFileSync(join(buildDir, "compile_commands.json"), JSON.stringify(entries));
  return { buildDir, outDir };
}

async function runFixture(root: string, args: string[], env: Record<string, string> = {}) {
  await using proc = Bun.spawn({
    cmd: [bunExe(), join(root, "scripts/jsc-exception-lint/run.ts"), "--jobs", "1", ...args],
    cwd: root,
    env: {
      ...bunEnv,
      LINT_CONTROL_BUN: bunExe(),
      LINT_CONTROL_TOOL_SCRIPT: join(root, "fake-tool.ts"),
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  return { stdout, stderr, exitCode };
}

// Control (a): a shard that exits nonzero must fail the driver even with nonempty JSON stdout.
test.concurrent.each(["analysis", "webkit round 1", "bun summaries"])(
  "(a) %s rejects a nonzero shard with JSON stdout and retains partial evidence",
  async phase => {
    using dir = tempDir("exception-lint-failure", fixtureFiles());
    const root = String(dir);
    const { outDir } = prepare(root);
    const jsonOut = join(root, "findings.json");
    const diagnostic = `first diagnostic\n${Buffer.alloc(4096, "x").toString()}\nlast diagnostic\n`;
    const result = await runFixture(
      root,
      [...(phase === "analysis" ? ["--no-summaries"] : ["--webkit-rounds", "1"]), "--json", jsonOut],
      {
        LINT_CONTROL_FAIL_PHASE: phase,
        LINT_CONTROL_STDERR: diagnostic,
      },
    );

    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(diagnostic);
    expect(result.stderr).toContain(`[${phase}] shard 0 failed`);
    expect(result.stderr).toContain("exit code 7");
    const failures = readdirSync(outDir).filter(name => name.startsWith("failed-shards-"));
    expect(failures).toHaveLength(1);
    const artifacts = join(outDir, failures[0]);
    expect(result.stderr).toContain(artifacts);
    const manifest = JSON.parse(readFileSync(join(artifacts, "manifest.json"), "utf8"));
    expect(manifest.complete).toBe(false);
    expect(manifest.phase).toBe(phase);
    expect(manifest.shards).toHaveLength(1);
    expect(manifest.shards[0].status).toBe("failed");
    expect(manifest.shards[0].exitCode).toBe(7);
    expect(manifest.shards[0].files).toEqual([
      phase === "webkit round 1"
        ? join(outDir, "webkit/src/runtime__Fixture.cpp")
        : join(root, "src/jsc/bindings/bindings.cpp"),
    ]);
    expect(result.stderr).toContain(manifest.shards[0].files[0]);
    if (phase === "analysis") {
      expect(readFileSync(manifest.shards[0].stdout, "utf8")).toBe(JSON.stringify(finding) + "\n");
    } else {
      expect(readFileSync(manifest.shards[0].summaries, "utf8")).toContain("fixture\tfixture/0\tnothrow");
    }
    expect(readFileSync(manifest.shards[0].stderr, "utf8")).toBe(diagnostic);
    expect(existsSync(jsonOut)).toBe(false);
    expect(existsSync(join(outDir, "bun-summaries.tsv"))).toBe(false);
    expect(existsSync(join(outDir, "bun-summaries.tsv.complete"))).toBe(false);
    if (phase === "webkit round 1") {
      expect(existsSync(join(outDir, "webkit-summaries-abc123.tsv"))).toBe(false);
      expect(existsSync(join(outDir, "webkit-summaries-abc123.tsv.complete"))).toBe(false);
    }
    if (phase === "bun summaries") {
      expect(existsSync(join(outDir, "bun-summaries-round1.tsv"))).toBe(false);
    }
    expect(result.exitCode).not.toBe(0);
  },
);

// Control (b): a unit with a missing header fails the driver and caches nothing.
test.concurrent.each([
  ["analysis", "src/jsc/bindings/bindings.cpp", '#include "missing_dir/NoSuchHeader.h"\nvoid fixture() {}\n'],
  [
    "webkit",
    "vendor/WebKit/Source/JavaScriptCore/runtime/Fixture.cpp",
    '#include "missing_dir/NoSuchHeader.h"\nvoid fixture() {}\n',
  ],
])("(b) %s fails closed on a unit with a missing header", async (mode, file, content) => {
  using dir = tempDir("exception-lint-missing-header", fixtureFiles({ [file]: content }));
  const root = String(dir);
  const { outDir } = prepare(root);
  const jsonOut = join(root, "findings.json");
  const args =
    mode === "webkit" ? ["--webkit-only", "--webkit-rounds", "1"] : ["--no-summaries", "--json", jsonOut];
  const result = await runFixture(root, args);

  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("fatal error: 'missing_dir/NoSuchHeader.h' file not found");
  expect(readdirSync(outDir).filter(name => name.startsWith("failed-shards-"))).toHaveLength(1);
  expect(existsSync(jsonOut)).toBe(false);
  expect(existsSync(join(outDir, "webkit-summaries-abc123.tsv"))).toBe(false);
  expect(existsSync(join(outDir, "webkit-summaries-abc123.tsv.complete"))).toBe(false);
  expect(existsSync(join(outDir, "bun-summaries.tsv"))).toBe(false);
  expect(result.exitCode).not.toBe(0);
});

// Control (c): a unit that does not compile cannot leave a cached summary, and stale caches are rejected.
test.concurrent("(c) a failing compile shard never publishes a cached summary even when sibling shards succeed", async () => {
  using dir = tempDir(
    "exception-lint-no-partial-cache",
    fixtureFiles({
      "vendor/WebKit/Source/JavaScriptCore/Sources.txt": "runtime/Fixture.cpp\nruntime/Broken.cpp\n",
      "vendor/WebKit/Source/JavaScriptCore/runtime/Broken.cpp": "void broken() {}\n",
    }),
  );
  const root = String(dir);
  const { outDir } = prepare(root);
  const brokenDst = join(outDir, "webkit/src/runtime__Broken.cpp");
  await using proc = Bun.spawn({
    cmd: [bunExe(), join(root, "scripts/jsc-exception-lint/run.ts"), "--jobs", "2", "--webkit-only", "--webkit-rounds", "1"],
    cwd: root,
    env: {
      ...bunEnv,
      LINT_CONTROL_BUN: bunExe(),
      LINT_CONTROL_TOOL_SCRIPT: join(root, "fake-tool.ts"),
      LINT_CONTROL_FAIL_FILE: brokenDst,
      LINT_CONTROL_WRITE_PARTIAL_TSV: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);

  expect(stdout).toBe("");
  expect(stderr).toContain("planted compile failure");
  expect(existsSync(join(outDir, "webkit-summaries-abc123.tsv"))).toBe(false);
  expect(existsSync(join(outDir, "webkit-summaries-abc123.tsv.complete"))).toBe(false);
  const failures = readdirSync(outDir).filter(name => name.startsWith("failed-shards-"));
  expect(failures).toHaveLength(1);
  const manifest = JSON.parse(readFileSync(join(outDir, failures[0], "manifest.json"), "utf8"));
  expect(manifest.complete).toBe(false);
  expect(manifest.shards.map((s: { status: string }) => s.status).sort()).toEqual(["failed", "ok"]);
  expect(exitCode).not.toBe(0);
});

test.concurrent.each([undefined, "obsolete\n"])(
  "(c) WebKit summaries without a matching completion witness are refused and recomputed (%j)",
  async marker => {
    using dir = tempDir("exception-lint-stale-webkit", fixtureFiles());
    const root = String(dir);
    const { outDir } = prepare(root);
    const summaries = join(outDir, "webkit-summaries-abc123.tsv");
    writeFileSync(summaries, "stale incomplete summaries\n");
    if (marker !== undefined) writeFileSync(`${summaries}.complete`, marker);
    const result = await runFixture(root, ["--webkit-only", "--webkit-rounds", "1"], {
      LINT_CONTROL_FAIL_PHASE: "webkit round 1",
    });

    expect(result.stderr).toContain("[webkit round 1] shard 0 failed");
    expect(readFileSync(summaries, "utf8")).toBe("stale incomplete summaries\n");
    expect(existsSync(`${summaries}.complete`)).toBe(false);
    expect(result.exitCode).not.toBe(0);
  },
);

test.concurrent.each([undefined, "obsolete\n"])(
  "(c) --reuse-summaries refuses a stale Bun cache without a matching completion witness (%j)",
  async marker => {
    using dir = tempDir("exception-lint-stale-bun", fixtureFiles());
    const root = String(dir);
    const { outDir } = prepare(root);
    const summaries = join(outDir, "bun-summaries.tsv");
    writeFileSync(summaries, "stale incomplete summaries\n");
    if (marker !== undefined) writeFileSync(`${summaries}.complete`, marker);
    const result = await runFixture(root, ["--reuse-summaries", "--webkit-rounds", "1"], {
      LINT_CONTROL_FAIL_PHASE: "bun summaries",
    });

    expect(result.stderr).toContain("[bun summaries] shard 0 failed");
    expect(readFileSync(summaries, "utf8")).toBe("stale incomplete summaries\n");
    expect(existsSync(`${summaries}.complete`)).toBe(false);
    expect(result.exitCode).not.toBe(0);
  },
);

test.concurrent("(c) a failed forced WebKit refresh removes its previous completion witness", async () => {
  using dir = tempDir("exception-lint-refresh", fixtureFiles());
  const root = String(dir);
  const { outDir } = prepare(root);
  const clean = await runFixture(root, ["--webkit-only", "--webkit-rounds", "1"]);
  expect(clean.exitCode).toBe(0);
  const summaries = join(outDir, "webkit-summaries-abc123.tsv");
  expect(existsSync(`${summaries}.complete`)).toBe(true);

  const failed = await runFixture(root, ["--webkit", "--webkit-only", "--webkit-rounds", "1"], {
    LINT_CONTROL_FAIL_PHASE: "webkit round 1",
  });
  expect(failed.stderr).toContain("[webkit round 1] shard 0 failed");
  expect(existsSync(`${summaries}.complete`)).toBe(false);
  expect(failed.exitCode).not.toBe(0);
});

// Control (d): a `../` unified-source path left unexported must fail the driver.
test.concurrent("(d) a ../ unified-source path left unexported fails the driver", async () => {
  using dir = tempDir(
    "exception-lint-unified-unexported",
    fixtureFiles({
      "build/debug/unified/UnifiedSource-src_jsc_modules-0.cpp": '#include "../../../src/jsc/modules/Fixture.cpp"\n',
      "src/jsc/modules/Fixture.cpp": "void unifiedFixture() {}\n",
    }),
  );
  const root = String(dir);
  const unified = join(root, "build/debug/unified/UnifiedSource-src_jsc_modules-0.cpp");
  const { outDir } = prepare(root, [
    {
      directory: root,
      output: "obj/unified.o",
      arguments: ["clang++", "-std=c++17", "-c", unified, "-o", "obj/unified.o"],
      file: unified,
    },
  ]);

  const failed = await runFixture(root, ["--webkit-rounds", "1"], { LINT_CONTROL_DROP_UNIFIED_EXPORT: "1" });
  expect(failed.stdout).toBe("");
  expect(failed.stderr).toContain("unified source ../ paths left unexported");
  expect(failed.stderr).toContain(unified);
  expect(failed.stderr).toContain(join(root, "src/jsc/modules/Fixture.cpp"));
  expect(existsSync(join(outDir, "bun-summaries-round1.tsv"))).toBe(false);
  expect(existsSync(join(outDir, "bun-summaries.tsv"))).toBe(false);
  expect(failed.exitCode).not.toBe(0);

  const passed = await runFixture(root, ["--webkit-rounds", "1"]);
  expect(passed.exitCode).toBe(0);
  expect(existsSync(join(outDir, "bun-summaries.tsv.complete"))).toBe(true);
});

// Control (e): a requested file with no analysis must fail the driver.
test.concurrent("(e) a requested file missing from compile_commands.json fails closed", async () => {
  using dir = tempDir(
    "exception-lint-missing-db",
    fixtureFiles({
      "src/jsc/modules/Unregistered.cpp": "void unregistered() {}\n",
    }),
  );
  const root = String(dir);
  prepare(root);
  const jsonOut = join(root, "findings.json");
  const target = join(root, "src/jsc/modules/Unregistered.cpp");
  const result = await runFixture(root, ["--no-summaries", "--json", jsonOut, target]);

  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("not in compile_commands.json");
  expect(result.stderr).toContain(target);
  expect(existsSync(jsonOut)).toBe(false);
  expect(result.exitCode).not.toBe(0);
});

test.concurrent("(e) a requested file whose tool exits 0 without analyzing it fails closed", async () => {
  using dir = tempDir("exception-lint-no-analysis", fixtureFiles());
  const root = String(dir);
  const { outDir } = prepare(root);
  const jsonOut = join(root, "findings.json");
  const target = join(root, "src/jsc/bindings/bindings.cpp");
  const result = await runFixture(root, ["--no-summaries", "--json", jsonOut, target], {
    LINT_CONTROL_SKIP_ANALYZED_FILE: target,
  });

  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("requested file(s) produced no analysis");
  expect(result.stderr).toContain(target);
  expect(readdirSync(outDir).filter(name => name.startsWith("failed-shards-"))).toHaveLength(1);
  expect(existsSync(jsonOut)).toBe(false);
  expect(result.exitCode).not.toBe(0);
});

// Clean controls, WebKit layout/prefix/Sources.txt, and real-TU selection.
test.concurrent("a clean shard publishes its findings and preserves stderr", async () => {
  using dir = tempDir("exception-lint-clean", fixtureFiles());
  const root = String(dir);
  prepare(root);
  const jsonOut = join(root, "findings.json");
  const result = await runFixture(root, ["--no-summaries", "--json", jsonOut], { LINT_CONTROL_STDERR: "diagnostic\n" });

  expect(JSON.parse(readFileSync(jsonOut, "utf8"))).toEqual([finding]);
  expect(result.stdout).toContain("[pending-call] fixture: call while an exception check is pending");
  expect(result.stderr).toContain("diagnostic\n");
  expect(result.stderr).toContain("1 findings in 1 files");
  expect(result.exitCode).toBe(0);
});

test.concurrent("a clean summary refresh publishes reusable WebKit and Bun caches", async () => {
  using dir = tempDir("exception-lint-complete", fixtureFiles());
  const root = String(dir);
  const { outDir } = prepare(root);
  const result = await runFixture(root, ["--webkit-rounds", "1"]);
  expect(result.exitCode).toBe(0);
  for (const name of ["webkit-summaries-abc123.tsv", "bun-summaries.tsv"]) {
    expect(readFileSync(join(outDir, name), "utf8")).toBe("fixture\tfixture/0\tnothrow\t1\t0\tbody\n");
    expect(existsSync(join(outDir, `${name}.complete`))).toBe(true);
  }
  const reused = await runFixture(root, ["--reuse-summaries"], {
    LINT_CONTROL_FAIL_PHASE: "bun summaries",
  });
  expect(reused.exitCode).toBe(0);
  const reusedWebKit = await runFixture(root, ["--webkit-only"], {
    LINT_CONTROL_FAIL_PHASE: "webkit round 1",
  });
  expect(reusedWebKit.exitCode).toBe(0);
});

test.concurrent("WebKit compile DB preserves subdirectories, prebuilt precedence, prefix header, and Sources.txt filtering", async () => {
  using dir = tempDir("exception-lint-includes", fixtureFiles());
  const root = String(dir);
  const { outDir } = prepare(root);
  const result = await runFixture(root, ["--webkit-only", "--webkit-rounds", "1"]);
  expect(result.exitCode).toBe(0);

  const wkDir = join(outDir, "webkit");
  const headers = join(wkDir, "fwd/JavaScriptCore");
  expect(readFileSync(join(headers, "dfg/NodeType.h"), "utf8")).toBe(
    "#pragma once\nstruct NodeType { static constexpr int value = 42; };\n",
  );
  expect(realpathSync(join(headers, "dfg/NodeType.h"))).toBe(realpathSync(join(headers, "NodeType.h")));
  expect(realpathSync(join(headers, "runtime/OnlySource.h"))).toBe(realpathSync(join(headers, "OnlySource.h")));
  expect(realpathSync(join(headers, "wasm/js/Nested.h"))).toBe(realpathSync(join(headers, "Nested.h")));

  const wkDb: DbEntry[] = JSON.parse(readFileSync(join(wkDir, "compile_commands.json"), "utf8"));
  expect(wkDb.map(e => e.file)).toEqual([join(wkDir, "src/runtime__Fixture.cpp")]);
  const args = wkDb[0].arguments;
  expect(args.indexOf(`-I${join(wkDir, "fwd")}`)).toBeLessThan(args.indexOf(`-I${join(root, "webkit-abc123/include")}`));
  expect(args.indexOf(`-I${headers}`)).toBeLessThan(args.indexOf(`-I${join(root, "webkit-abc123/include")}`));
  const includeIdx = args.indexOf("-include");
  expect(includeIdx).toBeGreaterThan(-1);
  expect(args[includeIdx + 1]).toBe(join(headers, "JavaScriptCorePrefix.h"));
});

test.concurrent("bunSourceFiles uses real unified bundles over clangd-only bundled entries", async () => {
  using dir = tempDir(
    "exception-lint-real-tus",
    fixtureFiles({
      "build/debug/unified/UnifiedSource-src_jsc_bindings-0.cpp": '#include "../../../src/jsc/bindings/Bundled.cpp"\n',
      "src/jsc/bindings/Bundled.cpp": "void bundled() {}\n",
    }),
  );
  const root = String(dir);
  const bundled = join(root, "src/jsc/bindings/Bundled.cpp");
  const unified = join(root, "build/debug/unified/UnifiedSource-src_jsc_bindings-0.cpp");
  prepare(root, [
    // Clangd-only entry (no output / -o): would fail if selected over the real bundle.
    { directory: root, arguments: ["clang++", "-std=c++17", "-c", bundled], file: bundled },
    // Real unified bundle entry (with output and -o).
    {
      directory: root,
      output: "obj/unified-bindings.o",
      arguments: ["clang++", "-std=c++17", "-c", unified, "-o", "obj/unified-bindings.o"],
      file: unified,
    },
  ]);

  const result = await runFixture(root, ["--webkit-rounds", "1"], { LINT_CONTROL_FAIL_FILE: bundled });
  expect(result.exitCode).toBe(0);
});

// Real C++ checker controls (run automatically when jsc-exception-lint binary is built or JSC_EXCEPTION_LINT_BIN is set).
test.concurrent.skipIf(skipWithoutChecker)(
  "real checker parses WebKit fixture with subdirectory includes and prefix header",
  async () => {
    using dir = tempDir("exception-lint-real-webkit", fixtureFiles());
    const root = String(dir);
    const { outDir } = prepare(root);
    const prep = await runFixture(root, ["--webkit-only", "--webkit-rounds", "1"]);
    expect(prep.exitCode).toBe(0);
    const wkDir = join(outDir, "webkit");

    await using proc = Bun.spawn({
      cmd: [checker, "-p", wkDir, `--only-under=${join(wkDir, "src")}`, "--json", join(wkDir, "src/runtime__Fixture.cpp")],
      env: bunEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    expect({ stdout, stderr, exitCode }).toEqual({ stdout: "", stderr: "", exitCode: 0 });
  },
);

test.concurrent.skipIf(skipWithoutChecker)(
  "real checker normalizes ../ unified source paths for --only-under, --export-under, and coverage files",
  async () => {
    using dir = tempDir("exception-lint-real-paths", {
      "build/debug/unified/Fixture.cpp": '#include "../../../src/Fixture.cpp"\n',
      "src/Fixture.cpp": `namespace JSC { struct JSGlobalObject {}; }
void mayThrow(JSC::JSGlobalObject*);
void fixture(JSC::JSGlobalObject* global) {
    mayThrow(global);
    mayThrow(global);
}
`,
    });
    const root = String(dir);
    const source = join(root, "build/debug/unified/Fixture.cpp");
    const sourceRoot = join(root, "src") + "/";
    const summaries = join(root, "summaries.tsv");
    const exportedOut = join(root, "exported.txt");
    const analyzedOut = join(root, "analyzed.txt");
    writeFileSync(
      join(root, "compile_commands.json"),
      JSON.stringify([{ directory: root, arguments: ["clang++", "-std=c++17", "-c", source], file: source }]),
    );
    await using proc = Bun.spawn({
      cmd: [
        checker,
        "-p",
        root,
        `--only-under=${sourceRoot}`,
        `--export-under=${sourceRoot}`,
        `--export-summaries=${summaries}`,
        `--exported-files-out=${exportedOut}`,
        `--analyzed-out=${analyzedOut}`,
        "--json",
        source,
      ],
      env: bunEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    const findings = stdout
      .split("\n")
      .filter(line => line.startsWith("{"))
      .map(line => JSON.parse(line));
    expect(findings.map(({ file, function: name, kind, callee }) => ({ file, function: name, kind, callee }))).toContainEqual({
      file: join(root, "src/Fixture.cpp"),
      function: "fixture",
      kind: "pending-call",
      callee: "mayThrow",
    });
    expect(readFileSync(summaries, "utf8").split("\n").map(line => line.split("\t")[1])).toContain("fixture/1");
    expect(readFileSync(exportedOut, "utf8").trim().split("\n")).toContain(join(root, "src/Fixture.cpp"));
    expect(readFileSync(analyzedOut, "utf8").trim().split("\n")).toContain(join(root, "src/Fixture.cpp"));
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
  },
);

test.concurrent.skipIf(skipWithoutChecker)(
  "real checker emits no summaries or analyzed record for a TU with compile errors",
  async () => {
    using dir = tempDir("exception-lint-real-compile-err", {
      "src/Broken.cpp": `void broken() { undeclared_symbol(); }\n`,
    });
    const root = String(dir);
    const source = join(root, "src/Broken.cpp");
    const sourceRoot = join(root, "src") + "/";
    const summaries = join(root, "summaries.tsv");
    const analyzedOut = join(root, "analyzed.txt");
    writeFileSync(
      join(root, "compile_commands.json"),
      JSON.stringify([{ directory: root, arguments: ["clang++", "-std=c++17", "-c", source], file: source }]),
    );
    await using proc = Bun.spawn({
      cmd: [
        checker,
        "-p",
        root,
        `--only-under=${sourceRoot}`,
        `--export-under=${sourceRoot}`,
        `--export-summaries=${summaries}`,
        `--analyzed-out=${analyzedOut}`,
        "--json",
        source,
      ],
      env: bunEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    expect(stderr).toContain("undeclared_symbol");
    expect(existsSync(summaries)).toBe(false);
    expect(existsSync(analyzedOut)).toBe(false);
    expect(exitCode).not.toBe(0);
  },
);

async function runSummaryReader(explicit: boolean, marker: string | undefined) {
  const defaultSummary = "build/debug/jsc-exception-lint/bun-summaries.tsv";
  const selectedSummary = explicit ? "selected/custom.tsv" : defaultSummary;
  using dir = tempDir("exception-lint-summary-reader", {
    "scripts/jsc-exception-lint/rust-externs.ts": summaryReader,
    "src/main.rs": `extern "C" {
    fn may_throw(global: *mut JSGlobalObject);
}
fn invoke(global: *mut JSGlobalObject) {
    unsafe { may_throw(global); }
}
`,
    ...(explicit
      ? {
          [defaultSummary]: "may_throw\tmay_throw/1\tnothrow\t1\t0\tdefault decoy\n",
          [`${defaultSummary}.complete`]: "2\n",
        }
      : {}),
    [selectedSummary]: "may_throw\tmay_throw/1\tmaythrow\t2\t1\tselected complete summary\n",
    ...(marker === undefined ? {} : { [`${selectedSummary}.complete`]: marker }),
  });
  const root = String(dir);
  const summaryFile = join(root, selectedSummary);
  await using proc = Bun.spawn({
    cmd: [
      bunExe(),
      join(root, "scripts/jsc-exception-lint/rust-externs.ts"),
      ...(explicit ? ["--summaries", summaryFile] : []),
    ],
    cwd: root,
    env: bunEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  return { stdout, stderr, exitCode, summaryFile };
}

test.concurrent.each([false, true])("summary reader accepts a complete selected summary (explicit=%s)", async explicit => {
  const result = await runSummaryReader(explicit, "2\n");

  expect(result.stdout).toContain("C++: maythrow (selected complete summary)");
  expect(result.stdout).toContain("unwrapped: src/main.rs:");
  expect(result.stderr).toBe("\n1 externs with unwrapped call sites\n");
  expect(result.exitCode).toBe(0);
});

test.concurrent.each([
  ["legacy without witness", undefined],
  ["partial witness", ""],
  ["mismatched version", "1\n"],
  ["inexact version", "2"],
] as const)("summary reader refuses %s for both default and --summaries selections", async (_, marker) => {
  for (const explicit of [false, true]) {
    const result = await runSummaryReader(explicit, marker);

    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`summary "${result.summaryFile}" has no matching completion witness`);
    expect(result.stderr).toContain(`"${result.summaryFile}.complete"`);
    expect(result.stderr).toContain("bun scripts/jsc-exception-lint/run.ts --webkit");
    expect(result.exitCode).toBe(1);
  }
});
