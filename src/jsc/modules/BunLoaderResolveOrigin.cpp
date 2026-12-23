#include "root.h"

#include "BunLoaderResolveOrigin.h"

#include "BunClientData.h"
#include "BunLoaderKeyedLoad.h"
#include "helpers.h"
#include "ImportMetaObject.h"
#include "JSCommonJSModule.h"
#include "JSWrappingFunction.h"
#include "PathInlines.h"
#include "WebCoreJSBuiltins.h"
#include "ZigGlobalObject.h"

#include <JavaScriptCore/FunctionExecutable.h>
#include <JavaScriptCore/FunctionPrototype.h>
#include <JavaScriptCore/JSBoundFunction.h>
#include <JavaScriptCore/JSCInlines.h>
#include <JavaScriptCore/JSMap.h>
#include <JavaScriptCore/JSMapInlines.h>
#include <JavaScriptCore/JSModuleLoader.h>
#include <JavaScriptCore/ScriptFetchParameters.h>

// src/jsc/bindings/JSWrappingFunction.cpp
extern "C" JSC::EncodedJSValue Bun__JSWrappingFunction__getWrappedFunction(JSC::EncodedJSValue, Zig::GlobalObject*);

namespace Bun {

using namespace JSC;

namespace ResolveOrigin {

// A nativeOnlyResolveHook wrapper's call: its callback's, with the same receiver, arguments, result and throw.
JSC_DEFINE_HOST_FUNCTION(callNativeOnlyResolveCallback, (JSGlobalObject * globalObject, CallFrame* callFrame))
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSValue callback = JSValue::decode(Bun__JSWrappingFunction__getWrappedFunction(JSValue::encode(callFrame->jsCallee()), defaultGlobalObject(globalObject)));
    MarkedArgumentBuffer arguments;
    for (size_t i = 0; i < callFrame->argumentCount(); ++i)
        arguments.append(callFrame->uncheckedArgument(i));
    if (arguments.hasOverflowed()) [[unlikely]] {
        throwOutOfMemoryError(globalObject, scope);
        return {};
    }
    RELEASE_AND_RETURN(scope, JSValue::encode(JSC::call(globalObject, callback, JSC::getCallData(callback), callFrame->thisValue(), arguments)));
}

// `value` when it is a native `require` of this realm with no bound argument (a module's `require` or the function
// `createRequire` made, CommonJS.ts `require` bound to its parent module); null for any other value. Reads no property
// and runs no proxy trap.
static JSBoundFunction* nativeRequireHandle(Zig::GlobalObject* globalObject, JSValue value)
{
    auto* handle = dynamicDowncast<JSBoundFunction>(value);
    if (!handle || handle->targetFunction() != globalObject->requireFunctionUnbound() || handle->boundArgsLength())
        return nullptr;
    return handle;
}

// Whether user code replaced `Module.prototype.require`, which every native `require` then calls in place of Bun's own
// (CommonJS.ts `require`, NodeModuleModule.cpp setterRequireFunction).
static bool requireIsReplaced(Zig::GlobalObject* globalObject)
{
    auto& vm = globalObject->vm();
    auto* current = dynamicDowncast<JSFunction>(globalObject->getDirect(vm, WebCore::clientData(vm)->builtinNames().overridableRequirePrivateName()));
    if (!current || !current->isBuiltinFunction())
        return true;
    return current->jsExecutable()->unlinkedExecutable() != WebCore::clientData(vm)->builtinFunctions().commonJSBuiltins().commonJSOverridableRequireCodeExecutable();
}

} // namespace ResolveOrigin

using namespace ResolveOrigin;

bool OwnedRequire::isFileKey(Zig::GlobalObject* globalObject, const String& key) const
{
    if (!isAbsolutePath(key))
        return false;
    size_t query = globalObject->m_loadTables.queryStart(key);
    if (query == notFound)
        return false;
    String keyQuery = key.substring(query + 1);
    return queries.contains(keyQuery) || globalObject->m_loadTables.holds(keyQuery);
}

