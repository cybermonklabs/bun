#pragma once

#include "root.h"
#include "headers-handwritten.h"
#include "BunLoaderPlainLoad.h"
#include "BunLoaderResolvedFile.h"
#include <JavaScriptCore/PrivateName.h>
#include <JavaScriptCore/Strong.h>
#include <JavaScriptCore/ScriptFetchParameters.h>
#include <JavaScriptCore/Weak.h>
#include <wtf/RefCounted.h>
#include <wtf/HashCountedSet.h>
#include <wtf/HashMap.h>
#include <wtf/HashSet.h>
#include <wtf/Lock.h>
#include <wtf/Vector.h>
#include <wtf/text/WTFString.h>

namespace JSC {
class JSModuleLoader;
class ModuleRegistryEntry;
class JSPromise;
class JSString;
class ScriptFetchParameters;
class SourceProvider;
class Structure;
}

namespace Zig {
class GlobalObject;
}

namespace Bun {

enum class HookCallFailure : uint8_t;
struct CheckedAnswer;
class KeyedFetchLease;

class KeyedFetchIndex final : public WTF::RefCounted<KeyedFetchIndex> {
public:
    static Ref<KeyedFetchIndex> create() { return adoptRef(*new KeyedFetchIndex); }
    void add(KeyedFetchLease&);
    void remove(uint64_t);
    void took(JSC::ModuleRegistryEntry* entry, const WTF::String& key, uint64_t order);
    void detach();
    size_t size() const { return m_items.size(); }

private:
    bool m_detached { false };
    HashMap<uint64_t, KeyedFetchLease*> m_items;
};

class KeyedFetchLease final : public WTF::RefCounted<KeyedFetchLease> {
public:
    static Ref<KeyedFetchLease> create(KeyedFetchIndex&, uint64_t, JSC::ModuleRegistryEntry*, const WTF::String& provisionalKey);
    ~KeyedFetchLease();
    void retire();
    uint64_t token() const { return m_token; }
    uint64_t take() const { return m_take; }
    JSC::ModuleRegistryEntry* entry() const;
    const WTF::String& provisionalKey() const { return m_provisionalKey; }
    bool captured() const { return m_captured; }
    void took(uint64_t order) { m_take = order; }

private:
    KeyedFetchLease(KeyedFetchIndex&, uint64_t, JSC::ModuleRegistryEntry*, const WTF::String& provisionalKey);
    RefPtr<KeyedFetchIndex> m_index;
    JSC::Weak<JSC::ModuleRegistryEntry> m_entry;
    // Dynamic import() has no ModuleRegistryEntry while fetch runs, so untyped roots match takes by key.
    WTF::String m_provisionalKey;
    uint64_t m_token;
    uint64_t m_take { 0 };
    bool m_captured;
};

// Where an import() in a text that a load numbered is: the text's number, and the line and column that a stack trace
// shows for the frame that calls it, as `table.builtin` is asked.
struct ImportSite {
    unsigned text;
    unsigned line;
    unsigned column;
};

// The loads that `registerLoad` of `bun:loader` registered in one realm, and its plain table. A load answers for each
// module whose key is an absolute path followed by `?` and one of its queries; the path of a key that a load made may
// hold `?` itself.
class LoadTables {
    WTF_MAKE_NONCOPYABLE(LoadTables);

public:
    struct Table;

    LoadTables();
    ~LoadTables();

