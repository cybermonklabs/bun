#include "root.h"

#include "BunLoaderKeyedLoad.h"

#include "BunLoaderAnswer.h"

#include "BunLoaderCallSite.h"
#include "BunLoaderFault.h"

#include "BunLoaderResolvedFile.h"
#include "BunLoaderOwnHooks.h"
#include "BunLoaderUserLoadHooks.h"
#include "helpers.h"
#include "JSCommonJSModule.h"
#include "ModuleGraph.h"
#include "ModuleLoader.h"
#include "ObjectModule.h"
#include "PathInlines.h"
#include "ZigGlobalObject.h"
#include "ZigSourceProvider.h"

#include <JavaScriptCore/AbstractModuleRecord.h>
#include <JavaScriptCore/CodeBlock.h>
#include <JavaScriptCore/CyclicModuleRecord.h>
#include <JavaScriptCore/FunctionExecutable.h>
#include <JavaScriptCore/JSArray.h>
#include <JavaScriptCore/JSCInlines.h>
#include <JavaScriptCore/JSModuleLoader.h>
#include <JavaScriptCore/JSNativeStdFunction.h>
#include <JavaScriptCore/JSONObject.h>
#include <JavaScriptCore/JSPromise.h>
#include <JavaScriptCore/JSSourceCode.h>
#include <JavaScriptCore/JSWeakMapInlines.h>
#include <JavaScriptCore/ModuleRegistryEntry.h>
#include <JavaScriptCore/WeakInlines.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/ScriptFetchParameters.h>
#include <JavaScriptCore/StackVisitor.h>
#include <wtf/Scope.h>
#include <wtf/SetForScope.h>
#include <wtf/URL.h>
#include <wtf/text/MakeString.h>
#include <wtf/text/StringToIntegerConversion.h>

#if OS(WINDOWS)
#include <wtf/FileSystem.h>
#else
#include <limits.h>
#include <stdlib.h>
#endif

extern "C" bool Bun__hasPlugins(Zig::GlobalObject*);
extern "C" bool Bun__hasUserPlugins(Zig::GlobalObject*);
extern "C" BunLoaderType Bun__getDefaultLoader(JSC::JSGlobalObject*, const BunString* specifier);
// src/runtime/bun_loader.rs
extern "C" int32_t BunLoader__runOnResolve(JSC::JSGlobalObject*, const BunString* specifier, const BunString* importer, BunString* answer);
extern "C" void BunLoader__resolveAfterOnResolve(ErrorableString*, JSC::JSGlobalObject*, const BunString* specifier, const BunString* source, BunString* query, const BunString* answer, bool require, const BunString* paths, size_t pathsLength, bool customPaths);
extern "C" int32_t BunLoader__readKeyedFile(JSC::JSGlobalObject*, const Bun::ResolvedFile*, const BunString* typeAttribute, bool require, BunLoaderType* loader, BunString* source, ErrorableResolvedSource*);
extern "C" void BunLoader__transpileKeyed(JSC::JSGlobalObject*, const BunString* key, const Bun::ResolvedFile*, const BunString* referrer, const EncodedSlice* source, BunLoaderType loader, int32_t moduleType, const BunString* typeAttribute, ErrorableResolvedSource*, BunString* written);

namespace Bun {

using namespace JSC;

KeyedFetchLease::KeyedFetchLease(KeyedFetchIndex& index, uint64_t token, ModuleRegistryEntry* entry, const String& provisionalKey)
    : m_index(&index)
    , m_entry(entry)
    , m_provisionalKey(provisionalKey)
    , m_token(token)
    , m_captured(!!entry)
{
}

Ref<KeyedFetchLease> KeyedFetchLease::create(KeyedFetchIndex& index, uint64_t token, ModuleRegistryEntry* entry, const String& provisionalKey)
{
    auto lease = adoptRef(*new KeyedFetchLease(index, token, entry, entry ? String() : provisionalKey));
    if (entry || !lease->provisionalKey().isNull())
        index.add(lease);
    return lease;
}

KeyedFetchLease::~KeyedFetchLease()
{
    retire();
}

ModuleRegistryEntry* KeyedFetchLease::entry() const
{
    return m_entry.get();
}

void KeyedFetchLease::retire()
{
    if (auto index = std::exchange(m_index, nullptr))
        index->remove(m_token);
}

void KeyedFetchIndex::add(KeyedFetchLease& lease)
{
    if (!m_detached)
        m_items.add(lease.token(), &lease);
}

void KeyedFetchIndex::remove(uint64_t token)
{
    if (!m_detached)
        m_items.remove(token);
}

void KeyedFetchIndex::took(ModuleRegistryEntry* entry, const String& key, uint64_t order)
{
    if (m_detached || (!entry && key.isNull()))
        return;
    Vector<Ref<KeyedFetchLease>> matching;
    for (auto& item : m_items) {
        auto* lease = item.value;
        if ((entry && lease->entry() == entry) || (!lease->captured() && !key.isNull() && lease->provisionalKey() == key))
            matching.append(Ref { *lease });
    }
    for (auto& lease : matching)
        lease->took(order);
}

void KeyedFetchIndex::detach()
{
    m_detached = true;
    m_items.clear();
}

JSC_DEFINE_HOST_FUNCTION(jsFunctionKeyedFetchIndexSize, (JSGlobalObject * lexicalGlobalObject, CallFrame*))
{
    return JSValue::encode(jsNumber(defaultGlobalObject(lexicalGlobalObject)->m_keyedFetchIndex->size()));
}

JSC_DEFINE_HOST_FUNCTION(jsFunctionModuleQueryStart, (JSGlobalObject * lexicalGlobalObject, CallFrame* callFrame))
{
    auto* globalObject = defaultGlobalObject(lexicalGlobalObject);
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    String key = callFrame->argument(0).toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, {});
    size_t query = globalObject->m_loadTables.queryStart(key);
    return JSValue::encode(query == notFound ? jsNumber(-1) : jsNumber(query));
}

struct LoadTables::Table {
    WTF_DEPRECATED_MAKE_FAST_ALLOCATED(Table);

public:
    uint64_t id { 0 };
    WriteBarrier<JSObject> object;
    Vector<String> queries;
    // The number of each key's last text, counted from 1.
    HashMap<String, unsigned> texts;
    // Per key, each specifier that Bun's linker gave a builtin import of the key's text, with the specifiers the
    // text wrote for it in source order: the linker's rename joins them in one module request, and the table is
    // asked about each as written. An import() is a request of its own, which is not counted here.
    HashMap<String, HashMap<String, Vector<String>>> writtenSpecifiers;
    // Per key, the specifier that each import() written with a string literal wrote, where Bun's linker renamed it
    // for the key's last text: by the line and column where a stack trace shows the call, NUL, and the specifier it
    // passes at run time.
    HashMap<String, HashMap<String, String>> writtenDynamicSpecifiers;
    // Per key, the table's answer for each static import of the key's text (null: Bun's own resolution), by
    // type, specifier and the user hooks' answer. JSC resolves a static import again on later walks of the graph,
    // up to once per module of it for a builtin, and must get the same module each time.
    HashMap<String, HashMap<String, String>> staticAnswers;

    unsigned nextText(const String& key) { return ++texts.add(key, 0).iterator->value; }
};

JSValue callLoadTable(JSGlobalObject* globalObject, JSObject* table, ASCIILiteral name, const ArgList& arguments)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSValue function = table->get(globalObject, Identifier::fromString(vm, name));
    RETURN_IF_EXCEPTION(scope, {});
    auto callData = JSC::getCallData(function);
    if (callData.type == CallData::Type::None) {
        throwTypeError(globalObject, scope, makeString("table."_s, name, " is not a function"_s));
        return {};
    }
    RELEASE_AND_RETURN(scope, JSC::call(globalObject, function, callData, table, arguments));
}

bool isJavaScriptLoader(BunLoaderType loader)
{
    return loader == BunLoaderTypeJS || loader == BunLoaderTypeJSX || loader == BunLoaderTypeTS || loader == BunLoaderTypeTSX;
}

ASCIILiteral javaScriptLoaderName(BunLoaderType loader)
{
    switch (loader) {
    case BunLoaderTypeJSX:
        return "jsx"_s;
    case BunLoaderTypeTS:
        return "ts"_s;
    case BunLoaderTypeTSX:
        return "tsx"_s;
    default:
        return "js"_s;
    }
}

void callCompiled(JSGlobalObject* globalObject, JSObject* table, const String& key, unsigned text, JSValue source, ASCIILiteral by, BunLoaderType loader)
{
    auto& vm = globalObject->vm();
    MarkedArgumentBuffer arguments;
    arguments.append(jsString(vm, key));
    arguments.append(jsNumber(text));
    arguments.append(source);
    arguments.append(jsString(vm, String(by)));
    if (loader != BunLoaderTypeNone)
        arguments.append(jsString(vm, String(javaScriptLoaderName(loader))));
    ASSERT(!arguments.hasOverflowed());
    callLoadTable(globalObject, table, "compiled"_s, arguments);
}

String importTypeOf(const ScriptFetchParameters* parameters)
{
    if (!parameters)
        return String();
    switch (parameters->type()) {
    case ScriptFetchParameters::Type::JSON:
        return "json"_s;
    case ScriptFetchParameters::Type::WebAssembly:
        return "webassembly"_s;
    case ScriptFetchParameters::Type::HostDefined:
        return parameters->hostDefinedImportType();
    default:
        return String();
    }
}

// JSC resolves a static import with no word of its attributes, so they are read from the requests of the referrer's
// record.
std::optional<String> staticImportType(VM& vm, JSModuleLoader* loader, const String& referrer, const String& specifier)
{
    auto* entry = loader->registryEntry(Identifier::fromString(vm, referrer));
    if (!entry)
        return String();
    auto* record = entry->record();
    if (!record)
        return String();
    std::optional<String> type;
    for (const auto& request : record->requestedModules()) {
        if (request.m_specifier.string() != specifier)
            continue;
        String requestType = importTypeOf(request.m_attributes.get());
        if (type && *type != requestType)
            return std::nullopt;
        type = WTF::move(requestType);
    }
    return type ? *type : String();
}

JSC::SourceProvider* callerSourceProvider(VM& vm, LineColumn* position)
{
    JSC::SourceProvider* provider = nullptr;
    StackVisitor::visit(vm.topCallFrame, vm, [&](StackVisitor& visitor) -> WTF::IterationStatus {
        switch (visitor->codeType()) {
        case StackVisitor::Frame::CodeType::Native:
            return WTF::IterationStatus::Continue;
        case StackVisitor::Frame::CodeType::Function:
            if (static_cast<FunctionExecutable*>(visitor->codeBlock()->ownerExecutable())->isPrivateBuiltinFunction())
                return WTF::IterationStatus::Continue;
            [[fallthrough]];
        case StackVisitor::Frame::CodeType::Eval:
        case StackVisitor::Frame::CodeType::Module:
        case StackVisitor::Frame::CodeType::Global:
            provider = visitor->codeBlock()->source().provider();
            if (position)
                *position = visitor->computeLineAndColumn();
            return WTF::IterationStatus::Done;
        case StackVisitor::Frame::CodeType::Wasm:
            return WTF::IterationStatus::Done;
        }
        return WTF::IterationStatus::Done;
    });
    return provider;
}

// The build.module() or mock.module() name that a table's answer `key` is when the table answers: `key` itself, else
// the plain path that recording `key` would give it, which a key that a load already made keeps.
static std::optional<String> registeredNameOfAnswer(Zig::GlobalObject* globalObject, const String& key)
{
    auto& plugins = globalObject->onLoadPlugins;
    if (!plugins.hasVirtualModules())
        return std::nullopt;
    if (plugins.virtualModules->contains(key))
        return key;
    auto& tables = globalObject->m_loadTables;
    if (tables.isOwnedKey(key))
        return std::nullopt;
    size_t query = tables.madeQueryStart(key);
    String path = query == notFound ? tables.plainPathOfKey(key) : key.left(query);
    if (plugins.virtualModules->contains(path))
        return path;
    return std::nullopt;
}

// `bodyThrew(value)`'s answer: `LoadTable.load` ran a CommonJS body for the request and the body threw `value`. Only
// this cell carries it, so no getter or property that user code writes makes an answer read as one.
class JSBodyThrew final : public JSDestructibleObject {
public:
    using Base = JSDestructibleObject;
    static constexpr unsigned StructureFlags = Base::StructureFlags;
    static constexpr DestructionMode needsDestruction = NeedsDestruction;

    template<typename CellType, SubspaceAccess>
    static CompleteSubspace* subspaceFor(VM& vm)
    {
        return &vm.destructibleObjectSpace();
    }

    DECLARE_INFO;
    DECLARE_VISIT_CHILDREN;

    static JSBodyThrew* create(Zig::GlobalObject* globalObject, JSValue value)
    {
        auto& vm = globalObject->vm();
        auto& structure = globalObject->m_loadTables.bodyThrewStructure();
        if (!structure)
            structure.set(vm, globalObject, Structure::create(vm, globalObject, jsNull(), TypeInfo(ObjectType, StructureFlags), info()));
        auto* cell = new (NotNull, allocateCell<JSBodyThrew>(vm)) JSBodyThrew(vm, structure.get());
        cell->finishCreation(vm, value);
        return cell;
    }

    static void destroy(JSCell* cell) { static_cast<JSBodyThrew*>(cell)->~JSBodyThrew(); }

    JSValue value() const { return m_value.get(); }

private:
    JSBodyThrew(VM& vm, Structure* structure)
        : Base(vm, structure)
    {
    }

    void finishCreation(VM& vm, JSValue value)
    {
        Base::finishCreation(vm);
        m_value.set(vm, this, value);
    }

    WriteBarrier<Unknown> m_value;
};

