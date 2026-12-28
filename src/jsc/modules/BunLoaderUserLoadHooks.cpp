#include "root.h"

#include "BunLoaderUserLoadHooks.h"

#include "BunClientData.h"
#include "BunLoaderAnswer.h"
#include "BunLoaderFault.h"
#include "BunLoaderKeyedLoad.h"
#include "BunLoaderResolveOrigin.h"
#include "helpers.h"
#include "ImportMetaObject.h"
#include "JSCommonJSModule.h"
#include "ModuleLoader.h"
#include "ObjectModule.h"
#include "ZigGlobalObject.h"
#include "ZigSourceProvider.h"

#include <JavaScriptCore/JSCInlines.h>
#include <JavaScriptCore/JSDestructibleObject.h>
#include <JavaScriptCore/JSFunction.h>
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

extern "C" int32_t BunLoader__requireStep(JSC::JSGlobalObject*, const Bun::ResolvedFile*, const BunString* typeAttribute, JSC::EncodedJSValue* handler, BunString* loader);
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

enum class KeyedCompletionKind : uint8_t { CommonJSExports,
    CommonJSValue,
    NamespacePending };
struct KeyedCompletion {
    KeyedCompletionKind kind { KeyedCompletionKind::CommonJSExports };
    JSValue value;
};

static KeyedCompletion fillKeyedRecord(Zig::GlobalObject* globalObject, const String& key, JSObject* holder, JSValue originalSpecifier = {})
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    MarkedArgumentBuffer roots;
    roots.append(jsString(vm, key));
    roots.append(holder);
    roots.append(holder);
    roots.append(originalSpecifier ? originalSpecifier : jsUndefined());
    ASSERT(!roots.hasOverflowed());
    JSValue function = globalObject->get(globalObject, WebCore::clientData(vm)->builtinNames().requireESMPrivateName());
    RETURN_IF_EXCEPTION(scope, {});
    Strong<Unknown> keptFunction(vm, function);
    JSValue result = JSC::call(globalObject, function, JSC::getCallData(function), jsUndefined(), roots);
    RETURN_IF_EXCEPTION(scope, {});
    if (result == JSValue(holder))
        return {};
    return { KeyedCompletionKind::NamespacePending, result };
}

static JSValue assignNamespace(Zig::GlobalObject* globalObject, JSObject* holder, JSValue value)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    MarkedArgumentBuffer arguments;
    arguments.append(holder);
    arguments.append(value);
    ASSERT(!arguments.hasOverflowed());
    JSValue function = globalObject->get(globalObject, WebCore::clientData(vm)->builtinNames().assignCommonJSNamespacePrivateName());
    RETURN_IF_EXCEPTION(scope, {});
    Strong<Unknown> keptFunction(vm, function);
    RELEASE_AND_RETURN(scope, JSC::call(globalObject, function, JSC::getCallData(function), jsUndefined(), arguments));
}

static KeyedCompletion serveTranspiled(Zig::GlobalObject* globalObject, const String& key, ErrorableResolvedSource& res, uint64_t tableId, unsigned text, JSCommonJSModule* module, bool owned, JSValue originalSpecifier)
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
    case SyntheticModuleType::JSONForObjectLoader:
        data = JSONParseWithException(globalObject, source.source_code.toWTFString(BunString::NonNull));
        RETURN_IF_EXCEPTION(scope, {});
        break;
    case SyntheticModuleType::ExportsObject:
    case SyntheticModuleType::ExportDefaultObject:
        data = JSValue::decode(source.jsvalue_for_export);
        if (!data) {
            throwException(globalObject, scope, createSyntaxError(globalObject, "Failed to parse Object"_s));
            return {};
        }
        break;
    default:
        break;
    }
    if (data) {
        module->setExportsObject(data);
        module->hasEvaluated = true;
        if (owned)
            module->fromOwnRead = true;
        return { KeyedCompletionKind::CommonJSValue, data };
    }
    auto provider = Zig::SourceProvider::create(globalObject, source);
    provider->setLoadIdentity(tableId, text);
    provideKeyedSource(globalObject, key, JSSourceCode::create(vm, SourceCode(WTF::move(provider))));
    RETURN_IF_EXCEPTION(scope, {});
    RELEASE_AND_RETURN(scope, fillKeyedRecord(globalObject, key, module, originalSpecifier));
}