    bool hasTables() const { return !m_tables.isEmpty(); }
    // This realm's number, unique in the process: a table id is unique only in its realm, and a text that an earlier
    // realm numbered, such as one `bun test --isolate` replaced, can outlive it.
    uint64_t realm() const { return m_realm; }
    // The next place in this realm's one order of the starts of a load's requests, each begun while a live table held
    // the key's query (KeyedFetch::began), and of the decisions that fill a `require`'s record while no load made its
    // key (JSCommonJSModule::decidedUnmadeAt), so that the requests and records of any two loads of the realm compare,
    // also once the table of either is dropped.
    uint64_t nextOrder() { return ++m_lastOrder; }
    bool holds(const WTF::String& query) const { return m_byQuery.contains(query); }
    bool splitsEveryKeyAtFirst() const { return m_madeKeys.isEmpty() && m_pathArgument.isNull(); }
    // Records `key`, which Bun received as a table's answer that names no build.module() or mock.module() module
    // (KeyedLoad::keyOfResolveAnswer) or as a key given to a `bun:loader` function, as made by a load when the text
    // after its final `?` is a query that a load of this realm registered: its path ends at that `?`, and the key is a
    // load's for the realm (isOwnedKey). A key that ends in no such query carries no load's query, so it keeps Bun's own
    // split at its first `?`.
    void recordMadeKey(const WTF::String& key);
    // Where recordMadeKey would end the path of `key`: at its final `?` when the text after it is a query that a load
    // of this realm registered; notFound when it would record nothing.
    size_t madeQueryStart(const WTF::String& key) const;
    bool isFileKey(const WTF::String& key, std::span<const WTF::String> resolvingQueries) const;
    // Where the query of `key` starts: where its record puts it for a key that a load made, also once the load is
    // dropped, nowhere for the path argument that requireStep is reading, and at its first `?` for any other string, as
    // Bun's own loading splits a module path; notFound for none.
    size_t queryStart(const WTF::String& key) const;
    // The key without its query: the plain path that Bun reads and that the user's hooks are asked about.
    WTF::String plainPathOfKey(const WTF::String& key) const;
    // The file a Bun message names for `key`, as Bun's own messages name a file: the plain path of a key whose query a
    // live load holds; any other string, such as a key that Bun's own load serves with no table, as it is.
    WTF::String fileNameOfKey(const WTF::String& key) const;
    Table* tableOfKey(const WTF::String& key) const;
    // The object that `registerLoad` registered for the table of `key`, or null.
    JSC::JSObject* objectOfKey(const WTF::String& key) const;
    // The id of the live table of `key`, or 0 when no live table holds its query.
    uint64_t idOfKey(const WTF::String& key) const;
    // The object that `registerLoad` registered for the live table `id`, or null once it was dropped.
    JSC::JSObject* objectOfId(uint64_t id) const;
    // The queries of the live table `id`; none once it was dropped.
    WTF::Vector<WTF::String> queriesOfId(uint64_t id) const;
    // The number Bun gives the next text of `key` in the live table `id`, counted from 1 per key; 0 once the table was
    // dropped.
    unsigned nextText(uint64_t id, const WTF::String& key);
    Table* tableOfId(uint64_t) const;
    // The table whose own `node:module` record `key` names.
    Table* tableOfBoundModuleKey(const WTF::String& key) const;

    uint64_t add(JSC::VM&, JSC::JSCell* owner, JSC::JSObject* table, WTF::Vector<WTF::String>&& queries);
    void drop(uint64_t id);

    // The import() that is resolving from `referrer`, for resolveKeyedImport: its type attribute (null: none), and its
    // site in the text that calls it, which the referrer's table numbered.
    struct PendingImport {
        WTF::String referrer;
        WTF::String type;
        ImportSite site;
    };
    void setPendingImport(PendingImport&& pending) { m_pendingImport = WTF::move(pending); }
    std::optional<PendingImport> takePendingImport(const WTF::String& referrer);
    void clearPendingImport() { m_pendingImport = std::nullopt; }

    PlainTable& plainTable() { return m_plainTable; }

    // runUserResolveHooks and resolveAfterUserHooks set this for the one hook dispatch of a routed request (an
    // import in a keyed module's own text, an owned requireWithOwner call, a designated plain path's import or
    // require); the dispatch takes it, so a resolution that a hook starts is not routed.
    bool& routedResolve() { return m_routedResolve; }
    bool takeRoutedResolve() { return std::exchange(m_routedResolve, false); }

    // requireStep's argument while Bun reads it, which the contract names a path: it holds no query in that call alone,
    // and nothing is recorded for it, so a later import of the same string splits as any other string does.
    WTF::String& pathArgument() { return m_pathArgument; }

    // The key whose own `requireUnderKey` supplier runs now (requireUnderKeyImpl): a pending answer that requireStep
    // refuses for that key's plain path is compiled under the key, as Bun's own `require` of the key compiles it.
    WTF::String& pendingRequireKey() { return m_pendingRequireKey; }

