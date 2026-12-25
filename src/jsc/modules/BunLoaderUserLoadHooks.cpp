#include "root.h"

#include "BunLoaderUserLoadHooks.h"

#include "BunClientData.h"
#include "BunLoaderAnswer.h"
#include "BunLoaderKeyedLoad.h"
#include "helpers.h"
#include "JSCommonJSModule.h"
#include "ModuleLoader.h"
#include "ObjectModule.h"
#include "ZigGlobalObject.h"
#include "ZigSourceProvider.h"

#include <JavaScriptCore/JSCInlines.h>
#include <JavaScriptCore/JSDestructibleObject.h>
#include <JavaScriptCore/JSMap.h>
#include <JavaScriptCore/JSMapInlines.h>
#include <JavaScriptCore/JSModuleLoader.h>
#include <JavaScriptCore/JSONObject.h>
#include <JavaScriptCore/JSPromise.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/JSSourceCode.h>
#include <JavaScriptCore/ModuleRegistryEntry.h>
#include <JavaScriptCore/ScriptFetchParameters.h>
#include <wtf/SetForScope.h>
#include <wtf/text/MakeString.h>

extern "C" int32_t BunLoader__requireStep(JSC::JSGlobalObject*, const BunString* path, JSC::EncodedJSValue* handler, BunString* loader);
extern "C" BunLoaderType BunLoader__loaderNamed(const BunString* name);
extern "C" bool BunLoader__readFile(JSC::JSGlobalObject*, const BunString* path, BunString* source, ErrorableResolvedSource*);

namespace Bun {

using namespace JSC;

namespace UserLoadHooks {

static constexpr int32_t stepHandler = 1;

static JSObject* stepOf(JSGlobalObject* globalObject, ASCIILiteral name, JSValue value)
{
    auto& vm = globalObject->vm();
    JSObject* step = constructEmptyObject(globalObject, globalObject->objectPrototype(), 1);
    step->putDirect(vm, Identifier::fromString(vm, name), value);
    return step;
}

// requireStep's read of the decision it gives, kept with its step, so that requireUnderKey serves the decision from that
// read. It owns the read's bytes and keeps the read's values alive for its life.
class JSStepRead final : public JSDestructibleObject {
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

    static JSStepRead* create(Zig::GlobalObject* globalObject, CheckedAnswer&& read)
    {
        auto& vm = globalObject->vm();
        auto& structure = globalObject->m_loadTables.stepReadStructure();
        if (!structure)
            structure.set(vm, globalObject, Structure::create(vm, globalObject, jsNull(), TypeInfo(ObjectType, StructureFlags), info()));
        auto* cell = new (NotNull, allocateCell<JSStepRead>(vm)) JSStepRead(vm, structure.get(), WTF::move(read));
        cell->finishCreation(vm);
        return cell;
    }

    static void destroy(JSCell* cell) { static_cast<JSStepRead*>(cell)->~JSStepRead(); }

    const CheckedAnswer& read() const { return m_read; }

private:
    JSStepRead(VM& vm, Structure* structure, CheckedAnswer&& read)
        : Base(vm, structure)
        , m_read(WTF::move(read))
    {
    }

    void finishCreation(VM& vm)
    {
        Base::finishCreation(vm);
        m_answer.set(vm, this, m_read.answer);
        // requireStep refuses an Error read, so the read is code or exports.
        m_value.set(vm, this, m_read.checked.type == OnLoadResultTypeCode ? m_read.checked.value.sourceText.value : m_read.checked.value.object);
    }

