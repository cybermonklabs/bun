#include "root.h"

#include "BunLoaderKeyedLoad.h"

#include "BunLoaderAnswer.h"

#include "BunLoaderCallSite.h"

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
#include <JavaScriptCore/FunctionExecutable.h>
#include <JavaScriptCore/JSArray.h>
#include <JavaScriptCore/JSCInlines.h>
#include <JavaScriptCore/JSModuleLoader.h>
#include <JavaScriptCore/JSNativeStdFunction.h>
#include <JavaScriptCore/JSONObject.h>
#include <JavaScriptCore/JSPromise.h>
#include <JavaScriptCore/JSSourceCode.h>
#include <JavaScriptCore/ModuleRegistryEntry.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/ScriptFetchParameters.h>
#include <JavaScriptCore/StackVisitor.h>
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
// src/runtime/bun_loader.rs
extern "C" int32_t BunLoader__runOnResolve(JSC::JSGlobalObject*, const BunString* specifier, const BunString* importer, BunString* answer);
extern "C" void BunLoader__resolveAfterOnResolve(ErrorableString*, JSC::JSGlobalObject*, const BunString* specifier, const BunString* source, BunString* query, const BunString* answer, bool require, const BunString* paths, size_t pathsLength);
extern "C" int32_t BunLoader__readKeyedFile(JSC::JSGlobalObject*, const BunString* key, const BunString* typeAttribute, bool require, BunLoaderType* loader, BunString* source, ErrorableResolvedSource*);
extern "C" void BunLoader__transpileKeyed(JSC::JSGlobalObject*, const BunString* key, const BunString* referrer, const EncodedSlice* source, BunLoaderType loader, int32_t moduleType, const BunString* typeAttribute, ErrorableResolvedSource*, BunString* written);
extern "C" bool BunLoader__namesFile(const BunString* path);

namespace Bun {

using namespace JSC;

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

namespace KeyedLoad {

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
            defaultGlobalObject(globalObject)->m_loadTables.recordMadeKey(made);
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

// What a fetch of a keyed module carries past a pending answer of the user's `onLoad` hook. Its constructor has no
// default, so each construction names `binder` and `began`, and one that leaves either out does not compile.
struct KeyedFetch {
    KeyedFetch(String key, String plainPath, String referrer, String type, uint64_t tableId, bool require, JSCommonJSModule* binder, uint64_t began)
        : key(WTF::move(key))
        , plainPath(WTF::move(plainPath))
        , referrer(WTF::move(referrer))
        , type(WTF::move(type))
        , tableId(tableId)
        , require(require)
        , binder(binder)
        , began(began)
    {
    }