JSObject* nativeOnlyResolveCallback(JSObject* callback)
{
    auto* wrapper = dynamicDowncast<Zig::JSWrappingFunction>(callback);
    if (!wrapper || wrapper->nativeFunction() != toTagged(callNativeOnlyResolveCallback))
        return nullptr;
    return JSValue::decode(Bun__JSWrappingFunction__getWrappedFunction(JSValue::encode(wrapper), defaultGlobalObject(wrapper->globalObject()))).getObject();
}

JSValue resolveOwnedRequire(Zig::GlobalObject* globalObject, OwnedRequire& owned, JSValue specifierValue, JSValue fromValue, std::span<const BunString> paths)
{
    if (!fromValue.isString())
        return {};
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    auto& tables = globalObject->m_loadTables;
    uint64_t tableId = tables.idOfKey(owned.ownerKey);
    if (!tableId)
        return {};
    String specifier = specifierValue.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, {});
    // Bun's own resolution refuses an empty id with its own error.
    if (specifier.isEmpty())
        return {};
    String from = fromValue.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, {});

    owned.tableId = tableId;
    owned.table = tables.objectOfId(tableId);
    owned.queries = tables.queriesOfId(tableId);

    String resolving = resolvingSpecifier(specifier);
    String user;
    bool otherNamespace = runUserResolveHooks(globalObject, resolving, from, user);
    RETURN_IF_EXCEPTION(scope, {});
    if (auto virtualModule = virtualModuleOfAnswer(globalObject, user, from))
        return jsString(vm, *virtualModule);
    if (!otherNamespace) {
        MarkedArgumentBuffer arguments;
        arguments.append(jsString(vm, specifier));
        arguments.append(jsString(vm, from));
        arguments.append(jsNull());
        arguments.append(user.isNull() ? jsNull() : jsString(vm, user));
        arguments.append(jsString(vm, String("require"_s)));
        arguments.append(jsNull());
        ASSERT(!arguments.hasOverflowed());
        JSValue answer = callLoadTable(globalObject, owned.table, "resolve"_s, arguments);
        RETURN_IF_EXCEPTION(scope, {});
        if (!answer.isUndefinedOrNull()) {
            String key = KeyedLoad::keyOfResolveAnswer(globalObject, owned.tableId, answer);
            RETURN_IF_EXCEPTION(scope, {});
            return jsString(vm, key);
        }
    }

    String resolved = resolveAfterUserHooks(globalObject, resolving, from, user, true, paths);
    RETURN_IF_EXCEPTION(scope, {});
    return jsString(vm, resolved);
}

JSC_DEFINE_HOST_FUNCTION(jsBunLoader_nativeOnlyResolveHook, (JSGlobalObject * lexicalGlobalObject, CallFrame* callFrame))
{
    auto* globalObject = defaultGlobalObject(lexicalGlobalObject);
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSValue callback = callFrame->argument(0);
    if (!callback.isCallable())
        return throwVMTypeError(globalObject, scope, "nativeOnlyResolveHook expects a function"_s);
    BunString name = Zig::BunStringEmpty;
    auto* wrapper = Zig::JSWrappingFunction::create(vm, globalObject, &name, callNativeOnlyResolveCallback, callback);
    // JSWrappingFunction gives its functions Object.prototype; this one is called like any function.
    wrapper->setPrototypeDirect(vm, globalObject->functionPrototype());
    return JSValue::encode(wrapper);
}