    CheckedAnswer m_read;
    WriteBarrier<Unknown> m_answer;
    // The contents string or view of a code read, the exports object of an object read.
    WriteBarrier<Unknown> m_value;
};

const ClassInfo JSStepRead::s_info = { "StepRead"_s, &Base::s_info, nullptr, nullptr, CREATE_METHOD_TABLE(JSStepRead) };

template<typename Visitor>
void JSStepRead::visitChildrenImpl(JSCell* cell, Visitor& visitor)
{
    auto* thisObject = uncheckedDowncast<JSStepRead>(cell);
    ASSERT_GC_OBJECT_INHERITS(thisObject, info());
    Base::visitChildren(thisObject, visitor);
    visitor.append(thisObject->m_answer);
    visitor.append(thisObject->m_value);
}

DEFINE_VISIT_CHILDREN(JSStepRead);

static unsigned tellCompiled(Zig::GlobalObject* globalObject, const String& key, uint64_t tableId, JSValue source, BunLoaderType loader)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    auto& tables = globalObject->m_loadTables;
    JSObject* table = tables.objectOfId(tableId);
    if (!table) {
        throwException(globalObject, scope, createError(globalObject, makeString("The load of "_s, key, " was dropped during its require"_s)));
        return 0;
    }
    unsigned text = tables.nextText(tableId, key);
    scope.release();
    callCompiled(globalObject, table, key, text, source, "require"_s, loader);
    return text;
}

// Hands `source` to the module loader as the key's, as Bun's require hands it an ES module's source
// (fetchCommonJSModuleNonBuiltin): the loader's reactions run through its private queue, not the user's microtasks.
void provideKeyedSource(Zig::GlobalObject* globalObject, const String& key, JSSourceCode* source)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSC::VM::SynchronousModuleQueue queue;
    queue.prev = vm.m_synchronousModuleQueue;
    vm.m_synchronousModuleQueue = &queue;
    globalObject->moduleLoader()->provideFetch(globalObject, Identifier::fromString(vm, key), ScriptFetchParameters::Type::JavaScript, source);
    if (!scope.exception())
        JSModuleLoader::drainSynchronousModuleQueue(globalObject);
    vm.m_synchronousModuleQueue = queue.prev;
    scope.release();
}

// The key's ES record as Bun's own require of an ES module gives it: `module.exports ?? namespace`, with `__esModule`
// set, which CommonJS.ts requireESMFromHijackedExtension writes to `exports` of its `this`. A `holder` that Bun's
// require map holds under the key is the require's own record, so where an import is still fetching the key, the
// module loader's fetch for this require is the require's own (functionEsmLoadSync): no record reuse answers it, and a
// CommonJS text goes to `holder`.
JSValue requireKeyedRecord(Zig::GlobalObject* globalObject, const String& key, JSObject* holder)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    if (!holder)
        holder = constructEmptyObject(globalObject);
    JSFunction* requireESM = globalObject->requireESMFromHijackedExtension();
    MarkedArgumentBuffer arguments;
    arguments.append(jsString(vm, key));
    ASSERT(!arguments.hasOverflowed());
    JSC::call(globalObject, requireESM, JSC::getCallData(requireESM), holder, arguments);
    RETURN_IF_EXCEPTION(scope, {});
    RELEASE_AND_RETURN(scope, holder->get(globalObject, WebCore::clientData(vm)->builtinNames().exportsPublicName()));
}

// What Bun's require gives for a file that it transpiled under the key, into `module`, the key's module in Bun's
// require map. A file's own CommonJS body is refused: the load compiles each one itself. A file's data becomes its
// exports (fetchCommonJSModuleNonBuiltin). An ES module is served from the key's ES record.
static JSValue serveTranspiled(Zig::GlobalObject* globalObject, const String& key, ErrorableResolvedSource& res, uint64_t tableId, unsigned text, JSCommonJSModule* module)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    if (!res.success) {
        Zig::throwException(scope, res.result.err, globalObject);
        return {};
    }
    auto& source = res.result.value;
    if (source.isCommonJSModule) {
        throwTypeError(globalObject, scope, makeString("requireUnderKey does not run "_s, key, ": Bun compiles it as a CommonJS module"_s));
        return {};
    }
    JSValue data;
    switch (source.tag) {
    case SyntheticModuleType::JSONForObjectLoader: {
        String json = source.source_code.toWTFString(BunString::NonNull);
        data = JSONParseWithException(globalObject, json);
        RETURN_IF_EXCEPTION(scope, {});
        break;
    }
    case SyntheticModuleType::ExportsObject:
    case SyntheticModuleType::ExportDefaultObject: {
        data = JSValue::decode(source.jsvalue_for_export);
        if (!data) {
            throwException(globalObject, scope, createSyntaxError(globalObject, "Failed to parse Object"_s));
            return {};
        }
        break;
    }
    default:
        break;
    }
    if (data) {
        module->setExportsObject(data);
        module->hasEvaluated = true;
        return data;
    }
    auto provider = Zig::SourceProvider::create(globalObject, source);
    provider->setLoadIdentity(tableId, text);
    provideKeyedSource(globalObject, key, JSSourceCode::create(vm, SourceCode(WTF::move(provider))));
    RETURN_IF_EXCEPTION(scope, {});
    RELEASE_AND_RETURN(scope, requireKeyedRecord(globalObject, key, module));
}

