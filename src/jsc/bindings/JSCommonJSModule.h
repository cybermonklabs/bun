#pragma once
#include "root.h"

#include "JavaScriptCore/JSGlobalObject.h"
#include "JavaScriptCore/JSString.h"
#include "headers-handwritten.h"
#include "wtf/NakedPtr.h"
#include "BunClientData.h"

namespace Zig {
class GlobalObject;
}
namespace JSC {
class SourceCode;
class JSSourceCode;
class ProgramExecutable;
class AbstractModuleRecord;
}

namespace Bun {
class JSModuleGraph;
struct LoadTextIdentity;
struct ResolvedFile;

using namespace JSC;

// What `require("module").wrapper` reports and every CommonJS module body is wrapped in unless that is overridden.
static constexpr ASCIILiteral commonJSDefaultWrapperStart = "(function(exports,require,module,__filename,__dirname){"_s;
static constexpr ASCIILiteral commonJSDefaultWrapperEnd = "})"_s;

JSC_DECLARE_HOST_FUNCTION(jsFunctionCreateCommonJSModule);
JSC_DECLARE_HOST_FUNCTION(jsFunctionEvaluateCommonJSModule);
JSC_DECLARE_HOST_FUNCTION(jsFunctionBeginCommonJSChild);
JSC_DECLARE_HOST_FUNCTION(jsFunctionRequireParentFilename);
JSC_DECLARE_HOST_FUNCTION(jsFunctionRequireCommonJS);
JSC_DECLARE_HOST_FUNCTION(jsFunctionRequireNativeModule);
JSC_DECLARE_HOST_FUNCTION(functionJSCommonJSModule_compile);

void populateESMExports(
    JSC::JSGlobalObject* globalObject,
    JSC::JSValue result,
    WTF::Vector<JSC::Identifier, 4>& exportNames,
    JSC::MarkedArgumentBuffer& exportValues,
    bool ignoreESModuleAnnotation);

class JSCommonJSModule final : public JSC::JSDestructibleObject {
public:
    using Base = JSC::JSDestructibleObject;
    static constexpr unsigned StructureFlags = Base::StructureFlags;

    // `module.id` Initialized eagerly; can be overridden.
    mutable JSC::WriteBarrier<JSString> m_id;
    // Initialized eagerly; can be overridden.
    mutable JSC::WriteBarrier<Unknown> m_filename;
    // What `module.filename` gives once shownFilename decided it. m_filename keeps the key, which Bun's require map,
    // eviction and diagnostics use.
    mutable JSC::WriteBarrier<JSString> m_shownFilename;
    // Initialized eagerly; can be overridden.
    mutable JSC::WriteBarrier<JSString> m_dirname;
    // Initialized lazily; can be overridden.
    mutable JSC::WriteBarrier<Unknown> m_paths;
    // Children must always be tracked in case the script decides to access
    // `module.children`. In that case, all children may also need their
    // children fields to exist, recursively. To avoid allocating a *JSArray for
    // each module, the children array is constructed internally as a
    // Vector of pointers. If accessed, deduplication happens and array is
    // moved into JavaScript. These two fields add 16 bytes to JSCommonJSModule.
    // `m_childrenValue` can be set to any value via the user-exposed setter,
    // but Bun does not test that behavior besides ensuring it does not crash.
    mutable JSC::WriteBarrier<Unknown> m_childrenValue;
    // This must be WriteBarrier<Unknown> to compile; always JSCommonJSModule
    WTF::Vector<WriteBarrier<Unknown>> m_children;

