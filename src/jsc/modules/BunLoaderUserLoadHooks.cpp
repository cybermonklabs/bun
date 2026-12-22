#include "root.h"

#include "BunLoaderUserLoadHooks.h"

#include "BunClientData.h"
#include "BunLoaderKeyedLoad.h"
#include "helpers.h"
#include "JSCommonJSModule.h"
#include "ModuleLoader.h"
#include "ObjectModule.h"
#include "ZigGlobalObject.h"
#include "ZigSourceProvider.h"

#include <JavaScriptCore/JSCInlines.h>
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
// set, which CommonJS.ts requireESMFromHijackedExtension writes to `exports` of its `this`.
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

// What Bun's require gives for a text that it transpiled under the key. A hook's text becomes one ES provider of what
// Bun printed, whatever its kind, so a CommonJS body in it never runs (handleVirtualModuleResult). A file's own
// CommonJS body is refused: the load compiles each one itself. A file's data becomes its exports
// (fetchCommonJSModuleNonBuiltin). An ES module is served from the key's ES record.
static JSValue serveTranspiled(Zig::GlobalObject* globalObject, const String& key, ErrorableResolvedSource& res, bool hookText, uint64_t tableId, unsigned text)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    if (!res.success) {
        Zig::throwException(scope, res.result.err, globalObject);
        return {};
    }
    auto& source = res.result.value;
    if (!hookText) {
        if (source.isCommonJSModule) {
            throwTypeError(globalObject, scope, makeString("requireUnderKey does not run "_s, key, ": Bun compiles it as a CommonJS module"_s));
            return {};
        }
        switch (source.tag) {
        case SyntheticModuleType::JSONForObjectLoader: {
            String json = source.source_code.toWTFString(BunString::NonNull);
            RELEASE_AND_RETURN(scope, JSONParseWithException(globalObject, json));
        }
        case SyntheticModuleType::ExportsObject:
        case SyntheticModuleType::ExportDefaultObject: {
            JSValue value = JSValue::decode(source.jsvalue_for_export);
            if (!value) {
                throwException(globalObject, scope, createSyntaxError(globalObject, "Failed to parse Object"_s));
                return {};
            }
            return value;
        }
        default:
            break;
        }
    }
    auto provider = Zig::SourceProvider::create(globalObject, source);
    provider->setLoadIdentity(tableId, text);
    provideKeyedSource(globalObject, key, JSSourceCode::create(vm, SourceCode(WTF::move(provider))));
    RETURN_IF_EXCEPTION(scope, {});
    RELEASE_AND_RETURN(scope, requireKeyedRecord(globalObject, key));
}

// A hook decision, as Bun's own require serves one for its module record (handleVirtualModuleResult).
static JSValue serveDecision(Zig::GlobalObject* globalObject, const String& key, uint64_t tableId, JSValue decision)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    String plainPathString = globalObject->m_loadTables.plainPathOfKey(key);
    BunString plainPath = Bun::toString(plainPathString);
    OnLoadResult result = handleOnLoadResultNotPromise(globalObject, decision, &plainPath, false);
    RETURN_IF_EXCEPTION(scope, {});
    switch (result.type) {
    case OnLoadResultTypeObject: {
        JSObject* exports = result.value.object.getObject();
        JSValue esModule = exports->getIfPropertyExists(globalObject, vm.propertyNames->__esModule);
        RETURN_IF_EXCEPTION(scope, {});
        if (esModule && esModule.toBoolean(globalObject)) {
            JSValue defaultValue = exports->getIfPropertyExists(globalObject, vm.propertyNames->defaultKeyword);
            RETURN_IF_EXCEPTION(scope, {});
            if (defaultValue && !defaultValue.isUndefined())
                return defaultValue;
        }
        JSSourceCode* source = Zig::createObjectModuleSourceCode(globalObject, exports, String(key));
        RETURN_IF_EXCEPTION(scope, {});
        provideKeyedSource(globalObject, key, source);
        RETURN_IF_EXCEPTION(scope, {});
        RELEASE_AND_RETURN(scope, requireKeyedRecord(globalObject, key));
    }
    case OnLoadResultTypeCode: {
        BunLoaderType loader = result.value.sourceText.loader;
        unsigned text = 0;
        if (isJavaScriptLoader(loader)) {
            JSValue contents = result.value.sourceText.value;
            JSValue source = contents.isString() ? contents : jsString(vm, Zig::toStringCopy(result.value.sourceText.string));
            text = tellCompiled(globalObject, key, tableId, source, loader);
            RETURN_IF_EXCEPTION(scope, {});
        }
        ErrorableResolvedSource res;
        transpileKeyedText(globalObject, key, tableId, String(), result.value.sourceText.string, loader, res, KeyedModuleType::Text);
        RETURN_IF_EXCEPTION(scope, {});
        RELEASE_AND_RETURN(scope, serveTranspiled(globalObject, key, res, true, tableId, text));
    }
    default:
        throwException(globalObject, scope, result.value.error);
        return {};
    }
}