const ClassInfo JSBodyThrew::s_info = { "BodyThrew"_s, &Base::s_info, nullptr, nullptr, CREATE_METHOD_TABLE(JSBodyThrew) };

template<typename Visitor>
void JSBodyThrew::visitChildrenImpl(JSCell* cell, Visitor& visitor)
{
    auto* thisObject = uncheckedDowncast<JSBodyThrew>(cell);
    ASSERT_GC_OBJECT_INHERITS(thisObject, info());
    Base::visitChildren(thisObject, visitor);
    visitor.append(thisObject->m_value);
}

DEFINE_VISIT_CHILDREN(JSBodyThrew);

namespace KeyedLoad {

// The source of an import's record whose CommonJS body `load` ran and which threw `value`: making the record throws
// `value`, as Bun's own CommonJS body throws when an import makes its record, so the module loader keeps that failure
// for the key.
static JSSourceCode* bodyThrewSource(Zig::GlobalObject* globalObject, const String& key, JSValue value)
{
    auto& vm = globalObject->vm();
    MarkedArgumentBuffer roots;
    roots.append(value);
    ASSERT(!roots.hasOverflowed());
    auto* source = JSSourceCode::create(vm, SourceCode(SyntheticSourceProvider::create([value](JSGlobalObject* lexicalGlobalObject, const Identifier&, Vector<Identifier, 4>&, MarkedArgumentBuffer&) {
        auto scope = DECLARE_THROW_SCOPE(lexicalGlobalObject->vm());
        throwException(lexicalGlobalObject, scope, value);
    },
                                                Zig::toSourceOrigin(key, false), key)));
    roots.append(source);
    // The generator does not mark what it holds; the source's entry in this map does until the record is made, as for
    // createCommonJSAnswerModule's values.
    auto* retained = constructEmptyObject(globalObject);
    retained->putDirect(vm, vm.propertyNames->defaultKeyword, value);
    globalObject->moduleSourceValueMap()->set(vm, source, retained);
    return source;
}

// BunLoader__runOnResolve's answers.
static constexpr int32_t fileAnswer = 1;
static constexpr int32_t otherNamespaceAnswer = 2;
// BunLoader__readKeyedFile's answers.
static constexpr int32_t readJavaScript = 1;
static constexpr int32_t readFailed = -1;
static constexpr int32_t requireHandler = 2;

static constexpr ASCIILiteral boundModulePrefix = "bun:loader/bound-module/"_s;

String boundModuleKey(uint64_t tableId)
{
    return makeString(boundModulePrefix, tableId);
}

String keyOfResolveAnswer(JSGlobalObject* globalObject, uint64_t tableId, JSValue answer)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    if (JSObject* object = answer.getObject()) {
        JSValue key = object->get(globalObject, Identifier::fromString(vm, "key"_s));
        RETURN_IF_EXCEPTION(scope, {});
        if (key.isString()) {
            String made = key.toWTFString(globalObject);
            RETURN_IF_EXCEPTION(scope, {});
            auto* zigGlobalObject = defaultGlobalObject(globalObject);
            // A `keyOf` that the fetch asks later does not take a name registered at the answer back for the load.
            if (auto name = registeredNameOfAnswer(zigGlobalObject, made)) {
                zigGlobalObject->m_loadTables.recordVirtualKey(*name);
                return WTF::move(*name);
            }
            zigGlobalObject->m_loadTables.recordMadeKey(made);
            return made;
        }
        JSValue boundModule = object->get(globalObject, Identifier::fromString(vm, "boundModule"_s));
        RETURN_IF_EXCEPTION(scope, {});
        if (boundModule.isTrue())
            return boundModuleKey(tableId);
    }
    throwTypeError(globalObject, scope, "table.resolve must return { key: string }, { boundModule: true } or null"_s);
    return {};
}

struct KeyedFetch {
    KeyedFetch(String key, ResolvedFile&& file, String referrer, String type, uint64_t tableId, bool require, JSCommonJSModule* binder, bool refetchOwned, uint64_t began, RefPtr<KeyedFetchLease>&& lease)
        : key(WTF::move(key))
        , file(WTF::move(file))
        , referrer(WTF::move(referrer))
        , type(WTF::move(type))
        , tableId(tableId)
        , require(require)
        , binder(binder)
        , refetchOwned(refetchOwned)
        , began(began)
        , lease(WTF::move(lease))
    {
    }

    String key;
    ResolvedFile file;
    String referrer;
    String type;
    uint64_t tableId;
    // A `require` makes the fetch (BunLoaderPlainLoad.h requireLoadRecord).
    bool require;
    // A claimed pending fetch clears this pointer before its continuation escapes.
    JSCommonJSModule* binder;
    bool refetchOwned;
    // Where the fetch began in its realm's order (LoadTables::nextOrder). Only a load's request has one, begun while a
    // live table held the key's query: a record that a hook's decision filled after it, while no load had made the key,
    // does not supersede it (supersedingRecord). An import of a key that no load had made, begun with no such table,
    // never comes here and gets Bun's own outcome.
    uint64_t began;
    RefPtr<KeyedFetchLease> lease;
    // A non-require-placed JSCommonJSModule was already in require.cache before an untyped import asked user hooks.
    bool placedBeforeFetch { false };
};

// Keeps what BunLoader__transpileKeyed's second pass found in the key's text (`linked`, NUL, `written`, NUL, `site`,
// NUL, ...) with the key's table, for resolveKeyedImport, and forgets what the key's previous text's imports were
// answered.
void keepWrittenSpecifiers(Zig::GlobalObject* globalObject, const String& key, uint64_t tableId, String&& triples)
{
    auto* table = globalObject->m_loadTables.tableOfId(tableId);
    if (!table)
        return;
    table->staticAnswers.remove(key);
    table->writtenSpecifiers.remove(key);
    table->writtenDynamicSpecifiers.remove(key);
    if (triples.isEmpty())
        return;
    auto parts = triples.splitAllowingEmptyEntries('\0');
    HashMap<String, Vector<String>> written;
    HashMap<String, String> dynamicForms;
    for (size_t i = 0; i + 2 < parts.size(); i += 3) {
        if (!parts[i + 2].isEmpty()) {
            dynamicForms.set(makeString(parts[i + 2], '\0', parts[i]), parts[i + 1]);
            continue;
        }
        auto& forms = written.add(parts[i], Vector<String>()).iterator->value;
        if (!forms.contains(parts[i + 1]))
            forms.append(parts[i + 1]);
    }
    if (!written.isEmpty())
        table->writtenSpecifiers.set(key, WTF::move(written));
    if (!dynamicForms.isEmpty())
        table->writtenDynamicSpecifiers.set(key, WTF::move(dynamicForms));
}

// The module source of what Bun's transpiler made of a keyed text that Bun's own read of the key's file gave, as
// fetchESMSourceCode makes it. `key`: the key as a JS string, which a caller that already made one passes, else null.
// Where that read is the own fetch of a `require` that reads the file first (requireBinderReads), or a saved builtin
// handler's (requireBinderTakesText) for a CommonJS text, what Bun's own `require` keeps in its record goes there
// (requireBinderTakes, createCommonJSModule), and the fetch gives the bridge to the record.
static JSValue sourceCodeOf(Zig::GlobalObject* globalObject, const KeyedFetch& fetch, ErrorableResolvedSource& res, unsigned text, JSString* key)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    if (!res.success) {
        Zig::throwException(scope, res.result.err, globalObject);
        return {};
    }
    auto& source = res.result.value;
    if (source.isCommonJSModule) {
        auto created = Bun::createCommonJSModule(globalObject, nullptr, key ? key : jsString(vm, fetch.key), source, false, fetch.tableId, text, true, Bun::textBinder(globalObject, fetch.binder));
        RETURN_IF_EXCEPTION(scope, {});
        if (!created.has_value())
            return {};
        RELEASE_AND_RETURN(scope, JSSourceCode::create(vm, WTF::move(created.value())));
    }
    if (auto* binder = Bun::fileReadBinder(globalObject, fetch.binder)) {
        LoadTextIdentity identity { fetch.tableId, text, true, &fetch.file };
        bool took = requireBinderTakes(globalObject, binder, fetch.key, res, &identity);
        RETURN_IF_EXCEPTION(scope, {});
        if (took)
            RELEASE_AND_RETURN(scope, JSSourceCode::create(vm, requiredCommonJSModuleSource(fetch.key)));
    }
    JSValue data = dataModuleSource(globalObject, source, fetch.key);
    RETURN_IF_EXCEPTION(scope, {});
    if (data)
        return data;
    auto provider = Zig::SourceProvider::create(globalObject, source);
    provider->setLoadIdentity(fetch.tableId, text);
    RELEASE_AND_RETURN(scope, JSSourceCode::create(vm, SourceCode(WTF::move(provider))));
}

// The module type of a key's text that no user hook decided on, as Bun's own load of its plain path gives it. Bun's own
// require, and Bun's own import while user code holds a plugin registration (Bun__hasUserPlugins) or in a synchronous
// load (a require of an ES module), compile the file on the JS thread, which gives it the module type of its
// extension. Bun's own state decides the rest (BunLoader__transpileKeyed).
static KeyedModuleType keyedModuleTypeOf(Zig::GlobalObject* globalObject, const KeyedFetch& fetch)
{
    bool onThread = fetch.require || globalObject->vm().m_synchronousModuleQueue || Bun__hasUserPlugins(globalObject);
    return onThread ? KeyedModuleType::Path : KeyedModuleType::Package;
}

// Whether the key's JavaScript entry, which a `require` provides an ES module to, takes the source: the module loader
// gives a source only to a New entry (provideFetch).
bool requireEntryTakes(Zig::GlobalObject* globalObject, const String& key)
{
    auto* entry = globalObject->moduleLoader()->getRegisteredMayBeNull(Identifier::fromString(globalObject->vm(), key), ScriptFetchParameters::Type::JavaScript);
    return !entry || entry->status() == ModuleRegistryEntry::Status::New;
}

// What Bun's own `require` of the key's file makes of `res` for `target` (requireTranspiledSource), under the key, as
// text number `text` of Bun's own read of the file.
static JSValue continueRequire(Zig::GlobalObject* globalObject, const KeyedFetch& fetch, ErrorableResolvedSource& res, unsigned text, JSCommonJSModule* target)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    LoadTextIdentity identity { fetch.tableId, text, true, &fetch.file };
    RELEASE_AND_RETURN(scope, requireTranspiledSource<false>(globalObject->bunVM(), vm, globalObject, globalObject->moduleLoader(), &res, target, fetch.key, jsString(vm, fetch.key), nullptr, &identity, scope));
}

// What an import's CommonJS text gives Bun's require cache once a record of its own takes it (createCommonJSModule):
// a new record of the key, or the text of `held`, the record of the `require` whose own fetch this is (takesText). A
// throw of `table.compiled` after that fails the import as a throw of `load` before it does, so the import takes back
// just that: the new record leaves the cache if the cache still holds it, and `held` gets back what it had before the
// text. Anything else, such as a value that the callback put in the cache, stays.
class ImportTextUndo {
public:
    explicit ImportTextUndo(JSCommonJSModule* held)
        : m_held(held)
    {
        if (!held)
            return;
        m_fromOwnRead = held->fromOwnRead;
        m_ignoreESModuleAnnotation = held->ignoreESModuleAnnotation;
        m_keyedTextTableId = held->m_keyedTextTableId;
        m_keyedTextKey = held->m_keyedTextKey;
    }

    // With the callback's throw pending in `scope`: `made` is the record that the text made, null where it went to
    // `held`.
    void takeBack(Zig::GlobalObject* globalObject, ThrowScope& scope, JSString* key, JSCommonJSModule* made) const
    {
        auto& vm = globalObject->vm();
        JSValue exception = scope.exception();
        if (vm.hasPendingTerminationException()) [[unlikely]]
            return;
        (void)scope.tryClearException();
        if (m_held) {
            m_held->sourceCode = SourceCode();
            m_held->fromOwnRead = m_fromOwnRead;
            m_held->ignoreESModuleAnnotation = m_ignoreESModuleAnnotation;
            m_held->m_keyedTextTableId = m_keyedTextTableId;
            m_held->m_keyedTextKey = m_keyedTextKey;
        } else {
            JSValue current = globalObject->requireMap()->get(globalObject, key);
            RETURN_IF_EXCEPTION(scope, );
            if (current == JSValue(made)) {
                globalObject->requireMap()->remove(globalObject, key);
                RETURN_IF_EXCEPTION(scope, );
            }
            if (made) {
                String keyString = key->value(globalObject);
                RETURN_IF_EXCEPTION(scope, );
                globalObject->m_loadTables.clearOwnModuleIf(keyString, made);
            }
        }
        scope.throwException(globalObject, exception);
    }

private:
    JSCommonJSModule* m_held;
    bool m_fromOwnRead { false };
    bool m_ignoreESModuleAnnotation { false };
    uint64_t m_keyedTextTableId { 0 };
    String m_keyedTextKey;
};