static KeyedCompletion serveLoader(Zig::GlobalObject* globalObject, const String& key, uint64_t tableId, BunLoaderType loader, JSCommonJSModule* module, const String& referrerString, const String& typeString, bool owned, bool& needsFill, JSValue originalSpecifier)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    ResolvedFile file = resolveFile(globalObject, key, true);
    RETURN_IF_EXCEPTION(scope, {});
    BunString referrer = Bun::toString(referrerString);
    BunString type = Bun::toString(typeString);
    ErrorableResolvedSource res;
    if (!isJavaScriptLoader(loader)) {
        BunString keyZ = Bun::toString(key);
        BunLoader__transpileFile(globalObject, &keyZ, &file, &referrer, typeString.isNull() ? nullptr : &type, loader, &res);
        RETURN_IF_EXCEPTION(scope, {});
        RELEASE_AND_RETURN(scope, serveTranspiled(globalObject, key, res, tableId, 0, module, owned, originalSpecifier));
    }
    BunString read = Zig::BunStringEmpty;
    ErrorableResolvedSource readError;
    if (!BunLoader__readFile(globalObject, &file.path, &read, &readError)) {
        Zig::throwException(scope, readError.result.err, globalObject);
        return {};
    }
    if (!typeString.isNull()) {
        JSValue result = KeyedLoad::compileSelectedTypedText(globalObject, key, WTF::move(file), referrerString, typeString, tableId, read, loader, module);
        RETURN_IF_EXCEPTION(scope, {});
        if (result == JSValue(module))
            return {};
        needsFill = true;
        return {};
    }
    String source = read.transferToWTFString();
    String written;
    transpileKeyedText(globalObject, key, &file, tableId, referrerString, Zig::toEncodedSlice(source.impl()), loader, res, KeyedModuleType::Path, String(), &written);
    RETURN_IF_EXCEPTION(scope, {});
    unsigned text = 0;
    bool entryTakes = res.success && !res.result.value.isCommonJSModule && KeyedLoad::requireEntryTakes(globalObject, key);
    RETURN_IF_EXCEPTION(scope, {});
    if (entryTakes) {
        text = tellCompiled(globalObject, key, tableId, jsString(vm, source), loader);
        RETURN_IF_EXCEPTION(scope, {});
        KeyedLoad::keepWrittenSpecifiers(globalObject, key, tableId, WTF::move(written));
    }
    RELEASE_AND_RETURN(scope, serveTranspiled(globalObject, key, res, tableId, text, module, owned, originalSpecifier));
}