    // Visited by the GC. When the module is assigned a non-JSCommonJSModule
    // parent, it is assigned to this field.
    //
    //    module.parent = parent;
    //
    mutable JSC::WriteBarrier<Unknown> m_overriddenParent;
    // Not visited by the GC.
    // When the module is assigned a JSCommonJSModule parent, it is assigned to this field.
    // This is the normal state.
    JSC::Weak<JSCommonJSModule> m_parent {};
    // If compile is overridden, it is assigned to this field. The default
    // compile function is not stored here, but in
    mutable JSC::WriteBarrier<Unknown> m_overriddenCompile;
    // The Bun.ModuleGraph the module belongs to (what loaded it, or the module that
    // required it, did): its require cache, its loader for require(esm), and the scope its
    // wrapper closes over are the graph's. Null: the global object's.
    JSC::WriteBarrier<JSModuleGraph> m_moduleGraph;
    // `bun:loader` makeModuleRecord's binding: Bun's own `_compile` and builtin handlers run this record under
    // `m_loadKey` while the table `m_loadTableId` is registered.
    uint64_t m_loadTableId { 0 };
    WTF::String m_loadKey;
    /// Borrowed from the keyed reader only during its synchronous custom-extension call; nested calls restore it.
    const ResolvedFile* m_keyedReadFile { nullptr };
    // A load's CommonJS text of `m_keyedTextKey`, which an import's fetch (createCommonJSModule) or a `require`
    // (evaluate) of the key gave the record: its body's `require` is the load's `table.require(key, module)`, with this
    // record as `module`, at each evaluation while the table `m_keyedTextTableId` is registered.
    uint64_t m_keyedTextTableId { 0 };
    WTF::String m_keyedTextKey;
    // The `namespace` of the `bun:loader` table's commonjs answer that filled or made this record (setCommonJSAnswer):
    // an import of the record gets its own enumerable names and their values, both read when the module record is made,
    // in place of the names Bun derives from `module.exports` (toSyntheticSource). Another writer of `module.exports`
    // (setExportsObject) or a run of the body clears it. An answer with no namespace leaves it null, so an import gets
    // the names Bun derives.
    JSC::WriteBarrier<JSC::JSObject> m_answerNamespace;
    // The record is Bun's own read of its file, which no user hook or load answer decided: the keyed own read
    // (createCommonJSModule's `ownRead`), or a CommonJS body that Bun's own `require` ran (evaluate) or a data or file
    // value that it gave (requireTranspiledSource), also after a load's null answer. Where no hook decides an import of
    // a key that a load made, the import then reads the file for itself (BunLoaderKeyedLoad.h fetchRequiredRecord).
    // Bun's writers of the record's text or exports for an answer, `_compile` or a saved builtin handler under a load
    // clear it. A JavaScript assignment to `module.exports` leaves it, so a later import still reads the file for
    // itself, as Bun's own import does after such an assignment.
    bool fromOwnRead { false };
    // Bun ran a CommonJS body in the record or gave it its exports. Unlike `hasEvaluated`, which `module.loaded` writes,
    // user code cannot set it (hasNoBody).
    bool hasBody { false };
    // Bun made the record for its own `require` of the key and placed it in the require map, whoever fills it then:
    // CommonJS.ts requireResolved (jsFunctionRequireCommonJS) or requireUnderKey. User code cannot set it, so a record
    // that user code made and put in require.cache is never taken for one (hasNoBody).
    bool placedByRequire { false };
    // Bun made the module object for a key of its require map or of an import (create with a key,
    // createRequireMapModule), not user code's `new Module()` or createRequire's module.
    bool madeByBun { false };
    // Its `require` bound the key's import entry without reading the file (requireLoadRecord, requireImportedRecord),
    // which Bun's own `require` reads before the module loader fetches it, so that require's own fetch of the entry
    // makes that read (functionEsmLoadSync takes the mark for its frame).
    bool bindsUnread { false };
    // A saved builtin extension handler under the record's load requires the key's ES module with the record as the
    // require's own (builtinLoaderUnderLoad). That fetch reads the file as an import does, and a CommonJS text it reads
    // goes to the record, as Bun's own handler runs a CommonJS file in the record it was given (functionEsmLoadSync
    // takes the mark for its frame).
    bool takesFetchText { false };
    // Its `require` asked the user's hooks about the key and none matched (requireLoadRecord, requireImportedRecord),
    // so that require's own fetch of the entry does not ask them again, as Bun's own `require` asks them once before it
    // reads the file. Where a hook decided, that fetch asks them (functionEsmLoadSync takes the mark for its frame).
    bool hooksUnmatched { false };
    bool decisionConsumed { false };
    // Where, in its realm's order of fetch starts and decisions (LoadTables::nextOrder), a user hook's decision filled
    // the record for its `require` while no load had made the key (markDecidedUnmade); 0 for none.
    // Bun's own `require` fills such a record apart from an import of the file already loading, so an import of the key
    // that began before the decision keeps its own module, also once the key is made, unless another import of the key
    // already bound the key's module entry, whose module it then shares (supersedingRecord). A later import binds the
    // record where it is a load's request, begun while a live table held the key's query, or an import of a key that a
    // load made before it began (fetchRequiredRecord); one begun with neither gets Bun's own outcome. A record that the
    // file or a table's answer filled has none: record reuse keeps answering the later requests of a key that a load
    // made with it, as registerLoad states, also once its table is dropped. User code cannot set it.
    uint64_t decidedUnmadeAt { 0 };