// Compiles `read`, the JavaScript-family text that Bun's own read of the plain path of `fetch.key` gave with `loader`,
// under the key as its text number `text` (0: the key's next number, which it takes once it compiled), and tells
// `table.compiled` of it, by the request's path, once it compiled and its entry takes it: a fetch's own entry, an
// import's CommonJS module only where the text goes to a record of its own (takesText), a `require`'s record for a
// CommonJS module, or the key's JavaScript entry for a `require`'s ES module (requireEntryTakes). The own fetch of a
// `require` whose entry's record the module loader is making (LoadTables::recordInMaking) gives an ES module that no
// entry takes: that `require` binds the entry. An import's record is made before the report, so a `require` of the key
// from `table.compiled` meets it, as Bun's own require meets the record that an import made, and a throw of the report
// takes it back (ImportTextUndo). Given `target`, the `require` goes on with the text as Bun's own `require` of the
// file does.
static JSValue compileReadText(Zig::GlobalObject* globalObject, const KeyedFetch& fetch, JSObject* table, unsigned text, BunString& read, BunLoaderType loader, JSCommonJSModule* target)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    String source = read.transferToWTFString();
    EncodedSlice slice = Zig::toEncodedSlice(source.impl());
    KeyedModuleType type = keyedModuleTypeOf(globalObject, fetch);
    ErrorableResolvedSource res;
    String written;
    transpileKeyedText(globalObject, fetch.key, &fetch.file, fetch.tableId, fetch.referrer, slice, loader, res, type, fetch.type, &written);
    RETURN_IF_EXCEPTION(scope, {});
    bool commonJS = res.success && res.result.value.isCommonJSModule;
    if (commonJS && !target) {
        JSString* key = jsString(vm, fetch.key);
        auto* held = requiredCommonJSModule(globalObject, key);
        RETURN_IF_EXCEPTION(scope, {});
        bool takes = !held || takesText(held, Bun::textBinder(globalObject, fetch.binder));
        if (takes && !text)
            text = globalObject->m_loadTables.nextText(fetch.tableId, fetch.key);
        ImportTextUndo undo(held);
        JSValue code = sourceCodeOf(globalObject, fetch, res, text, key);
        RETURN_IF_EXCEPTION(scope, {});
        if (takes) {
            auto* made = held ? nullptr : requiredCommonJSModule(globalObject, key);
            RETURN_IF_EXCEPTION(scope, {});
            callCompiled(globalObject, table, fetch.key, text, jsString(vm, source), "import"_s, loader);
            if (scope.exception()) [[unlikely]] {
                undo.takeBack(globalObject, scope, key, made);
                return {};
            }
            keepWrittenSpecifiers(globalObject, fetch.key, fetch.tableId, WTF::move(written));
        }
        return code;
    }
    bool entryTakes = fetch.require ? requireEntryTakes(globalObject, fetch.key) : !fetch.binder || !globalObject->m_loadTables.recordInMaking(fetch.key);
    if (res.success && (commonJS || entryTakes)) {
        if (!text)
            text = globalObject->m_loadTables.nextText(fetch.tableId, fetch.key);
        callCompiled(globalObject, table, fetch.key, text, jsString(vm, source), target ? "require"_s : "import"_s, loader);
        RETURN_IF_EXCEPTION(scope, {});
        keepWrittenSpecifiers(globalObject, fetch.key, fetch.tableId, WTF::move(written));
    }
    if (target)
        RELEASE_AND_RETURN(scope, continueRequire(globalObject, fetch, res, text, target));
    RELEASE_AND_RETURN(scope, sourceCodeOf(globalObject, fetch, res, text, nullptr));
}

static JSValue loadPlainPath(Zig::GlobalObject* globalObject, const KeyedFetch& fetch, JSObject* table, unsigned text, JSCommonJSModule* target)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    BunString key = Bun::toString(fetch.key);
    BunString referrer = Bun::toString(fetch.referrer);
    bool require = target || Bun::fileReadBinder(globalObject, fetch.binder);

    BunLoaderType loader = BunLoaderTypeNone;
    BunString read = Zig::BunStringEmpty;
    ErrorableResolvedSource readResult;
    int32_t outcome = BunLoader__readKeyedFile(globalObject, &fetch.file, nullptr, require, &loader, &read, &readResult);
    RETURN_IF_EXCEPTION(scope, {});
    if (outcome == readFailed) {
        Zig::throwException(scope, readResult.result.err, globalObject);
        return {};
    }
    if (outcome == requireHandler) {
        if (target)
            RELEASE_AND_RETURN(scope, continueRequire(globalObject, fetch, readResult, text, target));
        RELEASE_AND_RETURN(scope, sourceCodeOf(globalObject, fetch, readResult, text, nullptr));
    }
    if (outcome != readJavaScript) {
        ErrorableResolvedSource res;
        BunLoader__transpileFile(globalObject, &key, &fetch.file, &referrer, nullptr, loader, &res);
        RETURN_IF_EXCEPTION(scope, {});
        if (target)
            RELEASE_AND_RETURN(scope, continueRequire(globalObject, fetch, res, text, target));
        RELEASE_AND_RETURN(scope, sourceCodeOf(globalObject, fetch, res, text, nullptr));
    }
    RELEASE_AND_RETURN(scope, compileReadText(globalObject, fetch, table, text, read, loader, target));
}

JSValue compileSelectedTypedText(Zig::GlobalObject* globalObject, const String& key, ResolvedFile&& file, const String& referrer, const String& type, uint64_t tableId, BunString& read, BunLoaderType loader, JSCommonJSModule* target)
{
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    auto& tables = globalObject->m_loadTables;
    JSObject* table = tables.objectOfId(tableId);
    if (!table) {
        throwException(globalObject, scope, createError(globalObject, makeString("The load of "_s, key, " was dropped during its require"_s)));
        return {};
    }
    KeyedFetch fetch { key, WTF::move(file), referrer, type, tableId, true, nullptr, false, tables.nextOrder(), nullptr };
    RELEASE_AND_RETURN(scope, compileReadText(globalObject, fetch, table, 0, read, loader, target));
}

template<bool allowPromise>
JSValue serveTypedDecision(Zig::GlobalObject* globalObject, const String& keyString, const ResolvedFile* file, const String& referrerString, uint64_t tableId, const CheckedAnswer& decision, JSCommonJSModule* target, JSCommonJSModule* binder)
{
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    BunString key = Bun::toString(keyString);
    BunString referrer = Bun::toString(referrerString);
    KeyedText keyed { keyString, file, tableId, 0, target ? "require"_s : "import"_s, KeyedModuleType::Text, referrerString, !target || requireEntryTakes(globalObject, keyString), binder };
    bool javaScript = decision.checked.type == OnLoadResultTypeCode && isJavaScriptLoader(decision.checked.value.sourceText.loader);
    JSValue served = serveAnswer<allowPromise>(globalObject, decision, { &key, &referrer, target, javaScript ? &keyed : nullptr });
    RETURN_IF_EXCEPTION(scope, {});
    RELEASE_AND_RETURN(scope, target ? requireResultOf(globalObject, served, target) : served);
}

template JSValue serveTypedDecision<false>(Zig::GlobalObject*, const String&, const ResolvedFile*, const String&, uint64_t, const CheckedAnswer&, JSCommonJSModule*, JSCommonJSModule*);
template JSValue serveTypedDecision<true>(Zig::GlobalObject*, const String&, const ResolvedFile*, const String&, uint64_t, const CheckedAnswer&, JSCommonJSModule*, JSCommonJSModule*);

static JSValue compileTypedFile(Zig::GlobalObject* globalObject, const KeyedFetch& fetch, JSObject* table, JSCommonJSModule* target)
{
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    auto& vm = globalObject->vm();
    BunString key = Bun::toString(fetch.key);
    BunString referrer = Bun::toString(fetch.referrer);
    BunString type = Bun::toString(fetch.type);
    BunLoaderType loader = BunLoaderTypeNone;
    BunString read = Zig::BunStringEmpty;
    ErrorableResolvedSource readResult;
    int32_t outcome = BunLoader__readKeyedFile(globalObject, &fetch.file, &type, !!target, &loader, &read, &readResult);
    RETURN_IF_EXCEPTION(scope, {});
    if (outcome == readFailed) {
        Zig::throwException(scope, readResult.result.err, globalObject);
        return {};
    }
    if (outcome == requireHandler)
        RELEASE_AND_RETURN(scope, continueRequire(globalObject, fetch, readResult, 0, target));
    if (outcome == readJavaScript)
        RELEASE_AND_RETURN(scope, compileReadText(globalObject, fetch, table, 0, read, loader, target));
    JSModuleLoader* moduleLoader = target ? Bun::moduleLoaderOf(globalObject, scope, target->moduleGraph()) : nullptr;
    RETURN_IF_EXCEPTION(scope, {});
    ErrorableResolvedSource res;
    BunLoader__transpileFile(globalObject, &key, &fetch.file, &referrer, &type, loader, &res);
    RETURN_IF_EXCEPTION(scope, {});
    if (target) {
        RELEASE_AND_RETURN(scope, requireTranspiledSource<false>(globalObject->bunVM(), vm, globalObject, moduleLoader, &res, target, fetch.key, jsString(vm, fetch.key), &type, nullptr, scope));
    }
    RELEASE_AND_RETURN(scope, sourceCodeOf(globalObject, fetch, res, 0, nullptr));
}

// A typed request of a key of a live table gets, under the key, what Bun's own import, or given `target` its own
// `require`, of the key's plain path with that type gives. `load` is not asked, since what it answers is the module of
// the key's untyped request. The user's hooks' decision is served in full, before any registry check; its
// JavaScript-family code is a text of the load, told to `table.compiled` with `by` naming the request once the entry
// that gets it takes it, which a `require`'s entry, the key's JavaScript one, does only while New. With none, a
// `require` meets Bun's registry check first, and the file is read with the type: a JavaScript-family one compiled
// under the key, any other delivered as Bun delivers a typed file to its import or its `require`.
template<bool allowPromise>
static JSValue serveTypedRequest(Zig::GlobalObject* globalObject, const KeyedFetch& fetch, LoadTables::Table* table, const CheckedAnswer* decision, JSCommonJSModule* target)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    if (decision)
        RELEASE_AND_RETURN(scope, serveTypedDecision<allowPromise>(globalObject, fetch.key, &fetch.file, fetch.referrer, fetch.tableId, *decision, target, fetch.binder));
    auto* loader = globalObject->moduleLoader();
    Identifier keyIdentifier = Identifier::fromString(vm, fetch.key);
    if (target) {
        auto* entry = loader->registryEntry(keyIdentifier);
        if (entry && entry->status() >= ModuleRegistryEntry::Status::Fetched)
            return jsNumber(-1);
    }
    RELEASE_AND_RETURN(scope, compileTypedFile(globalObject, fetch, table->object.get(), target));
}

static ScriptFetchParameters::Type fetchTypeOf(const String& type)
{
    if (type.isNull())
        return ScriptFetchParameters::Type::JavaScript;
    if (type == "json"_s)
        return ScriptFetchParameters::Type::JSON;
    if (type == "webassembly"_s)
        return ScriptFetchParameters::Type::WebAssembly;
    return ScriptFetchParameters::Type::HostDefined;
}

// Whether an import of a key that a load made, which no hook decides, reads the file for itself where Bun's require
// cache holds `record` for the key, as Bun's own import of a file that a `require` loaded does: for Bun's own read of the
// file (JSCommonJSModule::fromOwnRead), for a record that Bun's own `require` placed and that neither ran a body nor got
// a text or exports from Bun (hasNoBody), whatever user code set `module.loaded` to, and for one that user code marked
// not loaded and that holds no text, which Bun's own import evaluates again. Any other record answers the import.
static bool readsFileForItself(const JSCommonJSModule* record)
{
    return record->fromOwnRead || hasNoBody(record) || (!record->hasEvaluated && record->sourceCode.isNull());
}

// A record of the key, or undefined for none, in place of a source (supersedingRecord). The module loader takes it as
// a fetch that provides nothing only in a promise: fetchESMSourceCode puts the asynchronous queue's every value in one,
// and the synchronous queue takes nothing else but a source (Zig::GlobalObject::moduleLoaderFetch).
template<bool allowPromise>
static JSValue inPlaceOfSource(Zig::GlobalObject* globalObject, JSValue value)
{
    if constexpr (!allowPromise) {
        if (value.isUndefined() || value.inherits<JSC::AbstractModuleRecord>()) {
            auto& vm = globalObject->vm();
            auto* promise = JSPromise::create(vm, globalObject->promiseStructure());
            promise->fulfill(vm, value);
            return promise;
        }
    }
    return value;
}

static bool keepsOwnDecision(Zig::GlobalObject* globalObject, const KeyedFetch& fetch)
{
    if (!fetch.type.isNull() || !fetch.lease || !fetch.lease->captured())
        return false;
    auto* captured = fetch.lease->entry();
    return !captured || captured != globalObject->moduleLoader()->getRegisteredMayBeNull(Identifier::fromString(globalObject->vm(), fetch.key), ScriptFetchParameters::Type::JavaScript);
}

// Whether Bun's own read of the key's plain path gives CommonJS, the only result for which Bun's own import binds a
// module that its require cache holds for the file (createCommonJSModule): a data file or an ES module is its own
// module. Nothing of this read is kept or told to the table.
static bool readGivesCommonJS(Zig::GlobalObject* globalObject, const KeyedFetch& fetch)
{
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    BunLoaderType loader = BunLoaderTypeNone;
    BunString read = Zig::BunStringEmpty;
    ErrorableResolvedSource readResult;
    int32_t outcome = BunLoader__readKeyedFile(globalObject, &fetch.file, nullptr, false, &loader, &read, &readResult);
    RETURN_IF_EXCEPTION(scope, false);
    if (outcome != readJavaScript)
        return false;
    String source = read.transferToWTFString();
    ErrorableResolvedSource res;
    String written;
    transpileKeyedText(globalObject, fetch.key, &fetch.file, fetch.tableId, fetch.referrer, Zig::toEncodedSlice(source.impl()), loader, res, keyedModuleTypeOf(globalObject, fetch), fetch.type, &written);
    RETURN_IF_EXCEPTION(scope, false);
    return res.success && res.result.value.isCommonJSModule;
}