// The unbound require builtin is overridable; compose its native resolution and loading steps without calling it.
static JSValue requireKeyAsBun(Zig::GlobalObject* globalObject, JSValue keyValue, const OwnedLoadRequest* attribution, bool plainResolve = true)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSValue parent = attribution ? attribution->parent : jsUndefined();
    JSValue options = attribution ? attribution->options : jsUndefined();
    int32_t argumentCount = attribution ? attribution->argumentCount : 1;
    auto& builtinNames = WebCore::clientData(vm)->builtinNames();
    // Bun's own `require` reads these on every call (CommonJS.ts overridableRequire), so this second operation reads
    // them again rather than reusing what the owned request captured: the parent's `filename`, then `options.paths`.
    JSValue parentFilename = attribution ? jsUndefined() : jsEmptyString(vm);
    if (!parent.isUndefinedOrNull()) {
        parentFilename = Bun::requireParentFilename(parent, parent.get(globalObject, builtinNames.filenamePublicName()));
        RETURN_IF_EXCEPTION(scope, {});
    }
    JSValue paths = jsUndefined();
    if (options.toBoolean(globalObject)) {
        paths = options.get(globalObject, builtinNames.pathsPublicName());
        RETURN_IF_EXCEPTION(scope, {});
    }
    JSValue id = JSValue::decode(Zig::resolveSyncPrivate(globalObject, keyValue, parentFilename, false, false, paths, parent, options, nullptr, plainResolve));
    RETURN_IF_EXCEPTION(scope, {});
    JSValue requireResolved = globalObject->get(globalObject, builtinNames.requireResolvedPrivateName());
    RETURN_IF_EXCEPTION(scope, {});
    MarkedArgumentBuffer arguments;
    arguments.append(id);
    arguments.append(keyValue);
    arguments.append(parentFilename);
    arguments.append(jsNumber(argumentCount));
    arguments.append(options);
    ASSERT(!arguments.hasOverflowed());
    RELEASE_AND_RETURN(scope, JSC::call(globalObject, requireResolved, JSC::getCallData(requireResolved), parent, arguments));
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
    String type;
    if (callFrame->argument(1).isString()) {
        type = callFrame->argument(1).toWTFString(globalObject);
        RETURN_IF_EXCEPTION(scope, {});
        if (type.isEmpty())
            type = String();
    }
    String referrerString = emptyString();
    if (callFrame->argument(2).isString()) {
        referrerString = callFrame->argument(2).toWTFString(globalObject);
        RETURN_IF_EXCEPTION(scope, {});
    }

    // Bun's require loads a native addon with process.dlopen, which no hook or handler takes part in
    // (CommonJS.ts overridableRequire).
    if (path.endsWith(".node"_s))
        return JSValue::encode(stepOf(globalObject, "loader"_s, jsString(vm, String("napi"_s))));

    UserHooksAnswer user = askUserHooks(globalObject, path);
    RETURN_IF_EXCEPTION(scope, {});
    if (user.state == UserHooksAnswer::State::Pending) {
        auto& tables = globalObject->m_loadTables;
        String pendingKey = tables.pendingRequireKey();
        String id = !pendingKey.isNull() && tables.plainPathOfKey(pendingKey) == path ? pendingKey : path;
        JSValue originalSpecifier = id != path ? jsString(vm, path) : JSValue();
        BunString referrer = Bun::toString(referrerString);
        scope.release();
        if (loaderFault(LoaderFault::NoPathScope)) [[unlikely]] {
            refusePendingRequire(globalObject, uncheckedDowncast<JSPromise>(user.promise), id, path, &referrer, originalSpecifier);
        } else {
            SetForScope pathOnly { tables.pathArgument(), path };
            refusePendingRequire(globalObject, uncheckedDowncast<JSPromise>(user.promise), id, path, &referrer, originalSpecifier);
        }
        return {};
    }
    if (user.state == UserHooksAnswer::State::Settled) {
        JSObject* step = stepOf(globalObject, "decision"_s, user.settled->answer);
        step->putDirect(vm, Identifier::fromUid(globalObject->m_loadTables.stepReadName()), JSStepRead::create(globalObject, WTF::move(*user.settled)));
        return JSValue::encode(step);
    }

    ResolvedFile file;
    {
        SetForScope pathOnly { globalObject->m_loadTables.pathArgument(), path };
        file = resolveFile(globalObject, path, true);
        RETURN_IF_EXCEPTION(scope, {});
    }
    EncodedJSValue handler = JSValue::encode(jsUndefined());
    BunString loader = Zig::BunStringEmpty;
    BunString typeAttribute = Bun::toString(type);
    int32_t step = BunLoader__requireStep(globalObject, &file, type.isNull() ? nullptr : &typeAttribute, &handler, &loader);
    RETURN_IF_EXCEPTION(scope, {});
    if (step == stepHandler)
        return JSValue::encode(stepOf(globalObject, "handler"_s, JSValue::decode(handler)));
    return JSValue::encode(stepOf(globalObject, "loader"_s, jsString(vm, loader.transferToWTFString())));
}

