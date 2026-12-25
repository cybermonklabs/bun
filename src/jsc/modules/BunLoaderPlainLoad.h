#pragma once

#include "root.h"
#include "headers-handwritten.h"
#include <JavaScriptCore/WriteBarrier.h>
#include <wtf/HashSet.h>
#include <wtf/text/WTFString.h>

namespace JSC {
class JSModuleLoader;
class ScriptFetchParameters;
}

namespace Zig {
class GlobalObject;
}

namespace Bun {

class JSCommonJSModule;

// The plain table that `setPlainTable` of `bun:loader` installed in one realm. Bun asks it about each of its `paths`
// that Bun's own load reaches, by `import` or `require`, and about each import whose effective referrer is such a
// path, after the user's `file` hooks. A table that defines `record` is asked, before any user `onLoad` hook, which
// record an unowned request of one of its `paths` binds, and never `load`; it is asked also about a path that is the
// name of a build.module() or mock.module() module, whose module serves the request only where `record` answers null.
class PlainTable {
    WTF_MAKE_NONCOPYABLE(PlainTable);

public:
    struct PendingImport {
        WTF::String referrer;
        WTF::String type;
        // The import() runs in the own source of the referrer's record, not in code that eval or new Function made.
        bool ownSource;
    };

    PlainTable() = default;

    bool isInstalled() const { return !!m_object.get(); }
    // The installed table when its `paths` hold `path`, else null.
    JSC::JSObject* objectHolding(const WTF::String& path) const;

    uint64_t install(JSC::VM&, JSC::JSCell* owner, JSC::JSObject*, WTF::HashSet<WTF::String>&& paths, bool definesRecord);
    // Drops the table installed as `id`; nothing once another table replaced it.
    void drop(uint64_t id);
    // The installed table defined `record` when it was installed.
    bool definesRecord() const { return m_definesRecord; }

    // The import() that is resolving: its referrer, type attribute and source, for resolvePlainImport and
    // bindPlainImport.
    void setPendingImport(PendingImport&& pending) { m_pendingImport = WTF::move(pending); }
    std::optional<PendingImport> takePendingImport(const WTF::String& referrer);
    void clearPendingImport() { m_pendingImport = std::nullopt; }

