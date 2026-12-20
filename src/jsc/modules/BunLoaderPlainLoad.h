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
// path, after the user's `file` hooks.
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

    uint64_t install(JSC::VM&, JSC::JSCell* owner, JSC::JSObject*, WTF::HashSet<WTF::String>&& paths);
    // Drops the table installed as `id`; nothing once another table replaced it.
    void drop(uint64_t id);

    // The import() that is resolving from a path of `paths`, for resolvePlainImport.
    void setPendingImport(PendingImport&& pending) { m_pendingImport = WTF::move(pending); }
    std::optional<PendingImport> takePendingImport(const WTF::String& referrer);
    void clearPendingImport() { m_pendingImport = std::nullopt; }

    // The path whose file Bun's own load serves after a pending hook answer and a null `load` answer: its fetch runs
    // no hook and asks no table.
    WTF::String& fileLoad() { return m_fileLoad; }

    template<typename Visitor> void visit(Visitor& visitor) { visitor.append(m_object); }

private:
    uint64_t m_id { 0 };
    uint64_t m_lastId { 0 };
    JSC::WriteBarrier<JSC::JSObject> m_object;
    WTF::HashSet<WTF::String> m_paths;
    std::optional<PendingImport> m_pendingImport;
    WTF::String m_fileLoad;
};

// fetchESMSourceCode: an `import` of a path the plain table holds runs the user's `file` `onLoad` hooks here and asks
// `table.load` with their decision. Gives the module source of the answer, or a promise of it while a hook's answer
// is pending; for a null answer, the empty value with `loadFile` set, and Bun's own load then serves the file without
// running the hooks again. The empty value with `loadFile` unset: the table does not hold the path.
JSC::JSValue fetchPlainSource(Zig::GlobalObject*, BunString* specifier, BunString* referrer, BunString* typeAttribute, bool& loadFile);

// fetchCommonJSModule: the decision of the user's `file` `onLoad` hooks for a `require` of `path`, passed through
// `table.load` when the plain table holds the path. Bun serves the answer as it serves a hook's decision; the empty
// value loads the file. A pending decision keeps Bun's own refusal.
JSC::JSValue plainRequireDecision(Zig::GlobalObject*, JSCommonJSModule* target, const WTF::String& path, JSC::JSValue decision, bool wasModuleMock);

// GlobalObject::moduleLoaderResolve: the key that an import in the own text of a record whose path the plain table
// holds resolves to, after the user's `file` `onResolve` hooks and `table.resolve`; nullopt for Bun's own resolution.
std::optional<JSC::Identifier> resolvePlainImport(Zig::GlobalObject*, JSC::JSModuleLoader*, JSC::JSValue specifier, JSC::JSValue referrer);

// GlobalObject::moduleLoaderImportModule: tells resolvePlainImport whether an import() from a path the plain table
// holds runs in the own source of that path's record, and its type attribute.
class PlainDynamicImport {
    WTF_MAKE_NONCOPYABLE(PlainDynamicImport);

public:
    PlainDynamicImport(Zig::GlobalObject*, JSC::JSModuleLoader*, const WTF::String& referrer, const JSC::ScriptFetchParameters*);
    ~PlainDynamicImport();

private:
    PlainTable* m_table { nullptr };
};

// `$resolveSync` for a native `require` (not `require.resolve`) whose effective base `from` is a path the plain table
// holds: the resolved id after the user's `file` `onResolve` hooks and `table.resolve`, or the empty value for Bun's
// own resolution.
JSC::JSValue resolvePlainRequire(Zig::GlobalObject*, JSC::JSValue specifier, JSC::JSValue from, JSC::JSValue parentModule);

JSC_DECLARE_HOST_FUNCTION(jsBunLoader_setPlainTable);
JSC_DECLARE_HOST_FUNCTION(jsBunLoader_dropPlainTable);

}
