#!/usr/bin/env bun
// Driver for scripts/jsc-exception-lint/jsc-exception-lint.cpp.
//
//   bun scripts/jsc-exception-lint/run.ts [options] [file...]
//
// Options:
//   --build-dir <dir>    cmake build dir with compile_commands.json (default build/debug)
//   --jobs <n>           parallel processes (default: cpu count)
//   --json <file>        also write the findings as JSON
//   --webkit             recompute the JavaScriptCore callee summaries
//   --webkit-only        stop after the JavaScriptCore summaries
//   --webkit-rounds <n>  summary passes over JavaScriptCore (default 3). Each pass
//                        resolves one more level of cross-file calls.
//   --no-summaries       skip the whole-project summary passes (faster, more false positives)
//   --reuse-summaries    skip the Bun summary pass and import the previous complete run
//   --kind <k>[,<k>]     only print these kinds (pending-call, thrown-call, unchecked-exit,
//                        scope-while-pending, maybe-thrown-call). maybe-thrown-call is
//                        hidden unless asked for: it marks a call made after a helper
//                        that may have thrown and returned a failure value the caller
//                        usually tests.
//
// The tool needs the LLVM 23 development package (libclang-cpp, headers). Set
// LLVM_DIR to point at it if it is not under /usr/lib/llvm-23 or `brew
// --prefix llvm`.
//
// Summaries: functions defined in another translation unit cannot be analyzed
// from their call site. Two export passes (JavaScriptCore sources, then Bun's
// bindings) record each function's effect on the exception state in a .tsv,
// which the final pass imports. Summary caches require a matching completion
// witness and are recomputed if missing or mismatched. Nonzero shards fail
// the run and save partial outputs under build/debug/jsc-exception-lint/failed-shards-*.

import { spawn } from "bun";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { cpus } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "../..");
const toolDir = import.meta.dirname;
const args = process.argv.slice(2);

function flag(name: string): boolean {
  const i = args.indexOf(name);
  if (i === -1) return false;
  args.splice(i, 1);
  return true;
}
function opt(name: string, def?: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return def;
  const v = args[i + 1];
  if (v === undefined || v.startsWith("--")) {
    console.error(`${name} needs a value`);
    process.exit(1);
  }
  args.splice(i, 2);
  return v;
}
function intOpt(name: string, def: number): number {
  const v = Number(opt(name, String(def)));
  if (!Number.isInteger(v) || v < 1) {
    console.error(`${name} must be a positive integer`);
    process.exit(1);
  }
  return v;
}

if (args.includes("--help") || args.includes("-h")) {
  // The header comment of this file is the usage text.
  const lines = readFileSync(import.meta.filename, "utf8")
    .split("\n")
    .slice(1);
  const end = lines.findIndex(l => !l.startsWith("//"));
  console.log(
    lines
      .slice(0, end === -1 ? undefined : end)
      .map(l => l.replace(/^\/\/ ?/, ""))
      .join("\n"),
  );
  process.exit(0);
}

const buildDir = resolve(repo, opt("--build-dir", "build/debug")!);
const jobs = intOpt("--jobs", cpus().length);
const jsonOut = opt("--json");
const recomputeWebKit = flag("--webkit");
const webkitOnly = flag("--webkit-only");
const webkitRounds = intOpt("--webkit-rounds", 3);
const noSummaries = flag("--no-summaries");
const reuseSummaries = flag("--reuse-summaries");
const kinds = opt("--kind")?.split(",");
const onlyFiles = args.filter(a => !a.startsWith("--")).map(f => resolve(f));

const outDir = join(buildDir, "jsc-exception-lint");
mkdirSync(outDir, { recursive: true });

function llvmDir(): string {
  if (process.env.LLVM_DIR) return process.env.LLVM_DIR;
  for (const d of ["/usr/lib/llvm-23", "/opt/homebrew/opt/llvm", "/usr/local/opt/llvm"]) if (existsSync(d)) return d;
  throw new Error("LLVM 23 not found; set LLVM_DIR");
}