JSC_DEFINE_HOST_FUNCTION(jsBunLoader_requireWithOwner, (JSGlobalObject * lexicalGlobalObject, CallFrame* callFrame))
{
    auto* globalObject = defaultGlobalObject(lexicalGlobalObject);
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSValue ownerKey = callFrame->argument(0);
    JSValue specifier = callFrame->argument(2);
    JSValue loadKey = callFrame->argument(3);
    if (!ownerKey.isString())
        return throwVMTypeError(globalObject, scope, "requireWithOwner expects ownerKey to be a string"_s);
    JSBoundFunction* handle = nativeRequireHandle(globalObject, callFrame->argument(1));
    if (!handle)
        return throwVMTypeError(globalObject, scope, "requireWithOwner expects nativeRequire to be a require function of this realm"_s);
    if (!loadKey.isCallable())
        return throwVMTypeError(globalObject, scope, "requireWithOwner expects loadKey to be a function"_s);
    String owner = ownerKey.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, {});
    globalObject->m_loadTables.recordMadeKey(owner);

    // The require call this request makes: the specifier, then every argument after loadKey.
    int32_t argumentCount = static_cast<int32_t>(callFrame->argumentCount() - 3);
    JSValue parent = handle->boundThis();
    auto* parentModule = dynamicDowncast<JSCommonJSModule>(parent);
    // An owner key that Bun's own virtual-module path serves is that module's, whose `require` is Bun's own.
    auto& tables = globalObject->m_loadTables;
    if (!tables.idOfKey(owner) || tables.isVirtualKey(owner) || requireIsReplaced(globalObject) || (parentModule && parentModule->moduleGraph())) {
        MarkedArgumentBuffer arguments;
        for (size_t i = 2; i < callFrame->argumentCount(); ++i) {
            if (i != 3)
                arguments.append(callFrame->uncheckedArgument(i));
        }
        if (arguments.hasOverflowed()) [[unlikely]] {
            throwOutOfMemoryError(globalObject, scope);
            return {};
        }
        RELEASE_AND_RETURN(scope, JSValue::encode(JSC::call(globalObject, handle, JSC::getCallData(handle), jsUndefined(), arguments)));
    }

    // Read as Bun's own `require` reads them (CommonJS.ts overridableRequire): the parent's `filename` once, then
    // `options.paths`.
    auto& builtinNames = WebCore::clientData(vm)->builtinNames();
    JSValue parentFilename = jsUndefined();
    if (!parent.isUndefinedOrNull()) {
        parentFilename = parent.get(globalObject, builtinNames.filenamePublicName());
        RETURN_IF_EXCEPTION(scope, {});
    }
    JSValue options = callFrame->argument(4);
    JSValue paths = jsUndefined();
    if (options.toBoolean(globalObject)) {
        paths = options.get(globalObject, builtinNames.pathsPublicName());
        RETURN_IF_EXCEPTION(scope, {});
    }

    OwnedRequire owned { owner };
    JSValue id = JSValue::decode(Zig::resolveSyncPrivate(globalObject, specifier, parentFilename, false, false, paths, parent, options, &owned));
    RETURN_IF_EXCEPTION(scope, {});
    String resolved = id.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, {});

    JSValue requireResolved = globalObject->get(globalObject, builtinNames.requireResolvedPrivateName());
    RETURN_IF_EXCEPTION(scope, {});
    // Bun's own `require` of the resolved id from `parent`: its require map, the child edge it adds, and its load.
    auto requireAsBun = [&]() -> JSValue {
        MarkedArgumentBuffer arguments;
        arguments.append(id);
        arguments.append(specifier);
        arguments.append(parentFilename);
        arguments.append(jsNumber(argumentCount));
        arguments.append(options);
        ASSERT(!arguments.hasOverflowed());
        return JSC::call(globalObject, requireResolved, JSC::getCallData(requireResolved), parent, arguments);
    };

    // A file of a load goes to the loader, unless Bun's require map holds a module of its key, which answers as it
    // answers Bun's own require. A key that Bun's own virtual-module path serves is that module's, which Bun's own
    // require serves.
    bool fileOfLoad = owned.table && owned.isFileKey(globalObject, resolved);
    if (fileOfLoad) {
        bool virtualModule = servesVirtualModule(globalObject, resolved);
        RETURN_IF_EXCEPTION(scope, {});
        fileOfLoad = !virtualModule;
    }
    if (!fileOfLoad)
        RELEASE_AND_RETURN(scope, JSValue::encode(requireAsBun()));
    JSMap* requireMap = globalObject->requireMap();
    bool placed = requireMap->has(globalObject, id);
    RETURN_IF_EXCEPTION(scope, {});
    if (placed)
        RELEASE_AND_RETURN(scope, JSValue::encode(requireAsBun()));

    // Nothing of the key goes in the map before `loadKey`: an entry that its own load puts there stays as that load
    // leaves it. A `loadKey` that keeps its own module puts none there, so each return writes the key's entry with its
    // result, the outermost last, and a throw removes it; only the entries written here are written or removed here.
    Identifier ownedEntryName = Identifier::fromUid(tables.ownedEntryName());
    auto ownedEntry = [&](JSValue entry) -> JSCommonJSModule* {
        auto* module = dynamicDowncast<JSCommonJSModule>(entry);
        return module && module->getDirect(vm, ownedEntryName) ? module : nullptr;
    };
    MarkedArgumentBuffer arguments;
    arguments.append(id);
    ASSERT(!arguments.hasOverflowed());
    JSValue result = JSC::call(globalObject, loadKey, JSC::getCallData(loadKey), jsUndefined(), arguments);
    if (auto* exception = scope.exception()) {
        if (vm.isTerminationException(exception))
            return {};
        (void)scope.tryClearException();
        JSValue entry = requireMap->get(globalObject, id);
        RETURN_IF_EXCEPTION(scope, {});
        if (ownedEntry(entry)) {
            requireMap->remove(globalObject, id);
            RETURN_IF_EXCEPTION(scope, {});
        }
        // Bun's own require adds the child edge of a CommonJS body before the body runs, so the edge stays when it
        // throws, while its children are not read yet (jsFunctionEvaluateCommonJSModule); an ES module whose body
        // threw keeps its registry entry and gets none.
        auto* parentModule = dynamicDowncast<JSCommonJSModule>(parent);
        if (parentModule && !parentModule->m_childrenValue && !globalObject->moduleLoader()->getRegisteredMayBeNull(Identifier::fromString(vm, resolved), ScriptFetchParameters::Type::JavaScript)) {
            auto* child = JSCommonJSModule::create(globalObject, resolved, constructEmptyObject(globalObject), false, parent);
            RETURN_IF_EXCEPTION(scope, {});
            WTF::Locker locker { parentModule->cellLock() };
            parentModule->m_children.append(WriteBarrier<Unknown>());
            parentModule->m_children.last().set(vm, parentModule, child);
        }
        throwException(globalObject, scope, exception);
        return {};
    }
    JSValue entry = requireMap->get(globalObject, id);
    RETURN_IF_EXCEPTION(scope, {});
    auto* module = dynamicDowncast<JSCommonJSModule>(entry);
    if (auto* written = ownedEntry(entry))
        written->setExportsObject(result);
    else if (entry.isUndefined()) {
        // Marked evaluated, so a map hit runs nothing (JSCommonJSModule::load).
        module = JSCommonJSModule::create(globalObject, resolved, result, true, parent);
        RETURN_IF_EXCEPTION(scope, {});
        module->putDirect(vm, ownedEntryName, jsBoolean(true));
        requireMap->set(globalObject, id, module);
        RETURN_IF_EXCEPTION(scope, {});
    }
    // The child edge that Bun's own require adds for a first load, which it adds for a CommonJS body or an object's
    // __esModule default and not for an ES module (CommonJS.ts requireResolved): its map hit adds the same edge.
    if (module && module->hasEvaluated) {
        requireAsBun();
        RETURN_IF_EXCEPTION(scope, {});
    }
    return JSValue::encode(result);
}

}