    // The keys whose JavaScript entry the realm's module loader is making from the source that the entry's own fetch
    // gave for an object answer, whose exports' getters run then (createObjectModuleSourceCode), counted once per
    // making: a getter can make another key's record, and a `require` that binds the entry makes the same key's record
    // again inside the first. A typed import's or a Bun.ModuleGraph's record of the key is another entry and is not
    // counted. Such a key's entry has no finished record, so a `require` of the key meanwhile gets Bun's own outcome,
    // with the user's hooks asked once: the hooks' decision in its own record, the entry itself for an ES module that
    // it hands the module loader, or with no decision the file that its own fetch reads, asking `table.load`
    // (requireImportedRecord, requireUnderKey, functionEsmLoadSync, compileReadText).
    bool recordInMaking(const WTF::String& key) const { return m_recordsInMaking.contains(key); }
    void beginRecord(const WTF::String& key) { m_recordsInMaking.add(key); }
    void endRecord(const WTF::String& key) { m_recordsInMaking.remove(key); }

    // The keys that Bun's own virtual-module path serves although a live load holds their query: a name that a table
    // answered while it was registered (KeyedLoad::keyOfResolveAnswer), or one that servesVirtualModule left to it,
    // also once a load made it. The fetch and a `require` of such a key, and the requests of its module's own text,
    // read this record, as the key's text names the load.
    void recordVirtualKey(const WTF::String& key) { m_virtualKeys.add(key); }
    bool isVirtualKey(const WTF::String& key) const { return m_virtualKeys.contains(key); }
    // Every key that a load made (recordMadeKey), but one that Bun's own virtual-module path already serves, kept for
    // the realm, also once no live load holds its query. A build.module() or mock.module() module registered under such
    // a key serves a request of it as it serves any name (servesVirtualModule), where no record answers the request
    // first: the module loader's record of the key, and for a `require` also Bun's require cache. Otherwise, while the
    // module loader holds the key's record, or Bun's require cache holds the load's current own CommonJS module of the
    // key (isLoadsOwnModule), every later untyped request gets that record and no table is asked about it
    // (fetchRequiredRecord, requireImportedRecord), since a table's answer could make a second module of the key; an
    // import that nothing answered reads the file for itself instead (fetchRequiredRecord's `ownRead`).
    bool hasOwnedKeys() const { return !m_ownedKeys.isEmpty(); }
    bool isOwnedKey(const WTF::String& key) const { return m_ownedKeys.contains(key); }
    // The load's current own CommonJS module of `key`: the latest module that Bun published for the key, the record
    // of the key's latest untyped `require` that no hook decided, before anything fills it, or an untyped `require`
    // target that the table's own answer or a user hook's answer filled once a load had made the key, `requireUnderKey`
    // included, which makes it as it starts. A module adopted from the cache, made or moved there by user code, filled
    // by a user hook's answer while no load had made the key, or returned by makeModuleRecord never becomes one, and a
    // later own module replaces it; deleting it from the cache and putting it back keeps it. A producer with a table's
    // provenance records before the key is made, as serveAnswer fills a module before loadUnderTable records the key;
    // one without it records only for a made key. A module that failed and left the require cache stops being own.
    void recordOwnModule(const WTF::String& key, JSCommonJSModule*);
    void clearOwnModuleIf(const WTF::String& key, const JSCommonJSModule*);
    // fetchRequiredRecord's and supersedingRecord's one identity test: whether `record`, a module that Bun's require
    // cache holds for `key`, is the load's current own module of the key.
    bool isLoadsOwnModule(const WTF::String& key, const JSCommonJSModule* record);

    // requireStep keeps its read of a decision with the step it gives, under this private name, in a cell of this
    // structure, for requireUnderKey (BunLoaderUserLoadHooks.cpp).
    const JSC::PrivateName& stepReadName() const { return m_stepReadName; }
    JSC::WriteBarrier<JSC::Structure>& stepReadStructure() { return m_stepReadStructure; }
    // bodyThrew's answer of `LoadTable.load` is a cell of this structure (JSBodyThrew, BunLoaderKeyedLoad.cpp).
    JSC::WriteBarrier<JSC::Structure>& bodyThrewStructure() { return m_bodyThrewStructure; }
    JSC::WriteBarrier<JSC::Structure>& ownedLoadStructure() { return m_ownedLoadStructure; }
    JSC::WriteBarrier<JSC::JSObject>& ownedLoadPrototype() { return m_ownedLoadPrototype; }
    // An entry of Bun's require map that requireWithOwner wrote for a `loadKey` result carries this private name, so
    // that it overwrites or removes only its own entries (BunLoaderResolveOrigin.cpp).
    const JSC::PrivateName& ownedEntryName() const { return m_ownedEntryName; }

