#include "root.h"

#include "BunLoaderResolveOrigin.h"

#include "BunClientData.h"
#include "BunLoaderKeyedLoad.h"
#include "BunLoaderOwnHooks.h"
#include "BunLoaderUserLoadHooks.h"
#include "helpers.h"
#include "ImportMetaObject.h"
#include "JSCommonJSModule.h"
#include "PathInlines.h"
#include "WebCoreJSBuiltins.h"
#include "ZigGlobalObject.h"

#include <JavaScriptCore/FunctionExecutable.h>
#include <JavaScriptCore/JSBoundFunction.h>
#include <JavaScriptCore/JSCInlines.h>
#include <JavaScriptCore/JSMap.h>
#include <JavaScriptCore/JSFunction.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <wtf/Scope.h>
#include <wtf/text/MakeString.h>
#include <JavaScriptCore/JSMapInlines.h>

namespace Bun {

using namespace JSC;

JSValue callOwnedRequire(Zig::GlobalObject* globalObject, const OwnedLoadRequest& request, JSValue key)
{
    MarkedArgumentBuffer arguments;
    arguments.append(key);
    arguments.append(request.specifier);
    arguments.append(request.parentFilename);
    arguments.append(jsNumber(request.argumentCount));
    arguments.append(request.options);
    ASSERT(!arguments.hasOverflowed());
    return JSC::call(globalObject, request.requireResolved, JSC::getCallData(request.requireResolved), request.parent, arguments);
}

void applyOwnedCommonJSChild(Zig::GlobalObject* globalObject, JSValue child, JSValue parent, ASCIILiteral phase, JSValue evaluate)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    MarkedArgumentBuffer arguments;
    arguments.append(child);
    arguments.append(parent);
    arguments.append(jsString(vm, String(phase)));
    arguments.append(evaluate);
    ASSERT(!arguments.hasOverflowed());
    JSValue function = globalObject->get(globalObject, WebCore::clientData(vm)->builtinNames().applyOwnedCommonJSChildPrivateName());
    RETURN_IF_EXCEPTION(scope, );
    Strong<Unknown> keptFunction(vm, function);
    scope.release();
    JSC::call(globalObject, function, JSC::getCallData(function), jsUndefined(), arguments);
}

enum class OwnedOperation : uint8_t { Require,
    UnderKey,
    First,
    Cached,
    NoChild };

static EncodedJSValue ownedOperation(JSGlobalObject* lexicalGlobalObject, CallFrame* frame, OwnedOperation operation)
{
    auto* globalObject = defaultGlobalObject(lexicalGlobalObject);
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    auto* cell = dynamicDowncast<JSOwnedLoad>(frame->thisValue());
    if (!cell)
        return throwVMTypeError(globalObject, scope, "owned load method expects an owned load"_s);
    if (cell->state() == JSOwnedLoad::State::Closed)
        return throwVMTypeError(globalObject, scope, "owned load is closed"_s);
    if (cell->state() != JSOwnedLoad::State::Unselected)
        return throwVMTypeError(globalObject, scope, "owned load already selected"_s);
    JSValue module = frame->argument(0);
    JSValue evaluate = frame->argument(1);
    if (operation == OwnedOperation::UnderKey && (!module.isString() || !evaluate.isObject()))
        return throwVMTypeError(globalObject, scope, "requireUnderKey expects a key and step or supplier"_s);
    if ((operation == OwnedOperation::First || operation == OwnedOperation::Cached)
        && (!module.isObject() || (operation == OwnedOperation::First ? !evaluate.isCallable() : !evaluate.isUndefined() && !evaluate.isCallable())))
        return throwVMTypeError(globalObject, scope, "CommonJS operation expects a module object and continuation"_s);
    cell->setState(JSOwnedLoad::State::Running);
    auto reset = WTF::makeScopeExit([&] {
        if (cell->state() == JSOwnedLoad::State::Running)
            cell->setState(JSOwnedLoad::State::Unselected);
    });
    OwnedLoadRequest request = cell->request();
    MarkedArgumentBuffer roots;
    roots.append(request.parent);
    roots.append(module);
    roots.append(evaluate);
    ASSERT(!roots.hasOverflowed());
    JSValue result = jsUndefined();
    switch (operation) {
    case OwnedOperation::Require:
        result = callOwnedRequire(globalObject, request, request.id);
        break;
    case OwnedOperation::UnderKey:
        result = requireUnderKeyImpl(globalObject, module, evaluate, &request);
        break;
    case OwnedOperation::First: {
        commonJSRequirePrelude(globalObject, request.parentFilename, request.argumentCount, request.options);
        RETURN_IF_EXCEPTION(scope, {});
        MarkedArgumentBuffer arguments;
        JSC::call(globalObject, evaluate, JSC::getCallData(evaluate), jsUndefined(), arguments);
        RETURN_IF_EXCEPTION(scope, {});
        applyOwnedCommonJSChild(globalObject, module, request.parent, "completed-module"_s);
        RETURN_IF_EXCEPTION(scope, {});
        result = module.get(globalObject, WebCore::clientData(vm)->builtinNames().exportsPublicName());
        break;
    }
    case OwnedOperation::Cached:
        applyOwnedCommonJSChild(globalObject, module, request.parent, "consumer-cache-hit"_s, evaluate);
        RETURN_IF_EXCEPTION(scope, {});
        result = module.get(globalObject, WebCore::clientData(vm)->builtinNames().exportsPublicName());
        break;
    case OwnedOperation::NoChild:
        break;
    }
    RETURN_IF_EXCEPTION(scope, {});
    cell->setState(JSOwnedLoad::State::Selected);
    return JSValue::encode(result);
}