    String key;
    String plainPath;
    String referrer;
    String type;
    uint64_t tableId;
    // A `require` makes the fetch (BunLoaderPlainLoad.h requireLoadRecord).
    bool require;
    // The record that a `require` placed, when this is that require's own fetch of the import entry it binds
    // (functionEsmLoadSync), and null for every other fetch: what Bun's own `require` keeps in its record goes to it, a
    // CommonJS text (createCommonJSModule), a data value or a replaced handler's exports (requireBinderTakes). Such a
    // fetch refuses a pending answer as a `require` does, so the record never outlives it here.
    JSCommonJSModule* binder;
    // Where the fetch began in its realm's order (LoadTables::nextOrder). Only a load's request has one, begun while a
    // live table held the key's query: a record that a hook's decision filled after it, while no load had made the key,
    // does not supersede it (supersedingRecord). An import of a key that no load had made, begun with no such table,
    // never comes here and gets Bun's own outcome.
    uint64_t began;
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
// Where that read is the own fetch of a `require` that reads the file first (requireBinderReads), what Bun's own
// `require` keeps in its record goes there (requireBinderTakes), and the fetch gives the bridge to the record.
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
        auto created = Bun::createCommonJSModule(globalObject, nullptr, key ? key : jsString(vm, fetch.key), source, false, fetch.tableId, text, true, fetch.binder);
        RETURN_IF_EXCEPTION(scope, {});
        if (!created.has_value())
            return {};
        RELEASE_AND_RETURN(scope, JSSourceCode::create(vm, WTF::move(created.value())));
    }
    if (fetch.binder && globalObject->requireBinderReads(fetch.binder)) {
        LoadTextIdentity identity { fetch.tableId, text, true };
        bool took = requireBinderTakes(globalObject, fetch.binder, fetch.key, res, &identity);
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
    LoadTextIdentity identity { fetch.tableId, text, true };
    return requireTranspiledSource<false>(globalObject->bunVM(), vm, globalObject, globalObject->moduleLoader(), &res, target, fetch.key, jsString(vm, fetch.key), nullptr, &identity, scope);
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
    transpileKeyedText(globalObject, fetch.key, fetch.tableId, fetch.referrer, slice, loader, res, type, fetch.type, &written);
    RETURN_IF_EXCEPTION(scope, {});
    bool commonJS = res.success && res.result.value.isCommonJSModule;
    if (commonJS && !target) {
        JSString* key = jsString(vm, fetch.key);
        auto* held = requiredCommonJSModule(globalObject, key);
        RETURN_IF_EXCEPTION(scope, {});
        bool takes = !held || takesText(held, fetch.binder);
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

// A null answer of `table.load` for an untyped request: Bun reads the key's plain path as its own import of the key
// reads it, or given `target`, as its own `require` of the key does. Bun's own `require` reads the file before the
// module loader fetches it (fetchCommonJSModule), so the own fetch of a `require` that bound the entry without that read
// (requireBinderReads) reads it as that `require` does, and its record takes what Bun's own `require` keeps there
// (sourceCodeOf). A JavaScript-family text goes to `table.compiled` once Bun compiled it under the key; any other file,
// or a function that user code assigned to `Module._extensions`, Bun loads as that request of the key loads it. A read
// that fails throws Bun's own read error, but for a key that `table.resolve` answered while its plain path named no
// file, which fails as Bun's own resolution of what that request wrote fails, where that resolution still finds none
// (absentFileFailure).
static JSValue loadPlainPath(Zig::GlobalObject* globalObject, const KeyedFetch& fetch, JSObject* table, unsigned text, JSCommonJSModule* target)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    BunString key = Bun::toString(fetch.key);
    BunString referrer = Bun::toString(fetch.referrer);
    bool require = target || (fetch.binder && globalObject->requireBinderReads(fetch.binder));

    BunLoaderType loader = BunLoaderTypeNone;
    BunString read = Zig::BunStringEmpty;
    ErrorableResolvedSource readResult;
    int32_t outcome = BunLoader__readKeyedFile(globalObject, &key, nullptr, require, &loader, &read, &readResult);
    RETURN_IF_EXCEPTION(scope, {});
    if (outcome == readFailed) {
        EncodedJSValue failure = absentFileFailure(globalObject, fetch.key);
        RETURN_IF_EXCEPTION(scope, {});
        Zig::throwException(scope, failure ? failure : readResult.result.err, globalObject);
        return {};
    }
    if (outcome == requireHandler) {
        if (target)
            RELEASE_AND_RETURN(scope, continueRequire(globalObject, fetch, readResult, text, target));
        RELEASE_AND_RETURN(scope, sourceCodeOf(globalObject, fetch, readResult, text, nullptr));
    }
    if (outcome != readJavaScript) {
        ErrorableResolvedSource res;
        Bun__transpileFile(globalObject->bunVM(), globalObject, &key, &referrer, nullptr, &res, false, false, require ? loader : BunLoaderTypeNone);
        RETURN_IF_EXCEPTION(scope, {});
        if (!res.success) {
            EncodedJSValue failure = absentFileFailure(globalObject, fetch.key);
            RETURN_IF_EXCEPTION(scope, {});
            if (failure)
                res.result.err = failure;
        }
        if (target)
            RELEASE_AND_RETURN(scope, continueRequire(globalObject, fetch, res, text, target));
        RELEASE_AND_RETURN(scope, sourceCodeOf(globalObject, fetch, res, text, nullptr));
    }
    RELEASE_AND_RETURN(scope, compileReadText(globalObject, fetch, table, text, read, loader, target));
}

// Bun's own read of the plain path of `fetch.key` with the request's type attribute, as its own import, or given
// `target` its own `require`, of the plain path picks the loader: a JavaScript-family file compiled under the key as a
// text of the load of `table` (compileReadText), so that its import() calls carry a site, or the handler that user code
// assigned to `Module._extensions` called for `target`; the empty value for a file of another loader, which is not read
// here.
static JSValue compileTypedFile(Zig::GlobalObject* globalObject, const KeyedFetch& fetch, JSObject* table, JSCommonJSModule* target)
{
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    BunString key = Bun::toString(fetch.key);
    BunString type = Bun::toString(fetch.type);
    BunLoaderType loader = BunLoaderTypeNone;
    BunString read = Zig::BunStringEmpty;
    ErrorableResolvedSource readResult;
    int32_t outcome = BunLoader__readKeyedFile(globalObject, &key, &type, !!target, &loader, &read, &readResult);
    RETURN_IF_EXCEPTION(scope, {});
    if (outcome == readFailed) {
        Zig::throwException(scope, readResult.result.err, globalObject);
        return {};
    }
    if (outcome == requireHandler)
        RELEASE_AND_RETURN(scope, continueRequire(globalObject, fetch, readResult, 0, target));
    if (outcome != readJavaScript)
        return {};
    RELEASE_AND_RETURN(scope, compileReadText(globalObject, fetch, table, 0, read, loader, target));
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
    BunString key = Bun::toString(fetch.key);
    BunString referrer = Bun::toString(fetch.referrer);
    auto* loader = globalObject->moduleLoader();
    Identifier keyIdentifier = Identifier::fromString(vm, fetch.key);
    if (decision) {
        KeyedText keyed { fetch.key, fetch.tableId, 0, target ? "require"_s : "import"_s, KeyedModuleType::Text, fetch.referrer, !target || requireEntryTakes(globalObject, fetch.key), fetch.binder };
        // A text of another loader is no text of the load: it leaves the key's written specifiers alone.
        bool javaScript = decision->checked.type == OnLoadResultTypeCode && isJavaScriptLoader(decision->checked.value.sourceText.loader);
        JSValue served = serveAnswer<allowPromise>(globalObject, *decision, { &key, &referrer, target, javaScript ? &keyed : nullptr });
        RETURN_IF_EXCEPTION(scope, {});
        RELEASE_AND_RETURN(scope, target ? requireResultOf(globalObject, served, target) : served);
    }
    if (target) {
        auto* entry = loader->registryEntry(keyIdentifier);
        if (entry && entry->status() >= ModuleRegistryEntry::Status::Fetched)
            return jsNumber(-1);
    }
    JSValue compiled = compileTypedFile(globalObject, fetch, table->object.get(), target);
    RETURN_IF_EXCEPTION(scope, {});
    if (compiled)
        return compiled;
    BunString type = Bun::toString(fetch.type);
    ErrorableResolvedSource res;
    if (target)
        return fetchCommonJSModuleNonBuiltin<false>(globalObject->bunVM(), vm, globalObject, &key, jsString(vm, fetch.key), &referrer, &type, &res, target, fetch.key, BunLoaderTypeNone, scope);
    Bun__transpileFile(globalObject->bunVM(), globalObject, &key, &referrer, &type, &res, false, false, BunLoaderTypeNone);
    RETURN_IF_EXCEPTION(scope, {});
    RELEASE_AND_RETURN(scope, sourceCodeOf(globalObject, fetch, res, 0, nullptr));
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

// What an import's `fetch` gives in place of the answer that it would serve, where a record of the key supersedes it;
// nullopt for none, and for a `require`'s fetch, which serves its own record. It is read where the answer is served,
// after the user code that the fetch ran: once the user's hooks answered `decision` (null: none did), with `keyOf` and
// the answer's getters run, and again once `table.load` answered, before its text is compiled or told to
// `table.compiled`. The record of the fetch's own entry, once another request of the key took it past Fetching,
// supersedes the fetch whatever filled it, as imports of one key share one module. For an untyped fetch of a key that a
// load made by then, which the fetch's own answer has not done yet, the CommonJS record that Bun's require cache holds
// for it supersedes the fetch, bridged as record reuse binds it (requiredCommonJSModuleSource). Where a hook decided,
// that is any such record but one that a hook's decision filled for a `require` of the key while no load had made it,
// after this fetch began (JSCommonJSModule::decidedUnmadeAt), as Bun's own `require` keeps that record apart from an
// import already loading; where none did, any such record that an import of a made key does not read the file for
// itself for (readsFileForItself). None supersedes a table's own commonjs answer (`commonJSAnswer`): its record is the
// one that createCommonJSAnswerModule picks from what Bun's require cache held for the key when `load` was asked and
// holds when it answers. A fetch superseded here asks no table from then on: as Bun's own fetch handles an answer that
// settles after another request installed the record, the hooks' decision gets Bun's handling for an import of the
// plain path, compile included, whose error fails the fetch, and an accepted result is dropped for that record.
static std::optional<JSValue> supersedingRecord(Zig::GlobalObject* globalObject, const KeyedFetch& fetch, const CheckedAnswer* decision, bool commonJSAnswer)
{
    if (fetch.require || fetch.binder)
        return std::nullopt;
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    std::optional<JSValue> superseding;
    auto* entry = globalObject->moduleLoader()->getRegisteredMayBeNull(Identifier::fromString(vm, fetch.key), fetchTypeOf(fetch.type));
    if (entry && entry->status() > ModuleRegistryEntry::Status::Fetching) {
        // A record in place of a source is one the loader provides nothing for (moduleLoadTopSettled), given in a
        // promise (fetchKeyedSource).
        auto* record = entry->record();
        superseding = record ? JSValue(record) : jsUndefined();
    } else if (!commonJSAnswer && fetch.type.isNull() && globalObject->m_loadTables.isOwnedKey(fetch.key)) {
        auto* required = requiredCommonJSModule(globalObject, jsString(vm, fetch.key));
        RETURN_IF_EXCEPTION(scope, std::nullopt);
        if (required && required->decidedUnmadeAt <= fetch.began && (decision || !readsFileForItself(required)))
            superseding = JSValue(JSSourceCode::create(vm, requiredCommonJSModuleSource(fetch.key)));
    }
    if (!superseding || !decision)
        return superseding;
    BunString plainPath = Bun::toString(fetch.plainPath);
    BunString referrer = Bun::toString(fetch.referrer);
    serveAnswer<false>(globalObject, *decision, { &plainPath, &referrer, nullptr, nullptr });
    RETURN_IF_EXCEPTION(scope, std::nullopt);
    // Bun's own import reads an object answer's exports when it makes that answer's module record; where the made
    // key's live CommonJS record supersedes the fetch, its bridge stands in for that record and reads them then.
    if (decision->checked.type == OnLoadResultTypeObject && dynamicDowncast<JSSourceCode>(*superseding))
        RELEASE_AND_RETURN(scope, JSValue(requiredCommonJSModuleSourceReadingAnswer(globalObject, fetch.key, decision->checked.value.object.getObject())));
    return superseding;
}

// The keyed module of an untyped request once the user's hooks answered `decision` (null: none did): `table.load` is
// asked with that answer and the text's number, and Bun serves its answer as it serves a hook's answer for the request's
// target, or for null the decision, or with none either its own read of the key's plain path (loadPlainPath), unless a
// record supersedes an import's fetch once `load` answered (supersedingRecord). A load's text with no decision gets the
// module type that Bun's own load of the plain path gives (keyedModuleTypeOf); with a decision, a text is a hook's text,
// whose contents decide. `table.compiled` is told of no text that `load` answered, and of a decision that `load`
// forwards, unchanged or by a null answer, with `by` naming Bun's path that compiles it: `require`'s, which a request
// with a CommonJS target takes, or else import's.
template<bool allowPromise>
static JSValue loadUnderTable(Zig::GlobalObject* globalObject, const KeyedFetch& fetch, LoadTables::Table* table, const CheckedAnswer* decision, JSCommonJSModule* target)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    unsigned text = table->nextText(fetch.key);
    // `load` may drop the table, so nothing below reads it but through this object.
    JSObject* tableObject = table->object.get();
    // A commonjs answer for this request fills the CommonJS module that Bun's require cache holds for the key now, even
    // where `load` puts another one there, as Bun's own record of a CommonJS file is the module that Bun placed before
    // its body ran (createCommonJSAnswerModule). A `require`'s target takes the answer itself.
    JSCommonJSModule* held = nullptr;
    if (!target) {
        held = requiredCommonJSModule(globalObject, jsString(vm, fetch.key));
        RETURN_IF_EXCEPTION(scope, {});
    }

    MarkedArgumentBuffer arguments;
    arguments.append(jsString(vm, fetch.key));
    arguments.append(decision ? decision->answer : jsNull());
    arguments.append(jsNumber(text));
    ASSERT(!arguments.hasOverflowed());
    JSValue answer = callLoadTable(globalObject, tableObject, "load"_s, arguments);
    RETURN_IF_EXCEPTION(scope, {});
    std::optional<CheckedAnswer> owned;
    const CheckedAnswer* served = decision;
    if (!answer.isUndefinedOrNull()) {
        served = checkTableAnswer(globalObject, fetch.plainPath, answer, decision, owned, true);
        RETURN_IF_EXCEPTION(scope, {});
    }
    bool commonJSAnswer = served && served != decision && served->checked.type == OnLoadResultTypeCommonJS;
    auto superseding = supersedingRecord(globalObject, fetch, decision, commonJSAnswer);
    RETURN_IF_EXCEPTION(scope, {});
    if (superseding)
        return *superseding;
    if (!served)
        RELEASE_AND_RETURN(scope, loadPlainPath(globalObject, fetch, tableObject, text, target));
    bool forwarded = served == decision;
    ASCIILiteral report = forwarded ? (fetch.require ? "require"_s : "import"_s) : ASCIILiteral();
    bool entryTakes = !forwarded || !fetch.require || requireEntryTakes(globalObject, fetch.key);
    KeyedText keyed { fetch.key, fetch.tableId, text, report, decision ? KeyedModuleType::Text : keyedModuleTypeOf(globalObject, fetch), fetch.referrer, entryTakes, fetch.binder };
    keyed.heldAtLoad = held;
    BunString key = Bun::toString(fetch.key);
    BunString referrer = Bun::toString(fetch.referrer);
    JSValue result = serveAnswer<allowPromise>(globalObject, *served, { &key, &referrer, target, &keyed });
    RETURN_IF_EXCEPTION(scope, {});
    // A table's own answer installs the key's record, which every later request meets as a made key's; an answer
    // that Bun refuses or that does not compile installs none.
    auto* promise = result ? dynamicDowncast<JSPromise>(result) : nullptr;
    if (served != decision && (!promise || promise->status() != JSPromise::Status::Rejected))
        globalObject->m_loadTables.recordMadeKey(fetch.key);
    return result;
}

// An import's fetch once the pending answer of the user's hooks settled with `value`. Reading the answer runs its
// getters, which are user code. With no live table of the fetch's load, the answer is served under the key as Bun
// serves a hook's answer for a key whose query no live table holds.
static JSValue loadSettled(Zig::GlobalObject* globalObject, const KeyedFetch& fetch, JSValue value)
{
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    CheckedAnswer decision = settleUserHooks(globalObject, fetch.plainPath, value);
    RETURN_IF_EXCEPTION(scope, {});
    auto superseding = supersedingRecord(globalObject, fetch, &decision, false);
    RETURN_IF_EXCEPTION(scope, {});
    if (superseding)
        return *superseding;
    if (auto* table = globalObject->m_loadTables.tableOfId(fetch.tableId)) {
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

void markDecidedUnmade(Zig::GlobalObject* globalObject, JSCommonJSModule* record, const String& key)
{
    auto& tables = globalObject->m_loadTables;
    if (!tables.isOwnedKey(key))
        record->decidedUnmadeAt = tables.nextOrder();
}

void transpileKeyedText(Zig::GlobalObject* globalObject, const String& key, uint64_t tableId, const String& referrer, const EncodedSlice& source, BunLoaderType loader, ErrorableResolvedSource& res, KeyedModuleType moduleType, const String& typeAttribute, String* written)
{
    BunString keyZ = Bun::toString(key);
    BunString referrerZ = Bun::toString(referrer);
    BunString typeZ = Bun::toString(typeAttribute);
    BunString found = Zig::BunStringEmpty;
    BunLoader__transpileKeyed(globalObject, &keyZ, &referrerZ, &source, loader, static_cast<int32_t>(moduleType), typeAttribute.isNull() ? nullptr : &typeZ, &res, &found);
    if (written) {
        *written = found.transferToWTFString();
        return;
    }
    keepWrittenSpecifiers(globalObject, key, tableId, found.transferToWTFString());
}

LoadTables::LoadTables()
{
    static std::atomic<uint64_t> lastRealm { 0 };
    m_realm = ++lastRealm;
}
LoadTables::~LoadTables() = default;

void LoadTables::recordMadeKey(const String& key)
{
    size_t last = key.reverseFind('?');
    if (last == notFound || !m_registeredQueries.contains(key.substring(last + 1)))
        return;
    if (last != key.find('?'))
        m_madeKeys.add(key, static_cast<unsigned>(last));
    if (!m_virtualKeys.contains(key))
        m_ownedKeys.add(key);
}

void LoadTables::recordAnswer(const String& key, AbsentFileRequest&& request)
{
    if (!tableOfKey(key))
        return;
    String plainPath = plainPathOfKey(key);
    BunString path = Bun::toString(plainPath);
    if (BunLoader__namesFile(&path))
        m_absentFileRequests.remove(key);
    else
        m_absentFileRequests.set(key, WTF::move(request));
}

const LoadTables::AbsentFileRequest* LoadTables::absentFileRequest(const String& key) const
{
    auto found = m_absentFileRequests.find(key);
    return found == m_absentFileRequests.end() ? nullptr : &found->value;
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
    if (!plugins.hasVirtualModules() || !plugins.virtualModules->contains(key) || tables.isOwnedKey(key))
        return false;
    auto* table = tables.tableOfKey(key);
    if (!table)
        return false;
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    String path = tables.plainPathOfKey(key);
    MarkedArgumentBuffer arguments;
    arguments.append(jsString(vm, path));
    ASSERT(!arguments.hasOverflowed());
    JSValue answer = callLoadTable(globalObject, table->object.get(), "keyOf"_s, arguments);
    RETURN_IF_EXCEPTION(scope, false);
    if (!answer.isUndefinedOrNull()) {
        if (!answer.isString()) {
            throwTypeError(globalObject, scope, makeString("table.keyOf must return null or a key of its own load for "_s, path));
            return false;
        }
        String given = answer.toWTFString(globalObject);
        RETURN_IF_EXCEPTION(scope, false);
        if (given == key) {
            tables.recordMadeKey(key);
            return false;
        }
    }
    tables.recordVirtualKey(key);
    return true;
}

// What the user's `file` hooks are asked about for a later request of `key`, a key that a load made, where Bun's own
// load of the key would ask them: its plain path while a live load holds its query (fetchKeyedSource,
// requireLoadRecord), the key itself with none (runVirtualModule).
static String madeKeyHookPath(Zig::GlobalObject* globalObject, const String& key)
{
    auto& tables = globalObject->m_loadTables;
    return tables.tableOfKey(key) ? tables.plainPathOfKey(key) : key;
}

JSValue fetchRequiredRecord(Zig::GlobalObject* globalObject, JSString* specifier, const String& key, BunString* referrer, bool& ownRead)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    auto* record = requiredCommonJSModule(globalObject, specifier);
    RETURN_IF_EXCEPTION(scope, {});
    if (!record)
        return {};
    String path = madeKeyHookPath(globalObject, key);
    UserHooksAnswer user = askUserHooks(globalObject, path);
    RETURN_IF_EXCEPTION(scope, {});
    // Where no hook answers, the import reads the file for itself for a record that is no answer for it
    // (readsFileForItself), as Bun's own import does, so a CommonJS file binds that record and any other file gets a
    // module of its own.
    if (user.state == UserHooksAnswer::State::None && readsFileForItself(record)) {
        ownRead = true;
        return {};
    }
    if (user.state == UserHooksAnswer::State::Pending) {
        // A pending or rejected answer of the user's hook is awaited, as Bun's own import awaits it.
        auto* continuation = JSNativeStdFunction::create(vm, globalObject, 1, String(), [path, key, referrer = referrer->toWTFString()](JSGlobalObject* lexicalGlobalObject, CallFrame* callFrame) -> EncodedJSValue {
            auto* globalObject = defaultGlobalObject(lexicalGlobalObject);
            auto& vm = globalObject->vm();
            auto scope = DECLARE_THROW_SCOPE(vm);
            CheckedAnswer answer = settleUserHooks(globalObject, path, callFrame->argument(0));
            RETURN_IF_EXCEPTION(scope, {});
            BunString referrerZ = Bun::toString(referrer);
            serveForLiveRecord(globalObject, answer, path, &referrerZ, false);
            RETURN_IF_EXCEPTION(scope, {});
            if (answer.checked.type == OnLoadResultTypeObject)
                return JSValue::encode(requiredCommonJSModuleSourceReadingAnswer(globalObject, key, answer.checked.value.object.getObject()));
            return JSValue::encode(JSSourceCode::create(vm, requiredCommonJSModuleSource(key)));
        });
        JSObject* loaded = uncheckedDowncast<JSPromise>(user.promise)->then(globalObject, continuation, jsUndefined());
        RETURN_IF_EXCEPTION(scope, {});
        if (auto* loadedPromise = dynamicDowncast<JSPromise>(loaded))
            return loadedPromise;
        RELEASE_AND_RETURN(scope, JSPromise::resolvedPromise(globalObject, loaded));
    }
    if (user.settled) {
        serveForLiveRecord(globalObject, *user.settled, path, referrer, false);
        RETURN_IF_EXCEPTION(scope, {});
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

void refusePendingRequire(Zig::GlobalObject* globalObject, JSPromise* answer, const String& path, BunString* referrer)
{
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    BunString pathZ = Bun::toString(path);
    // Nothing handles the promise this gives, as nothing handles the one Bun's own `require` gets (fetchCommonJSModule).
    handlePendingVirtualModuleResult(globalObject, answer, &pathZ, referrer, false);
    RETURN_IF_EXCEPTION(scope, );
    throwAsyncModuleRequire(globalObject, scope, path);
}

bool requireImportedRecord(Zig::GlobalObject* globalObject, JSModuleLoader* loader, JSCommonJSModule* target, const String& key, BunString* referrer)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    // An entry still New is none yet: its first fetch, a static import's, is the one running now, and the module loader
    // marks it Fetching only once that fetch returns (JSModuleLoader::hostLoadImportedModule), so the `require` could
    // make no fetch of its own for it (functionEsmLoadSync).
    auto* entry = loader->getRegisteredMayBeNull(Identifier::fromString(vm, key), ScriptFetchParameters::Type::JavaScript);
    if (!entry || entry->status() == ModuleRegistryEntry::Status::New || globalObject->m_loadTables.recordInMaking(key))
        return false;
    String path = madeKeyHookPath(globalObject, key);
    UserHooksAnswer user = askUserHooks(globalObject, path);
    RETURN_IF_EXCEPTION(scope, false);
    if (user.state == UserHooksAnswer::State::Pending) {
        scope.release();
        refusePendingRequire(globalObject, uncheckedDowncast<JSPromise>(user.promise), path, referrer);
        return false;
    }
    if (user.settled) {
        serveForLiveRecord(globalObject, *user.settled, path, referrer, true);
        RETURN_IF_EXCEPTION(scope, false);
    }
    target->bindsUnread = true;
    target->hooksUnmatched = !user.settled;
    return true;
}

// resolveAfterUserHooks without the query that Bun's resolution keeps from `specifier`, which goes to `query`. A failed
// resolution gives null with its error in `failure`, not thrown. When Bun's resolution offers a changed bare name to the
// user's hooks again, a throw of theirs or an answer of theirs that Bun refuses comes back as a pending exception
// instead (BunLoader__resolveAfterOnResolve).
static String resolvePathAfterUserHooks(Zig::GlobalObject* globalObject, const String& specifier, const String& importer, const String& user, bool require, std::span<const BunString> paths, String& query, EncodedJSValue& failure)
{
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    BunString specifierZ = Bun::toString(specifier);
    BunString importerZ = Bun::toString(importer);
    BunString userZ = Bun::toString(user);
    BunString queryZ = Zig::BunStringEmpty;
    ErrorableString res;
    SetForScope routed { globalObject->m_loadTables.routedResolve(), true };
    BunLoader__resolveAfterOnResolve(&res, globalObject, &specifierZ, &importerZ, &queryZ, user.isNull() ? nullptr : &userZ, require, paths.data(), paths.size());
    RETURN_IF_EXCEPTION(scope, {});
    if (!res.success) {
        failure = res.result.err;
        return {};
    }
    query = queryZ.transferToWTFString();
    return res.result.value.transferToWTFString();
}

String resolveAfterUserHooks(Zig::GlobalObject* globalObject, const String& specifier, const String& importer, const String& user, bool require, std::span<const BunString> paths)
{
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    String query;
    EncodedJSValue failure {};
    String resolved = resolvePathAfterUserHooks(globalObject, specifier, importer, user, require, paths, query, failure);
    RETURN_IF_EXCEPTION(scope, {});
    if (failure) {
        Zig::throwException(scope, failure, globalObject);
        return {};
    }
    return query.isEmpty() ? resolved : makeString(resolved, query);
}

EncodedJSValue absentFileFailure(Zig::GlobalObject* globalObject, const String& key)
{
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    auto* recorded = globalObject->m_loadTables.absentFileRequest(key);
    if (!recorded)
        return {};
    // A copy: the resolution can run the user's hooks again, whose requests can change the record.
    auto request = *recorded;
    Vector<BunString> paths;
    paths.reserveInitialCapacity(request.paths.size());
    for (auto& path : request.paths)
        paths.append(Bun::toString(path));
    String query;
    EncodedJSValue failure {};
    resolvePathAfterUserHooks(globalObject, request.specifier, request.referrer, request.user, request.require, paths.span(), query, failure);
    RETURN_IF_EXCEPTION(scope, {});
    return failure;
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

// The one module of every request of a specifier that the referrer's record requests with two or more types, once the
// table answered `key`, a key of the file `path`, for it. A typed request of `key` gets the asset of that file
// (serveTypedRequest), so `key` serves only when it is the file that Bun's own resolution of the specifier finds,
// symlinks resolved on both sides, or when that resolution fails, where the table's file is the only one. That
// resolution runs on each call, as Bun's own does, so the user's hooks get a changed bare name offered again as often,
// and a throw of theirs there, or an answer of theirs that Bun refuses, fails the import, as natively.
static std::optional<Identifier> sharedAnswer(Zig::GlobalObject* globalObject, const String& key, const String& path, const String& specifier, const String& referrer, const String& user)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    String query;
    EncodedJSValue failure {};
    String resolved = resolvePathAfterUserHooks(globalObject, specifier, referrer, user, false, {}, query, failure);
    RETURN_IF_EXCEPTION(scope, std::nullopt);
    // Not thrown, so JSC caches no failure: it keeps only one that leaves its resolve.
    if (failure)
        return Identifier::fromString(vm, key);
    if (isAbsolutePath(resolved) && realPathOf(path) == realPathOf(resolved))
        return Identifier::fromString(vm, key);
    return Identifier::fromString(vm, query.isEmpty() ? resolved : makeString(resolved, query));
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
        if (!key->isNull()) {
            if (!mixed) {
                tables.recordAnswer(*key, { resolving, referrer, user, false, {} });
                return Identifier::fromString(vm, *key);
            }
            // A key of no file, such as a bound module's or a plugin namespace's, has no asset for a typed request, so
            // every request gets Bun's own resolution.
            String path = tables.plainPathOfKey(*key);
            if (isAbsolutePath(path))
                RELEASE_AND_RETURN(scope, sharedAnswer(globalObject, *key, path, resolving, referrer, user));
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
static CheckedAnswer validate(Zig::GlobalObject* globalObject, const String& path, JSValue value, bool loadTable = false)
{
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    BunString pathZ = Bun::toString(path);
    CheckedAnswer read { value, handleOnLoadResultNotPromise(globalObject, value, &pathZ, false, loadTable) };
    if (!scope.exception() && read.checked.type == OnLoadResultTypeError)
        throwException(globalObject, scope, read.checked.value.error);
    return read;
}

UserHooksAnswer askUserHooks(Zig::GlobalObject* globalObject, const String& path)
{
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    BunString pathZ = Bun::toString(path);
    JSValue answer = JSValue::decode(Bun__runVirtualModule(globalObject, &pathZ));
    RETURN_IF_EXCEPTION(scope, {});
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

const CheckedAnswer* checkTableAnswer(Zig::GlobalObject* globalObject, const String& path, JSValue answer, const CheckedAnswer* user, std::optional<CheckedAnswer>& owned, bool loadTable)
{
    if (user && answer == user->answer)
        return user;
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    if (dynamicDowncast<JSPromise>(answer)) {
        throwTypeError(globalObject, scope, "table.load must return contents or null, not a promise"_s);
        return nullptr;
    }
    owned.emplace(validate(globalObject, path, answer, loadTable));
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

bool requireBinderTakes(Zig::GlobalObject* globalObject, JSCommonJSModule* binder, const String& key, ErrorableResolvedSource& res, const LoadTextIdentity* identity)
{
    if (!res.success || !(isDataModule(res.result.value) || res.result.value.tag == SyntheticModuleType::CommonJSCustomExtension))
        return false;
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    requireTranspiledSource<false>(globalObject->bunVM(), vm, globalObject, globalObject->moduleLoader(), &res, binder, key, jsString(vm, key), nullptr, identity, scope);
    RETURN_IF_EXCEPTION(scope, false);
    globalObject->requireBinderTookResult(binder);
    return true;
}

JSValue keyedTranspile(Zig::GlobalObject* globalObject, const KeyedText& keyed, const CodeString& code, ErrorableResolvedSource& res, JSCommonJSModule* target)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    String written;
    transpileKeyedText(globalObject, keyed.key, keyed.tableId, keyed.referrer, code.string, code.loader, res, keyed.moduleType, String(), &written);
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
        LoadTextIdentity identity { keyed.tableId, keyed.text, false };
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
        LoadTextIdentity identity { keyed.tableId, text, false };
        return requireTranspiledSource<false>(globalObject->bunVM(), vm, globalObject, globalObject->moduleLoader(), &res, target, keyed.key, jsString(vm, keyed.key), nullptr, &identity, scope);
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

void serveForLiveRecord(Zig::GlobalObject* globalObject, const CheckedAnswer& answer, const String& path, BunString* referrer, bool require)
{
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    BunString pathZ = Bun::toString(path);
    if (!require) {
        scope.release();
        serveAnswer<false>(globalObject, answer, { &pathZ, referrer, nullptr, nullptr });
        return;
    }
    auto* record = JSCommonJSModule::create(globalObject, path, constructEmptyObject(globalObject), false, jsUndefined());
    RETURN_IF_EXCEPTION(scope, );
    JSValue served = serveAnswer<true>(globalObject, answer, { &pathZ, referrer, record, nullptr });
    RETURN_IF_EXCEPTION(scope, );
    scope.release();
    requireResultOf(globalObject, served, record);
}

template<bool allowPromise>
JSValue fetchKeyedSource(Zig::GlobalObject* globalObject, BunString* specifier, BunString* referrer, BunString* typeAttribute, JSCommonJSModule* target, JSCommonJSModule* binder)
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

    // The fetch begins before servesVirtualModule, whose table.keyOf is user code that can fill a record of the key.
    uint64_t began = tables.nextOrder();
    if (!target) {
        bool virtualModule = servesVirtualModule(globalObject, key);
        RETURN_IF_EXCEPTION(scope, {});
        if (virtualModule)
            return {};
    }
    auto* table = tables.tableOfKey(key);
    if (!table)
        return {};
    KeyedFetch fetch {
        key,
        tables.plainPathOfKey(key),
        referrer->toWTFString(),
        typeAttribute ? typeAttribute->toWTFString() : String(),
        table->id,
        !!target,
        binder,
        began,
    };

    // The own fetch of a `require` whose own ask of the user's hooks none matched (requireBinderAsksNoHooks) does not
    // ask them again: Bun's own `require` asks them once before it reads the file. Where one of them decided, the fetch
    // asks them, and the entry binds that answer.
    UserHooksAnswer user = binder && globalObject->requireBinderAsksNoHooks(binder) ? UserHooksAnswer {} : askUserHooks(globalObject, fetch.plainPath);
    RETURN_IF_EXCEPTION(scope, {});
    if (user.state == UserHooksAnswer::State::Pending) {
        auto* promise = uncheckedDowncast<JSPromise>(user.promise);
        if (target || binder) {
            scope.release();
            refusePendingRequire(globalObject, promise, fetch.plainPath, referrer);
            return {};
        }
        // A pending or rejected answer of the user's hook is awaited, as Bun's own import awaits it.
        auto* continuation = JSNativeStdFunction::create(vm, globalObject, 1, String(), [fetch = WTF::move(fetch)](JSGlobalObject* lexicalGlobalObject, CallFrame* callFrame) -> EncodedJSValue {
            return JSValue::encode(loadSettled(defaultGlobalObject(lexicalGlobalObject), fetch, callFrame->argument(0)));
        });
        JSObject* loaded = promise->then(globalObject, continuation, jsUndefined());
        RETURN_IF_EXCEPTION(scope, {});
        if (auto* loadedPromise = dynamicDowncast<JSPromise>(loaded))
            return loadedPromise;
        RELEASE_AND_RETURN(scope, JSPromise::resolvedPromise(globalObject, loaded));
    }
    const CheckedAnswer* decision = user.settled ? &*user.settled : nullptr;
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
            markDecidedUnmade(globalObject, target, key);
    };
    if (!table) {
        if (!decision)
            return {};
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

template JSValue fetchKeyedSource<true>(Zig::GlobalObject*, BunString*, BunString*, BunString*, JSCommonJSModule*, JSCommonJSModule*);
template JSValue fetchKeyedSource<false>(Zig::GlobalObject*, BunString*, BunString*, BunString*, JSCommonJSModule*, JSCommonJSModule*);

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