async function run(
  cmd: string[],
  opts: { cwd?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = spawn({ cmd, cwd: opts.cwd ?? repo, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  return { code, stdout, stderr };
}

async function buildTool(): Promise<string> {
  const src = join(toolDir, "jsc-exception-lint.cpp");
  const bin = join(outDir, "jsc-exception-lint");
  if (existsSync(bin) && statSync(bin).mtimeMs >= statSync(src).mtimeMs) return bin;
  const llvm = llvmDir();
  console.error(`building ${relative(repo, bin)} against ${llvm}`);
  const cmd = [
    "clang++",
    "-std=c++17",
    "-O2",
    "-fno-rtti",
    "-fno-exceptions",
    `-I${llvm}/include`,
    "-D_GNU_SOURCE",
    "-D__STDC_CONSTANT_MACROS",
    "-D__STDC_FORMAT_MACROS",
    "-D__STDC_LIMIT_MACROS",
    src,
    "-o",
    bin,
    `-L${llvm}/lib`,
    "-lclang-cpp",
    "-lLLVM",
    `-Wl,-rpath,${llvm}/lib`,
  ];
  const r = await run(cmd);
  if (r.code !== 0) {
    console.error(r.stderr);
    throw new Error("tool build failed");
  }
  return bin;
}

type Entry = { directory: string; arguments?: string[]; command?: string; file: string; output?: string };

function loadCompileCommands(dir: string): Entry[] {
  return JSON.parse(readFileSync(join(dir, "compile_commands.json"), "utf8"));
}

// Real build TUs (unified bundles + standalone sources) rather than the
// clangd-only per-file entries for already-bundled sources, which omit PCH
// and bundle context.
function bunSourceFiles(entries: Entry[]): string[] {
  const hasUnifiedBindings = entries.some(e => e.file.includes("/unified/UnifiedSource-src_jsc_bindings"));
  return entries
    .filter(e => e.file.endsWith(".cpp"))
    .filter(e => {
      if (e.file.includes("/unified/UnifiedSource-src_")) return true;
      if (!e.file.includes("/src/jsc/bindings/")) return false;
      return !hasUnifiedBindings || e.output !== undefined || (e.arguments?.includes("-o") ?? false);
    })
    .map(e => e.file);
}

// Generated C++ (ZigGeneratedClasses.cpp, JSSink.cpp, ...). Summarized so
// calls into it are classified from its bodies; not analyzed, the generators
// own that code.
function generatedSourceFiles(entries: Entry[]): string[] {
  return entries.map(e => e.file).filter(f => f.endsWith(".cpp") && f.includes("/codegen/"));
}

type ShardResult = { code: number; stdout: string; stderr: string; files: string[] };

function spillArtifacts(label: string, outputs: ShardResult[], extra: string[]): string {
  const artifacts = mkdtempSync(join(outDir, "failed-shards-"));
  const manifest = outputs.map((r, i) => {
    const stdout = join(artifacts, `${i}.partial.stdout`);
    const stderr = join(artifacts, `${i}.stderr`);
    writeFileSync(stdout, r.stdout);
    writeFileSync(stderr, r.stderr);
    let summaries: string | undefined;
    for (const arg of extra) {
      if (!arg.startsWith("--export-summaries=")) continue;
      const file = arg.slice("--export-summaries=".length).replace("{shard}", String(i));
      if (existsSync(file)) {
        summaries = join(artifacts, `${i}.partial.tsv`);
        copyFileSync(file, summaries);
      }
    }
    return {
      shard: i,
      status: r.code === 0 ? "ok" : "failed",
      files: r.files,
      exitCode: r.code,
      stdout,
      stderr,
      ...(summaries ? { summaries } : {}),
    };
  });
  writeFileSync(
    join(artifacts, "manifest.json"),
    JSON.stringify({ complete: false, phase: label, shards: manifest }, null, 2),
  );
  return artifacts;
}

// Run the tool over `files` in parallel shards; throws after saving partial
// outputs if any shard exits nonzero.
async function shardRun(
  bin: string,
  ccDir: string,
  files: string[],
  extra: string[],
  label: string,
): Promise<{ stdout: string; outputs: ShardResult[] }> {
  const shards: string[][] = Array.from({ length: Math.min(jobs, files.length) }, () => []);
  files.forEach((f, i) => shards[i % shards.length].push(f));
  let done = 0;
  const started = Date.now();
  const outputs = await Promise.all(
    shards.map(async (shard, i) => {
      const r = await run([bin, "-p", ccDir, ...extra.map(a => a.replace("{shard}", String(i))), ...shard]);
      done += shard.length;
      if (r.code !== 0) {
        console.error(`[${label}] shard ${i} failed (files: ${JSON.stringify(shard)}, exit code ${r.code})`);
      } else if (r.stderr) {
        console.error(`[${label}] shard ${i} stderr:`);
      }
      if (r.stderr) process.stderr.write(r.stderr.endsWith("\n") ? r.stderr : `${r.stderr}\n`);
      return { ...r, files: shard };
    }),
  );
  const failed = outputs.filter(r => r.code !== 0);
  if (failed.length) {
    const artifacts = spillArtifacts(label, outputs, extra);
    throw new Error(
      `[${label}] incomplete: ${outputs
        .map((r, i) => ({ r, i }))
        .filter(({ r }) => r.code !== 0)
        .map(({ r, i }) => `shard ${i} (files: ${JSON.stringify(r.files)}, exit code ${r.code})`)
        .join("; ")}; partial output and full diagnostics: ${artifacts}`,
    );
  }
  console.error(`[${label}] ${done} files in ${((Date.now() - started) / 1000).toFixed(0)}s`);
  return { stdout: outputs.map(r => r.stdout).join(""), outputs };
}

// Versioned sidecar written only after all shards succeed and merge completes;
// legacy or mismatched summary files are untrusted and recomputed.
const SUMMARY_COMPLETE_VERSION = "2\n";

function completeMarker(file: string): string {
  return `${file}.complete`;
}

// Merge per-shard summary files. "unknown" rows are leaves the analysis had
// to guess (no body anywhere); the most frequent ones are printed so they can
// be added to nothrow.txt or covered by another summary pass.
function mergeTsv(dir: string, out: string, label: string, markComplete = false) {
  rmSync(completeMarker(out), { force: true });
  const lines = new Set<string>();
  const unknown = new Map<string, number>();
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".tsv")) continue;
    for (const l of readFileSync(join(dir, f), "utf8").split("\n")) {
      if (!l) continue;
      const cols = l.split("\t");
      if (cols[2] === "unknown") {
        unknown.set(cols[1], (unknown.get(cols[1]) ?? 0) + 1);
        continue;
      }
      lines.add(l);
    }
  }
  writeFileSync(out, [...lines].sort().join("\n") + "\n");
  const top = [...unknown].sort((a, b) => b[1] - a[1]).slice(0, 25);
  if (top.length) {
    console.error(`[${label}] most frequent callees without a known body (guessed as may-throw):`);
    for (const [k, n] of top) console.error(`  ${String(n).padStart(5)}  ${k}`);
  }
  if (markComplete) writeFileSync(completeMarker(out), SUMMARY_COMPLETE_VERSION);
}