JSC_DEFINE_HOST_FUNCTION(ownedRequire, (JSGlobalObject * globalObject, CallFrame* frame))
{
    return ownedOperation(globalObject, frame, OwnedOperation::Require);
}
JSC_DEFINE_HOST_FUNCTION(ownedUnderKey, (JSGlobalObject * globalObject, CallFrame* frame))
{
    return ownedOperation(globalObject, frame, OwnedOperation::UnderKey);
}
JSC_DEFINE_HOST_FUNCTION(ownedFirst, (JSGlobalObject * globalObject, CallFrame* frame))
{
    return ownedOperation(globalObject, frame, OwnedOperation::First);
}
JSC_DEFINE_HOST_FUNCTION(ownedCached, (JSGlobalObject * globalObject, CallFrame* frame))
{
    return ownedOperation(globalObject, frame, OwnedOperation::Cached);
}
JSC_DEFINE_HOST_FUNCTION(ownedNoChild, (JSGlobalObject * globalObject, CallFrame* frame))
{
    return ownedOperation(globalObject, frame, OwnedOperation::NoChild);
}

JSOwnedLoad::JSOwnedLoad(VM& vm, Structure* structure)
    : Base(vm, structure)
{
}

JSOwnedLoad* JSOwnedLoad::create(Zig::GlobalObject* globalObject, const OwnedLoadRequest& request)
{
    auto& vm = globalObject->vm();
    auto& tables = globalObject->m_loadTables;
    auto& structure = tables.ownedLoadStructure();
    if (!structure) {
        auto* prototype = constructEmptyObject(globalObject);
        tables.ownedLoadPrototype().set(vm, globalObject, prototype);
        prototype->putDirectNativeFunction(vm, globalObject, Identifier::fromString(vm, "require"_s), 0, ownedRequire, ImplementationVisibility::Private, NoIntrinsic, 0);
        prototype->putDirectNativeFunction(vm, globalObject, Identifier::fromString(vm, "requireUnderKey"_s), 2, ownedUnderKey, ImplementationVisibility::Private, NoIntrinsic, 0);
        prototype->putDirectNativeFunction(vm, globalObject, Identifier::fromString(vm, "firstCommonJS"_s), 2, ownedFirst, ImplementationVisibility::Private, NoIntrinsic, 0);
        prototype->putDirectNativeFunction(vm, globalObject, Identifier::fromString(vm, "cachedCommonJS"_s), 2, ownedCached, ImplementationVisibility::Private, NoIntrinsic, 0);
        prototype->putDirectNativeFunction(vm, globalObject, Identifier::fromString(vm, "noChild"_s), 0, ownedNoChild, ImplementationVisibility::Private, NoIntrinsic, 0);
        structure.set(vm, globalObject, Structure::create(vm, globalObject, prototype, TypeInfo(ObjectType, StructureFlags), info()));
    }
    auto* cell = new (NotNull, allocateCell<JSOwnedLoad>(vm)) JSOwnedLoad(vm, structure.get());
    cell->Base::finishCreation(vm);
    cell->m_parent.set(vm, cell, request.parent);
    cell->m_id.set(vm, cell, request.id);
    cell->m_specifier.set(vm, cell, request.specifier);
    cell->m_parentFilename.set(vm, cell, request.parentFilename);
    cell->m_options.set(vm, cell, request.options);
    cell->m_requireResolved.set(vm, cell, request.requireResolved);
    cell->m_argumentCount = request.argumentCount;
    return cell;
}