    bool ignoreESModuleAnnotation { false };
    JSC::SourceCode sourceCode = JSC::SourceCode();

    static size_t estimatedSize(JSC::JSCell* cell, JSC::VM& vm);

    static void destroy(JSC::JSCell*);
    ~JSCommonJSModule();

    void finishCreation(JSC::VM& vm, const JSC::SourceCode& sourceCode);

    static JSC::Structure* createStructure(JSC::JSGlobalObject* globalObject);

    void evaluate(Zig::GlobalObject* globalObject, const WTF::String& sourceURL, ResolvedSource& resolvedSource, bool isBuiltIn, const LoadTextIdentity* keyed = nullptr);
    void evaluate(Zig::GlobalObject* globalObject, Ref<JSC::SourceProvider>&& sourceProvider, bool ignoreESModuleAnnotation);
    void evaluateWithPotentiallyOverriddenCompile(Zig::GlobalObject* globalObject, const WTF::String& sourceURL, JSValue keyJSString, ResolvedSource& resolvedSource);
    inline void evaluate(Zig::GlobalObject* globalObject, const WTF::String& sourceURL, ResolvedSource& resolvedSource)
    {
        return evaluate(globalObject, sourceURL, resolvedSource, false);
    }

    static JSCommonJSModule* create(JSC::VM& vm, JSC::Structure* structure,
        JSC::JSString* id,
        JSValue filename,
        JSC::JSString* dirname, const JSC::SourceCode& sourceCode, JSModuleGraph* = nullptr);

    static JSCommonJSModule* create(
        Zig::GlobalObject* globalObject,
        const WTF::String& key,
        JSValue exportsObject, bool hasEvaluated, JSValue parent);

    static JSCommonJSModule* create(
        Zig::GlobalObject* globalObject,
        JSC::JSString* key,
        JSValue exportsObject, bool hasEvaluated, JSValue parent);

    static JSObject* createBoundRequireFunction(VM& vm, JSGlobalObject* lexicalGlobalObject, const WTF::String& pathString, JSModuleGraph* = nullptr);
    JSModuleGraph* moduleGraph() const { return m_moduleGraph.get(); }
    void setModuleGraph(JSC::VM&, JSModuleGraph*);

    void toSyntheticSource(JSC::JSGlobalObject* globalObject,
        const JSC::Identifier& moduleKey,
        Vector<JSC::Identifier, 4>& exportNames,
        JSC::MarkedArgumentBuffer& exportValues);

    JSValue exportsObject()
    {
        return this->get(globalObject(), JSC::PropertyName(WebCore::clientData(vm())->builtinNames().exportsPublicName()));
    }
    void setExportsObject(JSC::JSValue exportsObject);
    // A `bun:loader` table's commonjs answer: `exports` becomes `module.exports` and `names`, or with none the names Bun
    // derives, the import's namespace, and the record counts as evaluated, as the loader already ran its body. Bun
    // derives the names with an `__esModule` marker ignored as `ignoreESModuleAnnotation` says.
    void setCommonJSAnswer(JSC::VM&, JSC::JSValue exports, JSC::JSObject* names, bool ignoreESModuleAnnotation);
    JSValue filename() { return m_filename.get(); }
    // `module.filename`. A module that Bun made under a key that a load made or recorded shows the key's path without
    // its query, unless user code assigned the filename. It is decided when read, not when Bun fills the module,
    // because a load can record the key after that fill.
    JSValue shownFilename(Zig::GlobalObject*);

    bool load(JSC::VM& vm, Zig::GlobalObject* globalObject);

    DECLARE_INFO;
    DECLARE_VISIT_CHILDREN;

    static void analyzeHeap(JSCell*, JSC::HeapAnalyzer&);

    template<typename, SubspaceAccess mode>
    static JSC::GCClient::IsoSubspace* subspaceFor(JSC::VM& vm)
    {
        if constexpr (mode == JSC::SubspaceAccess::Concurrently)
            return nullptr;
        return WebCore::subspaceForImpl<JSCommonJSModule, WebCore::UseCustomHeapCellType::No>(vm, BUN_SUBSPACE_SLOTS(m_clientSubspaceForJSCommonJSModule, m_subspaceForJSCommonJSModule));
    }

    bool hasEvaluated = false;