// Contract (loader.d.ts TableAnswer): pre-table reuse of a made key's record needs the load's current own module. A
// take is a table's CommonJS answer to a `require`, which makes a CommonJS module, so it selects the cache module, or
// Bun's own keyed read under load's text number when the cache is empty, only for a fetch that no user hook decided; an
// import that a hook holds takes its hook's answer. The load's current own record that stands when a decided import
// settles answers, also once that import's registry entry is gone: no plugin can remove the entry and leave the record.
static std::optional<JSValue> supersedingRecord(Zig::GlobalObject* globalObject, const KeyedFetch& fetch, const CheckedAnswer* decision, bool commonJSAnswer, bool* ownRead = nullptr)
{
    if (fetch.require || fetch.binder)
        return std::nullopt;
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    std::optional<JSValue> superseding;
    auto* entry = fetch.lease && fetch.lease->captured()
        ? fetch.lease->entry()
        : globalObject->moduleLoader()->getRegisteredMayBeNull(Identifier::fromString(vm, fetch.key), fetchTypeOf(fetch.type));
    if (entry && entry->status() > ModuleRegistryEntry::Status::Fetching) {
        // A record in place of a source is one the loader provides nothing for (moduleLoadTopSettled), given in a
        // promise (fetchKeyedSource).
        auto* record = entry->record();
        superseding = record ? JSValue(record) : jsUndefined();
    } else if (commonJSAnswer && !decision && fetch.lease && fetch.lease->take()) {
        if (ownRead) {
            auto* required = requiredCommonJSModule(globalObject, jsString(vm, fetch.key));
            RETURN_IF_EXCEPTION(scope, std::nullopt);
            if (!required) {
                *ownRead = true;
                return std::nullopt;
            }
        }
        superseding = JSValue(JSSourceCode::create(vm, requiredCommonJSModuleSource(fetch.key)));
    } else if (!commonJSAnswer && !fetch.refetchOwned && fetch.type.isNull() && globalObject->m_loadTables.isOwnedKey(fetch.key)) {
        auto* required = requiredCommonJSModule(globalObject, jsString(vm, fetch.key));
        RETURN_IF_EXCEPTION(scope, std::nullopt);
        if (required && required->decidedUnmadeAt <= fetch.began && globalObject->m_loadTables.isLoadsOwnModule(fetch.key, required) && (decision || !readsFileForItself(required)))
            superseding = JSValue(JSSourceCode::create(vm, requiredCommonJSModuleSource(fetch.key)));
    } else if (!commonJSAnswer && !fetch.refetchOwned && fetch.type.isNull() && !decision && fetch.placedBeforeFetch && !globalObject->m_loadTables.isOwnedKey(fetch.key)) {
        auto* required = requiredCommonJSModule(globalObject, jsString(vm, fetch.key));
        RETURN_IF_EXCEPTION(scope, std::nullopt);
        if (required && !required->placedByRequire) {
            bool commonJS = readGivesCommonJS(globalObject, fetch);
            RETURN_IF_EXCEPTION(scope, std::nullopt);
            if (commonJS)
                superseding = JSValue(JSSourceCode::create(vm, requiredCommonJSModuleSource(fetch.key)));
        }
    }
    if (!superseding || !decision)
        return superseding;
    BunString key = Bun::toString(fetch.key);
    BunString referrer = Bun::toString(fetch.referrer);
    serveAnswer<false>(globalObject, *decision, { &key, &referrer, nullptr, nullptr });
    RETURN_IF_EXCEPTION(scope, std::nullopt);
    // Bun's own import reads an object answer's exports when it makes that answer's module record; where the made
    // key's live CommonJS record supersedes the fetch, its bridge stands in for that record and reads them then.
    if (decision->checked.type == OnLoadResultTypeObject && dynamicDowncast<JSSourceCode>(*superseding))
        RELEASE_AND_RETURN(scope, JSValue(requiredCommonJSModuleSourceReadingAnswer(globalObject, fetch.key, decision->checked.value.object.getObject())));
    return superseding;
}

// The keyed module of an untyped request once the user's hooks answered `decision` (null: none did): `table.load` is
// asked with that answer, the text's number and the record of the `require` whose fetch reads the file: the request's
// target, or the binder that reads (fileReadBinder). It is null for an import, and for the fetch by which a `require`
// that a hook decided binds the import entry, which does not read, also where that fetch settles a pending answer
// (loadSettled). Bun serves its answer as it serves a hook's answer for the request's target, or for null the decision,
// or with none either its own read of the key's plain path (loadPlainPath), unless a record supersedes an import's
// fetch once `load` answered (supersedingRecord). A load's text with no decision gets the module type that Bun's own
// load of the plain path gives (keyedModuleTypeOf); with a decision, a text is a hook's text, whose contents decide.
// `table.compiled` is told of no text that `load` answered, and of a decision that `load` forwards, unchanged or by a
// null answer, with `by` naming Bun's path that compiles it: `require`'s, which a request with a CommonJS target takes,
// or else import's. A `bodyThrew` answer is read before any other: it fails an import's record with the body's throw,
// which the module loader keeps for the key, and is thrown for a `require`'s fetch.
template<bool allowPromise>
static JSValue loadUnderTable(Zig::GlobalObject* globalObject, const KeyedFetch& fetch, LoadTables::Table* table, const CheckedAnswer* decision, JSCommonJSModule* target)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    unsigned text = table->nextText(fetch.key);
    // `load` may drop the table, so nothing below reads it but through this object.
    JSObject* tableObject = table->object.get();

    MarkedArgumentBuffer arguments;
    arguments.append(jsString(vm, fetch.key));
    arguments.append(decision ? decision->answer : jsNull());
    arguments.append(jsNumber(text));
    JSCommonJSModule* record = target ? target : Bun::fileReadBinder(globalObject, fetch.binder);
    arguments.append(record ? JSValue(record) : jsNull());
    ASSERT(!arguments.hasOverflowed());
    JSValue answer = callLoadTable(globalObject, tableObject, "load"_s, arguments);
    RETURN_IF_EXCEPTION(scope, {});
    if (auto* threw = dynamicDowncast<JSBodyThrew>(answer)) {
        // A `require`'s fetch, its own or one that binds an import's entry, throws to that `require` alone, as Bun's own
        // body throws in the `require`'s module; an import's entry that the `require` would bind goes on with its own
        // fetch.
        if (target || fetch.binder) {
            throwException(globalObject, scope, threw->value());
            return {};
        }
        globalObject->m_loadTables.recordMadeKey(fetch.key);
        return bodyThrewSource(globalObject, fetch.key, threw->value());
    }
    std::optional<CheckedAnswer> owned;
    const CheckedAnswer* served = decision;
    if (!answer.isUndefinedOrNull()) {
        BunLoaderType defaultLoader = decision ? BunLoaderTypeNone : BunLoader__fileDefaultLoader(globalObject, &fetch.file);
        served = checkTableAnswer(globalObject, fetch.file.path.toWTFString(), answer, decision, owned, true, defaultLoader);
        RETURN_IF_EXCEPTION(scope, {});
    }
    bool commonJSAnswer = served && served != decision && served->checked.type == OnLoadResultTypeCommonJS;
    bool ownRead = false;
    auto superseding = supersedingRecord(globalObject, fetch, decision, commonJSAnswer, &ownRead);
    RETURN_IF_EXCEPTION(scope, {});
    if (superseding)
        return *superseding;
    if (!served || ownRead)
        RELEASE_AND_RETURN(scope, loadPlainPath(globalObject, fetch, tableObject, text, target));
    bool forwarded = served == decision;
    ASCIILiteral report = forwarded ? (fetch.require ? "require"_s : "import"_s) : ASCIILiteral();
    bool entryTakes = !forwarded || !fetch.require || requireEntryTakes(globalObject, fetch.key);
    KeyedText keyed { fetch.key, &fetch.file, fetch.tableId, text, report, decision ? KeyedModuleType::Text : keyedModuleTypeOf(globalObject, fetch), fetch.referrer, entryTakes, fetch.binder };
    BunString key = Bun::toString(fetch.key);
    BunString referrer = Bun::toString(fetch.referrer);
    JSValue result = serveAnswer<allowPromise>(globalObject, *served, { &key, &referrer, target, &keyed });
    RETURN_IF_EXCEPTION(scope, {});
    if (commonJSAnswer && target && result == JSValue(target)) {
        auto order = globalObject->m_loadTables.nextOrder();
        auto* entry = globalObject->moduleLoader()->getRegisteredMayBeNull(Identifier::fromString(vm, fetch.key), ScriptFetchParameters::Type::JavaScript);
        globalObject->m_keyedFetchIndex->took(entry, fetch.key, order);
    }
    // A table's own answer installs the key's record, which every later request meets as a made key's; an answer
    // that Bun refuses or that does not compile installs none.
    auto* promise = result ? dynamicDowncast<JSPromise>(result) : nullptr;
    if (served != decision && (!promise || promise->status() != JSPromise::Status::Rejected))
        globalObject->m_loadTables.recordMadeKey(fetch.key);
    return result;
}

static JSValue loadSettled(Zig::GlobalObject* globalObject, const KeyedFetch& fetch, JSValue value)
{
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    CheckedAnswer decision = settleUserHooks(globalObject, fetch.file.path.toWTFString(), value);
    RETURN_IF_EXCEPTION(scope, {});
    bool ownDecision = keepsOwnDecision(globalObject, fetch);
    auto superseding = supersedingRecord(globalObject, fetch, &decision, false);
    RETURN_IF_EXCEPTION(scope, {});
    if (superseding)
        return *superseding;
    if (auto* table = (ownDecision || fetch.placedBeforeFetch) ? nullptr : globalObject->m_loadTables.tableOfId(fetch.tableId)) {
        if (!fetch.type.isNull())
            RELEASE_AND_RETURN(scope, serveTypedRequest<false>(globalObject, fetch, table, &decision, nullptr));
        RELEASE_AND_RETURN(scope, loadUnderTable<false>(globalObject, fetch, table, &decision, nullptr));
    }
    BunString key = Bun::toString(fetch.key);
    BunString referrer = Bun::toString(fetch.referrer);
    RELEASE_AND_RETURN(scope, serveAnswer<false>(globalObject, decision, { &key, &referrer, nullptr, nullptr }));
}

} // namespace KeyedLoad

using namespace KeyedLoad;

void markDecidedUnmade(Zig::GlobalObject* globalObject, JSCommonJSModule* record, const String& key, bool untyped)
{
    auto& tables = globalObject->m_loadTables;
    if (!tables.isOwnedKey(key))
        record->decidedUnmadeAt = tables.nextOrder();
    else if (untyped)
        tables.recordOwnModule(key, record);
}

void transpileKeyedText(Zig::GlobalObject* globalObject, const String& key, const ResolvedFile* file, uint64_t tableId, const String& referrer, const EncodedSlice& source, BunLoaderType loader, ErrorableResolvedSource& res, KeyedModuleType moduleType, const String& typeAttribute, String* written)
{
    ASSERT(file || moduleType == KeyedModuleType::Text);
    BunString keyZ = Bun::toString(key);
    BunString referrerZ = Bun::toString(referrer);
    BunString typeZ = Bun::toString(typeAttribute);
    BunString found = Zig::BunStringEmpty;
    BunLoader__transpileKeyed(globalObject, &keyZ, file, &referrerZ, &source, loader, static_cast<int32_t>(moduleType), typeAttribute.isNull() ? nullptr : &typeZ, &res, &found);
    if (written) {
        *written = found.transferToWTFString();
        return;
    }
    keepWrittenSpecifiers(globalObject, key, tableId, found.transferToWTFString());
}

ResolvedFile resolveFile(Zig::GlobalObject* globalObject, const String& key, bool require)
{
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    BunString keyZ = Bun::toString(key);
    ResolvedFile file;
    EncodedJSValue failure {};
    BunLoader__resolveFile(globalObject, &keyZ, require, &file, &failure);
    RETURN_IF_EXCEPTION(scope, {});
    return file;
}

LoadTables::LoadTables()
{
    static std::atomic<uint64_t> lastRealm { 0 };
    m_realm = ++lastRealm;
}
LoadTables::~LoadTables() = default;

size_t LoadTables::madeQueryStart(const String& key) const
{
    size_t last = key.reverseFind('?');
    if (last == notFound || !m_registeredQueries.contains(key.substring(last + 1)))
        return notFound;
    return last;
}

void LoadTables::recordMadeKey(const String& key)
{
    size_t last = madeQueryStart(key);
    if (last == notFound)
        return;
    if (last != key.find('?'))
        m_madeKeys.add(key, static_cast<unsigned>(last));
    if (!m_virtualKeys.contains(key))
        m_ownedKeys.add(key);
}

void LoadTables::recordOwnModule(const String& key, JSCommonJSModule* module)
{
    if (!module)
        return;
    m_ownModules.set(key, JSC::Weak<JSCommonJSModule>(module));
}

void LoadTables::clearOwnModuleIf(const String& key, const JSCommonJSModule* module)
{
    auto own = m_ownModules.find(key);
    if (own != m_ownModules.end() && own->value.get() == module)
        m_ownModules.remove(own);
}

bool LoadTables::isLoadsOwnModule(const String& key, const JSCommonJSModule* record)
{
    if (!record || loaderFault(LoaderFault::ImportOwnModule))
        return false;
    auto own = m_ownModules.find(key);
    if (own == m_ownModules.end())
        return false;
    auto* module = own->value.get();
    // No weak handle owner removes the entry of a collected module, so a lookup that finds one drops it.
    if (!module) {
        m_ownModules.remove(own);
        return false;
    }
    return module == record;
}

bool LoadTables::isFileKey(const String& key, std::span<const String> resolvingQueries) const
{
    if (!isAbsolutePath(key))
        return false;
    size_t query = queryStart(key);
    if (query == notFound)
        return false;
    String keyQuery = key.substring(query + 1);
    for (const auto& resolvingQuery : resolvingQueries) {
        if (resolvingQuery == keyQuery)
            return true;
    }
    return holds(keyQuery);
}

