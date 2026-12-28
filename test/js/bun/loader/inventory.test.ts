// The BUN-CAP inventory: every case of the BUN-CAP table is a test of its capability's file, no test of
// those files or of the answer boundary's lint is skipped, and `bun:loader`'s `capabilities` names exactly
// the thirteen capabilities, each with its own file here.
//
// A case is held when one test's full name (its describe path, then its name) holds every term of the
// case. Names and terms are compared as words: lowercased, split at every character other than a
// letter, a digit or one of `# @ . $ _ ? -`, with trailing dots dropped; a term holds when its words
// appear in the name as a run. So `Module._extensions[".js"]` is the words `module._extensions .js`,
// `node:module` is `node module`, `import()` is `import` and `Bun's` is `bun s`.
import { expect, test } from "bun:test";
import { bunEnv, bunExe, tempDir } from "harness";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

type Case = readonly string[];

const loaders = ["js", "jsx", "ts", "tsx"];
const crossed = (left: string[], right: string[]): Case[] => left.flatMap(a => right.map(b => [a, b]));
const recordOrders: Case[] = [
  ["import(K) then import(P)"],
  ["K present", "import(P) then require(P)"],
  ["K present", "require(P) then import(P)"],
  ["K absent", "import(P) then require(P)"],
  ["K absent", "require(P) then import(P)"],
];
/** The answers of a user onLoad hook that Bun refuses, as the cases name them. */
const refusedAnswers = ["null", "undefined", "a pending null", "a pending undefined", "a pending rejection"];
/** The contents of a pending answer of a user onLoad hook that a require refuses, as the cases name them. */
const pendingContents = ["contents that do not parse", "contents that parse"];
/** The settled answers of a user onLoad hook that a require of a key with an ES record meets, as the cases name them. */
const settledAnswers = [
  "contents that do not parse",
  "contents that compile",
  "an object module with an __esModule default",
];