    JSCommonJSModule(JSC::VM& vm, JSC::Structure* structure, JSC::JSString* id, JSC::JSValue filename, JSC::JSString* dirname)
        : Base(vm, structure)
        , m_id(id, JSC::WriteBarrierEarlyInit)
        , m_filename(filename, JSC::WriteBarrierEarlyInit)
        , m_dirname(dirname, JSC::WriteBarrierEarlyInit)
    {
    }
};

JSC::Structure* createCommonJSModuleStructure(
    Zig::GlobalObject* globalObject);

bool evaluateCommonJSModuleOnce(JSC::VM&, Zig::GlobalObject*, JSCommonJSModule*, JSC::JSString* dirname, JSC::JSValue filename, JSC::JSValue require = {});
// Bun's own `require` of `module`, as evaluateCommonJSModuleOnce gives it to a body that no table serves: bound to the
// module, with its own bound `resolve`, so that it resolves from the module's `filename` at each call. It is not put on
// the module.
JSC::JSObject* nativeRequireOfModule(JSC::VM&, Zig::GlobalObject*, JSCommonJSModule*);

JSC::JSValue beginCommonJSChild(JSC::VM&, JSC::JSValue child, JSC::JSValue parent);
// The filename Bun's require resolves from, given `filename`, what a read of the parent's `filename` gave: the key,
// where that read gave the key's path, as a module that Bun made under a key that a load made or recorded shows it.
JSC::JSValue requireParentFilename(JSC::JSValue parent, JSC::JSValue filename);
struct CommonJSRequirePrelude {
    WTF::String referrer;
    WTF::String type;
};
CommonJSRequirePrelude commonJSRequirePrelude(Zig::GlobalObject*, JSC::JSValue parentFilename, int32_t argumentCount, JSC::JSValue options);

// The text Bun's `_compile` evaluates for `source`: Bun's wrapper around it, or an overriding `Module.wrapper`. With
// `startLength`, the length of the start it put before `source`.
WTF::String wrapCommonJSForCompile(Zig::GlobalObject*, const WTF::String& source, unsigned* startLength = nullptr);
// The transpiler's wrapper line and closing of a required CommonJS text, replaced by an overriding wrapper pair.
void wrapCommonJSForRequire(ResolvedSource&, const WTF::String& start, const WTF::String& end);

// A `require.cache` object over `requireMap`: the global one, or a Bun.ModuleGraph's
// together with one of the graph's modules (whose loader's ES modules it also lists).
JSC::JSValue createRequireCacheObject(JSC::JSGlobalObject*, JSC::JSMap* requireMap, JSCommonJSModule* owner = nullptr);

// Whether `record`, a module that a require cache holds for a key, takes the text that a fetch of the key gives: only
// when the fetch's target is that record, the record of the `require` that made the fetch, and only while Bun's own
// `require` would still give it a text, as it is not marked loaded (JSCommonJSModule::evaluate) and holds none. Every
// other request binds the record as it is, as Bun's own import does.
inline bool takesText(const JSCommonJSModule* record, const JSCommonJSModule* target)
{
    return record && record == target && !record->hasEvaluated && record->sourceCode.isNull();
}

JSCommonJSModule* fileReadBinder(Zig::GlobalObject*, JSCommonJSModule*);
// `binder` where its require's own fetch gives it a CommonJS text that it reads: a require that reads the file first
// (fileReadBinder) or a saved builtin handler's (JSCommonJSModule::takesFetchText); else null.
JSCommonJSModule* textBinder(Zig::GlobalObject*, JSCommonJSModule*);

// Whether `record` is one that Bun's own require placed (placedByRequire) and that neither ran a body nor got a text or
// exports from Bun, as one that its `require` has not filled yet, or one that a replaced `Module._extensions` handler
// finished without running the file, whatever user code set `module.loaded` to.
inline bool hasNoBody(const JSCommonJSModule* record)
{
    return record->placedByRequire && !record->hasBody && record->sourceCode.isNull();
}

// `graph`: the Bun.ModuleGraph whose loader is importing the file (the module goes in
// its require cache), or null for the global object's loader.
std::optional<JSC::SourceCode> createCommonJSModule(
    Zig::GlobalObject* globalObject,
    JSModuleGraph* graph,
    JSC::JSString* specifierValue,
    ResolvedSource& source,
    bool isBuiltIn,
    // A text of a `bun:loader` load: its provider carries the text number, and no `--isolate` global may reuse it.
    uint64_t loadTableId,
    unsigned loadText,
    // The text is Bun's own read of the key's file, which no hook or load answer decided (fromOwnRead).
    bool ownRead,
    // The record that a `require` placed for the key, when this is that require's own fetch of the import entry it
    // binds (functionEsmLoadSync), and null for every other fetch: the record takes the text (takesText), as Bun's own
    // require evaluates a file into the record that it placed. Any other record that the require cache holds is bound
    // as it is.
    JSCommonJSModule* binder);

std::optional<JSC::SourceCode> createCommonJSModule(
    Zig::GlobalObject* globalObject,
    JSModuleGraph* graph,
    JSC::JSString* specifierValue,
    Ref<JSC::SourceProvider>&& provider,
    bool ignoreESModuleAnnotation,
    JSCommonJSModule* binder);

// The CommonJS record that the global require cache holds under `requireMapKey`, in whatever state, or null when it
// holds none.
JSCommonJSModule* requiredCommonJSModule(Zig::GlobalObject*, JSC::JSString* requireMapKey);
// The module source that binds an import of `key` to the CommonJS record that the global require cache holds under that
// key (requiredCommonJSModule), as createCommonJSModule gives it once it finds that record, except that an import that
// fails because a record that Bun's own `require` placed never got a text leaves that record in the cache.
JSC::SourceCode requiredCommonJSModuleSource(const WTF::String& key);
// That source for `key`, whose generator first reads `answerExports`, a user hook's object answer for the import, as
// the answer's own module reads it when its record is made (Zig::objectModuleExports), so that a getter's error fails
// the making of the import's module record, which the module loader then keeps for the key.
JSC::JSSourceCode* requiredCommonJSModuleSourceReadingAnswer(Zig::GlobalObject*, const WTF::String& key, JSC::JSObject* answerExports);

// The binder alone takes an answer before record making; otherwise the generator chooses from the then-current cache.
// Adopting a cached module marks it loaded only when Bun's own `require` placed it or it still holds source; any other
// adopted record keeps its `loaded`.
JSC::JSSourceCode* createCommonJSAnswerModule(Zig::GlobalObject*, JSC::JSString* requireMapKey, JSC::JSValue exports, JSC::JSObject* names, bool ignoreESModuleAnnotation, JSCommonJSModule* binder);

inline std::optional<JSC::SourceCode> createCommonJSModule(
    Zig::GlobalObject* globalObject,
    JSModuleGraph* graph,
    JSC::JSString* specifierValue,
    ResolvedSource& source,
    JSCommonJSModule* binder)
{
    return createCommonJSModule(globalObject, graph, specifierValue, source, false, 0, 0, false, binder);
}

class RequireResolveFunctionPrototype final : public JSC::JSNonFinalObject {
public:
    using Base = JSC::JSNonFinalObject;