static JSValue serveLoader(Zig::GlobalObject* globalObject, const String& key, uint64_t tableId, BunLoaderType loader, JSCommonJSModule* module)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    ErrorableResolvedSource res;
    if (!isJavaScriptLoader(loader)) {
        BunString keyZ = Bun::toString(key);
        BunString referrer = Zig::BunStringEmpty;
        Bun__transpileFile(globalObject->bunVM(), globalObject, &keyZ, &referrer, nullptr, &res, false, false, loader);
        RETURN_IF_EXCEPTION(scope, {});
        if (!res.success) {
            EncodedJSValue failure = absentFileFailure(globalObject, key);
            RETURN_IF_EXCEPTION(scope, {});
            if (failure)
                res.result.err = failure;
        }
        RELEASE_AND_RETURN(scope, serveTranspiled(globalObject, key, res, tableId, 0, module));
    }

    String plainPathString = globalObject->m_loadTables.plainPathOfKey(key);
    BunString plainPath = Bun::toString(plainPathString);
    BunString read = Zig::BunStringEmpty;
    ErrorableResolvedSource readError;
    if (!BunLoader__readFile(globalObject, &plainPath, &read, &readError)) {
        EncodedJSValue failure = absentFileFailure(globalObject, key);
        RETURN_IF_EXCEPTION(scope, {});
        Zig::throwException(scope, failure ? failure : readError.result.err, globalObject);
        return {};
    }
    String source = read.transferToWTFString();
    String written;
    transpileKeyedText(globalObject, key, tableId, String(), Zig::toEncodedSlice(source.impl()), loader, res, KeyedModuleType::Path, String(), &written);
    RETURN_IF_EXCEPTION(scope, {});
    // The text takes a number, is reported and keeps what its imports wrote only once the key's ES entry takes it: not
    // a text that does not compile, a file's own CommonJS body, which serveTranspiled refuses, or a text for an entry
    // that an import is already loading.
    unsigned text = 0;
    if (res.success && !res.result.value.isCommonJSModule && KeyedLoad::requireEntryTakes(globalObject, key)) {
        text = tellCompiled(globalObject, key, tableId, jsString(vm, source), loader);
        RETURN_IF_EXCEPTION(scope, {});
        KeyedLoad::keepWrittenSpecifiers(globalObject, key, tableId, WTF::move(written));
    }
    RELEASE_AND_RETURN(scope, serveTranspiled(globalObject, key, res, tableId, text, module));
}

} // namespace UserLoadHooks

using namespace UserLoadHooks;

JSC_DEFINE_HOST_FUNCTION(jsBunLoader_requireStep, (JSGlobalObject * lexicalGlobalObject, CallFrame* callFrame))
{
    auto* globalObject = defaultGlobalObject(lexicalGlobalObject);
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSValue pathValue = callFrame->argument(0);
    if (!pathValue.isString())
        return throwVMTypeError(globalObject, scope, "requireStep expects a path"_s);
    String path = pathValue.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, {});

    // Bun's require loads a native addon with process.dlopen, which no hook or handler takes part in
    // (CommonJS.ts overridableRequire).
    if (path.endsWith(".node"_s))
        return JSValue::encode(stepOf(globalObject, "loader"_s, jsString(vm, String("napi"_s))));

    UserHooksAnswer user = askUserHooks(globalObject, path);
    RETURN_IF_EXCEPTION(scope, {});
    if (user.state == UserHooksAnswer::State::Pending) {
        // requireStep is not given the requiring module, which Bun's own `require` passes.
        BunString referrer = Zig::BunStringEmpty;
        scope.release();
        refusePendingRequire(globalObject, uncheckedDowncast<JSPromise>(user.promise), path, &referrer);
        return {};
    }
    if (user.state == UserHooksAnswer::State::Settled) {
        JSObject* step = stepOf(globalObject, "decision"_s, user.settled->answer);
        step->putDirect(vm, Identifier::fromUid(globalObject->m_loadTables.stepReadName()), JSStepRead::create(globalObject, WTF::move(*user.settled)));
        return JSValue::encode(step);
    }

    BunString pathZ = Bun::toString(path);

    EncodedJSValue handler = JSValue::encode(jsUndefined());
    BunString loader = Zig::BunStringEmpty;
    // Only Bun's own read below takes the argument as all path: an import that a user hook above started split the
    // same string as Bun splits any string.
    SetForScope pathOnly { globalObject->m_loadTables.pathArgument(), path };
    int32_t step = BunLoader__requireStep(globalObject, &pathZ, &handler, &loader);
    RETURN_IF_EXCEPTION(scope, {});
    if (step == stepHandler)
        return JSValue::encode(stepOf(globalObject, "handler"_s, JSValue::decode(handler)));
    return JSValue::encode(stepOf(globalObject, "loader"_s, jsString(vm, loader.transferToWTFString())));
}