/** The cases of each row of the BUN-CAP table, by capability; each file is `<capability>.test.ts`. */
const rows: Record<string, readonly Case[]> = {
  "keyed-load": [
    ...["saved builtin", "_compile"].flatMap(handler =>
      ["custom", "default"].flatMap(wrapper =>
        ["typed", "untyped"].map(typed => [
          "require-route native handler delegation",
          `${handler}, ${wrapper} Module.wrapper, ${typed} require`,
        ]),
      ),
    ),
    ...["require", "import"].map(reach => ["require-route nonparsed file value", `null ${reach} of a CSS asset`]),
    ...["null", "table text"].flatMap(route =>
      ["require", "import"].flatMap(reach =>
        ["js", "jsx", "ts", "tsx", "unknown"].flatMap(suffix =>
          ["custom", "default"].flatMap(wrapper =>
            ["replaced", "native"].map(extension => [
              "require-route native continuation",
              `${route}, ${reach}, ${suffix}, ${wrapper} Module.wrapper, ${extension} Module._extensions`,
            ]),
          ),
        ),
      ),
    ),
    ...[
      ["json", "object"],
      ["json", "array"],
      ["json", "null"],
      ["json", "number"],
      ["json", "boolean"],
      ["json", "string"],
      ["jsonc", "object"],
      ["jsonc", "array"],
      ["json5", "object"],
      ["json5", "array"],
      ["toml", "object"],
      ["toml", "nested array"],
      ["yaml", "object"],
      ["yaml", "array"],
      ["yaml", "null"],
      ["xml", "object"],
    ].flatMap(([loader, shape]) =>
      ["require", "import"].flatMap(reach =>
        ["custom", "default"].flatMap(wrapper =>
          ["replaced", "native"].map(extension => [
            "require-route data values",
            `null ${reach}, ${loader} ${shape}, ${wrapper} Module.wrapper, ${extension} Module._extensions`,
          ]),
        ),
      ),
    ),
    ["two queries", "dropped in one call"],
    ["static import", "node:module"],
    ["direct eval"],
    ["new Function"],
    ["module._compile", "record that no load made", "plain path"],
    ["{ boundModule: true }", "catch-all"],
    ["--isolate", "two globals"],
    ["Bun.ModuleGraph"],
    ["Worker's realm"],
    ["--isolate global", "only there"],
    ["relative import"],
    ["bare import"],
    ["# import"],
    ["export … from"],
    ["type attribute"],
    ["computed specifier"],
    ...["one line", "two lines"].map(layout => ["import()", "literal", "computed", layout, "own site"]),
    ["static import", "null site"],
    ["dropped load numbered", "plain path", "second load is not asked"],
    ["import()", 'literal "fs"', 'computed to "node:fs"'],
    ["import()", 'literal "fs"', "line comment", "no-break space", "carriage return alone"],
    ["resolve returning null"],
    ...crossed(
      ["returning a path", "returning nothing", "returning another namespace"],
      ["before registerLoad", "after registerLoad"],
    ).map(terms => ["onResolve", ...terms]),
    ["onResolve", "absolute path of a build.module() module", "resolve is not asked"],
    ["onResolve", "build.module() module whose name ends in the load's query", "resolve is not asked"],
    ["load returning contents"],
    ["load returning null"],
    ["line holding a keyed import"],
    ["line holding none"],
    ["one-line file"],
    ["import.meta.url"],
    ["import.meta.resolve"],
    ["require.resolve", "under the key"],
    ["dropped by the function registerLoad returned"],
    ["registerLoad returned", "called again"],
    ["registerLoad with empty queries"],
    ["query a live table holds"],
    ["old setPlainTable drop function", "after a replacement"],
    ["unregistered query"],
    ["null load answer", "edited after the table's own read"],
    ["load callback", "compileCommonJS", "tsx"],
    ["compiled callback", "null-load", "compileCommonJS"],
    ["table.keyOf", "graph path's key"],
    ["table.keyOf", "outside the graph"],
    ["plugin namespace", "live table's query", "Bun's own record"],
    ["null load", "user Bun.plugin", "module type of Bun's own import"],
    ["null load", "nativeOnlyResolveHook", "module type of Bun's own import with no plugin"],
    ["null load", "Bun's own require", "module type of Bun's own require"],
    ["null load", "ES module that a require loads", "synchronous load"],
    ["null load", "reflect-metadata"],
    ["null load", "Node's compile cache enabled"],
    ["null load", "async transpiler turned off"],
    ...[
      ["a require", "Bun's synthetic CommonJS module"],
      ["an import", "ES module with no exports"],
    ].map(([order, kind]) => ["null load", "empty .cjs or .cts", `reached first by ${order}`, kind]),
    ...[
      ["a symlink in a type: commonjs package to m.js in a type: module package"],
      ["a symlink in a type: module package to m.js in a type: commonjs package"],
      ["a symlink m.js to m.cjs, both in type: module packages"],
      ["a symlink m.cjs to m.js, both in type: module packages"],
      ["a symlink j.js to j.cjs that holds JSX"],
      ["a symlink j.cjs to j.js that holds JSX"],
      ["a symlink in a package with no type to m.js in a type: module package"],
      ["a symlink in a type: module package to m.js in a package with no type"],
      ["a symlinked directory in a type: commonjs package to m.js in a type: module package"],
      [
        "a symlinked directory in a type: commonjs package to m.js in a type: module package",
        "under --preserve-symlinks",
      ],
      ["a path whose directory q?x holds ?", "with no link"],
    ].flatMap(link =>
      [
        "an import of an ES module that imports it",
        "a require of an ES module that imports it",
        "requireUnderKey with requireStep's step",
      ].map(route => ["made key whose plain path is a symlink", ...link, route, "loader and module type"]),
    ),
    ...crossed(
      [
        ...["m.js-to-d.json", "d.json-to-m.js", "d.json-to-c.toml"].flatMap(link => [
          `link-loader/${link}`,
          `link-loader/${link}/preserve-symlinks`,
        ]),
        "question-directory/link-to-target-under-q?x",
        "question-directory/link-under-q?y-to-target-under-q?x",
      ],
      ["import", "esm-require", "require-step"],
    ).map(([cell, route]) => ["rf matrix", `${cell}/${route}`]),
    ...crossed(
      [
        "a symlink in a type: commonjs package to m.js in a type: module package",
        "a symlink in a type: module package to m.js in a type: commonjs package",
      ],
      ["a static import of the key itself", "a require of the key"],
    ).map(([link, route]) => ["made key whose plain path is a symlink", link, route, "target's key"]),
    ...crossed(
      [
        "a symlink m.js whose target is missing",
        "a symlink d.json whose target is missing",
        "a path m.js with no file, with no link",
        "a path d.json with no file, with no link",
      ],
      [
        "an import of an ES module that imports it",
        "a require of an ES module that imports it",
        "requireWithOwner, whose loadKey runs requireUnderKey with requireStep's step",
        "requireUnderKey with requireStep's step, whose key no resolve answered",
      ],
    ).map(([layout, route]) => [
      "made key whose plain path is a symlink",
      layout,
      route,
      route.endsWith("no resolve answered")
        ? "BuildMessage of the read of the key's path"
        : "whose key the table's resolve answered: the request fails as Bun's own",
    ]),
    ...[
      "loadKey throws its own error",
      "loadKey throws Bun's own resolution failure of the key's plain path",
      "loadKey makes the target once Bun's own resolution of the key failed",
    ].map(control => [
      "made key whose plain path is a symlink",
      "a symlink m.js whose target is missing",
      `requireWithOwner, whose ${control}`,
      "the request fails as Bun's own require of ./link/m.js from o.cjs fails, and loadKey is not called",
    ]),
    [
      "made key whose plain path is a symlink",
      "control: an expected import failure whose code is MODULE_NOT_FOUND",
      "differs from Bun's own in the code field alone",
    ],
    ...crossed(
      ["a path d.json with no file, with no link", "a symlink d.json whose target is missing"],
      [
        "a static import with type json",
        "an import() with type json",
        "a static import with type js",
        "a static untyped import and a static import with type json of the path",
        "an untyped import() and an import() with type json of the path",
      ],
    ).map(([layout, request]) => ["made key whose plain path is a symlink", layout, request, "fails as Bun's own"]),
    ["pre-registered build.module() provider", "resolve answer", "direct key", "without a keyOf claim"],
    ["host's import and require", "build.module() name that ends in the load's query", "load is not asked"],
    [
      "build.module() module with JavaScript source",
      "own import, import() and import.meta.require",
      "neither resolve nor require of the table is asked",
    ],
    ...["keyOf would claim the file", "keyOf would return null"].flatMap(claim =>
      ["the load reaches it first", "a user hook answers it first"].map(when => [
        "pre-registered build.module() provider",
        claim,
        when,
        "provider without a table claim",
      ]),
    ),
    ...[
      "a new table under the same query whose keyOf gives null",
      "a new table under the same query whose load answers an object module",
      "no table",
      "no table and a user onLoad hook of its file that answers an object module",
    ].map(after => [
      "key made by runText before its first fetch",
      "require of its CommonJS file",
      "table is dropped",
      after,
      "import of the key gets the require's one record",
    ]),
    ...[
      "a new table under the same query whose load answers an object module",
      "no table and a user onLoad hook of its file that answers an object module",
    ].map(after => [
      "key that the load's resolve answers",
      "owned require of its CommonJS file",
      "table is dropped",
      after,
      "import of the key gets the require's one record",
    ]),
    ...crossed(
      ["key made by runText before its first fetch", "key that the load's resolve answers"],
      [
        "a new table under the same query whose load answers an object module, and a user onLoad hook of its file that answers one",
        "no table and a user onLoad hook of its file that answers an object module",
      ],
    ).map(([key, after]) => [
      key,
      "import of its ES file",
      "table is dropped",
      after,
      "require of the key gets the import's one record",
    ]),
    ["key made by runText", "require", "table is dropped", "typed import", "without asking the replacement table"],
    ...crossed(
      ["key made by runText before its first fetch", "key that the load's resolve answers"],
      [
        "CommonJS file's body throws, reached first by a require: once the table is dropped, a require of the key runs the body again and throws a new error",
        "CommonJS file's body throws, reached first by an import: once the table is dropped, a require of the key throws the first error again",
        "CommonJS file's body throws, reached first by a require: once the table is dropped, an import of the key runs the body again and throws a new error",
        "ES file's body throws, reached first by an import: once the table is dropped, a require of the key throws the first error again",
      ],
    ).map(([key, sequence]) => [key, sequence, "as Bun's own requests of the file do"]),
    ...crossed(
      ["key made by runText before its first fetch", "key that the load's resolve answers"],
      refusedAnswers.map(answer => `no table and a user onLoad hook of its file that answers ${answer}`),
    ).flatMap(([key, after]) => [
      [
        key,
        "require of its CommonJS file",
        "table is dropped",
        after,
        "import of the key fails as Bun's own import of the file fails",
      ],
      [
        key,
        "import of its ES file",
        "table is dropped",
        after,
        "require of the key fails as Bun's own require of the file fails",
      ],
    ]),
    [
      "key that the load's resolve answers",
      "owned require of its CommonJS file",
      "table is dropped",
      "user onLoad hook of its file whose contents do not parse",
      "Bun's own import of the file fails to parse them",
    ],
    ...refusedAnswers.flatMap(answer => [
      [
        "key that no load made",
        "live load whose table answers nothing",
        `user onLoad hook of its file that answers ${answer}`,
        "an import of the key fails as Bun's own import of the file fails",
      ],
      [
        "key that no load made",
        "live load whose table answers nothing",
        "imported first",
        `user onLoad hook of its file that answers ${answer}`,
        "a require of the key fails as Bun's own require of the file fails",
      ],
      [
        "key that no load made",
        "live load whose table answers nothing",
        "with no record",
        `user onLoad hook of its file that answers ${answer}`,
        "a require of the key fails as Bun's own require of the file fails",
      ],
    ]),
    ...pendingContents.flatMap(contents => [
      [
        "key that no load made",
        "live load whose table answers nothing",
        "imported first",
        `user onLoad hook of its file whose pending answer has ${contents}`,
        "a require of the key fails as Bun's own require of the file fails",
        "the process reports what Bun's own require leaves",
      ],
      [
        "key that no load made",
        "live load whose table answers nothing",
        "with no record",
        `user onLoad hook of its file whose pending answer has ${contents}`,
        "a require of the key fails as Bun's own require of the file fails",
        "the process reports what Bun's own require leaves",
      ],
    ]),
    ...settledAnswers.map(answer => [
      "key that no load made",
      "live load whose table answers nothing",
      "imported first",
      `user onLoad hook of its file that answers ${answer}`,
      "a require of the key gets what Bun's own require of the file gets",
    ]),
    ...[
      "a JSON object file",
      "a JSON number file",
      "a TOML file",
      "a JSONC file",
      "a YAML file",
      "a text file",
      "a CSS file",
      "a CommonJS file",
    ].map(name => ["require then import of a made key whose load answers null", name]),
    ...["a JSON file", "a CommonJS file"].map(name => [
      "require then import of a made key through a replaced Module._extensions handler that does not delegate",
      name,
    ]),
    ...[
      "a JSON object file, whose bytes change",
      "a JSON object file, rewritten as invalid JSON",
      "a JSON file through a replaced Module._extensions handler that does not delegate",
      "a JavaScript file through a replaced Module._extensions handler that does not delegate",
    ].map(name => ["require then import of a made key that PlainTable.record names for the required plain path", name]),
    ...["a JSON object file", "a TOML file"].map(name => [
      "require then import of a made key after its load is dropped",
      name,
    ]),
    ...["subject.cjs", "subject.js"].flatMap(file =>
      ["a key that runText made", "a key that no load made"].map(made => [
        "require cycle of a key whose load answers null",
        `${file}, ${made}`,
      ]),
    ),
    ...["subject.cjs", "subject.js"].map(file => [
      "require then import of a key that no load made through a replaced Module._extensions handler that does not delegate",
      file,
    ]),
    ...["a key that runText made", "a key that no load made"].flatMap(made =>
      ["delegates to the saved builtin after the import", "does not delegate"].map(handler => [
        "import of a key while its require runs a replaced Module._extensions handler",
        `${made}, a handler that ${handler}`,
      ]),
    ),
    ...["waiting", "finished"].flatMap(state => [
      ...[
        "a throw",
        "an answer Bun refuses",
        "code that does not compile",
        "code that compiles",
        "an object module",
      ].map(answer => [
        "import of a made key whose record has no body, decided by a user hook",
        `${state}, a settled answer: ${answer}`,
      ]),
      ...["the record first", "the import first"].flatMap(order =>
        ["a rejection", "code that does not compile", "code that compiles"].map(answer => [
          "import of a made key whose record has no body, decided by a user hook",
          `${state}, a pending answer, ${order}: ${answer}`,
        ]),
      ),
    ]),
    ...["a CommonJS file", "an ES file that imports another key"].map(name => [
      "require of a made key while an import of it is fetching",
      name,
    ]),
    [
      "require of a made key while an import of it is fetching",
      "a CommonJS file whose load is dropped before the require",
      "the requiring module's children",
    ],
    [
      "require of a made key while an import of it is fetching",
      "an ES file whose hook answers the require's own fetch with a promise",
      "the require fails with Bun's error",
    ],
    ...[
      "requireUnderKey of an ES file: the body runs once",
      "requireUnderKey of an ES file whose load answers a CommonJS text",
    ].map(name => ["require of a made key while an import of it is fetching", name]),
    [
      "a compiled callback that throws for an import's CommonJS text",
      "an import of a key with no record: the import fails with the callback's error",
    ],
    [
      "a compiled callback that throws for an import's CommonJS text",
      "whose require cache entry the callback replaces",
      "the value that the callback put there stays",
    ],
    [
      "a compiled callback that throws for an import's CommonJS text",
      "a saved builtin handler's require of the key while an import of it is fetching",
      "a later require does not run the text",
    ],
    ...[
      "a handler that calls the saved builtin twice",
      "a text that does not compile",
      "an ES text whose key's entry already holds a record",
    ].map(name => ["require-route saved builtin texts that no entry takes", name]),
    ...["a text that does not compile", "a CommonJS body"].map(name => [
      "requireUnderKey texts that no entry takes",
      name,
    ]),
    ["a compiled callback that requires the key of an import's CommonJS text gets the record that the text made"],
    ["the stack comparison leaves out only the harness's frames", "a caller frame that differs still differs"],
    ...[
      ["a user's module.filename assignment wins", "through a table answer on the module that Bun passes"],
      ["an owned require on the module that Bun passes gets the load's record", "whose body runs once"],
      ["after its load is dropped", "a plain table for the key's path is not asked"],
      ["an owned require on the module that Bun passes, with no assignment", "names the key"],
      ["an import of a CommonJS body", "through a table answer on the module that Bun passes"],
    ].map(terms => ["a served CommonJS module's names", ...terms]),
    ...["relative", "bare", "ownNumber", "ownUndefined", "fileUrl"].map(name => [
      "an owned require after module.filename = x",
      name,
      "the owner's table is asked with that string",
    ]),
    [
      "an owned require after module.filename = x",
      "an own module.filename object whose toString drops the load",
      "the require's result, stderr and exit code are the twin's",
    ],
    [
      "nativeRequireOf",
      "resolves as the module's own require",
      "throws a TypeError for a value that is not a CommonJS module",
    ],
    [
      "makeModuleOfKey",
      "a given parent is kept",
      "a key that no live load holds throws a TypeError",
      "a key that is not a string throws a TypeError without being converted",
    ],
    ["makeModuleOfKey", "Bun.ModuleGraph", "none with no module parent, also made in graph.run"],
  ],
  "load-require": [
    ["free require"],
    ["typeof require"],
    ["import.meta.require"],
    ["require.resolve"],
    ["require.cache"],
    ["one module record reached twice"],
    ["no registered key"],
  ],
  "user-load-hooks": [
    ...["ES file", "CommonJS decision"].flatMap(kind =>
      loaders.flatMap(loader =>
        ["custom", "default"].flatMap(wrapper =>
          ["replaced", "native"].map(extension => [
            "require-route requireUnderKey controls",
            `${kind}, ${loader}, ${wrapper} Module.wrapper, ${extension} Module._extensions`,
          ]),
        ),
      ),
    ),
    ...loaders.map(loader => ["contents", loader]),
    ["object", "exports"],
    ...["json", "toml", "yaml", "md", "xml"].map(format => [`${format} answers`]),
    ["pending", "by import"],
    ["pending", "by require"],
    ...refusedAnswers.map(answer => [
      "requireStep",
      `whose user file hook answers ${answer}`,
      "throws what Bun's own require of the file throws",
    ]),
    ...pendingContents.map(contents => [
      "requireStep",
      `whose user file hook gives a pending answer with ${contents}`,
      "throws what Bun's own require of the file throws",
      "the process reports what Bun's own require leaves",
    ]),
    ...settledAnswers.map(answer => [
      "requireUnderKey for a key that no load made, imported first",
      `whose user file hook then answers ${answer}`,
      "it gives what Bun's own require of the file gives",
    ]),
    [
      "requireUnderKey for a key that a first requireUnderKey made",
      "contents that do not parse",
      "the existing record serves it, and the contents are not compiled",
    ],
    ["CommonJS file reached by import", "counted"],
    ["two matching hooks"],
    ["hook that throws"],
    ["what Bun refuses"],
    ["blob", "catch-all"],
    ["data", "catch-all"],
    ...[
      ["matching hook"],
      ["handler user code assigned"],
      ["written back after a wrap"],
      ["assigned to .jsx"],
      ["bunfig", "[loader]"],
      ["none"],
    ].map(terms => ["requireStep", ...terms]),
    ...[
      ["toml decision"],
      ["yaml decision"],
      ["exports decision"],
      ["json file with no decision"],
      ["ES", ".js"],
      ["ES", ".ts"],
      ["ES decision"],
      ["imported and then required", "counted"],
      ["ES hook decision", "owned call"],
      ["JS-family", "compiled"],
      ["tsx hook decision", "compileCommonJS"],
      ["file's own CommonJS body", "decision's CommonJS text"],
      ["written back", "no loader"],
      ["both decision and loader", "neither"],
    ].map(terms => ["requireUnderKey", ...terms]),
    ...crossed(["returns unchanged", "answers null after"], ["import", "require"]).map(([route, reach]) => [
      "user hook's decision with counting accessors",
      route,
      `reached by ${reach}`,
      `with by ${reach}`,
      "nothing reads the answer beyond Bun's one parse",
    ]),
    ...crossed(
      [
        "load returns the hook's answer unchanged",
        "load answers null after the hook decided",
        "no table holding the key",
      ],
      ["import", "require"],
    ).map(([route, reach]) => [
      "user hook that answers a commonjs answer",
      route,
      `reached by ${reach}`,
      `refused as Bun's own ${reach} of the file refuses it`,
      "table.load is not called",
    ]),
    ...[
      ...crossed(
        [
          "load returns the hook's answer unchanged",
          "load answers null after the hook decided",
          "no table holding the key",
        ],
        ["settled", "reached by import"],
      ),
      ...crossed(
        [
          "load returns the hook's answer unchanged",
          "load answers null after the hook decided",
          "no table holding the key",
        ],
        ["pending", "reached by import"],
      ),
      ...crossed(
        [
          "load returns the hook's answer unchanged",
          "load answers null after the hook decided",
          "no table holding the key",
          "requireStep and requireUnderKey",
          "record reuse",
        ],
        ["settled", "reached by require"],
      ),
    ].map(terms => [`loader reads "js" first and "commonjs" after`, ...terms, "Bun reads the answer once"]),
    ["requireUnderKey", "hand-built decision step", "commonjs answer", "refused as Bun's own require"],
  ],
  "compile-commonjs": [
    ...["custom", "default"].flatMap(wrapper =>
      ["replaced", "native"].map(extension => [
        "require-route saved builtin controls",
        `${wrapper} Module.wrapper, ${extension} Module._extensions`,
      ]),
    ),
    ...loaders.map(loader => ["each loader", loader]),
    ["bunfig", "factory"],
    ["bunfig", "fragment"],
    ["tsconfig", "decorators"],
    ["tsconfig", "class fields"],
    ["--jsx-side-effects"],
    ["per-file pragmas"],
    ["parse error"],
    ["automatic-JSX error"],
    ["onLoad", "file"],
    ["onLoad", "blob"],
    ["onLoad", "data"],
    ["replaced Module._extensions handlers"],
    ["replaced Module.prototype._compile"],
    ...crossed(["user Module.wrapper", "Bun's own pair"], ["require", "import"]).map(([pair, reach]) => [
      pair,
      "reach",
      reach,
    ]),
    ["body using import.meta"],
    ...crossed(
      ["import()", "process.getBuiltinModule"],
      ["compiled under a registered key", "content a user handler passes"],
    ),
    ["Module.prototype._compile", "makeModuleRecord"],
    ["record whose table was dropped"],
    ["saved original on a keyed record"],
    ["saved .ts handler"],
    ["ES file on a keyed record"],
    ["another graph file's name"],
    ["outside the load's graph"],
    ["record as this"],
    ["erased type"],
    ["printer reflows"],
    ["owned", "ES file"],
    ["written back", "requireStep's loader"],
    ...[
      [".js", "without JSX"],
      [".js", "with JSX"],
      [".jsx"],
      [".cjs"],
      [".ts"],
      [".cts"],
      [".tsx"],
      [".mjs"],
      [".mts"],
      ["hook contents"],
    ].map(terms => ["loader: null", ...terms]),
    ["compileCommonJS", "text: null"],
    ["replaced _compile"],
    ["line 1"],
    ["makeModuleRecord", "no live table", "throws"],
    ["makeModuleRecord", "parent"],
    ["delete require.cache"],
    ["onResolve", "namespace bun"],
    ["a handler that sets module.filename before it calls the saved original", "the record that Bun passes"],
    ["a graph file in another directory", "the record's own filename", "the record that Bun passes"],
    ["a handler that sets module.filename and then calls module._compile", "the record that Bun passes"],
  ],
  "module-wrapper": crossed(
    ["no assignment", "a user pair", "own pair written back", "second user pair"],
    ["by require", "by import"],
  ),
  "plain-load": [
    ...["null", "CommonJS text"].flatMap(answer =>
      ["require", "import"].flatMap(reach =>
        ["custom", "default"].flatMap(wrapper =>
          ["replaced", "native"].map(extension => [
            "require-route plain controls",
            `${answer}, ${reach}, ${wrapper} Module.wrapper, ${extension} Module._extensions`,
          ]),
        ),
      ),
    ),
    ...crossed(
      ["by import", "by require"],
      [
        "no user hook",
        "installed before setPlainTable",
        "installed after setPlainTable",
        "two matching hooks",
        "answering contents",
        "answering exports",
        "answering null",
      ],
    ),
    ["path outside the set"],
    ["type attribute"],
    ["table replaced"],
    ["dropped by its returned function"],
    ["plain record", "own mode"],
    ["plain record", "build.module() module", "resolve is not asked"],
    ["plain record", "build.module() module whose name ends in a live load's query", "resolve is not asked"],
    ...refusedAnswers.map(answer => [
      `whose user file hook answers ${answer}`,
      "its import fails as Bun's own import of the file fails",
      "table is not asked",
    ]),
  ],
  "plain-record": [
    ...["record naming K", "table with no record"].flatMap(table =>
      ["with a matching user file hook", "with no user hook"].flatMap(hooks =>
        recordOrders.map(order => [table, ...order, hooks]),
      ),
    ),
    ["record naming K", "during K's load"],
    ["record answering null", "import(P) then require(P)"],
    ["record answering null", "require(P) then import(P)"],
    ["record", "type attribute"],
    ["typed import of a path that the plain table holds", "no user hook", "file's own asset"],
    ["record", "two type attributes"],
    ["record answering null", "two type attributes", "no load is asked"],
    ["record", "no registered load"],
    ["record", "other than { key: string } or null"],
    ["owned require", "own record", "not asked"],
    ["owned computed import()", "own record", "not asked"],
    ...["by K", "by record naming K"].flatMap(route => [
      ["CommonJS file", "require first", route, "one evaluation"],
      ["CommonJS file", "require first", route, "matching user file hook", "native twin's hook calls"],
      ["CommonJS file", "require first", route, "throws once"],
    ]),
    ...crossed(["record naming K", "record answering null"], ["unowned import", "unowned require"]).map(
      ([record, reach]) => [
        record,
        "path that is also a build.module() name",
        reach,
        "by that name, by a relative specifier, from a plain record",
        "through a user hook's answer",
        record === "record naming K" ? "K's one record" : "the module, as Bun's own resolution gives it",
        "record is asked for each",
      ],
    ),
    ...crossed(
      ["require first", "import first"],
      [
        "by K",
        "by record naming K",
        "require by record naming K, import by K",
        "require by K, import by record naming K",
      ],
    ).flatMap(([first, route]) =>
      crossed(
        ["an empty .cjs file", "a statement-only .cjs file"],
        ['package of type "module"', "package with no type"],
      ).map(([file, pkg]) => [file, pkg, `${first} ${route}`, "whose load answers null", "as natively"]),
    ),
    ...[
      ["by K", "the answer's own ES module, as natively"],
      ["by record naming K", "the require's one record, the answer set aside"],
      ["require by record naming K, import by K", "the require's one record, the answer set aside"],
    ].flatMap(([route, outcome]) =>
      crossed(
        ["an empty .cjs file", "a statement-only .cjs file"],
        ['package of type "module"', "package with no type"],
      ).map(([file, pkg]) => [file, pkg, `require first ${route}`, "pending at the import", outcome]),
    ),
    ...(
      [
        [
          "the table dropped and the record deleted, then a require of the key that nothing answers",
          ["an empty", "a statement-only", "a CommonJS exports"],
          "reads the file for itself, as natively",
        ],
        [
          "the table dropped and the record deleted, then a require of the key that a user onLoad hook answers",
          ["an empty", "a statement-only", "a CommonJS exports"],
          "gets the require's one record",
        ],
        ["mock.module() of the key", ["a statement-only"], "gets the mock's own namespace, as natively"],
        ["a load's commonjs answer to the require", ["a statement-only"], "gets the require's one record"],
        ["a load's CommonJS text answer to the require", ["a statement-only"], "gets the require's one record"],
        ["module._compile() of the record by user code", ["a statement-only"], "gets the require's one record"],
      ] as const
    ).flatMap(([writer, files, outcome]) =>
      crossed(
        files.map(file => `${file} .cjs file`),
        ['package of type "module"', "package with no type"],
      ).map(([file, pkg]) => [file, pkg, `record naming K, ${writer}`, outcome]),
    ),
    ...crossed(["fresh", "imported", "typed-imported"], ["plain", "key"]).map(([state, operand]) => [
      "pending require diagnostics retain the written", operand, "operand with a", state, "entry",
    ]),
    ...crossed(["relative", "file-url"], ["with a query", "without a query"]).map(([form, query]) => [
      "pending require diagnostics preserve a", form, "operand", query,
      form === "relative" && query === "with a query" ? "its written query" : "the native plain path",
    ]),
    ["plain table's own code answer", "ES module the loader already fetched", "answer is not compiled"],
  ],
  "call-site": [
    ...crossed(
      [
        "dot",
        "computed member",
        "destructured",
        "once-assigned binding",
        ".call",
        ".apply",
        "globalThis.process",
        "default export of node:process",
        "process?.getBuiltinModule",
        "process.getBuiltinModule?.",
      ],
      [".mjs", ".js", ".ts", ".tsx"],
    ),
    ["on one line"],
    ["across lines"],
    ["two calls on one line"],
    ["inside another's argument"],
    ["erased TypeScript wrapper"],
    ["non-ASCII"],
    ["multi-line wrapper start"],
    ...crossed(
      [
        "concise arrow body",
        "return in a strict function",
        "return g.call",
        "return g.apply",
        "conditional tail",
        "logical tail",
      ],
      [".mjs", ".ts", "use strict"],
    ),
    ["table.builtin", "true"],
    ["table.builtin", "false"],
    ["module under no key"],
    ["Reflect.apply"],
    ["direct eval"],
    ["new Function"],
    ["called from another keyed module"],
    ["inlined", "keyed text B"],
    ["inlined", "host code"],
    ...crossed(["tail-calls it", "does not"], ["host code", "another load"]).map(terms => ["replacement", ...terms]),
    ["value that is not a function", "binding that holds Bun's function"],
    ["bound copy of Bun's function", "listed call"],
    ["bound replacement", "P's own call"],
    ["Proxy installed over P", "saved-binding limit"],
    ["accessor installed", "getter returns"],
    ["saved-binding limit", "original put back", "property deleted"],
    ["_extensions handler", "transformed content"],
    ["runText", "ES text (.mjs)"],
    ["runText", "TypeScript text (.ts)"],
    ["runText", "JSX text (.tsx)", "bunfig define", "tsconfig JSX factories"],
    ["runText", "_compile content under Bun's own wrapper"],
    ["runText", "_compile content under a user Module.wrapper start that holds a line break"],
    ["runText", "// @bun text"],
    ["runText", "text no load numbered gives null"],
    ["runText", "bun test --isolate realm"],
  ],
  "owned-load": [
    ...crossed(
      ["host source", "member source"],
      ["static import", "re-export", "own-source import()", "injected JSX runtime"],
    ),
    ...["null", "file", "namespace"].map(answer => ["user answer", answer]),
    ...["host-first", "keyed-first"].map(order => ["same physical host file", order]),
    ...["static import", "import()", "require", "createRequire"].map(reach => [
      "designated non-host plain routing",
      reach,
    ]),
    ["source serving", "unlisted host", "keyed record"],
    ...["normal", "borrowed", "foreign base"].flatMap(reach => [
      ["effective base separate", reach],
      ["bound createRequire", reach],
    ]),
    ["arbitrary exact table.require function", "ordinary native require"],
    ["missing-file errors", "native effective base"],
    ...[
      "a file that is missing, whose loadKey runs requireUnderKey",
      "a CommonJS body that throws",
      "an ES body that throws",
    ].map(name => ["an owned require that fails", name, "the requiring module gets no child edge"]),
    [
      "an owned require that fails",
      "a file that is missing, with paths that hold no file of the specifier",
      "Bun's own require's with those paths",
    ],
    [
      "an owned require that fails",
      "whose loadKey answers the key for another request",
      "requireUnderKey with the step that requireStep gave before it",
      "Bun's own require's of the first request",
    ],
    [
      "an owned require that fails",
      "whose key the table's load answers for another request",
      "Bun's own import's of the first request",
    ],
    ["an owned require that fails", "a file that is missing", "after it dropped its load", "Bun's own require's"],
    ["an owned require that fails", "control: a file that exists", "after it dropped its load", "loads as today"],
    [
      "an owned require that fails",
      "an import of a file that is missing",
      "after it dropped its load",
      "Bun's own import's",
    ],
    [
      "an owned require that fails",
      "control: an import of a missing file that a user onLoad hook serves",
      "loads as today",
    ],
    ...["Module.prototype.require replacement", "Module._resolveFilename replacement", "Module._load"].map(reach => [
      "never infer an owner",
      reach,
    ]),
    ...["require.resolve", "import.meta.resolve", "Bun.resolveSync"].map(api => ["resolve-only", api]),
    ...["eval", "new Function"].map(kind => ["generated import from", kind]),
    ["nested native require", "another owned request"],
    ["nested owned require", "keyed import", "own mode"],
    ["requireWithOwner", "mode require", "null site"],
    ["owner key", "build.module() module", "plain native require"],
    ["owned require", "build.module() module", "resolve is not asked"],
    ["owned require", "build.module() module whose name ends in its owner's query", "resolve is not asked"],
    ...["gives no file of its graph", "gives a file of its graph"].map(owned => [
      "owned require",
      "build.module() name first",
      owned,
      "then an import of that key",
      "the virtual module, one object, without asking keyOf",
    ]),
    ...["throw", "rejected promise", "pending promise"].map(kind => [kind, "leaves the next request native"]),
    ["direct calls preserve receiver", "return and thrown object"],
    ["one wrapper is reused", "clearAll", "without marking its original"],
    ...["require first", "import first"].map(order => ["bound-module synthetic record", order]),
    ["one resolution continues", "native file"],
    ["namespace query"],
    ["table namespace query"],
    ...["actual exports", "undefined exports"].map(kind => ["graph handoff", kind]),
    ["graph cycles", "consumer cache", "native placeholder"],
    ...["Require", "Esm"].map(mode => [
      `after-hook fallback preserves ${mode} conditions`,
      "changed-bare-name second offer",
    ]),
    ...[
      "cold",
      "cached",
      "invalid paths",
      "throwing type",
      "omitted",
      "builtin",
      "null",
      "boolean",
      "number",
      "string",
      "paths redirect",
    ].map(kind => ["native options cache and fetch ordering", kind]),
    ...["drop", "replace query"].map(change => ["in-flight request survives table", change]),
    ...crossed(
      ["keyed own-source import()", "owned require"],
      [
        "dot followed by a digit",
        "trailing dot",
        "directory-only dot",
        "colon arm",
        "absolute dotted path",
        "byte above 127",
      ],
    ),
    ["private visibility", "requireWithOwner", "requireUnderKey", "OwnedLoad"],
  ],
  "key-split": [
    ["?-free link", "one record, one evaluation"],
    ["import.meta.url", "%3F", "import.meta.dir", "fileURLToPath(import.meta.url)"],
    ["import.meta.resolve", "createRequire(import.meta.url)"],
    ["literal and with a computed specifier", "import() from eval"],
    ["bare import", "node_modules"],
    ["stack and message", "missing import"],
    ["CommonJS module", "require.cache key", "__filename", "__dirname"],
    ["keyed JSON file", "neutral .js"],
    ["graph files", "require.cache key", "first-? cut"],
    ["no load made that key", "as native"],
    ["no load query registered", "reads /abs/q"],
    ["only another load query registered"],
    ["final query no load registered", "/abs/q?x/a.ts?omp-probe=1"],
    ["Worker's realm"],
    ["after its load is dropped"],
    ["after its table is dropped", "graph file's import() and require()", "host code's require()", "another query"],
    ["registerLoad", "query that holds ?"],
    ["query of another form"],
    ["a specifier that a source writes", "before the load starts", "after its table is dropped"],
    ["graph CommonJS require", "./a.cjs?v=1?mtime=1"],
    ["makeModuleRecord", "__filename and __dirname"],
    ["compileCommonJS with a null loader"],
    ["requireStep of a plain path", "requireUnderKey"],
    ["requireStep with a path that holds ?", "own loader"],
    ["no load registered", "requireStep", "records nothing", "official Bun"],
    ["made", "requireStep as a path", "later import()", "load's one record"],
    ["requireWithOwner", "loadKey"],
    ["onLoad and onResolve hooks", "real path"],
    ["uncaught error", "source"],
  ],
  "mixed-form": [
    ...["no hook", "hook ES text", "hook CommonJS text"].flatMap(route =>
      ["require", "import"].flatMap(reach =>
        loaders.flatMap(loader =>
          ["custom", "default"].flatMap(wrapper =>
            ["replaced", "native"].map(extension => [
              "require-route typed native continuation",
              `${route}, ${reach}, type ${loader}, ${wrapper} Module.wrapper, ${extension} Module._extensions`,
            ]),
          ),
        ),
      ),
    ),
    ...[
      "typed import first",
      "untyped import first",
      "untyped export … from beside a typed import",
      "untyped export … from first, beside a typed import",
    ].map(form => ["with and without a type attribute", form, "load's record", "file's own text"]),
    ["with and without a type attribute", "same file reached through a symlink"],
    ...["host copy", "{ boundModule: true }"].map(answer => [
      "with and without a type attribute",
      answer,
      "Bun's own resolution",
    ]),
    ["with and without a type attribute", "TypeBox shim", "installed package", "Bun's own resolution"],
    [
      "with and without a type attribute",
      "plugin namespace's module",
      "no user hook answers first",
      "Bun's own resolution",
    ],
    ["with and without a type attribute", "only resolve answers"],
    ["with and without a type attribute", "only resolve answers", "{ boundModule: true }", "fails as before"],
    ["with and without a type attribute", "after the file changed"],
    ["with and without a type attribute", "three loads", "each get their own record"],
    ["with and without a type attribute", "changed bare name"],
    ["with and without a type attribute", "onResolve hook that throws"],
    ["with and without a type attribute", "resolve throwing"],
    ["with and without a type attribute", "single-type import whose resolve throws", "table's error", "no fallback"],
    ["with and without a type attribute", "changed bare name", "throws when it is offered that name"],
    ["with and without a type attribute", "changed bare name", "{ path: 1 }", "which Bun refuses"],
    ["with and without a type attribute", "answers another namespace", "resolve is not asked"],
    ...[
      "a build.module() name",
      "the absolute path of a build.module() module",
      "a build.module() module whose name ends in the load's query",
    ].map(answer => ["with and without a type attribute", answer, "resolve is not asked", "virtual module"]),
    ["with and without a type attribute", "{ key: 42 }", "which Bun refuses"],
    ["with and without a type attribute", "first-? cut names another file", "every request gets that other file"],
    ["with and without a type attribute", "package root whose main names another file", "main file"],
    ...["typed request first", "untyped request first"].map(order => [
      "with and without a type attribute",
      "resolution fails",
      order,
      "started together",
      "one hook call and one rejection",
    ]),
    ...["untyped import first", "typed import first"].map(order => [
      "with and without a type attribute",
      "resolution fails",
      "import() in two forms one after the other",
      order,
      "its own error",
    ]),
    ["source file", "imports as text and another as text and untyped", "one text module in the load"],
    ["JSON file's key for every type", "imports it as json", "imports it as text and json", "one object"],
    [
      "single typed import",
      "file under a load's key",
      "type text and with type json",
      "file's own asset",
      "asked once with that type",
    ],
    [
      "typed request",
      "user hook answers JavaScript code",
      "numbered text that table.compiled gets",
      "site of that number",
    ],
    [
      "typed request",
      "type js and no hook decision",
      "import.meta.url and a stack trace show the key",
      "site of that text's number",
    ],
    [
      "user onLoad hook",
      "content other than the file's bytes",
      "each keyed typed import",
      "native twin's value and hook calls",
      "table's load is not asked",
    ],
    ...crossed(
      [".js", ".cjs", ".ts", ".tsx", ".txt"].map(ext => `neutral ${ext}`),
      ["package with no type", "package of type module", "package of type commonjs"],
    ).map(([file, scope]) => ["typed import with type", file, scope, "module type of Bun's own import with that type"]),
  ],
  "commonjs-answer": [
    ...crossed(
      ["an object", "a function", "null", "undefined", "a primitive"].map(value => `module.exports ${value}`),
      ["require first", "import first"],
    ).map(([value, order]) => [
      "commonjs answer of table.load",
      "namespace of Bun's own import",
      value,
      order,
      "one record",
      "Bun evaluates nothing",
    ]),
    ...crossed(
      ["__esModule true", "a getter", "a non-enumerable property", "a property added later"],
      ["require first", "import first"],
    ).map(([shape, order]) => [
      "commonjs answer of table.load",
      `names object with ${shape}`,
      order,
      "names that Bun's object answer",
      "one record",
    ]),
    ["commonjs answer", "native derivation would drop a name", "keeps that name of the names object"],
    ["require map holds", "published under the key", "exports is the answered value", "key's one record"],
    ["require map holds", "placed module marked loaded", "matching user onLoad hook", "load is not asked"],
    ["require map holds", "placed module not marked loaded", "matching user onLoad hook", "load is not asked"],
    ["require map holds", "plain-object require.cache entry", "require returns its exports", "import ignores it"],
    ["rs matrix", "import/publish/before-load/namespace/loaded"],
    ["require map holds", "require in progress", "filled in place"],
    ["rs matrix", "import/publish/before-load/namespace/not-loaded"],
    ["names object only the record holds", "collection before the import", "gets those names"],
    ...["a commonjs answer", "a code answer"].map(answer => [
      answer,
      "mock.module() of the key",
      "the mock's own namespace",
    ]),
    [
      "module.loaded = false",
      "the import fails with Bun's error",
      "the body does not run again",
      "the record leaves the require cache",
    ],
    ...["import", "require"].map(reach => [
      "plain table's load",
      "commonjs answer",
      `Bun's own ${reach} of the file refuses`,
    ]),
    ...[
      ...crossed(
        ["an object", "a function", "null", "undefined", "a primitive"].map(value => `module.exports ${value}`),
        ["require first", "import first"],
      ).map(([value, order]) => ["namespace absent", value, order]),
      ...["require first", "import first"].map(order => ["namespace undefined", "module.exports an object", order]),
    ].map(terms => [
      "commonjs answer of table.load with no namespace",
      ...terms,
      "namespace Bun's own import of the file gives",
      "one record",
      "Bun evaluates nothing",
    ]),
    ...["a number", "null"].map(given => [
      "namespace is not an object",
      `namespace ${given}`,
      "throw a TypeError",
      "nothing is loaded",
    ]),
    ...["require first", "import first"].map(order => [
      "commonjs answer's namespace read",
      order,
      "when it makes the import's record",
      "not at the answer or at a require",
      "once",
    ]),
    [
      "carrier N2 table text and data during Fetching/Pending",
      "invalid JSON table-data",
      "the outer import stays pending until originalRelease and takes the hook's answer",
    ],
    ...["success", "delete-success"].map(mode => [
      "carrier N2 table text and data during Fetching/Pending",
      `lazy CommonJS-text ${mode}`,
      "appends the captured module to parent.children once",
      "does not resurrect a deleted cache entry",
      "leaves the outer import pending until originalRelease",
    ]),
    ...["throw", "delete-throw"].map(mode => [
      "carrier N2 table text and data during Fetching/Pending",
      `lazy CommonJS-text ${mode}`,
      "preserves partial exports on the loaded module",
      "leaves the outer import pending until originalRelease",
      "takes the hook's answer with no later error and no other evaluation",
    ]),
    ...["imported through a static importer", "imported directly"].map(route => [
      "carrier N2 table text and data during Fetching/Pending",
      `table ES text that fails to parse, ${route}`,
      "the require throws BuildMessage and makes no record",
      "the outer import stays pending until originalRelease and takes the hook's answer",
    ]),
    ...["invalid-json", "success", "delete-success", "throw", "delete-throw"].map(mode => [
      "carrier N2 table text and data during Fetching/Pending",
      `${mode} with a failing hook`,
      "the import stays pending and is rejected with the hook's error",
    ]),
    [
      "carrier ES text table answer with a failing hook",
      "the static importer's held import settles inside the require with the require's module",
    ],
    [
      "carrier N2 FileRead boundary",
      "table.load returns null",
      "leaves the outer import pending until originalRelease",
    ],
    [
      "compiled-builtin Condition 2",
      "plain-named embedded CommonJS import and require",
      "bypass a catch-all user onLoad hook",
      "live null-answering table",
      "embedded runner and a keyed module",
    ],
  ],
  "own-hooks": [
    ...[
      "ownHook onLoad registrations, in the file namespace and in another",
      "an ownHook onResolve registration in a namespace other than file",
      "an ownHook onResolve registration in the file namespace",
      "a nativeOnlyResolveHook onResolve registration",
    ].map(label => [
      "only a load's own registrations held",
      `with only ${label} held`,
      "module type of Bun's own import with no registration",
      ".cjs and .cts with no package type as ES modules",
    ]),
    [
      "only a load's own registrations held",
      "key whose load answers null",
      "only ownHook registrations held",
      "module type of Bun's own import with no registration",
    ],
    ...["a nativeOnlyResolveHook registration", "ownHook registrations"].map(label => [
      "user registration held besides a load's own",
      `with a user registration and ${label} held`,
      "module type of Bun's own import with the user registration",
      ".cjs and .cts as CommonJS",
    ]),
    [
      "ownHook",
      "marks runs as an unmarked one does for what its filter matches",
      "onLoad hook in the file namespace and in another",
      "onResolve hook in another",
    ],
    [
      "file-namespace onResolve hook that ownHook marks serves a request that a load routes",
      "an import in the text of a module under the load's key",
      "as an unmarked hook serves the twin's import",
      "module type of each neutral file as Bun's own import with no registration gives it",
    ],
    ["ownHook gives a distinct wrapper", "forwards its receiver and arguments", "callback's result or throw"],
    ["ownHook throws a TypeError for a value that is not a function"],
  ],
};