OwnedLoadRequest JSOwnedLoad::request() const
{
    return { m_parent.get(), m_id.get(), m_specifier.get(), m_parentFilename.get(), m_options.get(), m_requireResolved.get(), m_argumentCount };
}

bool JSOwnedLoad::close()
{
    bool selected = m_state == State::Selected;
    m_state = State::Closed;
    m_parent.clear();
    m_id.clear();
    m_specifier.clear();
    m_parentFilename.clear();
    m_options.clear();
    m_requireResolved.clear();
    return selected;
}

const ClassInfo JSOwnedLoad::s_info = { "OwnedLoad"_s, &Base::s_info, nullptr, nullptr, CREATE_METHOD_TABLE(JSOwnedLoad) };

template<typename Visitor>
void JSOwnedLoad::visitChildrenImpl(JSCell* cell, Visitor& visitor)
{
    auto* thisObject = uncheckedDowncast<JSOwnedLoad>(cell);
    Base::visitChildren(thisObject, visitor);
    visitor.append(thisObject->m_parent);
    visitor.append(thisObject->m_id);
    visitor.append(thisObject->m_specifier);
    visitor.append(thisObject->m_parentFilename);
    visitor.append(thisObject->m_options);
    visitor.append(thisObject->m_requireResolved);
}
DEFINE_VISIT_CHILDREN(JSOwnedLoad);

namespace ResolveOrigin {

// Its address marks the wrappers that nativeOnlyResolveHook made (wrappedHook).
JSC_DEFINE_HOST_FUNCTION(callNativeOnlyResolveCallback, (JSGlobalObject * globalObject, CallFrame* callFrame))
{
    return callWrappedHook(globalObject, callFrame);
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

JSObject* nativeOnlyResolveCallback(JSObject* callback)
{
    return wrappedHook(callback, callNativeOnlyResolveCallback);
}

// The id that an owned request loads where its caller's `paths` resolve it to `target`, a file other than the file of
// its table's answer: the key that the owner's load gives that file (`table.keyOf`), so that the load keeps one record
// of it, or with none, the target itself, which Bun's own `require` loads as any path outside the load's graph.
static JSValue ownedIdOfTarget(Zig::GlobalObject* globalObject, OwnedRequire& owned, const NativeResolution& target)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    String id = target.query.isEmpty() ? target.path : makeString(target.path, target.query);
    if (!isAbsolutePath(target.path))
        return jsString(vm, id);
    MarkedArgumentBuffer arguments;
    arguments.append(jsString(vm, target.path));
    ASSERT(!arguments.hasOverflowed());
    JSValue answer = callLoadTable(globalObject, owned.table, "keyOf"_s, arguments);
    RETURN_IF_EXCEPTION(scope, {});
    if (answer.isUndefinedOrNull())
        return jsString(vm, id);
    if (answer.isString()) {
        String key = answer.toWTFString(globalObject);
        RETURN_IF_EXCEPTION(scope, {});
        auto& tables = globalObject->m_loadTables;
        // Split where recordMadeKey would split the key, so that a refused answer records nothing.
        size_t query = tables.queryStart(key);
        if (query != notFound) {
            size_t made = tables.madeQueryStart(key);
            if (made != notFound)
                query = made;
        }
        if (query != notFound && owned.queries.contains(key.substring(query + 1)) && StringView(key).left(query) == target.path) {
            tables.recordMadeKey(key);
            return jsString(vm, key);
        }
    }
    throwTypeError(globalObject, scope, makeString("table.keyOf must return null or a key of its own load for "_s, target.path));
    return {};
}

static JSValue ownedIdOfAnsweredKey(Zig::GlobalObject* globalObject, const String& key, const std::optional<ResolvedFile>& file)
{
    auto& vm = globalObject->vm();
    if (!file)
        return jsString(vm, key);
    auto& tables = globalObject->m_loadTables;
    size_t query = tables.queryStart(key);
    ASSERT(query != notFound);
    String path = file->path.toWTFString();
    if (path.contains('?') || StringView(key).left(query) == path)
        return jsString(vm, key);
    String id = makeString(path, StringView(key).substring(query));
    tables.recordMadeKey(id);
    return jsString(vm, id);
}

JSValue resolveOwnedRequire(Zig::GlobalObject* globalObject, OwnedRequire& owned, JSValue specifierValue, JSValue fromValue, RequirePaths paths)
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
            bool answeredFileKey = paths && isAnsweredFileKey(globalObject, key, owned.queries.span());
            RETURN_IF_EXCEPTION(scope, {});
            if (answeredFileKey) {
                std::optional<ResolvedFile> file;
                auto target = resolveRequireUnderPaths(globalObject, key, resolving, from, user, *paths, &file);
                RETURN_IF_EXCEPTION(scope, {});
                if (!target)
                    return ownedIdOfAnsweredKey(globalObject, key, file);
                RELEASE_AND_RETURN(scope, ownedIdOfTarget(globalObject, owned, *target));
            }
            std::optional<NativeResolution> request;
            std::optional<ResolvedFile> file;
            rejectMissingFileKey(globalObject, key, owned.queries.span(), resolving, from, user, true, paths, request, &file);
            RETURN_IF_EXCEPTION(scope, {});
            return ownedIdOfAnsweredKey(globalObject, key, file);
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
    RELEASE_AND_RETURN(scope, JSValue::encode(wrapHook(globalObject, callback.getObject(), callNativeOnlyResolveCallback)));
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
    bool fileOfLoad = owned.table && tables.isFileKey(resolved, owned.queries.span());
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