size_t LoadTables::queryStart(const String& key) const
{
    if (!m_pathArgument.isNull() && key == m_pathArgument)
        return notFound;
    if (!m_madeKeys.isEmpty()) {
        auto made = m_madeKeys.find(key);
        if (made != m_madeKeys.end())
            return made->value;
    }
    return key.find('?');
}

String LoadTables::plainPathOfKey(const String& key) const
{
    size_t query = queryStart(key);
    return query == notFound ? key : key.left(query);
}

String LoadTables::fileNameOfKey(const String& key) const
{
    return tableOfKey(key) ? plainPathOfKey(key) : key;
}

LoadTables::Table* LoadTables::tableOfKey(const String& key) const
{
    // A key such as `namespace:path?query`, which a plugin namespace serves, is Bun's own.
    if (!isAbsolutePath(key))
        return nullptr;
    size_t query = queryStart(key);
    if (query == notFound)
        return nullptr;
    return m_byQuery.get(key.substring(query + 1));
}

JSObject* LoadTables::objectOfKey(const String& key) const
{
    auto* table = tableOfKey(key);
    return table ? table->object.get() : nullptr;
}

uint64_t LoadTables::idOfKey(const String& key) const
{
    auto* table = tableOfKey(key);
    return table ? table->id : 0;
}

JSObject* LoadTables::objectOfId(uint64_t id) const
{
    auto* table = tableOfId(id);
    return table ? table->object.get() : nullptr;
}

Vector<String> LoadTables::queriesOfId(uint64_t id) const
{
    auto* table = tableOfId(id);
    return table ? table->queries : Vector<String>();
}

unsigned LoadTables::nextText(uint64_t id, const String& key)
{
    auto* table = tableOfId(id);
    return table ? table->nextText(key) : 0;
}

LoadTables::Table* LoadTables::tableOfId(uint64_t id) const
{
    for (const auto& table : m_tables) {
        if (table->id == id)
            return table.get();
    }
    return nullptr;
}

LoadTables::Table* LoadTables::tableOfBoundModuleKey(const String& key) const
{
    if (!key.startsWith(boundModulePrefix))
        return nullptr;
    auto id = parseInteger<uint64_t>(StringView(key).substring(boundModulePrefix.length()));
    return id ? tableOfId(*id) : nullptr;
}

uint64_t LoadTables::add(VM& vm, JSCell* owner, JSObject* object, Vector<String>&& queries)
{
    auto table = makeUnique<Table>();
    table->id = ++m_lastId;
    table->object.set(vm, owner, object);
    table->queries = WTF::move(queries);
    for (const auto& query : table->queries) {
        m_byQuery.set(query, table.get());
        m_registeredQueries.add(query);
    }
    uint64_t id = table->id;
    Locker locker { m_lock };
    m_tables.append(WTF::move(table));
    return id;
}

void LoadTables::drop(uint64_t id)
{
    for (size_t i = 0; i < m_tables.size(); ++i) {
        if (m_tables[i]->id != id)
            continue;
        for (const auto& query : m_tables[i]->queries)
            m_byQuery.remove(query);
        Locker locker { m_lock };
        m_tables.removeAt(i);
        return;
    }
}

std::optional<LoadTables::PendingImport> LoadTables::takePendingImport(const String& referrer)
{
    auto pending = std::exchange(m_pendingImport, std::nullopt);
    if (!pending || pending->referrer != referrer)
        return std::nullopt;
    return pending;
}

template<typename Visitor>
void LoadTables::visit(Visitor& visitor)
{
    m_plainTable.visit(visitor);
    visitor.append(m_stepReadStructure);
    visitor.append(m_bodyThrewStructure);
    visitor.append(m_ownedLoadStructure);
    visitor.append(m_ownedLoadPrototype);
    Locker locker { m_lock };
    for (auto& table : m_tables)
        visitor.append(table->object);
}

template void LoadTables::visit(AbstractSlotVisitor&);
template void LoadTables::visit(SlotVisitor&);

String resolvingSpecifier(const String& specifier)
{
    if (specifier.startsWith("file://"_s)) {
        URL url { specifier };
        if (url.isValid() && !url.isEmpty())
            return url.fileSystemPath();
    }
    return specifier;
}

bool runUserResolveHooks(Zig::GlobalObject* globalObject, const String& specifier, const String& importer, String& user)
{
    if (!Bun__hasPlugins(globalObject))
        return false;
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    BunString specifierZ = Bun::toString(specifier);
    BunString importerZ = Bun::toString(importer);
    BunString answer = Zig::BunStringEmpty;
    SetForScope routed { globalObject->m_loadTables.routedResolve(), true };
    int32_t hook = BunLoader__runOnResolve(globalObject, &specifierZ, &importerZ, &answer);
    RETURN_IF_EXCEPTION(scope, false);
    if (hook == fileAnswer || hook == otherNamespaceAnswer)
        user = answer.transferToWTFString();
    return hook == otherNamespaceAnswer;
}

std::optional<String> virtualModuleOfAnswer(Zig::GlobalObject* globalObject, const String& user, const String& importer)
{
    auto& plugins = globalObject->onLoadPlugins;
    return plugins.hasVirtualModules() ? plugins.resolveVirtualModule(user, importer) : std::nullopt;
}

bool servesVirtualModule(Zig::GlobalObject* globalObject, const String& key)
{
    auto& tables = globalObject->m_loadTables;
    if (tables.isVirtualKey(key))
        return true;
    auto& plugins = globalObject->onLoadPlugins;
    if (!plugins.hasVirtualModules() || !plugins.virtualModules->contains(key))
        return false;
    tables.recordVirtualKey(key);
    return true;
}

static String madeKeyHookPath(Zig::GlobalObject* globalObject, const String& key, bool require, std::optional<ResolvedFile>& file)
{
    if (!globalObject->m_loadTables.tableOfKey(key))
        return key;
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    if (!file) {
        file.emplace(resolveFile(globalObject, key, require));
        RETURN_IF_EXCEPTION(scope, {});
    }
    return file->path.toWTFString();
}

JSValue fetchRequiredRecord(Zig::GlobalObject* globalObject, JSString* specifier, const String& key, BunString* referrer, bool& ownRead, std::optional<ResolvedFile>& file, HookCallFailure* callFailure)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    auto* record = requiredCommonJSModule(globalObject, specifier);
    RETURN_IF_EXCEPTION(scope, {});
    if (!record)
        return {};
    bool ownModule = globalObject->m_loadTables.isLoadsOwnModule(key, record);
    String path = madeKeyHookPath(globalObject, key, false, file);
    RETURN_IF_EXCEPTION(scope, {});
    UserHooksAnswer user = askUserHooks(globalObject, path, callFailure);
    RETURN_IF_EXCEPTION(scope, {});
    // Where no hook answers, the import reads the file for itself, as Bun's own import does, for a record that is not
    // the load's own and for the load's own record that is no answer for it (readsFileForItself): a CommonJS result
    // takes the placed record, and any other file gets a module of its own.
    if (user.state == UserHooksAnswer::State::None && (!ownModule || readsFileForItself(record))) {
        ownRead = true;
        return {};
    }
    if (user.state == UserHooksAnswer::State::Pending) {
        // A pending or rejected answer of the user's hook is awaited, as Bun's own import awaits it; the record that
        // the cache holds once it settles decides.
        auto* continuation = JSNativeStdFunction::create(vm, globalObject, 1, String(), [path, key, referrer = referrer->toWTFString(), file = WTF::move(file)](JSGlobalObject* lexicalGlobalObject, CallFrame* callFrame) -> EncodedJSValue {
            auto* globalObject = defaultGlobalObject(lexicalGlobalObject);
            auto& vm = globalObject->vm();
            auto scope = DECLARE_THROW_SCOPE(vm);
            String hookPath = file ? file->path.toWTFString() : path;
            CheckedAnswer answer = settleUserHooks(globalObject, hookPath, callFrame->argument(0));
            RETURN_IF_EXCEPTION(scope, {});
            BunString referrerZ = Bun::toString(referrer);
            JSValue served = serveForLiveRecord(globalObject, answer, key, &referrerZ, false);
            RETURN_IF_EXCEPTION(scope, {});
            auto* current = requiredCommonJSModule(globalObject, jsString(vm, key));
            RETURN_IF_EXCEPTION(scope, {});
            if (!globalObject->m_loadTables.isLoadsOwnModule(key, current)) {
                // A `require` that finished the import's entry while the hook waited gave the entry its record.
                auto* entry = globalObject->moduleLoader()->getRegisteredMayBeNull(Identifier::fromString(vm, key), ScriptFetchParameters::Type::JavaScript);
                if (entry && entry->status() > ModuleRegistryEntry::Status::Fetching) {
                    auto* existing = entry->record();
                    return JSValue::encode(existing ? JSValue(existing) : jsUndefined());
                }
                return JSValue::encode(served);
            }
            if (answer.checked.type == OnLoadResultTypeObject)
                return JSValue::encode(requiredCommonJSModuleSourceReadingAnswer(globalObject, key, answer.checked.value.object.getObject()));
            return JSValue::encode(JSSourceCode::create(vm, requiredCommonJSModuleSource(key)));
        });
        RETURN_IF_EXCEPTION(scope, {});
        Strong<JSObject> keptContinuation(vm, continuation);
        auto* publicContinuation = wrapHook(globalObject, continuation, callLoadContinuation);
        RETURN_IF_EXCEPTION(scope, {});
        Strong<JSObject> keptPublicContinuation(vm, publicContinuation);
        JSObject* loaded = uncheckedDowncast<JSPromise>(user.promise)->then(globalObject, publicContinuation, jsUndefined());
        RETURN_IF_EXCEPTION(scope, {});
        if (auto* loadedPromise = dynamicDowncast<JSPromise>(loaded))
            return loadedPromise;
        RELEASE_AND_RETURN(scope, JSPromise::resolvedPromise(globalObject, loaded));
    }
    if (user.settled) {
        JSValue served = serveForLiveRecord(globalObject, *user.settled, key, referrer, false);
        RETURN_IF_EXCEPTION(scope, {});
        if (!ownModule)
            return served;
        // Bun's own import reads an object answer's exports when it makes that answer's module record; here the
        // bridge's record stands in for it, so the bridge reads them when it is made.
        if (user.settled->checked.type == OnLoadResultTypeObject)
            RELEASE_AND_RETURN(scope, requiredCommonJSModuleSourceReadingAnswer(globalObject, key, user.settled->checked.value.object.getObject()));
    }
    return JSSourceCode::create(vm, requiredCommonJSModuleSource(key));
}

static void throwAsyncModuleRequire(Zig::GlobalObject* globalObject, ThrowScope& scope, const String& path)
{
    throwTypeError(globalObject, scope, makeString("require() async module \""_s, path, "\" is unsupported. use \"await import()\" instead."_s));
}

void refusePendingRequire(Zig::GlobalObject* globalObject, JSPromise* answer, const String& id, const String& hookPath, BunString* referrer, JSValue originalSpecifier)
{
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    String messagePath = id;
    if (originalSpecifier && originalSpecifier.isString()) {
        String written = originalSpecifier.toWTFString(globalObject);
        RETURN_IF_EXCEPTION(scope, );
        if (written != id) {
            String query;
            if (!written.startsWith("file://"_s)) {
                size_t queryStart = globalObject->m_loadTables.queryStart(written);
                if (queryStart != notFound)
                    query = written.substring(queryStart);
            }
            messagePath = makeString(globalObject->m_loadTables.plainPathOfKey(id), query);
        }
    }
    BunString idZ = Bun::toString(id);
    bool v1Rule = loaderFault(LoaderFault::V1PlainPath);
    String plainPath = v1Rule ? globalObject->m_loadTables.plainPathOfKey(id) : String();
    BunString hookPathZ = Bun::toString(v1Rule ? plainPath : hookPath);
    BunLoaderType defaultLoader = loaderFault(LoaderFault::NoneLoader) ? BunLoaderTypeNone : Bun__getDefaultLoader(globalObject, &hookPathZ);
    // Nothing handles the promise this gives, as nothing handles the one Bun's own `require` gets (fetchCommonJSModule).
    handlePendingVirtualModuleResult(globalObject, answer, &idZ, referrer, false, defaultLoader);
    RETURN_IF_EXCEPTION(scope, );
    throwAsyncModuleRequire(globalObject, scope, messagePath);
}

bool requireRecordUnplaced(Zig::GlobalObject* globalObject, ModuleRegistryEntry* entry, JSCommonJSModule* target, const String& key)
{
    if (entry->status() != ModuleRegistryEntry::Status::Fetching)
        return false;
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSValue placed = globalObject->requireMap()->get(globalObject, jsString(vm, key));
    RETURN_IF_EXCEPTION(scope, false);
    return placed != JSValue(target);
}