function reusableSummaries(file: string): boolean {
  const marker = completeMarker(file);
  return existsSync(file) && existsSync(marker) && readFileSync(marker, "utf8") === SUMMARY_COMPLETE_VERSION;
}

function unifiedRelativeSources(unifiedFile: string, roots: string[]): string[] {
  if (!existsSync(unifiedFile)) return [];
  const dir = dirname(unifiedFile);
  const out: string[] = [];
  for (const line of readFileSync(unifiedFile, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*#include\s+"([^"]+)"/);
    if (!m || !m[1].includes("..")) continue;
    const resolved = resolve(dir, m[1]);
    if (roots.some(r => resolved.startsWith(r))) out.push(resolved);
  }
  return out;
}

function readPathListDir(dir: string): Set<string> {
  const paths = new Set<string>();
  if (!existsSync(dir)) return paths;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".txt")) continue;
    for (const line of readFileSync(join(dir, f), "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) paths.add(resolve(trimmed));
    }
  }
  return paths;
}

function verifyUnifiedExports(
  label: string,
  files: string[],
  exportRoots: string[],
  exportDir: string,
  outputs: ShardResult[],
  extra: string[],
) {
  const exportedFiles = readPathListDir(exportDir);
  const missing: { unified: string; targets: string[] }[] = [];
  for (const f of files) {
    if (!f.includes("/unified/UnifiedSource-")) continue;
    const targets = unifiedRelativeSources(f, exportRoots);
    if (targets.length > 0 && !targets.some(t => exportedFiles.has(t))) {
      missing.push({ unified: f, targets });
    }
  }
  if (missing.length) {
    const artifacts = spillArtifacts(label, outputs, extra);
    throw new Error(
      `[${label}] incomplete: unified source ../ paths left unexported: ${missing
        .map(m => `${m.unified} -> ${JSON.stringify(m.targets)}`)
        .join("; ")}; partial output and full diagnostics: ${artifacts}`,
    );
  }
}

function freshDir(d: string) {
  rmSync(d, { recursive: true, force: true });
  mkdirSync(d, { recursive: true });
}