JSValue requireUnderKeyImpl(Zig::GlobalObject* globalObject, JSValue keyValue, JSValue stepValue, const OwnedLoadRequest* attribution)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSObject* step = stepValue.getObject();
    bool supplier = attribution && stepValue.isCallable();
    if (!keyValue.isString() || !step || (!attribution && stepValue.isCallable())) {
        throwTypeError(globalObject, scope, "requireUnderKey expects a key and the step that requireStep gave"_s);
        return {};
    }
    String key = keyValue.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, {});
    bool made = globalObject->m_loadTables.isOwnedKey(key);
    globalObject->m_loadTables.recordMadeKey(key);
    if (attribution && attribution->admittedMissingFile) {
        String id = attribution->id.toWTFString(globalObject);
        RETURN_IF_EXCEPTION(scope, {});
        if (id == key)
            RELEASE_AND_RETURN(scope, requireKeyAsBun(globalObject, keyValue, attribution, false));
    }
    if (!globalObject->m_loadTables.idOfKey(key))
        RELEASE_AND_RETURN(scope, requireKeyAsBun(globalObject, keyValue, attribution));
    MarkedArgumentBuffer roots;
    roots.append(keyValue);
    roots.append(stepValue);
    roots.append(attribution ? attribution->parent : jsUndefined());
    ASSERT(!roots.hasOverflowed());
    JSValue decision;
    JSValue handler;
    JSValue evaluate;
    BunLoaderType loader = BunLoaderTypeNone;
    bool hasDecision = false;
    auto validate = [&]() {
        auto validationScope = DECLARE_THROW_SCOPE(vm);
        decision = step->get(globalObject, Identifier::fromString(vm, "decision"_s));
        RETURN_IF_EXCEPTION(validationScope, );
        roots.append(decision);
        JSValue loaderValue = step->get(globalObject, Identifier::fromString(vm, "loader"_s));
        RETURN_IF_EXCEPTION(validationScope, );
        roots.append(loaderValue);
        hasDecision = !decision.isUndefined();
        loader = BunLoaderTypeNone;
        if (!hasDecision && loaderValue.isString()) {
            String name = loaderValue.toWTFString(globalObject);
            RETURN_IF_EXCEPTION(validationScope, );
            BunString nameZ = Bun::toString(name);
            loader = BunLoader__loaderNamed(&nameZ);
        }
        if (!attribution) {
            if (hasDecision ? !loaderValue.isUndefined() : loader == BunLoaderTypeNone)
                throwTypeError(globalObject, validationScope, "requireUnderKey expects a { decision } or { loader } step"_s);
            return;
        }
        handler = step->get(globalObject, Identifier::fromString(vm, "handler"_s));
        RETURN_IF_EXCEPTION(validationScope, );
        roots.append(handler);
        evaluate = step->get(globalObject, Identifier::fromString(vm, "evaluate"_s));
        RETURN_IF_EXCEPTION(validationScope, );
        roots.append(evaluate);
        ASSERT(!roots.hasOverflowed());
        unsigned arms = hasDecision + !loaderValue.isUndefined() + !handler.isUndefined();
        if (arms != 1 || (!loaderValue.isUndefined() && loader == BunLoaderTypeNone)
            || (!handler.isUndefined() && !handler.isCallable())
            || (!evaluate.isUndefined() && (loader == BunLoaderTypeNone || !evaluate.isCallable())))
            throwTypeError(globalObject, validationScope, "requireUnderKey expects one decision, loader or handler, with evaluate only beside a loader"_s);
    };
    if (!supplier) {
        validate();
        RETURN_IF_EXCEPTION(scope, {});
    }
    JSMap* requireMap = globalObject->requireMap();
    JSValue placed = requireMap->get(globalObject, keyValue);
    RETURN_IF_EXCEPTION(scope, {});
    if (placed.toBoolean(globalObject)) {
        if (attribution) {
            applyOwnedCommonJSChild(globalObject, placed, attribution->parent, "native-cache-hit"_s);
            RETURN_IF_EXCEPTION(scope, {});
        } else if (auto* existing = dynamicDowncast<JSCommonJSModule>(placed)) {
            existing->load(vm, globalObject);
            RETURN_IF_EXCEPTION(scope, {});
        }
        RELEASE_AND_RETURN(scope, placed.get(globalObject, WebCore::clientData(vm)->builtinNames().exportsPublicName()));
    }
    if (attribution) {
        size_t query = globalObject->m_loadTables.queryStart(key);
        if (StringView(key).left(query == notFound ? key.length() : query).endsWith(".node"_s))
            RELEASE_AND_RETURN(scope, callOwnedRequire(globalObject, *attribution, keyValue));
    }
    uint64_t tableId = globalObject->m_loadTables.idOfKey(key);
    if (!tableId)
        RELEASE_AND_RETURN(scope, requireKeyAsBun(globalObject, keyValue, attribution));
    auto* module = JSCommonJSModule::create(globalObject, key, constructEmptyObject(globalObject), false, attribution ? attribution->parent : jsUndefined());
    RETURN_IF_EXCEPTION(scope, {});
    roots.append(module);
    module->placedByRequire = true;
    KeyedCompletion completion;
    auto fill = [&]() -> JSValue {
        auto fillScope = DECLARE_THROW_SCOPE(vm);
        requireMap->set(globalObject, keyValue, module);
        RETURN_IF_EXCEPTION(fillScope, {});
        CommonJSRequirePrelude prelude;
        prelude.referrer = emptyString();
        if (attribution) {
            prelude = commonJSRequirePrelude(globalObject, attribution->parentFilename, attribution->argumentCount, attribution->options);
            RETURN_IF_EXCEPTION(fillScope, {});
        }
        if (supplier) {
            MarkedArgumentBuffer arguments;
            arguments.append(prelude.type.isNull() ? jsUndefined() : jsString(vm, prelude.type));
            arguments.append(jsString(vm, prelude.referrer));
            ASSERT(!arguments.hasOverflowed());
            JSValue supplied;
            if (loaderFault(LoaderFault::NoPendingKeyScope)) [[unlikely]] {
                supplied = JSC::call(globalObject, stepValue, JSC::getCallData(stepValue), jsUndefined(), arguments);
            } else {
                SetForScope pendingRequireKey { globalObject->m_loadTables.pendingRequireKey(), key };
                supplied = JSC::call(globalObject, stepValue, JSC::getCallData(stepValue), jsUndefined(), arguments);
            }
            RETURN_IF_EXCEPTION(fillScope, {});
            roots.append(supplied);
            step = supplied.getObject();
            if (!step || supplied.isCallable()) {
                throwTypeError(globalObject, fillScope, "owned load supplier must return a step"_s);
                return {};
            }
            validate();
            RETURN_IF_EXCEPTION(fillScope, {});
        }
        // Once the step's decision and the request's type are known: a supplier's own step is known only here.
        if (!hasDecision && prelude.type.isNull())
            globalObject->m_loadTables.recordOwnModule(key, module);
        if (attribution && !prelude.type.isNull() && !evaluate.isUndefined()) {
            throwTypeError(globalObject, fillScope, "evaluate is not valid for a typed request"_s);
            return {};
        }
        String plainPathString = globalObject->m_loadTables.plainPathOfKey(key);
        BunString keyZ = Bun::toString(key);
        BunString referrer = Bun::toString(prelude.referrer);
        std::optional<CheckedAnswer> ownRead;
        const CheckedAnswer* read = nullptr;
        auto readDecision = [&]() -> const CheckedAnswer* {
            if (read)
                return read;
            JSValue kept = step->getDirect(vm, Identifier::fromUid(globalObject->m_loadTables.stepReadName()));
            auto* token = kept ? dynamicDowncast<JSStepRead>(kept) : nullptr;
            if (token && token->read().answer == decision)
                read = &token->read();
            else {
                ownRead.emplace(checkUserAnswer(globalObject, plainPathString, decision));
                read = &*ownRead;
            }
            return read;
        };
        auto fillRecord = [&]() {
            completion = fillKeyedRecord(globalObject, key, module, attribution ? attribution->specifier : JSValue());
        };
        auto* entry = globalObject->moduleLoader()->getRegisteredMayBeNull(Identifier::fromString(vm, key), ScriptFetchParameters::Type::JavaScript);
        bool fetched = entry && entry->status() >= ModuleRegistryEntry::Status::Fetched;
        bool started = entry && entry->status() != ModuleRegistryEntry::Status::New;
        if (hasDecision && !prelude.type.isNull()) {
            const CheckedAnswer* answer = readDecision();
            RETURN_IF_EXCEPTION(fillScope, {});
            JSValue result = KeyedLoad::serveTypedDecision<false>(globalObject, key, nullptr, prelude.referrer, tableId, *answer, module, nullptr);
            RETURN_IF_EXCEPTION(fillScope, {});
            roots.append(result);
            if (result != JSValue(module)) {
                provideKeyedSource(globalObject, key, uncheckedDowncast<JSSourceCode>(result));
                RETURN_IF_EXCEPTION(fillScope, {});
                fillRecord();
            }
        } else if (made && !globalObject->m_loadTables.recordInMaking(key) && (fetched || (started && hasDecision))) {
            if (hasDecision) {
                const CheckedAnswer* answer = readDecision();
                RETURN_IF_EXCEPTION(fillScope, {});
                serveForLiveRecord(globalObject, *answer, key, &referrer, true);
                RETURN_IF_EXCEPTION(fillScope, {});
            }
            fillRecord();
        } else if (fetched) {
            bool completed = false;
            if (hasDecision) {
                const CheckedAnswer* answer = readDecision();
                RETURN_IF_EXCEPTION(fillScope, {});
                JSValue served = serveAnswer<true>(globalObject, *answer, { &keyZ, &referrer, module, nullptr });
                RETURN_IF_EXCEPTION(fillScope, {});
                JSValue result = requireResultOf(globalObject, served, module);
                RETURN_IF_EXCEPTION(fillScope, {});
                completed = result == JSValue(module);
                if (completed)
                    globalObject->m_loadTables.recordOwnModule(key, module);
            }
            if (!completed)
                fillRecord();
        } else if (attribution && !handler.isUndefined()) {
            ResolvedFile file = resolveFile(globalObject, key, true);
            RETURN_IF_EXCEPTION(fillScope, {});
            module->m_loadTableId = tableId;
            module->m_loadKey = key;
            String filename = file.path.toWTFString();
            SetForScope<const ResolvedFile*> readScope { module->m_keyedReadFile, &file };
            evaluateCommonJSCustomExtension(globalObject, module, filename, jsString(vm, filename), handler);
        } else if (attribution && !evaluate.isUndefined() && isJavaScriptLoader(loader)) {
            MarkedArgumentBuffer arguments;
            arguments.append(module);
            ASSERT(!arguments.hasOverflowed());
            JSValue callable = JSC::call(globalObject, evaluate, JSC::getCallData(evaluate), jsUndefined(), arguments);
            RETURN_IF_EXCEPTION(fillScope, {});
            roots.append(callable);
            if (!callable.isCallable()) {
                throwTypeError(globalObject, fillScope, "owned graph evaluate must return a function"_s);
                return {};
            }
            module->hasEvaluated = true;
            module->hasBody = true;
            MarkedArgumentBuffer bodyArguments;
            JSC::call(globalObject, callable, JSC::getCallData(callable), jsUndefined(), bodyArguments);
        } else if (!hasDecision) {
            bool needsFill = false;
            completion = serveLoader(globalObject, key, tableId, loader, module, prelude.referrer, prelude.type, !!attribution, needsFill, attribution ? attribution->specifier : JSValue());
            RETURN_IF_EXCEPTION(fillScope, {});
            if (needsFill)
                fillRecord();
        } else {
            const CheckedAnswer* answer = readDecision();
            RETURN_IF_EXCEPTION(fillScope, {});
            KeyedText keyed { key, nullptr, tableId, 0, "require"_s, KeyedModuleType::Text, prelude.referrer, !entry || entry->status() == ModuleRegistryEntry::Status::New, nullptr };
            JSValue served = serveAnswer<true>(globalObject, *answer, { &keyZ, &referrer, module, &keyed });
            RETURN_IF_EXCEPTION(fillScope, {});
            JSValue result = requireResultOf(globalObject, served, module);
            RETURN_IF_EXCEPTION(fillScope, {});
            roots.append(result);
            if (result == JSValue(module)) {
                globalObject->m_loadTables.recordOwnModule(key, module);
            } else {
                provideKeyedSource(globalObject, key, uncheckedDowncast<JSSourceCode>(result));
                RETURN_IF_EXCEPTION(fillScope, {});
                fillRecord();
            }
        }
        RETURN_IF_EXCEPTION(fillScope, {});
        if (completion.value)
            roots.append(completion.value);
        ASSERT(!roots.hasOverflowed());
        if (attribution)
            return jsUndefined();
        if (completion.kind == KeyedCompletionKind::CommonJSValue)
            return completion.value;
        if (completion.kind == KeyedCompletionKind::NamespacePending) {
            assignNamespace(globalObject, module, completion.value);
            RETURN_IF_EXCEPTION(fillScope, {});
        }
        RELEASE_AND_RETURN(fillScope, module->exportsObject());
    };
    JSValue result = fill();
    if (auto* exception = scope.exception()) {
        if (vm.isTerminationException(exception))
            return {};
        Strong<JSC::Exception> original(vm, exception);
        (void)scope.tryClearException();
        if (attribution) {
            requireMap->remove(globalObject, keyValue);
            RETURN_IF_EXCEPTION(scope, {});
        } else {
            JSValue current = requireMap->get(globalObject, keyValue);
            RETURN_IF_EXCEPTION(scope, {});
            if (current == JSValue(module)) {
                requireMap->remove(globalObject, keyValue);
                RETURN_IF_EXCEPTION(scope, {});
            }
        }
        globalObject->m_loadTables.clearOwnModuleIf(key, module);
        throwException(globalObject, scope, original.get());
        return {};
    }
    if (!attribution)
        return result;
    if (completion.kind == KeyedCompletionKind::NamespacePending)
        RELEASE_AND_RETURN(scope, assignNamespace(globalObject, module, completion.value));
    applyOwnedCommonJSChild(globalObject, module, attribution->parent, "native-cache-hit"_s);
    RETURN_IF_EXCEPTION(scope, {});
    RELEASE_AND_RETURN(scope, module->exportsObject());
}

JSC_DEFINE_HOST_FUNCTION(jsBunLoader_requireUnderKey, (JSGlobalObject * lexicalGlobalObject, CallFrame* callFrame))
{
    auto* globalObject = defaultGlobalObject(lexicalGlobalObject);
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    RELEASE_AND_RETURN(scope, JSValue::encode(requireUnderKeyImpl(globalObject, callFrame->argument(0), callFrame->argument(1))));
}

JSValue createBunLoaderRequireUnderKey(Zig::GlobalObject* globalObject)
{
    // Private visibility keeps bun:loader's forwarding hop out of extension error stacks (default stackTraceLimit = 10).
    return JSFunction::create(globalObject->vm(), globalObject, 2, "requireUnderKey"_s, jsBunLoader_requireUnderKey, ImplementationVisibility::Private);
}

} // namespace Bun