JSValue requireImportedRecord(Zig::GlobalObject* globalObject, JSModuleLoader* loader, JSCommonJSModule* target, const String& key, BunString* referrer, JSValue originalSpecifier)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    Identifier identifier = Identifier::fromString(vm, key);
    auto* entry = loader->getRegisteredMayBeNull(identifier, ScriptFetchParameters::Type::JavaScript);
    if (!entry || entry->status() == ModuleRegistryEntry::Status::New || globalObject->m_loadTables.recordInMaking(key))
        return {};
    // A record whose module body threw answers no `require` (loader.d.ts registerLoad): requireLoadRecord serves it as
    // Bun's own `require`, so a hook's object answer is the require's own module and anything else throws the body's
    // error again.
    auto* cyclic = dynamicDowncast<CyclicModuleRecord>(entry->record());
    if (cyclic && cyclic->evaluationError() && !loaderFault(LoaderFault::M4Rethrows))
        return {};
    // requireLoadRecord then serves the `require`, decided or not, as it serves one of a key with no import entry.
    bool unplaced = requireRecordUnplaced(globalObject, entry, target, key);
    RETURN_IF_EXCEPTION(scope, {});
    if (unplaced)
        return {};
    Strong<ModuleRegistryEntry> captured(vm, entry);
    std::optional<ResolvedFile> file;
    String path = madeKeyHookPath(globalObject, key, true, file);
    RETURN_IF_EXCEPTION(scope, {});
    UserHooksAnswer user = askUserHooks(globalObject, path);
    RETURN_IF_EXCEPTION(scope, {});
    if (user.state == UserHooksAnswer::State::Pending) {
        scope.release();
        refusePendingRequire(globalObject, uncheckedDowncast<JSPromise>(user.promise), key, path, referrer, originalSpecifier);
        return {};
    }
    if (user.settled) {
        JSValue served = serveForLiveRecord(globalObject, *user.settled, key, referrer, true);
        RETURN_IF_EXCEPTION(scope, {});
        Strong<Unknown> kept(vm, served);
        if (loader->getRegisteredMayBeNull(identifier, ScriptFetchParameters::Type::JavaScript) != captured.get())
            RELEASE_AND_RETURN(scope, deliverRequireDecision(globalObject, target, key, kept.get(), true));
        target->decisionConsumed = true;
        target->bindsUnread = false;
        target->hooksUnmatched = false;
    } else {
        target->bindsUnread = true;
        target->hooksUnmatched = true;
    }
    return jsNumber(-1);
}

NativeResolution resolvePathAfterUserHooks(Zig::GlobalObject* globalObject, const String& specifier, const String& importer, const String& user, bool require, RequirePaths paths)
{
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    BunString specifierZ = Bun::toString(specifier);
    BunString importerZ = Bun::toString(importer);
    BunString userZ = Bun::toString(user);
    BunString queryZ = Zig::BunStringEmpty;
    ErrorableString res;
    SetForScope routed { globalObject->m_loadTables.routedResolve(), true };
    BunLoader__resolveAfterOnResolve(&res, globalObject, &specifierZ, &importerZ, &queryZ, user.isNull() ? nullptr : &userZ, require, paths ? paths->data() : nullptr, paths ? paths->size() : 0, !!paths);
    RETURN_IF_EXCEPTION(scope, {});
    NativeResolution result;
    if (!res.success) {
        result.failure.set(globalObject->vm(), JSValue::decode(res.result.err));
        return result;
    }
    result.query = queryZ.transferToWTFString();
    result.path = res.result.value.transferToWTFString();
    return result;
}

String resolveAfterUserHooks(Zig::GlobalObject* globalObject, const String& specifier, const String& importer, const String& user, bool require, RequirePaths paths)
{
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    auto resolved = resolvePathAfterUserHooks(globalObject, specifier, importer, user, require, paths);
    RETURN_IF_EXCEPTION(scope, {});
    if (resolved.failure) {
        Zig::throwException(scope, JSValue::encode(resolved.failure.get()), globalObject);
        return {};
    }
    return resolved.query.isEmpty() ? resolved.path : makeString(resolved.path, resolved.query);
}

bool isAnsweredFileKey(Zig::GlobalObject* globalObject, const String& key, std::span<const String> resolvingQueries)
{
    auto& tables = globalObject->m_loadTables;
    return tables.isFileKey(key, resolvingQueries) && !tables.isVirtualKey(key) && !registeredNameOfAnswer(globalObject, key);
}

void rejectMissingFileKey(Zig::GlobalObject* globalObject, const String& key, std::span<const String> resolvingQueries, const String& specifier, const String& importer, const String& user, bool require, RequirePaths paths, std::optional<NativeResolution>& request, std::optional<ResolvedFile>* resolved)
{
    if (!isAnsweredFileKey(globalObject, key, resolvingQueries))
        return;
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    BunString keyZ = Bun::toString(key);
    ResolvedFile file;
    EncodedJSValue failure {};
    FileResolution resolution = BunLoader__resolveFile(globalObject, &keyZ, require, &file, &failure);
    RETURN_IF_EXCEPTION(scope, );
    if (resolution != FileResolution::NotResolved) {
        if (resolved && resolution == FileResolution::Resolved)
            resolved->emplace(WTF::move(file));
        return;
    }
    request.emplace(resolvePathAfterUserHooks(globalObject, specifier, importer, user, require, paths));
    RETURN_IF_EXCEPTION(scope, );
    if (request->failure)
        Zig::throwException(scope, JSValue::encode(request->failure.get()), globalObject);
}

// `table.resolve(specifier, referrer, type, user, "import", site)` for one module request, about each specifier that
// the text wrote for it (`written`): the key they all answer, or null for Bun's own resolution.
static String askResolve(Zig::GlobalObject* globalObject, JSObject* tableObject, uint64_t tableId, const Vector<String>& written, const String& specifier, const String& referrer, const String& type, const String& user, JSValue site)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    String answered;
    for (size_t i = 0; i < written.size(); ++i) {
        MarkedArgumentBuffer arguments;
        arguments.append(jsString(vm, written[i]));
        arguments.append(jsString(vm, referrer));
        arguments.append(type.isNull() ? jsNull() : jsString(vm, type));
        arguments.append(user.isNull() ? jsNull() : jsString(vm, user));
        arguments.append(jsString(vm, String("import"_s)));
        arguments.append(site);
        ASSERT(!arguments.hasOverflowed());
        JSValue answer = callLoadTable(globalObject, tableObject, "resolve"_s, arguments);
        RETURN_IF_EXCEPTION(scope, {});
        String answerKey;
        if (!answer.isUndefinedOrNull()) {
            answerKey = keyOfResolveAnswer(globalObject, tableId, answer);
            RETURN_IF_EXCEPTION(scope, {});
        }
        // The written specifiers reach one module request, so they must reach one module.
        if (i && answerKey != answered) {
            throwTypeError(globalObject, scope, makeString("table.resolve must answer \""_s, written[0], "\" and \""_s, written[i], "\" alike: Bun links both as \""_s, specifier, "\""_s));
            return {};
        }
        answered = WTF::move(answerKey);
    }
    return answered;
}

// askResolve for a specifier that the referrer's record requests with two or more types. A throw from the table gives
// null, Bun's own resolution, which every such specifier got before the table was asked about it, so asking adds no
// failure; a termination goes on.
static String askResolveOrNull(Zig::GlobalObject* globalObject, JSObject* tableObject, uint64_t tableId, const Vector<String>& written, const String& specifier, const String& referrer, const String& type, const String& user, JSValue site)
{
    auto scope = DECLARE_TOP_EXCEPTION_SCOPE(globalObject->vm());
    String answered = askResolve(globalObject, tableObject, tableId, written, specifier, referrer, type, user, site);
    if (scope.exception()) {
        scope.clearExceptionExceptTermination();
        return {};
    }
    return answered;
}

// `path` with symlinks resolved, or `path` itself when that fails. FileSystem::realPath would crash on Linux: its
// std::filesystem::canonical frees the buffer that the C library's realpath allocated with the C library's malloc
// through the free of Bun's executable, which is mimalloc's there.
static String realPathOf(const String& path)
{
#if OS(WINDOWS)
    return FileSystem::realPath(path);
#else
    char resolved[PATH_MAX];
    if (!realpath(path.utf8().legacyCStringPointer(), resolved))
        return path;
    return String::fromUTF8(resolved);
#endif
}

static std::optional<Identifier> sharedAnswer(Zig::GlobalObject* globalObject, const String& key, const std::optional<ResolvedFile>& file, const String& path, const String& specifier, const String& referrer, const String& user, std::optional<NativeResolution>& request)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    if (!request)
        request.emplace(resolvePathAfterUserHooks(globalObject, specifier, referrer, user, false));
    RETURN_IF_EXCEPTION(scope, std::nullopt);
    if (request->failure)
        return Identifier::fromString(vm, idOfAnsweredKey(globalObject, key, file));
    if (isAbsolutePath(request->path) && realPathOf(file ? file->path.toWTFString() : path) == realPathOf(request->path))
        return Identifier::fromString(vm, idOfAnsweredKey(globalObject, key, file));
    return Identifier::fromString(vm, request->query.isEmpty() ? request->path : makeString(request->path, request->query));
}

std::optional<NativeResolution> resolveRequireUnderPaths(Zig::GlobalObject* globalObject, const String& key, const String& specifier, const String& importer, const String& user, std::span<const BunString> paths, std::optional<ResolvedFile>* resolved)
{
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    NativeResolution request = resolvePathAfterUserHooks(globalObject, specifier, importer, user, true, paths);
    RETURN_IF_EXCEPTION(scope, std::nullopt);
    if (request.failure) {
        Zig::throwException(scope, JSValue::encode(request.failure.get()), globalObject);
        return std::nullopt;
    }
    ResolvedFile file = resolveFile(globalObject, key, true);
    RETURN_IF_EXCEPTION(scope, std::nullopt);
    if (isAbsolutePath(request.path) && realPathOf(request.path) == realPathOf(file.path.toWTFString())) {
        if (resolved)
            resolved->emplace(WTF::move(file));
        return std::nullopt;
    }
    return WTF::move(request);
}

String idOfAnsweredKey(Zig::GlobalObject* globalObject, const String& key, const std::optional<ResolvedFile>& file)
{
    if (!file)
        return key;
    auto& tables = globalObject->m_loadTables;
    size_t query = tables.queryStart(key);
    ASSERT(query != notFound);
    String path = file->path.toWTFString();
    if (path.contains('?') || StringView(key).left(query) == path)
        return key;
    String id = makeString(path, StringView(key).substring(query));
    tables.recordMadeKey(id);
    return id;
}

std::optional<Identifier> resolveKeyedImport(Zig::GlobalObject* globalObject, JSModuleLoader* loader, JSValue specifierValue, JSValue referrerValue)
{
    if (!referrerValue.isString())
        return std::nullopt;
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    auto& tables = globalObject->m_loadTables;
    String referrer = referrerValue.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, std::nullopt);
    auto dynamicImport = tables.takePendingImport(referrer);
    auto* table = tables.tableOfKey(referrer);
    if (!table || tables.isVirtualKey(referrer) || moduleGraphOfLoader(globalObject, loader))
        return std::nullopt;
    uint64_t tableId = table->id;
    JSObject* tableObject = table->object.get();
    Vector<String> resolvingQueries = table->queries;

    String specifier = specifierValue.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, std::nullopt);
    std::optional<String> type = dynamicImport ? std::optional<String> { dynamicImport->type } : staticImportType(vm, loader, referrer, specifier);
    // JSC does not say which of the record's requests of the specifier resolves, so with two or more types the table is
    // asked with none.
    bool mixed = !type;
    if (mixed)
        type = String();

    // The table is asked about each specifier the text wrote for this request, which Bun's linker may have renamed. An
    // import() written with a string literal is found by its site in the text the key's table numbered last; any other,
    // such as a computed one, is asked about the specifier it passed.
    Vector<String> written { specifier };
    if (!dynamicImport) {
        if (auto perKey = table->writtenSpecifiers.find(referrer); perKey != table->writtenSpecifiers.end()) {
            if (auto forms = perKey->value.find(specifier); forms != perKey->value.end())
                written = forms->value;
        }
    } else if (auto& site = dynamicImport->site; site.text == table->texts.get(referrer)) {
        if (auto perKey = table->writtenDynamicSpecifiers.find(referrer); perKey != table->writtenDynamicSpecifiers.end()) {
            if (auto form = perKey->value.find(makeString(site.line, ':', site.column, '\0', specifier)); form != perKey->value.end())
                written = Vector<String> { form->value };
        }
    }

    // As Bun's own resolution reads it: a file URL as its path, and a build.module() or mock.module() name first.
    String resolving = resolvingSpecifier(specifier);
    if (globalObject->onLoadPlugins.hasVirtualModules()) {
        if (auto virtualModule = globalObject->onLoadPlugins.resolveVirtualModule(resolving, referrer))
            return Identifier::fromString(vm, *virtualModule);
    }

    String user;
    bool otherNamespace = runUserResolveHooks(globalObject, resolving, referrer, user);
    RETURN_IF_EXCEPTION(scope, std::nullopt);
    if (auto virtualModule = virtualModuleOfAnswer(globalObject, user, referrer))
        return Identifier::fromString(vm, *virtualModule);

    if (!otherNamespace) {
        String answerOf = makeString(*type, '\0', specifier, '\0', user);
        std::optional<String> key;
        // The user's hooks may have dropped the table, so it is found again by its id.
        if (!dynamicImport) {
            if (auto* live = tables.tableOfId(tableId)) {
                if (auto perKey = live->staticAnswers.find(referrer); perKey != live->staticAnswers.end()) {
                    if (auto known = perKey->value.find(answerOf); known != perKey->value.end())
                        key = known->value;
                }
            }
        }
        if (!key) {
            JSValue site = jsNull();
            if (dynamicImport) {
                JSObject* object = constructEmptyObject(globalObject);
                object->putDirect(vm, Identifier::fromString(vm, "text"_s), jsNumber(dynamicImport->site.text));
                object->putDirect(vm, Identifier::fromString(vm, "line"_s), jsNumber(dynamicImport->site.line));
                object->putDirect(vm, Identifier::fromString(vm, "column"_s), jsNumber(dynamicImport->site.column));
                site = object;
            }
            String answered = (mixed ? askResolveOrNull : askResolve)(globalObject, tableObject, tableId, written, specifier, tables.plainPathOfKey(referrer), *type, user, site);
            RETURN_IF_EXCEPTION(scope, std::nullopt);
            if (!dynamicImport) {
                if (auto* live = tables.tableOfId(tableId))
                    live->staticAnswers.add(referrer, HashMap<String, String>()).iterator->value.set(answerOf, answered);
            }
            key = WTF::move(answered);
        }
        if (key->isNull() && dynamicImport && loaderFault(LoaderFault::ImportNullToPlain)) [[unlikely]]
            return std::nullopt;
        if (!key->isNull()) {
            std::optional<NativeResolution> request;
            std::optional<ResolvedFile> file;
            rejectMissingFileKey(globalObject, *key, resolvingQueries.span(), resolving, referrer, user, false, {}, request, &file);
            RETURN_IF_EXCEPTION(scope, std::nullopt);
            if (!mixed) {
                return Identifier::fromString(vm, idOfAnsweredKey(globalObject, *key, file));
            }
            // A key of no file, such as a bound module's or a plugin namespace's, has no asset for a typed request, so
            // every request gets Bun's own resolution.
            String path = tables.plainPathOfKey(*key);
            if (isAbsolutePath(path))
                RELEASE_AND_RETURN(scope, sharedAnswer(globalObject, *key, file, path, resolving, referrer, user, request));
        }
    }

    // Bun's own resolution, from what the hooks answered; they ran once.
    String resolved = resolveAfterUserHooks(globalObject, resolving, referrer, user, false);
    RETURN_IF_EXCEPTION(scope, std::nullopt);
    return Identifier::fromString(vm, resolved);
}