static JSValue serveLoader(Zig::GlobalObject* globalObject, const String& key, uint64_t tableId, BunLoaderType loader)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    ErrorableResolvedSource res;
    if (!isJavaScriptLoader(loader)) {
        BunString keyZ = Bun::toString(key);
        BunString referrer = Zig::BunStringEmpty;
        Bun__transpileFile(globalObject->bunVM(), globalObject, &keyZ, &referrer, nullptr, &res, false, false, loader);
        RETURN_IF_EXCEPTION(scope, {});
        RELEASE_AND_RETURN(scope, serveTranspiled(globalObject, key, res, false, tableId, 0));
    }

    String plainPathString = globalObject->m_loadTables.plainPathOfKey(key);
    BunString plainPath = Bun::toString(plainPathString);
    BunString read = Zig::BunStringEmpty;
    ErrorableResolvedSource readError;
    if (!BunLoader__readFile(globalObject, &plainPath, &read, &readError)) {
        Zig::throwException(scope, readError.result.err, globalObject);
        return {};
    }
    String source = read.transferToWTFString();
    unsigned text = tellCompiled(globalObject, key, tableId, jsString(vm, source), loader);
    RETURN_IF_EXCEPTION(scope, {});
    transpileKeyedText(globalObject, key, tableId, String(), Zig::toEncodedSlice(source.impl()), loader, res);
    RETURN_IF_EXCEPTION(scope, {});
    RELEASE_AND_RETURN(scope, serveTranspiled(globalObject, key, res, false, tableId, text));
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

    BunString pathZ = Bun::toString(path);
    JSValue decision = JSValue::decode(Bun__runVirtualModule(globalObject, &pathZ));
    RETURN_IF_EXCEPTION(scope, {});
    if (decision && !decision.isUndefinedOrNull()) {
        if (auto* promise = dynamicDowncast<JSPromise>(decision)) {
            // requireStep is not given the requiring module, which Bun's own `require` passes.
            BunString referrer = Zig::BunStringEmpty;
            scope.release();
            refusePendingRequire(globalObject, promise, path, &referrer);
            return {};
        }
        OnLoadResult checked = handleOnLoadResultNotPromise(globalObject, decision, &pathZ, false);
        RETURN_IF_EXCEPTION(scope, {});
        if (checked.type == OnLoadResultTypeError) {
            throwException(globalObject, scope, checked.value.error);
            return {};
        }
        return JSValue::encode(stepOf(globalObject, "decision"_s, decision));
    }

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
    uint64_t tableId = globalObject->m_loadTables.idOfKey(key);
    if (!tableId)
        return throwVMTypeError(globalObject, scope, makeString("No live load of this realm holds the query of "_s, key));

    // The two keys give different results, so a step holds exactly one. It is read before the registry check, so a
    // bad step is refused for a key that already has a record too.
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

    // An ES record of the key that the module loader already fetched serves the require, as Bun's own require
    // returns at its registry check (fetchCommonJSModule). Bun's own require gives a decision of its hooks to its own
    // handling of a hook's answer before that check, which throws a refusal or a compile error and makes an object
    // answer's __esModule default the require's exports. A key that a load made sets the decision aside, as for every
    // later request of it (requireImportedRecord).
    auto* entry = globalObject->moduleLoader()->registryEntry(Identifier::fromString(vm, key));
    if (entry && entry->status() >= ModuleRegistryEntry::Status::Fetched) {
        if (hasDecision && !made) {
            String plainPathString = globalObject->m_loadTables.plainPathOfKey(key);
            BunString plainPath = Bun::toString(plainPathString);
            // requireUnderKey is not given the requiring module, which Bun's own `require` passes.
            BunString referrer = Zig::BunStringEmpty;
            auto* target = JSCommonJSModule::create(globalObject, key, constructEmptyObject(globalObject), false, jsUndefined());
            RETURN_IF_EXCEPTION(scope, {});
            ErrorableResolvedSource res;
            JSValue handled = handleRequireVirtualModuleResult(globalObject, decision, &res, &plainPath, &referrer, target);
            RETURN_IF_EXCEPTION(scope, {});
            if (handled == target)
                RELEASE_AND_RETURN(scope, JSValue::encode(target->exportsObject()));
            auto* settled = uncheckedDowncast<JSPromise>(handled);
            if (settled->status() == JSPromise::Status::Rejected) {
                settled->markAsHandled();
                throwException(globalObject, scope, settled->result());
                return {};
            }
        }
        RELEASE_AND_RETURN(scope, JSValue::encode(requireKeyedRecord(globalObject, key)));
    }

    if (hasDecision)
        RELEASE_AND_RETURN(scope, JSValue::encode(serveDecision(globalObject, key, tableId, decision)));
    RELEASE_AND_RETURN(scope, JSValue::encode(serveLoader(globalObject, key, tableId, loader)));
}

} // namespace Bun