    static RequireResolveFunctionPrototype* create(JSC::JSGlobalObject* globalObject);
    static JSC::Structure* createStructure(JSC::VM& vm, JSC::JSGlobalObject* globalObject);

    DECLARE_INFO;

    RequireResolveFunctionPrototype(
        JSC::VM& vm,
        JSC::Structure* structure)
        : Base(vm, structure)
    {
    }

    template<typename CellType, JSC::SubspaceAccess>
    static JSC::GCClient::IsoSubspace* subspaceFor(JSC::VM& vm)
    {
        STATIC_ASSERT_ISO_SUBSPACE_SHARABLE(RequireResolveFunctionPrototype, Base);
        return &vm.plainObjectSpace();
    }

    void finishCreation(JSC::VM& vm);
};

class RequireFunctionPrototype final : public JSC::JSNonFinalObject {
public:
    using Base = JSC::JSNonFinalObject;

    static RequireFunctionPrototype* create(JSC::JSGlobalObject* globalObject);
    static JSC::Structure* createStructure(JSC::VM& vm, JSC::JSGlobalObject* globalObject);

    DECLARE_INFO;

    RequireFunctionPrototype(
        JSC::VM& vm,
        JSC::Structure* structure)
        : Base(vm, structure)
    {
    }

    template<typename CellType, JSC::SubspaceAccess>
    static JSC::GCClient::IsoSubspace* subspaceFor(JSC::VM& vm)
    {
        STATIC_ASSERT_ISO_SUBSPACE_SHARABLE(RequireFunctionPrototype, Base);
        return &vm.plainObjectSpace();
    }

    void finishCreation(JSC::VM&);
};

} // namespace Bun