    template<typename Visitor> void visit(Visitor&);

private:
    // The concurrent marker reads m_tables while the mutator adds and drops tables.
    WTF::Lock m_lock;
    WTF::Vector<std::unique_ptr<Table>> m_tables;
    WTF::HashMap<WTF::String, Table*> m_byQuery;
    // Every query that a load of this realm registered, kept once the load is dropped.
    WTF::HashSet<WTF::String> m_registeredQueries;
    // The length of the path of each key that a load made, for a key that its first `?` would split elsewhere; kept
    // once the load is dropped, since a key outlives its table.
    WTF::HashMap<WTF::String, unsigned> m_madeKeys;
    uint64_t m_lastId { 0 };
    uint64_t m_lastOrder { 0 };
    uint64_t m_realm { 0 };
    std::optional<PendingImport> m_pendingImport;
    PlainTable m_plainTable;
    bool m_routedResolve { false };
    WTF::String m_pathArgument;
    WTF::String m_pendingRequireKey;
    WTF::HashCountedSet<WTF::String> m_recordsInMaking;
    // Kept for the realm, as JSC keeps the module that the key's first fetch gave and Bun's require cache the module
    // that its first require made.
    WTF::HashSet<WTF::String> m_virtualKeys;
    WTF::HashSet<WTF::String> m_ownedKeys;
    WTF::HashMap<WTF::String, JSC::Weak<JSCommonJSModule>> m_ownModules;
    JSC::PrivateName m_stepReadName { JSC::PrivateName::PrivateSymbol, "stepRead"_s };
    JSC::WriteBarrier<JSC::Structure> m_stepReadStructure;
    JSC::WriteBarrier<JSC::Structure> m_bodyThrewStructure;
    JSC::WriteBarrier<JSC::Structure> m_ownedLoadStructure;
    JSC::WriteBarrier<JSC::JSObject> m_ownedLoadPrototype;
    JSC::PrivateName m_ownedEntryName { JSC::PrivateName::PrivateSymbol, "ownedEntry"_s };
};

// Calls the method `name` of the table object `table` with the table as `this`; a TypeError when it is not a function.
JSC::JSValue callLoadTable(JSC::JSGlobalObject*, JSC::JSObject* table, ASCIILiteral name, const JSC::ArgList&);

// Whether Bun compiles a text of `loader` as JavaScript (`js`, `jsx`, `ts` or `tsx`), and that loader's name.
bool isJavaScriptLoader(BunLoaderType);
ASCIILiteral javaScriptLoaderName(BunLoaderType);

// The type attribute as moduleLoaderFetch hands it to Bun's own fetch.
WTF::String importTypeOf(const JSC::ScriptFetchParameters*);

// The type attribute of the static import of `specifier` that `referrer`'s record requests. nullopt when the record
// requests `specifier` with two different types: JSC gives each its own, and which request is resolving is not known.
std::optional<WTF::String> staticImportType(JSC::VM&, JSC::JSModuleLoader*, const WTF::String& referrer, const WTF::String& specifier);

// The source provider of the code that called import(): the first frame below it that is neither native nor one of
// JavaScriptCore's private builtins, as CallFrame::callerSourceOrigin reads it. A given `position` is set to that
// frame's line and column, before Bun's source map.
JSC::SourceProvider* callerSourceProvider(JSC::VM&, JSC::LineColumn* position = nullptr);

// `specifier` as Bun's own resolution reads it: a file URL as its path.
WTF::String resolvingSpecifier(const WTF::String& specifier);

// Runs the user's `file` `onResolve` hooks for `specifier` imported from `importer` as Bun's own resolution runs them,
// apart from registrations of nativeOnlyResolveHook wrappers, and sets `user` to the path that the first matching hook
// answered (null: none did). True when that path is of another namespace, which decides alone.
bool runUserResolveHooks(Zig::GlobalObject*, const WTF::String& specifier, const WTF::String& importer, WTF::String& user);

// The key of the build.module() or mock.module() module that `user`, the user's hooks' answer for a request from
// `importer`, names; nullopt for none. Bun's own resolution takes such an answer before anything else once the hooks
// ran (resolve_after_on_resolve), so it decides, and no table's `resolve` is asked about the request; for an unowned
// request, the plain table's `record` answers first about a name that is one of its paths (BunLoaderPlainLoad.h).
std::optional<WTF::String> virtualModuleOfAnswer(Zig::GlobalObject*, const WTF::String& user, const WTF::String& importer);

// The `paths` that a `require` passed, which Bun searches in place of the importer's own; nullopt for none. An empty
// list searches nothing, as Bun__resolveSyncWithPaths searches it.
using RequirePaths = std::optional<std::span<const BunString>>;

// Bun's own resolution of `specifier` from `importer`, in its `require` or `import` mode, once the user's hooks
// answered `user` (null: none did), searching `paths` in place of the importer's own when the request passed them: the
// resolved key with its query, or null with an exception thrown. A second offer of a changed name to the hooks skips
// the same registrations as runUserResolveHooks.
WTF::String resolveAfterUserHooks(Zig::GlobalObject*, const WTF::String& specifier, const WTF::String& importer, const WTF::String& user, bool require, RequirePaths paths = std::nullopt);

struct NativeResolution {
    WTF::String path;
    WTF::String query;
    JSC::Strong<JSC::Unknown> failure;
};

NativeResolution resolvePathAfterUserHooks(Zig::GlobalObject*, const WTF::String& specifier, const WTF::String& importer, const WTF::String& user, bool require, RequirePaths paths = std::nullopt);
// Whether Bun's own resolution of the written request decides about `key`, a table's answer: an absolute key under a
// query of the resolving table or of another live load, which Bun's own virtual-module path does not serve and which,
// with its plain path, names no build.module() or mock.module() module when the table answers.
bool isAnsweredFileKey(Zig::GlobalObject*, const WTF::String& key, std::span<const WTF::String> resolvingQueries);
void rejectMissingFileKey(Zig::GlobalObject*, const WTF::String& key, std::span<const WTF::String> resolvingQueries, const WTF::String& specifier, const WTF::String& importer, const WTF::String& user, bool require, RequirePaths paths, std::optional<NativeResolution>&, std::optional<ResolvedFile>* = nullptr);
// For a `require` that passed `paths` and whose table answered `key` (isAnsweredFileKey): Bun's own `require`-mode
// resolution of `specifier` from `importer`, once the user's hooks answered `user`, searching those paths. Its failure
// is thrown; a file that is `key`'s own, with symlinks resolved, gives nullopt; any other target is given.
std::optional<NativeResolution> resolveRequireUnderPaths(Zig::GlobalObject*, const WTF::String& key, const WTF::String& specifier, const WTF::String& importer, const WTF::String& user, std::span<const BunString> paths, std::optional<ResolvedFile>* = nullptr);
// The id that a request of `key` loads, a table's answer whose file Bun's own resolution gave as `file`
// (rejectMissingFileKey, resolveRequireUnderPaths): where that file is at another path that holds no `?`, that path with
// the key's query, which Bun records as a made key; else `key`.
WTF::String idOfAnsweredKey(Zig::GlobalObject*, const WTF::String& key, const std::optional<ResolvedFile>& file);

// `table.compiled(key, text, source, by, loader)`: Bun is about to compile `source`, the text of `key` numbered `text`,
// with the JavaScript loader `loader`, for an `import` or a `require` (`by`); with no loader for Bun's own `_compile`.
void callCompiled(JSC::JSGlobalObject*, JSC::JSObject* table, const WTF::String& key, unsigned text, JSC::JSValue source, ASCIILiteral by, BunLoaderType = BunLoaderTypeNone);

// What gives the module type of a key's text that transpileKeyedText compiles (BunLoader__transpileKeyed).
enum class KeyedModuleType : int32_t {
    // The key's plain path, as Bun's own require takes it, and Bun's own import on the JS thread: its extension, else
    // for .js and .ts its package.json.
    Path = 0,
    // As Bun's own import with no plugin registration of user code held and outside a synchronous load takes it: the
    // plain path's package.json alone on the concurrent transpiler, else as Path.
    Package = 1,
    // CommonJS whatever module type Bun's resolver gives the key's plain path: the caller holds the text as CommonJS.
    CommonJS = 2,
    // None, so the contents decide, as Bun's own import and require give a plugin's onLoad text.
    Text = 3,
};

void transpileKeyedText(Zig::GlobalObject*, const WTF::String& key, const ResolvedFile*, uint64_t tableId, const WTF::String& referrer, const EncodedSlice& source, BunLoaderType, ErrorableResolvedSource&, KeyedModuleType moduleType = KeyedModuleType::Path, const WTF::String& typeAttribute = WTF::String(), WTF::String* written = nullptr);

// GlobalObject::moduleLoaderResolve: the key that an import in the own text of a module under a registered key
// resolves to, or nullopt for Bun's own resolution. A key that Bun's own virtual-module path serves
// (LoadTables::isVirtualKey) is that module's, whose imports are Bun's own.
std::optional<JSC::Identifier> resolveKeyedImport(Zig::GlobalObject*, JSC::JSModuleLoader*, JSC::JSValue specifier, JSC::JSValue referrer);

// GlobalObject::moduleLoaderImportModule: an import() whose calling frame runs a text of the module under the key
// `referrer` that the key's table numbered keeps the key as its referrer and hands its type attribute and its site to
// resolveKeyedImport; one from any other code under that key, such as what eval or new Function made or a text that
// another load or realm numbered, resolves from the key's plain path, as Bun's own import does. One under a key that
// Bun's own virtual-module path serves is Bun's own, with the key as its referrer.
class KeyedDynamicImport {
    WTF_MAKE_NONCOPYABLE(KeyedDynamicImport);

public:
    KeyedDynamicImport(Zig::GlobalObject*, JSC::JSModuleLoader*, WTF::String& referrer, const JSC::ScriptFetchParameters*);
    ~KeyedDynamicImport();

private:
    LoadTables* m_tables { nullptr };
};

// Whether Bun's virtual-module path serves `key`: a name registered now, also one that a load made, or one that it
// served before. A provider registered before the request cannot be claimed by a later keyOf call; the virtual-key
// record survives the table.
bool servesVirtualModule(Zig::GlobalObject*, const WTF::String& key);

// fetchESMSourceCode, before any table, for an untyped request of `key`, a key that a load made
// (LoadTables::isOwnedKey), while Bun's require cache holds a CommonJS record for it; the empty value when the cache
// holds none. No table is asked. File hooks use the resolved file while a live load holds the query and keep the key
// itself with none. Where the record is the load's current own module (LoadTables::isLoadsOwnModule), the source binds
// the request to that record, or a promise of it while a user hook's answer is pending, and the hook's settled answer
// keeps native import handling: a throw, a rejected answer, one that Bun refuses or code that does not compile fails
// the request, as it fails Bun's own load; otherwise the record answers. A bodyless record not marked loaded fails
// with Bun's error; only a record Bun's own require placed stays in its require cache. An object answer's exports are
// read when the request's module record is made, as Bun's own import reads them, so a getter's error fails that record
// and the key keeps it, as natively (requiredCommonJSModuleSourceReadingAnswer). Any other record, such as one that
// user code made, moved or let an answer adopt, follows Bun's own order: a hook's answer is the request's own module
// and the record stays in the cache, and with no hook the import reads the file for itself (`ownRead`). A pending
// answer looks at the record that the cache holds when it settles. `referrer` is the importer, as Bun's own import
// passes it. Where nothing answered, no hook deciding the import, `ownRead` is set and the empty value given for a
// record that is not the load's current own module, and for an own record that is Bun's own read of the file
// (JSCommonJSModule::fromOwnRead), one that Bun's own `require` placed and that neither ran a body nor got a text or
// exports from Bun (hasNoBody), such as one that its `require` has not filled yet, or one that is not marked loaded
// and holds no text: the import reads the file for itself and asks no table, as Bun's own import of the file does, so a
// CommonJS result binds the record, which fails the import where it is not marked loaded and holds no text, and any
// other result is the import's own module.
JSC::JSValue fetchRequiredRecord(Zig::GlobalObject*, JSC::JSString* specifier, const WTF::String& key, BunString* referrer, bool& ownRead, std::optional<ResolvedFile>&, HookCallFailure* = nullptr);

// A nonempty result completes the require or binds its JavaScript entry; an acquired decision is never replayed.
JSC::JSValue requireImportedRecord(Zig::GlobalObject*, JSC::JSModuleLoader*, JSCommonJSModule* target, const WTF::String& key, BunString* referrer, JSC::JSValue originalSpecifier);

// requireImportedRecord and requireLoadRecord, before a `require` binds `entry`, the key's import entry, by a fetch of
// its own: whether `entry` is still Fetching and the require map no longer holds `target`, the record that the
// `require` placed, as where a getter that the `require` read after it placed `target` (`type` of its options) removed
// or replaced it. That fetch would bind nothing, since functionEsmLoadSync binds only the record that the map holds, so
// the `require` reads the file into `target` instead, as Bun's own `require` reads a file whose entry is not past
// Fetching (fetchCommonJSModule). Past Fetching, Bun's own `require` binds the entry whatever the map holds, and so
// does this one.
bool requireRecordUnplaced(Zig::GlobalObject*, JSC::ModuleRegistryEntry* entry, JSCommonJSModule* target, const WTF::String& key);

// Delayed validation and compilation keep `id`, with the default loader of `hookPath`, the path that the user's hooks
// were asked about, as their settled answer has; the immediate refusal names the written operand's native path/query.
void refusePendingRequire(Zig::GlobalObject*, JSC::JSPromise* answer, const WTF::String& id, const WTF::String& hookPath, BunString* referrer, JSC::JSValue originalSpecifier = {});

// fetchESMSourceCode: the source of a module under a registered key or of a load's own `node:module` record, or the
// empty value when `specifier` is neither, or is a key that Bun's own virtual-module path serves (servesVirtualModule;
// a `require`'s caller, requireLoadRecord, has decided that). The user's `file` `onLoad` hooks answer through
// askUserHooks, and the answer is served through serveAnswer in the fetch's mode (`allowPromise`); a pending answer
// gives a promise of the source. Given `target`, a `require` of the key makes the fetch: a pending answer is refused
// (refusePendingRequire), and the result is `target` when an object answer gave it its exports, a table's commonjs
// answer filled it, or a CommonJS body, a data value or an extension handler's exports went into it as Bun's own
// `require` gives them (requireTranspiledSource), -1 once that `require` handed the module loader an ES module, else the
// source to provide (requireResultOf). Given `binder`, the record that a `require` placed, the fetch is that require's
// own fetch of the import entry it binds (functionEsmLoadSync): the user's hooks are not asked where none matched for
// that `require` (GlobalObject::requireBinderAsksNoHooks), it refuses a pending answer as a `require` does, gives
// `binder` what Bun's own `require` keeps in its record, a CommonJS text (createCommonJSModule), a data value or a
// replaced handler's exports (requireBinderTakes), reading the file first as Bun's own `require` does where that
// `require` bound the entry without reading it (GlobalObject::requireBinderReads), and gives the entry anything else.
// An untyped `require` that no hook decided records its `target`, or its `binder` where that fetch reads the file
// (fileReadBinder), as the load's own module of the key (LoadTables::recordOwnModule) before `table.load` runs, so an
// import from `load`, its answer's validation, `table.compiled` or the body meets that record as the key's.
// An import's fetch gives a record of the key that supersedes it in place of its answer (supersedingRecord), or falls
// back to Bun's own keyed read under load's text number when a qualifying take leaves an undecided import's cache
// empty. For an untyped import of an unmade key with a non-require-placed JSCommonJSModule already in `require.cache`,
// user `onLoad` hooks run first and win directly without asking `table.load`; when no hook answers, that cached module
// binds without asking `table.load` where Bun's own read of the file gives CommonJS, and any other file goes on to
// `table.load` and Bun's own read.
template<bool allowPromise>
JSC::JSValue fetchKeyedSource(Zig::GlobalObject*, BunString* specifier, BunString* referrer, BunString* typeAttribute, JSCommonJSModule* target, JSCommonJSModule* binder, std::optional<ResolvedFile>* = nullptr, HookCallFailure* = nullptr, bool* retiredToVirtual = nullptr, JSC::ScriptFetchParameters::Type rawType = JSC::ScriptFetchParameters::Type::JavaScript, JSC::JSValue originalSpecifier = {});

// fetchKeyedSource, requireLoadRecord and fetchCommonJSModule, as a `require`'s record takes its result from a user
// hook's decision (on fetchCommonJSModule's route also from a `build.module()` module): stamps `record` with the realm's
// next order (JSCommonJSModule::decidedUnmadeAt) when no load has made `key` by then, and otherwise, for an `untyped`
// request, records it as the load's current own module of `key` (LoadTables::recordOwnModule). answer-boundary.test.ts
// refuses that read in fetchKeyedSource and requireLoadRecord, so that no fetch carries a snapshot of it, and allows it
// here.
void markDecidedUnmade(Zig::GlobalObject*, JSCommonJSModule* record, const WTF::String& key, bool untyped);

// Whether `source` is a data value that Bun's transpile gave: JSON, or the exports object or default export that a
// loader of another kind than JavaScript made.
bool isDataModule(const ResolvedSource& source);

// The data module of `source` under `key`, as Bun's own import of a data file makes it (fetchESMSourceCode); empty for
// a module that is no data value.
JSC::JSValue dataModuleSource(Zig::GlobalObject*, ResolvedSource& source, const WTF::String& key);

struct LoadTextIdentity;
// Whether the record of a `require` whose own fetch of `key` this is (`binder`, functionEsmLoadSync) took `res`, that
// fetch's result, as Bun's own `require` keeps it in its record (requireTranspiledSource, `identity` for a load's text):
// a data value, or the exports of a handler that user code assigned to `Module._extensions`. Then the `require` takes
// its record back (requireBinderTookResult), and the caller gives the fetch the bridge to it
// (requiredCommonJSModuleSource). False, taking nothing, for any other result, which the key's entry takes.
bool requireBinderTakes(Zig::GlobalObject*, JSCommonJSModule* binder, const WTF::String& key, ErrorableResolvedSource& res, const LoadTextIdentity* identity, const ResolvedFile* file = nullptr);

namespace KeyedLoad {
// The module key of the load `tableId`'s own `node:module` record, which every `{ boundModule: true }` answer binds.
WTF::String boundModuleKey(uint64_t tableId);
// The key that `answer`, a non-null answer of the load `tableId`'s `table.resolve`, names; a TypeError for any other.
// A key that is a build.module() or mock.module() name when the table answers, or whose plain path is one while no
// load made the key, gives that name, as Bun's own resolution of the name gives it: the load makes no key of it, and
// the name is recorded as one that Bun's own virtual-module path serves (LoadTables::recordVirtualKey). Any other key
// is recorded as made (recordMadeKey).
WTF::String keyOfResolveAnswer(JSC::JSGlobalObject*, uint64_t tableId, JSC::JSValue answer);
// Keeps what a key's text wrote, which BunLoader__transpileKeyed found (`written` of transpileKeyedText), for that key
// of the load `tableId`, in place of what its previous text wrote.
void keepWrittenSpecifiers(Zig::GlobalObject*, const WTF::String& key, uint64_t tableId, WTF::String&& written);
// Whether the key's JavaScript entry takes an ES module source that a `require` provides: only a New one does.
bool requireEntryTakes(Zig::GlobalObject*, const WTF::String& key);
template<bool allowPromise>
JSC::JSValue serveTypedDecision(Zig::GlobalObject*, const WTF::String& key, const ResolvedFile*, const WTF::String& referrer, uint64_t tableId, const CheckedAnswer&, JSCommonJSModule* target, JSCommonJSModule* binder = nullptr);
JSC::JSValue compileSelectedTypedText(Zig::GlobalObject*, const WTF::String& key, ResolvedFile&&, const WTF::String& referrer, const WTF::String& type, uint64_t tableId, BunString& read, BunLoaderType, JSCommonJSModule*);
}

JSC_DECLARE_HOST_FUNCTION(jsBunLoader_registerLoad);
JSC_DECLARE_HOST_FUNCTION(jsBunLoader_dropLoad);
JSC_DECLARE_HOST_FUNCTION(jsBunLoader_bodyThrew);
JSC_DECLARE_HOST_FUNCTION(jsFunctionModuleQueryStart);
JSC_DECLARE_HOST_FUNCTION(jsFunctionKeyedFetchIndexSize);

}