JSC_DEFINE_HOST_FUNCTION(jsBunLoader_requireUnderKey, (JSGlobalObject * lexicalGlobalObject, CallFrame* callFrame))
{
    auto* globalObject = defaultGlobalObject(lexicalGlobalObject);
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSValue keyValue = callFrame->argument(0);
    JSObject* step = callFrame->argument(1).getObject();
    if (!keyValue.isString() || !step)
        return throwVMTypeError(globalObject, scope, "requireUnderKey expects a key and the step that requireStep gave"_s);
    String key = keyValue.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, {});
    bool made = globalObject->m_loadTables.isOwnedKey(key);
    globalObject->m_loadTables.recordMadeKey(key);

    // The two keys give different results, so a step holds exactly one. It is read before Bun's require map and the
    // registry, so a bad step is refused also for a key whose module the map holds or whose record exists.
    JSValue decision = step->get(globalObject, Identifier::fromString(vm, "decision"_s));
    RETURN_IF_EXCEPTION(scope, {});
    JSValue loaderValue = step->get(globalObject, Identifier::fromString(vm, "loader"_s));
    RETURN_IF_EXCEPTION(scope, {});
    bool hasDecision = !decision.isUndefined();
    BunLoaderType loader = BunLoaderTypeNone;
    if (!hasDecision && loaderValue.isString()) {
        String name = loaderValue.toWTFString(globalObject);
        RETURN_IF_EXCEPTION(scope, {});
        BunString nameZ = Bun::toString(name);
        loader = BunLoader__loaderNamed(&nameZ);
    }
    if (hasDecision ? !loaderValue.isUndefined() : loader == BunLoaderTypeNone)
        return throwVMTypeError(globalObject, scope, "requireUnderKey expects a { decision } or { loader } step"_s);

    // Bun's own require puts the key's module in its require map when that module's evaluation starts (CommonJS.ts
    // requireResolved), and answers from a truthy entry there before any hook, whatever a load's state: a require of
    // the key while it evaluates gets the module as it stands, a later one gets it from there, and a request that
    // throws leaves nothing there. Like Bun's, the read takes a truthy entry that user code put in require.cache, and
    // counts a falsy one as none.
    JSMap* requireMap = globalObject->requireMap();
    JSString* keyString = jsString(vm, key);
    JSValue placed = requireMap->get(globalObject, keyString);
    RETURN_IF_EXCEPTION(scope, {});
    if (placed.toBoolean(globalObject)) {
        if (auto* existing = dynamicDowncast<JSCommonJSModule>(placed)) {
            existing->load(vm, globalObject);
            RETURN_IF_EXCEPTION(scope, {});
        }
        RELEASE_AND_RETURN(scope, JSValue::encode(placed.get(globalObject, WebCore::clientData(vm)->builtinNames().exportsPublicName())));
    }

    uint64_t tableId = globalObject->m_loadTables.idOfKey(key);
    if (!tableId)
        return throwVMTypeError(globalObject, scope, makeString("No live load of this realm holds the query of "_s, key));
    auto* module = JSCommonJSModule::create(globalObject, key, constructEmptyObject(globalObject), false, jsUndefined());
    RETURN_IF_EXCEPTION(scope, {});
    module->placedByRequire = true;
    requireMap->set(globalObject, keyString, module);
    RETURN_IF_EXCEPTION(scope, {});

    auto exports = [&]() -> JSValue {
        auto exportsScope = DECLARE_THROW_SCOPE(vm);
        String plainPathString = globalObject->m_loadTables.plainPathOfKey(key);
        BunString plainPath = Bun::toString(plainPathString);
        BunString keyZ = Bun::toString(key);
        // requireUnderKey is not given the requiring module, which Bun's own `require` passes.
        BunString referrer = Zig::BunStringEmpty;
        // A decision that requireStep gave is served from requireStep's read of it; a step built by hand is read here.
        std::optional<CheckedAnswer> ownRead;
        auto readDecision = [&]() -> const CheckedAnswer* {
            JSValue kept = step->getDirect(vm, Identifier::fromUid(globalObject->m_loadTables.stepReadName()));
            // getDirect gives the empty value for a step built by hand, which a cast would read as a cell.
            auto* stepRead = kept ? dynamicDowncast<JSStepRead>(kept) : nullptr;
            if (stepRead && stepRead->read().answer == decision)
                return &stepRead->read();
            ownRead.emplace(checkUserAnswer(globalObject, plainPathString, decision));
            return &*ownRead;
        };

        // An ES record of the key that the module loader already fetched serves the require, as Bun's own require
        // returns at its registry check (fetchCommonJSModule). Bun's own require gives a decision of its hooks to its
        // own handling of a hook's answer before that check, which throws a refusal or a compile error and makes an
        // object answer's __esModule default the require's exports. For a key that a load made, whose entry answers
        // every later request of it, also while an import still loads it, the decision gets that handling only for
        // its errors (serveForLiveRecord); an entry whose record the module loader is making now answers none
        // (LoadTables::recordInMaking), nor does one still New, whose first fetch, a static import's, is the one
        // running now: the module loader marks it Fetching only once that fetch returns
        // (JSModuleLoader::hostLoadImportedModule), so the decision goes to that entry below, as for a key that no load
        // made.
        auto* entry = globalObject->moduleLoader()->getRegisteredMayBeNull(Identifier::fromString(vm, key), ScriptFetchParameters::Type::JavaScript);
        bool fetched = entry && entry->status() >= ModuleRegistryEntry::Status::Fetched;
        bool started = entry && entry->status() != ModuleRegistryEntry::Status::New;
        if (made && !globalObject->m_loadTables.recordInMaking(key) && (fetched || (started && hasDecision))) {
            if (hasDecision) {
                const CheckedAnswer* read = readDecision();
                RETURN_IF_EXCEPTION(exportsScope, {});
                serveForLiveRecord(globalObject, *read, plainPathString, &referrer, true);
                RETURN_IF_EXCEPTION(exportsScope, {});
            }
            RELEASE_AND_RETURN(exportsScope, requireKeyedRecord(globalObject, key, module));
        }
        if (fetched) {
            if (hasDecision) {
                const CheckedAnswer* read = readDecision();
                RETURN_IF_EXCEPTION(exportsScope, {});
                JSValue served = serveAnswer<true>(globalObject, *read, { &plainPath, &referrer, module, nullptr });
                RETURN_IF_EXCEPTION(exportsScope, {});
                JSValue result = requireResultOf(globalObject, served, module);
                RETURN_IF_EXCEPTION(exportsScope, {});
                if (result == JSValue(module)) {
                    if (!made)
                        module->decidedUnmadeAt = globalObject->m_loadTables.nextOrder();
                    RELEASE_AND_RETURN(exportsScope, module->exportsObject());
                }
            }
            RELEASE_AND_RETURN(exportsScope, requireKeyedRecord(globalObject, key, module));
        }
        if (!hasDecision)
            RELEASE_AND_RETURN(exportsScope, serveLoader(globalObject, key, tableId, loader, module));

        const CheckedAnswer* read = readDecision();
        RETURN_IF_EXCEPTION(exportsScope, {});
        // The module loader takes a source only for an entry that no import started loading (provideFetch), so a
        // decision for an entry still being loaded is compiled for its errors alone.
        KeyedText keyed { key, tableId, 0, "require"_s, KeyedModuleType::Text, String(), !entry || entry->status() == ModuleRegistryEntry::Status::New, nullptr };
        JSValue served = serveAnswer<true>(globalObject, *read, { &keyZ, &referrer, module, &keyed });
        RETURN_IF_EXCEPTION(exportsScope, {});
        JSValue result = requireResultOf(globalObject, served, module);
        RETURN_IF_EXCEPTION(exportsScope, {});
        if (result == JSValue(module)) {
            if (!made)
                module->decidedUnmadeAt = globalObject->m_loadTables.nextOrder();
            RELEASE_AND_RETURN(exportsScope, module->exportsObject());
        }
        provideKeyedSource(globalObject, key, uncheckedDowncast<JSSourceCode>(result));
        RETURN_IF_EXCEPTION(exportsScope, {});
        RELEASE_AND_RETURN(exportsScope, requireKeyedRecord(globalObject, key, module));
    }();
    if (auto* exception = scope.exception()) {
        if (vm.isTerminationException(exception))
            return {};
        (void)scope.tryClearException();
        JSValue current = requireMap->get(globalObject, keyString);
        RETURN_IF_EXCEPTION(scope, {});
        if (current == JSValue(module)) {
            requireMap->remove(globalObject, keyString);
            RETURN_IF_EXCEPTION(scope, {});
        }
        throwException(globalObject, scope, exception);
        return {};
    }
    return JSValue::encode(exports);
}

} // namespace Bun
