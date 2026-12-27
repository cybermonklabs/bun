import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";

// The answer boundary of `bun:loader` (seam-design §8): each route asks the user's `file` `onLoad` hooks through one
// entry point and serves an answer through Bun's own serving step, so a call of one of these symbols anywhere but the
// functions listed for it is a copy of a step that the routes share, and a seam function defined again, or a removed
// one defined at all, is one too.
type BoundaryRule = { rule: string; patterns: RegExp[]; allowed: string[] };

const callPattern = (symbol: string) => new RegExp("(?<![\\w])" + symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g");
const callRule = (symbol: string, allowed: string[]): BoundaryRule => ({
  rule: symbol,
  patterns: [callPattern(symbol)],
  allowed,
});

const boundaryCalls: BoundaryRule[] = [
  callRule("Bun__runVirtualModule(", ["BunLoaderKeyedLoad.cpp: askUserHooks"]),
  // askUserHooks, settleUserHooks, checkUserAnswer and checkTableAnswer share one read, `validate`.
  callRule("handleOnLoadResultNotPromise(", [
    "ModuleLoader.cpp: handleOnLoadResult",
    "BunLoaderKeyedLoad.cpp: validate",
  ]),
  callRule("handleVirtualModuleResult<", [
    "ModuleLoader.cpp: fetchCommonJSModule",
    "ModuleLoader.cpp: fetchESMSourceCodeBody",
    "ModuleLoader.cpp: jsFunctionOnLoadObjectResultResolve",
  ]),
  callRule("serveOnLoadResult<", [
    "ModuleLoader.cpp: handleVirtualModuleResult",
    "ModuleLoader.cpp: fetchCommonJSModule",
    "BunLoaderKeyedLoad.cpp: serveAnswer",
  ]),
  callRule("handleRequireVirtualModuleResult(", []),
  callRule("Bun__transpileVirtualModule(", ["ModuleLoader.cpp: serveOnLoadResult"]),
  callRule("keyedTranspile(", ["ModuleLoader.cpp: serveOnLoadResult"]),
  callRule("transpileKeyedText(", [
    "BunLoaderKeyedLoad.cpp: keyedTranspile",
    "BunLoaderKeyedLoad.cpp: compileReadText",
    "BunLoaderKeyedLoad.cpp: readGivesCommonJS",
    "BunLoaderUserLoadHooks.cpp: serveLoader",
    "BunLoaderCompileCommonJS.cpp: builtinLoaderUnderLoad",
    "BunLoaderCompileCommonJS.cpp: jsBunLoader_compileCommonJS",
  ]),
  callRule("createObjectModuleSourceCode(", [
    "ModuleLoader.cpp: serveOnLoadResult",
    "BunLoaderKeyedLoad.cpp: fetchKeyedSource",
  ]),
  {
    rule: "source construction",
    patterns: [
      "SourceProvider::create(",
      "JSSourceCode::create(",
      "createCommonJSModule(",
      "createCommonJSAnswerModule(",
      "createJSValueModuleSourceCode(",
      "createJSValueExportDefaultObjectSourceCode(",
    ].map(callPattern),
    allowed: [
      "BunLoaderKeyedLoad.cpp: keyedTranspile",
      "BunLoaderKeyedLoad.cpp: sourceCodeOf",
      "BunLoaderKeyedLoad.cpp: dataModuleSource",
      "BunLoaderKeyedLoad.cpp: bodyThrewSource",
      "BunLoaderKeyedLoad.cpp: fetchRequiredRecord",
      "BunLoaderKeyedLoad.cpp: supersedingRecord",
      "BunLoaderUserLoadHooks.cpp: serveTranspiled",
      "BunLoaderCompileCommonJS.cpp: compileUnderLoad",
      "BunLoaderCompileCommonJS.cpp: builtinLoaderUnderLoad",
      "BunLoaderCompileCommonJS.cpp: jsBunLoader_compileCommonJS",
      "ObjectModule.cpp: createSourceCode",
      "ObjectModule.cpp: createJSValueModuleSourceCode",
      "ModuleLoader.cpp: serveOnLoadResult",
      "ModuleLoader.cpp: Bun__onFulfillAsyncModule",
      "ModuleLoader.cpp: requireTranspiledSource",
      "ModuleLoader.cpp: fetchESMSourceCodeBody",
    ],
  },
  callRule("handlePendingVirtualModuleResult(", [
    "ModuleLoader.cpp: serveOnLoadResult",
    "BunLoaderKeyedLoad.cpp: refusePendingRequire",
  ]),
  {
    rule: "case OnLoadResultType",
    patterns: [/\bcase\s+OnLoadResultType/g],
    allowed: ["ModuleLoader.cpp: serveOnLoadResult"],
  },
  callRule("serveForLiveRecord(", [
    "BunLoaderKeyedLoad.cpp: fetchRequiredRecord",
    "BunLoaderKeyedLoad.cpp: requireImportedRecord",
    "BunLoaderUserLoadHooks.cpp: requireUnderKeyImpl",
  ]),
  callRule("refuseDecision(", []),
  callRule("isOwnedKey(", [
    "ModuleLoader.cpp: fetchCommonJSModule",
    "ModuleLoader.cpp: fetchESMSourceCodeBody",
    "ModuleLoader.cpp: fetchESMSourceCode",
    "BunLoaderKeyedLoad.cpp: registeredNameOfAnswer",
    "BunLoaderKeyedLoad.cpp: servesVirtualModule",
    "BunLoaderKeyedLoad.cpp: supersedingRecord",
    "BunLoaderKeyedLoad.cpp: markDecidedUnmade",
    "BunLoaderUserLoadHooks.cpp: requireUnderKeyImpl",
  ]),
  callRule("requireKeyedRecord(", ["BunLoaderCompileCommonJS.cpp: builtinLoaderUnderLoad"]),
  callRule("fillKeyedRecord(", [
    "BunLoaderUserLoadHooks.cpp: requireUnderKeyImpl",
    "BunLoaderUserLoadHooks.cpp: serveTranspiled",
    "BunLoaderUserLoadHooks.cpp: requireKeyedRecord",
  ]),
  callRule("compileSelectedTypedText(", ["BunLoaderUserLoadHooks.cpp: serveLoader"]),
  callRule("serveTypedDecision<", [
    "BunLoaderKeyedLoad.cpp: serveTypedRequest",
    "BunLoaderUserLoadHooks.cpp: requireUnderKeyImpl",
  ]),
];

/** How many definitions each function of the seam has: one for each that the routes share, none for each removed one. */
const boundaryDefinitions: Record<string, number> = {
  askUserHooks: 1,
  settleUserHooks: 1,
  checkUserAnswer: 1,
  checkTableAnswer: 1,
  serveAnswer: 1,
  serveForLiveRecord: 1,
  deliverRequireDecision: 1,
  fillKeyedRecord: 1,
  serveTypedDecision: 1,
  compileSelectedTypedText: 1,
  requireResultOf: 1,
  keyedTranspile: 1,
  serveOnLoadResult: 1,
  handleVirtualModuleResult: 1,
  handleOnLoadResultNotPromise: 1,
  refusePendingRequire: 1,
  refuseDecision: 0,
  refuseSetAsideRequire: 0,
  handleRequireVirtualModuleResult: 0,
  decisionForMadeKey: 0,
  loadUnderKey: 0,
  loadTyped: 0,
  sourceOfAnswer: 0,
  sourceAfterPendingHook: 0,
  askLoad: 0,
  serveDecision: 0,
  hookTextKey: 0,
};

/** `text` with every comment, string and character literal and preprocessor line blanked, newlines kept. */
function codeOf(text: string): string {
  const out = text.split("");
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  let lineStart = true;
  for (let i = 0; i < text.length;) {
    const c = text[i];
    const next = text[i + 1];
    if (lineStart && c === "#") {
      let end = i;
      while (end < text.length && (text[end] !== "\n" || text[end - 1] === "\\")) end++;
      blank(i, end);
      i = end;
      continue;
    }
    if (c === "\n") lineStart = true;
    else if (c !== " " && c !== "\t") lineStart = false;
    if (c === "/" && next === "/") {
      const end = text.indexOf("\n", i);
      const stop = end < 0 ? text.length : end;
      blank(i, stop);
      i = stop;
    } else if (c === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end < 0 ? text.length : end + 2;
      blank(i, stop);
      i = stop;
    } else if (c === "R" && next === '"' && !/\w/.test(text[i - 1] ?? "")) {
      const open = text.indexOf("(", i + 2);
      const end = text.indexOf(")" + text.slice(i + 2, open) + '"', open);
      const stop = end < 0 ? text.length : end + open - i;
      blank(i, stop);
      i = stop;
    } else if (c === '"' || (c === "'" && !(/\d/.test(text[i - 1] ?? "") && /\d/.test(next ?? "")))) {
      let j = i + 1;
      while (j < text.length && text[j] !== c && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
      blank(i, j + 1);
      i = j + 1;
    } else i++;
  }
  return out.join("");
}

type Token = { text: string; at: number };
type FunctionBody = { name: string; start: number; end: number };

function closing(tokens: Token[], open: number): number {
  const want = ({ "(": ")", "{": "}", "[": "]" } as Record<string, string>)[tokens[open].text];
  let depth = 0;
  for (let k = open; k < tokens.length; k++) {
    if (tokens[k].text === tokens[open].text) depth++;
    else if (tokens[k].text === want && --depth === 0) return k;
  }
  return tokens.length - 1;
}

const identifier = /^[A-Za-z_]\w*$/;

/** The `{` of the body after a parameter list that ends before `from`, or -1 when the list is no definition's. */
function bodyAfter(tokens: Token[], from: number): number {
  for (let k = from; k < tokens.length;) {
    const text = tokens[k].text;
    if (text === "{") return k;
    if (text === ";" || text === "=" || text === "," || text === ")" || text === "}") return -1;
    if (text === "(") {
      k = closing(tokens, k) + 1;
    } else if (identifier.test(text) && tokens[k + 1]?.text === "(" && text !== "noexcept" && text !== "throw") {
      return -1;
    } else if (text === ":") {
      // Member initializers: a name, then its arguments in parentheses or braces, separated by commas.
      for (k++; k < tokens.length;) {
        while (k < tokens.length && (identifier.test(tokens[k].text) || ["::", "<", ">"].includes(tokens[k].text))) k++;
        if (tokens[k]?.text !== "(" && tokens[k]?.text !== "{") return -1;
        k = closing(tokens, k) + 1;
        if (tokens[k]?.text !== ",") return tokens[k]?.text === "{" ? k : -1;
        k++;
      }
      return -1;
    } else k++;
  }
  return -1;
}

/** Every function body that `code` defines outside another function's body, with its name. */
function functionBodies(code: string): FunctionBody[] {
  const tokens: Token[] = [...code.matchAll(/[A-Za-z_]\w*|::|->|\S/g)].map(match => ({
    text: match[0],
    at: match.index,
  }));
  const bodies: FunctionBody[] = [];
  for (let k = 0; k < tokens.length; k++) {
    if (!identifier.test(tokens[k].text) || tokens[k + 1]?.text !== "(") continue;
    // A macro such as JSC_DEFINE_HOST_FUNCTION names the function it defines in its first argument.
    const macro = /^[A-Z][A-Z0-9_]+$/.test(tokens[k].text) && identifier.test(tokens[k + 2]?.text ?? "");
    const name = macro ? tokens[k + 2].text : tokens[k].text;
    const close = closing(tokens, k + 1);
    const open = bodyAfter(tokens, close + 1);
    if (open < 0) {
      k = close;
      continue;
    }
    const end = closing(tokens, open);
    bodies.push({ name, start: tokens[open].at, end: tokens[end].at });
    k = end;
  }
  return bodies;
}

/** Each call outside the functions listed for it, and each seam function defined other than as often as listed. */
function lintAnswerBoundary(files: Map<string, string>): string[] {
  const violations = new Set<string>();
  const definitions = new Map<string, string[]>();
  for (const [path, text] of files) {
    const file = basename(path);
    const code = codeOf(text);
    const bodies = functionBodies(code);
    for (const body of bodies) definitions.set(body.name, [...(definitions.get(body.name) ?? []), file]);
    for (const { rule, patterns, allowed } of boundaryCalls) {
      for (const pattern of patterns) {
        for (const match of code.matchAll(pattern)) {
          const body = bodies.find(body => body.start <= match.index && match.index < body.end);
          // Outside every function body, a symbol is declared or defined, not called.
          if (body && !allowed.includes(`${file}: ${body.name}`)) violations.add(`${rule} @ ${file}: ${body.name}`);
        }
      }
    }
  }
  for (const [name, count] of Object.entries(boundaryDefinitions)) {
    const where = definitions.get(name) ?? [];
    if (where.length !== count)
      violations.add(`definition ownership @ ${[...new Set(where)].toSorted().join(", ") || "nowhere"}: ${name}`);
  }
  return [...violations].toSorted();
}

function boundarySources(): Map<string, string> {
  const root = join(import.meta.dir, "..", "..", "..", "..");
  const paths = [
    ...new Bun.Glob("src/jsc/modules/**/*.{cpp,h}").scanSync({ cwd: root }),
    "src/jsc/bindings/ModuleLoader.cpp",
  ];
  return new Map(paths.toSorted().map(path => [path, readFileSync(join(root, path), "utf8")]));
}

test("the answer boundary of bun:loader holds in the source", () => {
  const files = boundarySources();
  expect(files.has("src/jsc/modules/BunLoaderKeyedLoad.cpp")).toBe(true);
  expect(lintAnswerBoundary(files)).toEqual([]);
});

const plantedIn = "src/jsc/modules/BunLoaderPlainLoad.cpp";
const planted = (body: string) =>
  `\nnamespace Bun {\nJSValue plantedCopy(Zig::GlobalObject* globalObject, JSValue answer)\n{\n${body}\n}\n}\n`;
const plantedCases: [string, string, string[]][] = [
  [
    "the Code branch of loadUnderKey",
    planted(`    case OnLoadResultTypeCode: {
        ErrorableResolvedSource res;
        transpileKeyedText(globalObject, fetch.key, fetch.tableId, fetch.referrer, result.value.sourceText.string, result.value.sourceText.loader, res, KeyedModuleType::Text);
        RETURN_IF_EXCEPTION(scope, {});
        if (!res.success) {
            Zig::throwException(scope, res.result.err, globalObject);
            return {};
        }
        // One provider of what Bun printed, whatever kind of module it is, as Bun makes of a user hook's text
        // (handleVirtualModuleResult).
        auto provider = Zig::SourceProvider::create(globalObject, res.result.value);
        provider->setLoadIdentity(fetch.tableId, text);
        RELEASE_AND_RETURN(scope, JSSourceCode::create(vm, SourceCode(WTF::move(provider))));
    }`),
    ["case OnLoadResultType", "transpileKeyedText(", "source construction"],
  ],
  [
    "the Object branch of loadUnderKey",
    planted(`    case OnLoadResultTypeObject:
        RELEASE_AND_RETURN(scope, Zig::createObjectModuleSourceCode(globalObject, result.value.object.getObject(), String(fetch.key)));`),
    ["case OnLoadResultType", "createObjectModuleSourceCode("],
  ],
  [
    "a switch with one result case",
    planted(`    switch (result.type) {\n    case OnLoadResultTypeError:\n    default:\n        break;\n    }`),
    ["case OnLoadResultType"],
  ],
  [
    "a validator call",
    planted(`    OnLoadResult checked = handleOnLoadResultNotPromise(globalObject, answer, &path, false);`),
    ["handleOnLoadResultNotPromise("],
  ],
  [
    "a hook runner call",
    planted(`    JSValue decision = JSValue::decode(Bun__runVirtualModule(globalObject, &pathZ));`),
    ["Bun__runVirtualModule("],
  ],
  [
    "a record-reuse serving call",
    planted(`    serveForLiveRecord(globalObject, *read, path, referrer, true);`),
    ["serveForLiveRecord("],
  ],
  ["a keyed transpile call", planted(`    keyedTranspile(globalObject, keyed, code, res);`), ["keyedTranspile("]],
  ["an owned fill call", planted(`    fillKeyedRecord(globalObject, key, target);`), ["fillKeyedRecord("]],
  ["a typed decision call", planted(`    serveTypedDecision<false>(globalObject, key, nullptr, referrer, tableId, answer, target, nullptr);`), ["serveTypedDecision<"]],
];

for (const [name, copy, rules] of plantedCases) {
  test(`the answer boundary lint finds a planted copy: ${name}`, () => {
    const files = boundarySources();
    files.set(plantedIn, files.get(plantedIn) + copy);
    expect(lintAnswerBoundary(files)).toEqual(
      rules.map(rule => `${rule} @ BunLoaderPlainLoad.cpp: plantedCopy`).toSorted(),
    );
  });
}

test("the answer boundary lint finds a planted copy: a second definition of serveAnswer", () => {
  const files = boundarySources();
  files.set(
    plantedIn,
    files.get(plantedIn) +
      "\nnamespace Bun {\ntemplate<bool allowPromise>\nJSValue serveAnswer(Zig::GlobalObject* globalObject, const CheckedAnswer& answer, const ServeRequest& request)\n{\n    return {};\n}\n}\n",
  );
  expect(lintAnswerBoundary(files)).toEqual([
    "definition ownership @ BunLoaderKeyedLoad.cpp, BunLoaderPlainLoad.cpp: serveAnswer",
  ]);
});

test("the answer boundary lint finds a planted copy: a second definition of deliverRequireDecision", () => {
  const files = boundarySources();
  files.set(plantedIn, files.get(plantedIn) + "\nJSValue deliverRequireDecision() { return {}; }\n");
  expect(lintAnswerBoundary(files)).toEqual([
    "definition ownership @ BunLoaderKeyedLoad.cpp, BunLoaderPlainLoad.cpp: deliverRequireDecision",
  ]);
});