/**
 * The text's words joined by spaces, with a space at each end. No word holds a space, so a term's words appear in a
 * name as a run exactly when the name's run includes the term's. The suite also runs under a debug build's
 * JavaScriptCore, where a JavaScript loop over the words of every name and term outlasts the cell's timeout.
 */
function wordRun(text: string): string {
  const words = text
    .toLowerCase()
    .split(/[^a-z0-9#@.$_?-]+/)
    .map(word => word.replace(/\.+$/, ""))
    .filter(word => word.length > 0);
  return ` ${words.join(" ")} `;
}

const fileOf = (capability: string) => `${capability}.test.ts`;

function unescapeXml(text: string): string {
  return text.replace(/&(?:#(\d+)|(lt|gt|quot|apos|amp));/g, (_, code: string | undefined, name: string) =>
    code ? String.fromCharCode(Number(code)) : { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" }[name]!,
  );
}

let listing: Promise<Map<string, string[]>> | undefined;

/**
 * The full name of every test that each capability file here registers, as a word run, read from the JUnit
 * report of a child `bun test` whose name filter matches no test, so that no test body runs.
 */
function listTests(): Promise<Map<string, string[]>> {
  return (listing ??= (async () => {
    const names = new Map<string, string[]>();
    const files = Object.keys(rows)
      .map(fileOf)
      .filter(file => existsSync(join(import.meta.dir, file)));
    // With no file named, `bun test` would run every test under its working directory.
    if (files.length === 0) return names;
    using dir = tempDir("loader-inventory", {});
    const report = join(String(dir), "junit.xml");
    await using proc = Bun.spawn({
      cmd: [
        bunExe(),
        "test",
        "--reporter=junit",
        `--reporter-outfile=${report}`,
        "-t",
        "(?!)",
        ...files.map(file => `./${file}`),
      ],
      cwd: import.meta.dir,
      env: bunEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    if (!existsSync(report)) throw new Error(`bun test wrote no JUnit report (exit code ${exitCode}):\n${stderr}`);
    const xml = readFileSync(report, "utf8");
    for (const match of xml.matchAll(/<testcase name="([^"]*)" classname="([^"]*)"[^>]*? file="([^"]*)"/g)) {
      const [, name, classname, file] = match.map(unescapeXml);
      // JUnit's classname lists the describe blocks innermost first.
      const scopes = classname ? classname.split(" > ").toReversed() : [];
      const list = names.get(file) ?? [];
      list.push(wordRun([...scopes, name].join(" ")));
      names.set(file, list);
    }
    return names;
  })());
}

const conditional = /\b(?:test|it|describe)(?:\.\w+)*\.(?:skip|todo|only|if|skipIf|todoIf|failing)\b/g;

for (const [capability, cases] of Object.entries(rows)) {
  const file = fileOf(capability);
  test.concurrent(`${file} holds every case of its row of the BUN-CAP table`, async () => {
    expect(existsSync(join(import.meta.dir, file)), `${file} does not exist`).toBe(true);
    const names = (await listTests()).get(file) ?? [];
    const missing = cases
      .filter(terms => {
        const runs = terms.map(wordRun);
        return !names.some(name => runs.every(run => name.includes(run)));
      })
      .map(terms => terms.join(" + "));
    expect(missing).toEqual([]);
  });

  test.concurrent(`${file} skips no test`, () => {
    expect(existsSync(join(import.meta.dir, file)), `${file} does not exist`).toBe(true);
    expect(readFileSync(join(import.meta.dir, file), "utf8").match(conditional) ?? []).toEqual([]);
  });
}

test.concurrent("capabilities names exactly the thirteen capabilities, each with its own test file", async () => {
  await using proc = Bun.spawn({
    cmd: [bunExe(), "-e", `console.log(JSON.stringify(require("bun:loader").capabilities));`],
    env: bunEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  expect(stderr).toBe("");
  const capabilities: string[] = JSON.parse(stdout);
  expect(capabilities.toSorted()).toEqual(Object.keys(rows).toSorted());
  expect(capabilities.filter(capability => !existsSync(join(import.meta.dir, fileOf(capability))))).toEqual([]);
  expect(exitCode).toBe(0);
});

// The answer boundary's source lint (seam-design §8) belongs to no capability's row.
test.concurrent("answer-boundary.test.ts exists and skips no test", () => {
  const file = join(import.meta.dir, "answer-boundary.test.ts");
  expect(existsSync(file), "answer-boundary.test.ts does not exist").toBe(true);
  expect(readFileSync(file, "utf8").match(conditional) ?? []).toEqual([]);
});