// Prebuilt generated headers take precedence, and both include spellings must share one file identity.
function webkitCompileDb(bindingsEntry: Entry): string {
  const wkDir = join(outDir, "webkit");
  const jsc = join(repo, "vendor/WebKit/Source/JavaScriptCore");
  const baseArgs = bindingsEntry.arguments!;
  const prebuilt = baseArgs
    .find(a => a.startsWith("-I") && /webkit-[0-9a-f]+/.test(a) && a.endsWith("/include"))
    ?.slice(2);
  if (!prebuilt) throw new Error("prebuilt WebKit include dir not found in compile command");

  freshDir(wkDir);
  const fwd = join(wkDir, "fwd/JavaScriptCore");
  mkdirSync(fwd, { recursive: true });
  const prebuiltHeaders = new Set<string>();
  const walk = (d: string, cb: (p: string) => void) => {
    const entries = readdirSync(d, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const e of entries) if (!e.isDirectory()) cb(join(d, e.name));
    for (const e of entries) if (e.isDirectory()) walk(join(d, e.name), cb);
  };
  walk(join(prebuilt, "JavaScriptCore"), p => {
    const name = relative(join(prebuilt, "JavaScriptCore"), p);
    const dst = join(fwd, name);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(p, dst);
    prebuiltHeaders.add(name);
  });
  walk(jsc, p => {
    if (!p.endsWith(".h")) return;
    const name = relative(jsc, p);
    const dst = join(fwd, name);
    if (existsSync(dst)) return;
    const flat = join(fwd, basename(p));
    mkdirSync(dirname(dst), { recursive: true });
    if (dst !== flat && prebuiltHeaders.has(basename(p))) {
      symlinkSync(relative(dirname(dst), flat), dst);
    } else {
      copyFileSync(p, dst);
      if (dst !== flat && !existsSync(flat)) symlinkSync(relative(fwd, dst), flat);
    }
  });

  const srcDir = join(wkDir, "src");
  mkdirSync(srcDir);
  const keep: string[] = [];
  let skip = 0;
  for (const a of baseArgs) {
    if (skip) {
      skip--;
      continue;
    }
    if (a === "-include-pch" || a === "-include" || a === "-o" || a === "-c") {
      skip = 1;
      continue;
    }
    if (a.startsWith("-I") && (a.includes("/src/jsc/bindings") || a.includes("/codegen"))) continue;
    if (a.startsWith("-DREPORTED_") || a.startsWith("-DBUN_DYNAMIC")) continue;
    keep.push(a);
  }
  const firstInclude = keep.findIndex(a => a.startsWith("-I"));
  keep.splice(firstInclude === -1 ? keep.length : firstInclude, 0, `-I${join(wkDir, "fwd")}`, `-I${fwd}`);
  keep.push(
    "-DBUILDING_JavaScriptCore",
    "-DSTATICALLY_LINKED_WITH_WTF",
    "-DUSE_BUN_JSC_ADDITIONS=1",
    "-DUSE_BUN_EVENT_LOOP=1",
  );
  // Match WebKit's WEBKIT_ADD_PREFIX_HEADER so non-self-contained JSC headers
  // (e.g. InlineCacheCompiler.h expecting CCallHelpers.h) parse standalone.
  const prefixHeader = join(fwd, "JavaScriptCorePrefix.h");
  if (existsSync(prefixHeader)) keep.push("-include", prefixHeader);

  const entries: Entry[] = [];
  const dirs = [
    "runtime",
    "API",
    "interpreter",
    "heap",
    "parser",
    "bytecompiler",
    "bytecode",
    "profiler",
    "debugger",
    "inspector",
    "tools",
    "domjit",
    "yarr",
    "wasm/js",
    "jit",
    "dfg",
    "llint",
  ];
  // Use WebKit's own library source list when present so standalone build-time
  // executables (e.g. LLIntOffsetsExtractor.cpp) and foreign-platform files are excluded.
  const sourcesFile = join(jsc, "Sources.txt");
  const allowedSources = existsSync(sourcesFile)
    ? new Set(
        readFileSync(sourcesFile, "utf8")
          .split(/\r?\n/)
          .map(l => l.replace(/\/\/.*$/, "").trim().split(/\s+/)[0])
          .filter(Boolean),
      )
    : undefined;
  for (const d of dirs) {
    const p = join(jsc, d);
    if (!existsSync(p)) continue;
    for (const f of readdirSync(p).sort()) {
      if (!f.endsWith(".cpp")) continue;
      if (allowedSources && !allowedSources.has(`${d}/${f}`)) continue;
      const dst = join(srcDir, `${d.replaceAll("/", "__")}__${f}`);
      copyFileSync(join(p, f), dst);
      entries.push({ directory: bindingsEntry.directory, arguments: [...keep, "-c", dst], file: dst });
    }
  }
  writeFileSync(join(wkDir, "compile_commands.json"), JSON.stringify(entries));
  return wkDir;
}