    size_t query = tables.queryStart(resolved);
    if (StringView(resolved).left(query == notFound ? resolved.length() : query).endsWith(".node"_s))
        RELEASE_AND_RETURN(scope, JSValue::encode(requireAsBun()));
    auto* cell = JSOwnedLoad::create(globalObject, { parent, id, specifier, parentFilename, options, requireResolved, argumentCount });
    auto close = WTF::makeScopeExit([&] { cell->close(); });
    Identifier ownedEntryName = Identifier::fromUid(tables.ownedEntryName());
    auto ownedEntry = [&](JSValue entry) -> JSCommonJSModule* {
        auto* module = dynamicDowncast<JSCommonJSModule>(entry);
        return module && module->getDirect(vm, ownedEntryName) ? module : nullptr;
    };
    MarkedArgumentBuffer arguments;
    arguments.append(id);
    arguments.append(cell);
    ASSERT(!arguments.hasOverflowed());
    JSValue result = JSC::call(globalObject, loadKey, JSC::getCallData(loadKey), jsUndefined(), arguments);
    MarkedArgumentBuffer completionRoots;
    completionRoots.append(result ? result : jsUndefined());
    completionRoots.append(parent);
    ASSERT(!completionRoots.hasOverflowed());
    bool selected = cell->close();
    if (auto* exception = scope.exception()) {
        if (vm.isTerminationException(exception))
            return {};
        JSC::Strong<JSC::Exception> original(vm, exception);
        (void)scope.tryClearException();
        JSValue entry = requireMap->get(globalObject, id);
        RETURN_IF_EXCEPTION(scope, {});
        if (ownedEntry(entry)) {
            requireMap->remove(globalObject, id);
            RETURN_IF_EXCEPTION(scope, {});
        }
        throwException(globalObject, scope, original.get());
        return {};
    }
    JSValue entry = requireMap->get(globalObject, id);
    RETURN_IF_EXCEPTION(scope, {});
    JSCommonJSModule* syntheticDefault = nullptr;
    if (auto* written = ownedEntry(entry)) {
        syntheticDefault = written;
        completionRoots.append(written);
        written->setExportsObject(result);
    } else if (entry.isUndefined()) {
        // Marked evaluated, so a map hit runs nothing (JSCommonJSModule::load).
        auto* module = JSCommonJSModule::create(globalObject, resolved, result, true, parent);
        RETURN_IF_EXCEPTION(scope, {});
        syntheticDefault = module;
        completionRoots.append(module);
        module->putDirect(vm, ownedEntryName, jsBoolean(true));
        requireMap->set(globalObject, id, module);
        RETURN_IF_EXCEPTION(scope, {});
    }
    if (!selected && syntheticDefault) {
        applyOwnedCommonJSChild(globalObject, syntheticDefault, parent, "completed-module"_s);
        RETURN_IF_EXCEPTION(scope, {});
    }
    return JSValue::encode(result);
}

JSValue createBunLoaderRequireWithOwner(Zig::GlobalObject* globalObject)
{
    // Private visibility keeps bun:loader's forwarding hop out of extension error stacks (default stackTraceLimit = 10).
    return JSFunction::create(globalObject->vm(), globalObject, 4, "requireWithOwner"_s, jsBunLoader_requireWithOwner, ImplementationVisibility::Private);
}

}