    template<typename Visitor> void visit(Visitor& visitor) { visitor.append(m_object); }

private:
    uint64_t m_id { 0 };
    uint64_t m_lastId { 0 };
    JSC::WriteBarrier<JSC::JSObject> m_object;
    WTF::HashSet<WTF::String> m_paths;
    std::optional<PendingImport> m_pendingImport;
    bool m_definesRecord { false };
};

// fetchESMSourceCode: an `import` of a path the plain table holds runs the user's `file` `onLoad` hooks here
// (askUserHooks) and asks `table.load` with their decision, also once a pending answer settles. Gives what Bun's own
// import makes of the answer to serve, the table's or for a null answer the decision, in the fetch's mode
// (`allowPromise`), or a promise of it while a hook's answer is pending; with neither, the empty value with `loadFile`
// set, and Bun's own load then serves the file without running the hooks again. The empty value with `loadFile` unset:
// the table does not hold the path, or defines `record`, so Bun's own load serves it with its hooks.
template<bool allowPromise>
JSC::JSValue fetchPlainSource(Zig::GlobalObject*, BunString* specifier, BunString* referrer, BunString* typeAttribute, bool& loadFile);

struct PlainRequireAnswer;

// fetchCommonJSModule: whether the plain table takes part in a `require` of `path` with the user's `file` `onLoad`
// hooks' answer `decision` (empty: none matched): it holds the path and defines no `record`, and the answer is not
// pending, which Bun's own `require` refuses. Then `answer` holds the reads, the decision's (checkUserAnswer) and the
// answer of `table.load`, and the one that Bun serves as it serves a hook's answer: the table's, or for a null answer
// the decision; none loads the file. A table's own data answer is served as a file holding its text, which gives way to
// an ES module of the path that the module loader already fetched before the answer is parsed: none is served, and Bun's
// own `require` binds that module at its registry check.
bool plainRequireDecision(Zig::GlobalObject*, JSCommonJSModule* target, const WTF::String& path, JSC::JSValue decision, bool wasModuleMock, PlainRequireAnswer& answer);

// fetchCommonJSModule, before any user `onLoad` hook, for a `require` of `key` (one that `table.record` sent there, or
// of the key itself) into `target`, the record that Bun's `require` placed for it (CommonJS.ts requireResolved): the
// empty value when `key` is no key of a registered load, or is a key that Bun's own virtual-module path serves
// (servesVirtualModule), which Bun's own `require` serves too. When the module loader holds nothing for the key, the
// key's load makes its module, with `referrer` as Bun's own `require` passes it: a CommonJS text is evaluated into
// `target`, which is returned, a table's commonjs answer fills `target`, which is returned, and any other module goes
// to the module loader and gives -1, which binds the `require` to that ES module (CommonJS.ts requireResolved). When
// the user's hooks decided, a CommonJS text goes to the module loader as well, as Bun's own `require` hands it a hook's
// text, and gives -1; a pending answer of theirs is refused (refusePendingRequire), and nothing is loaded. When the
// module loader holds the key, with its record, while an import fetches it, or as a typed asset of it that it fetched,
// the user's hooks run for the key's plain path once first, as Bun's own `require` runs them before its registry check:
// a pending answer of theirs is refused (refusePendingRequire), and a settled one is served for `target` (serveAnswer),
// so a refusal or a compile error is thrown and an object answer with an __esModule default gives `target` its exports
// and returns it; any other answer goes to the key's JavaScript entry, which takes it only while that entry is New:
// where the module loader held a typed asset alone, or where the JavaScript entry's first fetch, a static import's, is
// the one running now. Then -1 binds the `require` to that entry. With no answer of the hooks, a JavaScript entry still
// New is the module loader holding nothing, as above; any other entry binds the `require`, and `target` is marked as
// bound without the read of the file that Bun's own `require` makes (JSCommonJSModule::bindsUnread) and as needing no
// second ask of the hooks (JSCommonJSModule::hooksUnmatched). A typed `require` (`typeAttribute`) goes to the key's
// typed route whatever the module loader holds (fetchKeyedSource): the user's hooks run first, and with no decision a
// module the module loader fetched for the key gives -1, as Bun's own typed `require` of the plain path does.
JSC::JSValue requireLoadRecord(Zig::GlobalObject*, JSCommonJSModule* target, const WTF::String& key, BunString* referrer, BunString* typeAttribute);

// `$resolveSync` for an unowned `require` once Bun's own resolution gave `resolved`, a build.module() or mock.module()
// name among them: the key that `table.record` names when the plain table holds `resolved`, which the `require` loads
// in its place; the empty value for `resolved`.
JSC::JSValue requirePlainRecord(Zig::GlobalObject*, JSC::JSValue resolved, JSC::JSValue parentModule);

// GlobalObject::moduleLoaderResolve: the import() of `referrer` that is resolving, taken before any user hook runs.
std::optional<PlainTable::PendingImport> takePlainDynamicImport(Zig::GlobalObject*, JSC::JSValue referrer);

// GlobalObject::moduleLoaderResolve: the key that an import in the own text of a record whose path the plain table
// holds resolves to, after the user's `file` `onResolve` hooks and `table.resolve`, or after Bun's own resolution the
// key that `table.record` names for its target, also where that target is a build.module() or mock.module() name;
// nullopt for Bun's own resolution.
std::optional<JSC::Identifier> resolvePlainImport(Zig::GlobalObject*, JSC::JSModuleLoader*, JSC::JSValue specifier, JSC::JSValue referrer, const std::optional<PlainTable::PendingImport>&);

// GlobalObject::moduleLoaderResolve, once Bun's own resolution gave `resolved`, a build.module() or mock.module() name
// among them, for an import that no table routed: the key that `table.record` names when the plain table holds
// `resolved`, nullopt for Bun's own load. An import in a keyed module's own text is owned, so `record` is not asked
// about it. A static import whose type is not known, as its importer requests the specifier with two types, asks with
// none.
std::optional<JSC::Identifier> bindPlainImport(Zig::GlobalObject*, JSC::JSModuleLoader*, JSC::JSValue specifier, JSC::JSValue referrer, const std::optional<PlainTable::PendingImport>&, const WTF::String& resolved);

// GlobalObject::moduleLoaderImportModule: tells resolvePlainImport and bindPlainImport the type attribute of an
// import(), and whether one from a path the plain table holds runs in the own source of that path's record.
class PlainDynamicImport {
    WTF_MAKE_NONCOPYABLE(PlainDynamicImport);

public:
    PlainDynamicImport(Zig::GlobalObject*, JSC::JSModuleLoader*, const WTF::String& referrer, const JSC::ScriptFetchParameters*);
    ~PlainDynamicImport();

private:
    PlainTable* m_table { nullptr };
};

// `$resolveSync` for a native `require` (not `require.resolve`) whose effective base `from` is a path the plain table
// holds: the resolved id after the user's `file` `onResolve` hooks and `table.resolve`, or the key that `table.record`
// names for Bun's own resolution of it or for a build.module() or mock.module() name that a hook answered; the empty
// value for Bun's own resolution.
JSC::JSValue resolvePlainRequire(Zig::GlobalObject*, JSC::JSValue specifier, JSC::JSValue from, JSC::JSValue parentModule);

JSC_DECLARE_HOST_FUNCTION(jsBunLoader_setPlainTable);
JSC_DECLARE_HOST_FUNCTION(jsBunLoader_dropPlainTable);

}