async function main() {
  const bin = await buildTool();
  const entries = loadCompileCommands(buildDir);
  const allBindings = bunSourceFiles(entries);
  const bindingsEntry = entries.find(e => e.file.endsWith("/src/jsc/bindings/bindings.cpp"))!;
  const nothrow = join(toolDir, "nothrow.txt");
  const imports: string[] = [];

  if (!noSummaries) {
    // JavaScriptCore summaries, cached per WebKit version.
    const wkVersion =
      bindingsEntry.arguments!.find(a => /webkit-[0-9a-f]+/.test(a))?.match(/webkit-([0-9a-f]+)/)?.[1] ?? "unknown";
    const wkSummaries = join(outDir, `webkit-summaries-${wkVersion}.tsv`);
    const exportRoots = [`${join(repo, "src")}/`, `${join(buildDir, "codegen")}/`];
    if (recomputeWebKit || !reusableSummaries(wkSummaries)) {
      rmSync(completeMarker(wkSummaries), { force: true });
      const wkDir = webkitCompileDb(bindingsEntry);
      const wkFiles = loadCompileCommands(wkDir).map(e => e.file);
      // Each round resolves one more level of cross-file calls: a function
      // whose callee lives in another file is classified from that callee's
      // summary of the previous round.
      let previous: string | undefined;
      for (let round = 1; round <= webkitRounds; round++) {
        const tmp = join(wkDir, `round${round}`);
        freshDir(tmp);
        const importArgs = previous ? [`--import-summaries=${previous}`] : [];
        await shardRun(
          bin,
          wkDir,
          wkFiles,
          [
            "--only-under=NEVER",
            `--export-under=${join(wkDir, "src")}`,
            `--nothrow=${nothrow}`,
            ...importArgs,
            `--export-summaries=${tmp}/{shard}.tsv`,
          ],
          `webkit round ${round}`,
        );
        const isFinal = round === webkitRounds;
        const merged = isFinal ? wkSummaries : join(wkDir, `round${round}.tsv`);
        mergeTsv(tmp, merged, `webkit round ${round}`, isFinal);
        previous = merged;
      }
    }
    imports.push(wkSummaries);
    if (webkitOnly) return;

    // Bun summaries (always recomputed: the bindings are what changes). The
    // analysis pass below exports a second round, so a helper defined in
    // another translation unit is seen with the summaries of its own callees.
    // A previous run's summaries seed this one, so each run refines the
    // classification of helpers defined in another translation unit instead
    // of starting from the signature convention again.
    const previous = join(outDir, "bun-summaries.tsv");
    if (reuseSummaries && reusableSummaries(previous)) {
      imports.push(previous);
    } else {
      const bunTmp = join(outDir, "bun-summaries");
      freshDir(bunTmp);
      const canSeed = reusableSummaries(previous);
      const seed = canSeed ? [`--import-summaries=${previous}`] : [];
      if (!canSeed || !onlyFiles.length) rmSync(completeMarker(previous), { force: true });
      const bunSummaryFiles = [...allBindings, ...generatedSourceFiles(entries)];
      const bunSummaryExtra = [
        "--only-under=NEVER",
        ...exportRoots.map(r => `--export-under=${r}`),
        `--nothrow=${nothrow}`,
        ...imports.map(i => `--import-summaries=${i}`),
        ...seed,
        `--export-summaries=${bunTmp}/{shard}.tsv`,
        `--exported-files-out=${bunTmp}/{shard}.exported.txt`,
      ];
      const bunSummaryRun = await shardRun(bin, buildDir, bunSummaryFiles, bunSummaryExtra, "bun summaries");
      verifyUnifiedExports("bun summaries", bunSummaryFiles, exportRoots, bunTmp, bunSummaryRun.outputs, bunSummaryExtra);
      const bunSummaries = join(outDir, "bun-summaries-round1.tsv");
      mergeTsv(bunTmp, bunSummaries, "bun summaries");
      imports.push(bunSummaries);
    }
  }

  if (onlyFiles.length) {
    const compileDbFiles = new Set(entries.map(e => resolve(e.directory, e.file)));
    const missingOnDisk = onlyFiles.filter(f => !existsSync(f));
    const missingInDb = onlyFiles.filter(f => existsSync(f) && !compileDbFiles.has(f));
    if (missingOnDisk.length || missingInDb.length) {
      const parts: string[] = [];
      if (missingOnDisk.length) parts.push(`missing on disk: ${JSON.stringify(missingOnDisk)}`);
      if (missingInDb.length) parts.push(`not in compile_commands.json: ${JSON.stringify(missingInDb)}`);
      throw new Error(`[analysis] incomplete: requested file(s) cannot be analyzed (${parts.join("; ")})`);
    }
  }

  const files = onlyFiles.length ? onlyFiles : allBindings;
  const exportRoots = [`${join(repo, "src")}/`, `${join(buildDir, "codegen")}/`];
  const exportArgs: string[] = [];
  const bunTmp2 = join(outDir, "bun-summaries-2");
  if (!noSummaries && !onlyFiles.length) {
    freshDir(bunTmp2);
    rmSync(completeMarker(join(outDir, "bun-summaries.tsv")), { force: true });
    exportArgs.push(
      ...exportRoots.map(r => `--export-under=${r}`),
      `--export-summaries=${bunTmp2}/{shard}.tsv`,
      `--exported-files-out=${bunTmp2}/{shard}.exported.txt`,
    );
  }
  const analyzedTmp = join(outDir, "analyzed");
  freshDir(analyzedTmp);
  const analysisExtra = [
    "--json",
    `--only-under=${join(repo, "src")}/`,
    `--nothrow=${nothrow}`,
    `--analyzed-out=${analyzedTmp}/{shard}.analyzed.txt`,
    ...imports.map(i => `--import-summaries=${i}`),
    ...exportArgs,
  ];
  const analysisRun = await shardRun(bin, buildDir, files, analysisExtra, "analysis");
  if (onlyFiles.length) {
    const analyzedFiles = readPathListDir(analyzedTmp);
    const unanalyzed = onlyFiles.filter(f => !analyzedFiles.has(f));
    if (unanalyzed.length) {
      const artifacts = spillArtifacts("analysis", analysisRun.outputs, analysisExtra);
      throw new Error(
        `[analysis] incomplete: requested file(s) produced no analysis: ${JSON.stringify(unanalyzed)}; partial output and full diagnostics: ${artifacts}`,
      );
    }
  }
  if (exportArgs.length) {
    verifyUnifiedExports("analysis", files, exportRoots, bunTmp2, analysisRun.outputs, analysisExtra);
    mergeTsv(bunTmp2, join(outDir, "bun-summaries.tsv"), "analysis", true);
  }
  const out = analysisRun.stdout;
  type Finding = {
    file: string;
    line: number;
    col: number;
    function: string;
    callee: string;
    kind: string;
    message: string;
  };
  const seen = new Set<string>();
  const findings: Finding[] = [];
  for (const line of out.split("\n")) {
    if (!line.startsWith("{")) continue;
    const f: Finding = JSON.parse(line);
    const key = `${f.file}:${f.line}:${f.col}:${f.kind}:${f.callee}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (kinds ? !kinds.includes(f.kind) : f.kind === "maybe-thrown-call") continue;
    findings.push(f);
  }
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.col - b.col);
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(findings, null, 2));

  for (const f of findings)
    console.log(`${relative(repo, f.file)}:${f.line}:${f.col}: [${f.kind}] ${f.function}: ${f.message}`);

  const byKind = new Map<string, number>();
  const byCallee = new Map<string, number>();
  for (const f of findings) {
    byKind.set(f.kind, (byKind.get(f.kind) ?? 0) + 1);
    if (f.kind === "pending-call" || f.kind === "thrown-call")
      byCallee.set(f.callee, (byCallee.get(f.callee) ?? 0) + 1);
  }
  console.error(`\n${findings.length} findings in ${new Set(findings.map(f => f.file)).size} files`);
  for (const [k, n] of [...byKind].sort((a, b) => b[1] - a[1])) console.error(`  ${k}: ${n}`);
  console.error("\ntop callees flagged while a check is pending:");
  for (const [k, n] of [...byCallee].sort((a, b) => b[1] - a[1]).slice(0, 40))
    console.error(`  ${String(n).padStart(5)}  ${k}`);
}

await main();
