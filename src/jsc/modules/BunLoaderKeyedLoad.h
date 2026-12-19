#pragma once

#include "root.h"
#include "headers-handwritten.h"
#include <wtf/HashMap.h>
#include <wtf/Lock.h>
#include <wtf/Vector.h>
#include <wtf/text/WTFString.h>

namespace JSC {
class JSModuleLoader;
class ScriptFetchParameters;
}

namespace Zig {
class GlobalObject;
}

namespace Bun {

// The loads that `registerLoad` of `bun:loader` registered in one realm. A load answers for each module whose key is
// a path followed by `?` and one of its queries.
class LoadTables {
    WTF_MAKE_NONCOPYABLE(LoadTables);

public:
    struct Table;

    LoadTables();
    ~LoadTables();

    bool hasTables() const { return !m_tables.isEmpty(); }
    bool holds(const WTF::String& query) const { return m_byQuery.contains(query); }
    Table* tableOfKey(const WTF::String& key) const;
    // The object that `registerLoad` registered for the table of `key`, or null.
    JSC::JSObject* objectOfKey(const WTF::String& key) const;
    Table* tableOfId(uint64_t) const;
    // The table whose own `node:module` record `key` names.
    Table* tableOfBoundModuleKey(const WTF::String& key) const;

    uint64_t add(JSC::VM&, JSC::JSCell* owner, JSC::JSObject* table, WTF::Vector<WTF::String>&& queries);
    void drop(uint64_t id);

    // The type attribute of the import() that is resolving from `referrer` (null: none), for resolveKeyedImport.
    void setPendingImport(const WTF::String& referrer, const WTF::String& type);
    std::optional<WTF::String> takePendingImport(const WTF::String& referrer);
    void clearPendingImport() { m_pendingImport = std::nullopt; }

    template<typename Visitor> void visit(Visitor&);

private:
    struct PendingImport {
        WTF::String referrer;
        WTF::String type;
    };

    // The concurrent marker reads m_tables while the mutator adds and drops tables.
    WTF::Lock m_lock;
    WTF::Vector<std::unique_ptr<Table>> m_tables;
    WTF::HashMap<WTF::String, Table*> m_byQuery;
    uint64_t m_lastId { 0 };
    std::optional<PendingImport> m_pendingImport;
};

// Calls the method `name` of the table object `table` with the table as `this`; a TypeError when it is not a function.
JSC::JSValue callLoadTable(JSC::JSGlobalObject*, JSC::JSObject* table, ASCIILiteral name, const JSC::ArgList&);

// GlobalObject::moduleLoaderResolve: the key that an import in the own text of a module under a registered key
// resolves to, or nullopt for Bun's own resolution.
std::optional<JSC::Identifier> resolveKeyedImport(Zig::GlobalObject*, JSC::JSModuleLoader*, JSC::JSValue specifier, JSC::JSValue referrer);

// GlobalObject::moduleLoaderImportModule: an import() whose calling frame runs the own source of the module under the
// key `referrer` keeps the key as its referrer and hands its type attribute to resolveKeyedImport; one from other code
// under that key, such as what eval or new Function made, resolves from the key's plain path, as Bun's own import does.
class KeyedDynamicImport {
    WTF_MAKE_NONCOPYABLE(KeyedDynamicImport);

public:
    KeyedDynamicImport(Zig::GlobalObject*, JSC::JSModuleLoader*, WTF::String& referrer, const JSC::ScriptFetchParameters*);
    ~KeyedDynamicImport();

private:
    LoadTables* m_tables { nullptr };
};

// fetchESMSourceCode: the source of a module under a registered key or of a load's own `node:module` record, or the
// empty value when `specifier` is neither. A pending answer of the user's `onLoad` hook gives a promise of the source.
JSC::JSValue fetchKeyedSource(Zig::GlobalObject*, BunString* specifier, BunString* referrer, BunString* typeAttribute);

JSC_DECLARE_HOST_FUNCTION(jsBunLoader_registerLoad);
JSC_DECLARE_HOST_FUNCTION(jsBunLoader_dropLoad);

}