KeyedDynamicImport::KeyedDynamicImport(Zig::GlobalObject* globalObject, JSModuleLoader* loader, String& referrer, const ScriptFetchParameters* parameters)
{
    auto& tables = globalObject->m_loadTables;
    auto* table = tables.hasTables() ? tables.tableOfKey(referrer) : nullptr;
    if (!table || tables.isVirtualKey(referrer) || moduleGraphOfLoader(globalObject, loader))
        return;
    LineColumn position;
    auto* provider = callerSourceProvider(globalObject->vm(), &position);
    // A text's number means something only to the table that numbered it, and a table's id is unique only in its
    // realm.
    auto* numbered = provider && provider->sourceURL() == referrer ? Zig::SourceProvider::withLoadIdentity(provider) : nullptr;
    if (numbered && numbered->m_loadRealm == tables.realm() && numbered->m_loadTableId == table->id) {
        position = stackTraceLineColumn(globalObject, *numbered, position);
        tables.setPendingImport({ referrer, importTypeOf(parameters), ImportSite { numbered->m_loadText, position.line, position.column } });
        m_tables = &tables;
        return;
    }
    referrer = tables.plainPathOfKey(referrer);
}

KeyedDynamicImport::~KeyedDynamicImport()
{
    if (m_tables)
        m_tables->clearPendingImport();
}

CheckedAnswer::CheckedAnswer(JSValue answer, OnLoadResult&& checked)
    : answer(answer)
    , checked(WTF::move(checked))
{
}

// Bun's validator's one read of `value`, an answer about `path`, which also gives the default loader of an answer with
// none; its refusal is thrown with its own error. A commonjs answer is accepted only from a load table (`loadTable`).
static CheckedAnswer validate(Zig::GlobalObject* globalObject, const String& path, JSValue value, bool loadTable = false, BunLoaderType defaultLoader = BunLoaderTypeNone)
{
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    // Only `LoadTable.load` answers with a body's throw, and loadUnderTable reads that before it checks an answer, so
    // Bun's validator is never given the cell.
    if (dynamicDowncast<JSBodyThrew>(value)) {
        OnLoadResult refused = {};
        refused.type = OnLoadResultTypeError;
        refused.value.error = createTypeError(globalObject, "bodyThrew() is an answer of LoadTable.load only"_s);
        throwException(globalObject, scope, refused.value.error);
        return { value, WTF::move(refused) };
    }
    BunString pathZ = Bun::toString(path);
    CheckedAnswer read { value, handleOnLoadResultNotPromise(globalObject, value, &pathZ, false, loadTable, defaultLoader) };
    if (!scope.exception() && read.checked.type == OnLoadResultTypeError)
        throwException(globalObject, scope, read.checked.value.error);
    return read;
}

UserHooksAnswer askUserHooks(Zig::GlobalObject* globalObject, const String& path, HookCallFailure* callFailure)
{
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    BunString pathZ = Bun::toString(path);
    JSValue answer = JSValue::decode(Bun__runVirtualModule(globalObject, &pathZ));
    if (scope.exception()) {
        if (callFailure)
            *callFailure = HookCallFailure::CallThrew;
        return {};
    }
    UserHooksAnswer result;
    if (!answer)
        return result;
    if (dynamicDowncast<JSPromise>(answer)) {
        result.state = UserHooksAnswer::State::Pending;
        result.promise = answer;
        return result;
    }
    result.settled.emplace(validate(globalObject, path, answer));
    RETURN_IF_EXCEPTION(scope, {});
    result.state = UserHooksAnswer::State::Settled;
    return result;
}

CheckedAnswer settleUserHooks(Zig::GlobalObject* globalObject, const String& path, JSValue value)
{
    return validate(globalObject, path, value);
}

CheckedAnswer checkUserAnswer(Zig::GlobalObject* globalObject, const String& path, JSValue value)
{
    return validate(globalObject, path, value);
}

const CheckedAnswer* checkTableAnswer(Zig::GlobalObject* globalObject, const String& path, JSValue answer, const CheckedAnswer* user, std::optional<CheckedAnswer>& owned, bool loadTable, BunLoaderType defaultLoader)
{
    if (user && answer == user->answer)
        return user;
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    if (dynamicDowncast<JSPromise>(answer)) {
        throwTypeError(globalObject, scope, "table.load must return contents or null, not a promise"_s);
        return nullptr;
    }
    owned.emplace(validate(globalObject, path, answer, loadTable, defaultLoader));
    RETURN_IF_EXCEPTION(scope, nullptr);
    owned->checked.fromTable = true;
    return &*owned;
}

template<bool allowPromise>
JSValue serveAnswer(Zig::GlobalObject* globalObject, const CheckedAnswer& answer, const ServeRequest& request)
{
    ErrorableResolvedSource res;
    return serveOnLoadResult<allowPromise>(globalObject, answer.checked, &res, request.path, request.referrer, false, request.target, request.keyed);
}

template JSValue serveAnswer<true>(Zig::GlobalObject*, const CheckedAnswer&, const ServeRequest&);
template JSValue serveAnswer<false>(Zig::GlobalObject*, const CheckedAnswer&, const ServeRequest&);

bool isDataModule(const ResolvedSource& source)
{
    switch (source.tag) {
    case SyntheticModuleType::JSONForObjectLoader:
    case SyntheticModuleType::ExportsObject:
    case SyntheticModuleType::ExportDefaultObject:
        return !source.isCommonJSModule;
    default:
        return false;
    }
}

JSValue dataModuleSource(Zig::GlobalObject* globalObject, ResolvedSource& source, const String& key)
{
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    if (!isDataModule(source))
        return {};
    if (source.tag == SyntheticModuleType::JSONForObjectLoader) {
        String json = source.source_code.toWTFString(BunString::NonNull);
        JSValue value = JSONParseWithException(globalObject, json);
        RETURN_IF_EXCEPTION(scope, {});
        RELEASE_AND_RETURN(scope, Zig::createJSValueModuleSourceCode(globalObject, value, String(key)));
    }
    JSValue value = JSValue::decode(source.jsvalue_for_export);
    if (!value) {
        throwException(globalObject, scope, createSyntaxError(globalObject, "Failed to parse Object"_s));
        return {};
    }
    if (source.tag == SyntheticModuleType::ExportsObject)
        RELEASE_AND_RETURN(scope, Zig::createJSValueModuleSourceCode(globalObject, value, String(key)));
    RELEASE_AND_RETURN(scope, Zig::createJSValueExportDefaultObjectSourceCode(globalObject, value, String(key)));
}

bool requireBinderTakes(Zig::GlobalObject* globalObject, JSCommonJSModule* binder, const String& key, ErrorableResolvedSource& res, const LoadTextIdentity* identity, const ResolvedFile* file)
{
    if (!res.success || !(isDataModule(res.result.value) || res.result.value.tag == SyntheticModuleType::CommonJSCustomExtension))
        return false;
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    requireTranspiledSource<false>(globalObject->bunVM(), vm, globalObject, globalObject->moduleLoader(), &res, binder, key, jsString(vm, key), nullptr, identity, scope, file);
    RETURN_IF_EXCEPTION(scope, false);
    globalObject->requireBinderTookResult(binder, Zig::GlobalObject::RequireBinderTake::FileRead);
    return true;
}

JSValue keyedTranspile(Zig::GlobalObject* globalObject, const KeyedText& keyed, const CodeString& code, ErrorableResolvedSource& res, JSCommonJSModule* target)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    String written;
    transpileKeyedText(globalObject, keyed.key, keyed.file, keyed.tableId, keyed.referrer, code.string, code.loader, res, keyed.moduleType, String(), &written);
    RETURN_IF_EXCEPTION(scope, {});
    if (!res.success)
        return {};
    auto& source = res.result.value;
    if (!keyed.entryTakes) {
        auto provider = Zig::SourceProvider::create(globalObject, source);
        RELEASE_AND_RETURN(scope, JSSourceCode::create(vm, SourceCode(WTF::move(provider))));
    }
    // A table's own answer, the text that no report names (loadUnderTable), is what Bun's own request of a file holding
    // it gives: a data value goes to the record of a `require`, its target or the record of the `require` whose own
    // fetch this is, and an import gets the data module.
    if (keyed.report.isNull() && isDataModule(source)) {
        LoadTextIdentity identity { keyed.tableId, keyed.text, false, keyed.file };
        if (target)
            RELEASE_AND_RETURN(scope, requireTranspiledSource<false>(globalObject->bunVM(), vm, globalObject, globalObject->moduleLoader(), &res, target, keyed.key, jsString(vm, keyed.key), nullptr, &identity, scope));
        if (keyed.binder) {
            bool took = requireBinderTakes(globalObject, keyed.binder, keyed.key, res, &identity);
            RETURN_IF_EXCEPTION(scope, {});
            if (took)
                RELEASE_AND_RETURN(scope, JSSourceCode::create(vm, requiredCommonJSModuleSource(keyed.key)));
        }
        RELEASE_AND_RETURN(scope, dataModuleSource(globalObject, source, keyed.key));
    }

    bool commonJS = source.isCommonJSModule && keyed.moduleType != KeyedModuleType::Text;
    auto* table = globalObject->m_loadTables.tableOfId(keyed.tableId);
    bool javaScript = isJavaScriptLoader(code.loader);
    unsigned text = keyed.text;
    if (commonJS && !target) {
        JSString* key = jsString(vm, keyed.key);
        auto* held = requiredCommonJSModule(globalObject, key);
        RETURN_IF_EXCEPTION(scope, {});
        bool takes = !held || takesText(held, keyed.binder);
        if (takes && !text && table && javaScript)
            text = table->nextText(keyed.key);
        ImportTextUndo undo(held);
        auto created = Bun::createCommonJSModule(globalObject, nullptr, key, source, false, keyed.tableId, text, false, keyed.binder);
        RETURN_IF_EXCEPTION(scope, {});
        if (takes) {
            if (!keyed.report.isNull() && table && javaScript) {
                auto* made = held ? nullptr : requiredCommonJSModule(globalObject, key);
                RETURN_IF_EXCEPTION(scope, {});
                callCompiled(globalObject, table->object.get(), keyed.key, text, code.value.isString() ? code.value : jsString(vm, Zig::toStringCopy(code.string)), keyed.report, code.loader);
                if (scope.exception()) [[unlikely]] {
                    undo.takeBack(globalObject, scope, key, made);
                    return {};
                }
            }
            keepWrittenSpecifiers(globalObject, keyed.key, keyed.tableId, WTF::move(written));
        }
        RELEASE_AND_RETURN(scope, JSSourceCode::create(vm, WTF::move(created.value())));
    }
    if (!text && table && javaScript)
        text = table->nextText(keyed.key);
    if (!keyed.report.isNull() && table && javaScript) {
        callCompiled(globalObject, table->object.get(), keyed.key, text, code.value.isString() ? code.value : jsString(vm, Zig::toStringCopy(code.string)), keyed.report, code.loader);
        RETURN_IF_EXCEPTION(scope, {});
    }
    keepWrittenSpecifiers(globalObject, keyed.key, keyed.tableId, WTF::move(written));
    if (commonJS) {
        // Before the body runs, so that a synchronous import of the key from the body, through a `require` of an ES
        // module, binds this record and asks no table (fetchRequiredRecord); loadUnderTable records the key only once
        // the answer is served.
        globalObject->m_loadTables.recordMadeKey(keyed.key);
        LoadTextIdentity identity { keyed.tableId, text, false, keyed.file };
        RELEASE_AND_RETURN(scope, requireTranspiledSource<false>(globalObject->bunVM(), vm, globalObject, globalObject->moduleLoader(), &res, target, keyed.key, jsString(vm, keyed.key), nullptr, &identity, scope));
    }
    // One provider of what Bun printed, whatever kind of module it is, as Bun makes of a user hook's text
    // (handleVirtualModuleResult).
    auto provider = Zig::SourceProvider::create(globalObject, source);
    provider->setLoadIdentity(keyed.tableId, text);
    RELEASE_AND_RETURN(scope, JSSourceCode::create(vm, SourceCode(WTF::move(provider))));
}

JSValue requireResultOf(Zig::GlobalObject* globalObject, JSValue served, JSCommonJSModule* target)
{
    auto* promise = served ? dynamicDowncast<JSPromise>(served) : nullptr;
    if (!promise || served == JSValue(target))
        return served;
    // A validated answer is never pending.
    ASSERT(promise->status() != JSPromise::Status::Pending);
    if (promise->status() == JSPromise::Status::Rejected) {
        auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
        promise->markAsHandled();
        throwException(globalObject, scope, promise->result());
        return {};
    }
    return promise->result();
}

JSValue serveForLiveRecord(Zig::GlobalObject* globalObject, const CheckedAnswer& answer, const String& key, BunString* referrer, bool require)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    BunString keyZ = Bun::toString(key);
    if (!require)
        RELEASE_AND_RETURN(scope, serveAnswer<false>(globalObject, answer, { &keyZ, referrer, nullptr, nullptr }));
    auto* record = JSCommonJSModule::create(globalObject, key, constructEmptyObject(globalObject), false, jsUndefined());
    RETURN_IF_EXCEPTION(scope, {});
    Strong<JSCommonJSModule> kept(vm, record);
    JSValue served = serveAnswer<true>(globalObject, answer, { &keyZ, referrer, record, nullptr });
    RETURN_IF_EXCEPTION(scope, {});
    RELEASE_AND_RETURN(scope, requireResultOf(globalObject, served, record));
}

JSValue deliverRequireDecision(Zig::GlobalObject* globalObject, JSCommonJSModule* target, const String& key, JSValue served, bool untyped)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    Strong<Unknown> source(vm, served);
    Strong<JSCommonJSModule> held(vm, target);
    if (auto* record = dynamicDowncast<JSCommonJSModule>(served)) {
        if (record != target) {
            target->setExportsObject(record->getDirect(vm, WebCore::clientData(vm)->builtinNames().exportsPublicName()));
            target->hasEvaluated = true;
        }
        markDecidedUnmade(globalObject, target, key, untyped);
        return target;
    }
    ASSERT(served.inherits<JSSourceCode>());
    UserLoadHooks::provideKeyedSource(globalObject, key, uncheckedDowncast<JSSourceCode>(served));
    RETURN_IF_EXCEPTION(scope, {});
    target->decisionConsumed = true;
    return jsNumber(-1);
}

template<bool allowPromise>
JSValue fetchKeyedSource(Zig::GlobalObject* globalObject, BunString* specifier, BunString* referrer, BunString* typeAttribute, JSCommonJSModule* target, JSCommonJSModule* binder, std::optional<ResolvedFile>* capturedFile, HookCallFailure* callFailure, bool* retiredToVirtual, ScriptFetchParameters::Type rawType, JSValue originalSpecifier)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    auto& tables = globalObject->m_loadTables;
    String key = specifier->toWTFString();

    if (auto* table = tables.tableOfBoundModuleKey(key)) {
        JSValue boundModule = table->object->get(globalObject, Identifier::fromString(vm, "boundModule"_s));
        RETURN_IF_EXCEPTION(scope, {});
        JSObject* exports = boundModule.getObject();
        if (!exports) {
            throwTypeError(globalObject, scope, "table.boundModule must be an object"_s);
            return {};
        }
        RELEASE_AND_RETURN(scope, Zig::createObjectModuleSourceCode(globalObject, exports, WTF::move(key)));
    }

    uint64_t began = tables.nextOrder();
    RefPtr<KeyedFetchLease> lease;
    if (!target && !binder) {
        auto* entry = globalObject->moduleLoader()->getRegisteredMayBeNull(Identifier::fromString(vm, key), rawType);
        bool untyped = !typeAttribute && rawType == ScriptFetchParameters::Type::JavaScript;
        lease = KeyedFetchLease::create(globalObject->m_keyedFetchIndex, began, entry, untyped ? key : String());
    }
    if (!target) {
        bool virtualModule = servesVirtualModule(globalObject, key);
        RETURN_IF_EXCEPTION(scope, {});
        if (virtualModule) {
            if (retiredToVirtual)
                *retiredToVirtual = true;
            return {};
        }
    }
    auto* table = tables.tableOfKey(key);
    if (!table)
        return {};
    bool require = target || (binder && globalObject->requireBinderReads(binder));
    ResolvedFile file;
    if (capturedFile && *capturedFile) {
        file = WTF::move(**capturedFile);
        capturedFile->reset();
    } else {
        file = resolveFile(globalObject, key, require);
        RETURN_IF_EXCEPTION(scope, {});
    }
    KeyedFetch fetch {
        key,
        WTF::move(file),
        referrer->toWTFString(),
        typeAttribute ? typeAttribute->toWTFString() : String(),
        table->id,
        !!target,
        binder,
        binder && globalObject->requireBinderClaimed(binder),
        began,
        WTF::move(lease),
    };
    if (!target && !binder && fetch.type.isNull()) {
        auto* held = requiredCommonJSModule(globalObject, jsString(vm, fetch.key));
        RETURN_IF_EXCEPTION(scope, {});
        fetch.placedBeforeFetch = held && !held->placedByRequire;
    }

    // The own fetch of a `require` whose own ask of the user's hooks none matched (requireBinderAsksNoHooks) does not
    // ask them again: Bun's own `require` asks them once before it reads the file. Where one of them decided, the fetch
    // asks them, and the entry binds that answer.
    UserHooksAnswer user = binder && globalObject->requireBinderAsksNoHooks(binder) ? UserHooksAnswer {} : askUserHooks(globalObject, fetch.file.path.toWTFString(), callFailure);
    RETURN_IF_EXCEPTION(scope, {});
    if (user.state == UserHooksAnswer::State::Pending) {
        auto* promise = uncheckedDowncast<JSPromise>(user.promise);
        if (target || (binder && !fetch.refetchOwned)) {
            scope.release();
            refusePendingRequire(globalObject, promise, fetch.key, fetch.file.path.toWTFString(), referrer, originalSpecifier);
            return {};
        }
        fetch.binder = nullptr;
        RefPtr<KeyedFetchLease> pendingLease = fetch.lease;
        auto* continuation = JSNativeStdFunction::create(vm, globalObject, 1, String(), [fetch = WTF::move(fetch)](JSGlobalObject* lexicalGlobalObject, CallFrame* callFrame) -> EncodedJSValue {
            auto retire = WTF::makeScopeExit([&] {
                if (fetch.lease)
                    fetch.lease->retire();
            });
            return JSValue::encode(loadSettled(defaultGlobalObject(lexicalGlobalObject), fetch, callFrame->argument(0)));
        });
        RETURN_IF_EXCEPTION(scope, {});
        Strong<JSObject> keptContinuation(vm, continuation);
        auto* publicContinuation = wrapHook(globalObject, continuation, callLoadContinuation);
        RETURN_IF_EXCEPTION(scope, {});
        Strong<JSObject> keptPublicContinuation(vm, publicContinuation);
        auto* rejected = JSNativeStdFunction::create(vm, globalObject, 1, String(), [pendingLease](JSGlobalObject* lexicalGlobalObject, CallFrame* callFrame) -> EncodedJSValue {
            if (pendingLease)
                pendingLease->retire();
            auto scope = DECLARE_THROW_SCOPE(lexicalGlobalObject->vm());
            throwException(lexicalGlobalObject, scope, callFrame->argument(0));
            return {};
        });
        RETURN_IF_EXCEPTION(scope, {});
        JSObject* loaded = promise->then(globalObject, publicContinuation, rejected);
        if (scope.exception() && pendingLease)
            pendingLease->retire();
        RETURN_IF_EXCEPTION(scope, {});
        if (auto* loadedPromise = dynamicDowncast<JSPromise>(loaded))
            return loadedPromise;
        RELEASE_AND_RETURN(scope, JSPromise::resolvedPromise(globalObject, loaded));
    }
    const CheckedAnswer* decision = user.settled ? &*user.settled : nullptr;
    // Before `table.load` or any fill: an import from a callback or the body meets this record as the key's own.
    if (!decision && fetch.type.isNull())
        tables.recordOwnModule(key, target ? target : Bun::fileReadBinder(globalObject, fetch.binder));
    auto superseding = supersedingRecord(globalObject, fetch, decision, false);
    RETURN_IF_EXCEPTION(scope, {});
    if (superseding)
        return inPlaceOfSource<allowPromise>(globalObject, *superseding);
    BunString keyZ = Bun::toString(key);
    // The user's hooks may have dropped the table.
    table = tables.tableOfId(fetch.tableId);
    // A table's own answer makes the key (loadUnderTable), so a `require`'s record that an answer filled while the key
    // stays unmade holds the user's hooks' decision.
    auto noteDecided = [&](JSValue served) {
        if (target && decision && served == JSValue(target))
            markDecidedUnmade(globalObject, target, key, fetch.type.isNull());
    };
    if (!table || (fetch.placedBeforeFetch && decision)) {
        if (!decision) {
            if (capturedFile)
                capturedFile->emplace(WTF::move(fetch.file));
            return {};
        }
        JSValue served = serveAnswer<allowPromise>(globalObject, *decision, { &keyZ, referrer, target, nullptr });
        RETURN_IF_EXCEPTION(scope, {});
        noteDecided(served);
        RELEASE_AND_RETURN(scope, target ? requireResultOf(globalObject, served, target) : served);
    }
    if (!fetch.type.isNull()) {
        JSValue served = serveTypedRequest<allowPromise>(globalObject, fetch, table, decision, target);
        RETURN_IF_EXCEPTION(scope, {});
        noteDecided(served);
        return served;
    }
    JSValue loaded = loadUnderTable<allowPromise>(globalObject, fetch, table, decision, target);
    RETURN_IF_EXCEPTION(scope, {});
    noteDecided(loaded);
    RELEASE_AND_RETURN(scope, target ? requireResultOf(globalObject, loaded, target) : inPlaceOfSource<allowPromise>(globalObject, loaded));
}

template JSValue fetchKeyedSource<true>(Zig::GlobalObject*, BunString*, BunString*, BunString*, JSCommonJSModule*, JSCommonJSModule*, std::optional<ResolvedFile>*, HookCallFailure*, bool*, ScriptFetchParameters::Type, JSValue);
template JSValue fetchKeyedSource<false>(Zig::GlobalObject*, BunString*, BunString*, BunString*, JSCommonJSModule*, JSCommonJSModule*, std::optional<ResolvedFile>*, HookCallFailure*, bool*, ScriptFetchParameters::Type, JSValue);

JSC_DEFINE_HOST_FUNCTION(jsBunLoader_registerLoad, (JSGlobalObject * lexicalGlobalObject, CallFrame* callFrame))
{
    auto* globalObject = defaultGlobalObject(lexicalGlobalObject);
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSObject* table = callFrame->argument(0).getObject();
    if (!table)
        return throwVMTypeError(globalObject, scope, "registerLoad expects a load table"_s);
    JSValue queriesValue = table->get(globalObject, Identifier::fromString(vm, "queries"_s));
    RETURN_IF_EXCEPTION(scope, {});
    if (!isJSArray(queriesValue))
        return throwVMTypeError(globalObject, scope, "table.queries must be an array of strings"_s);
    JSArray* queriesArray = asArray(queriesValue);
    Vector<String> queries;
    for (unsigned i = 0; i < queriesArray->length(); ++i) {
        JSValue query = queriesArray->getIndex(globalObject, i);
        RETURN_IF_EXCEPTION(scope, {});
        if (!query.isString())
            return throwVMTypeError(globalObject, scope, "table.queries must be an array of strings"_s);
        String queryString = query.toWTFString(globalObject);
        RETURN_IF_EXCEPTION(scope, {});
        // A key's path may hold `?`, so a query that held one could not be told from it.
        if (queryString.contains('?'))
            return throwVMTypeError(globalObject, scope, makeString("table.queries must not hold \"?\", as \""_s, queryString, "\" does"_s));
        queries.append(WTF::move(queryString));
    }
    if (queries.isEmpty())
        return throwVMTypeError(globalObject, scope, "table.queries must hold at least one query"_s);
    auto& tables = globalObject->m_loadTables;
    for (const auto& query : queries) {
        if (tables.holds(query))
            return throwVMTypeError(globalObject, scope, makeString("A live load of this realm already holds the query \""_s, query, "\""_s));
    }
    uint64_t id = tables.add(vm, globalObject, table, WTF::move(queries));
    return JSValue::encode(jsNumber(static_cast<double>(id)));
}

JSC_DEFINE_HOST_FUNCTION(jsBunLoader_dropLoad, (JSGlobalObject * lexicalGlobalObject, CallFrame* callFrame))
{
    JSValue id = callFrame->argument(0);
    if (id.isNumber())
        defaultGlobalObject(lexicalGlobalObject)->m_loadTables.drop(static_cast<uint64_t>(id.asNumber()));
    return JSValue::encode(jsUndefined());
}

JSC_DEFINE_HOST_FUNCTION(jsBunLoader_bodyThrew, (JSGlobalObject * lexicalGlobalObject, CallFrame* callFrame))
{
    return JSValue::encode(JSBodyThrew::create(defaultGlobalObject(lexicalGlobalObject), callFrame->argument(0)));
}

} // namespace Bun

// For key_query_start (src/jsc/VirtualMachine.rs), which reads a key as UTF-8 and finds its `?` by byte: where the realm
// of `global` splits `key` (LoadTables::queryStart). 0: at its first `?`; 1: nowhere, it is all path; 2: at its final `?`.
extern "C" int32_t BunLoader__madeKeySplit(JSC::JSGlobalObject* global, const unsigned char* key, size_t length)
{
    auto& tables = defaultGlobalObject(global)->m_loadTables;
    if (tables.splitsEveryKeyAtFirst())
        return 0;
    WTF::String keyString = WTF::String::fromUTF8(std::span { key, length });
    size_t query = tables.queryStart(keyString);
    if (query == keyString.find('?'))
        return 0;
    return query == notFound ? 1 : 2;
}
