#include "root.h"

#include "headers-handwritten.h"
#include "JavaScriptCore/JSGlobalObject.h"
#include "ModuleLoader.h"
#include "JavaScriptCore/Identifier.h"
#include "ZigGlobalObject.h"
#include <JavaScriptCore/JSCInlines.h>
#include <JavaScriptCore/JSNativeStdFunction.h>
#include <JavaScriptCore/JSCJSValueInlines.h>
#include <JavaScriptCore/JSPromise.h>
#include <JavaScriptCore/JSInternalFieldObjectImpl.h>
#include <JavaScriptCore/Strong.h>
#include <wtf/SetForScope.h>

#include "ZigSourceProvider.h"

#include <JavaScriptCore/JSSourceCode.h>
#include <JavaScriptCore/JSString.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/OptionsList.h>
#include <JavaScriptCore/ParserError.h>
#include <JavaScriptCore/ScriptExecutable.h>
#include <JavaScriptCore/SourceOrigin.h>
#include <JavaScriptCore/StackFrame.h>
#include <JavaScriptCore/StackVisitor.h>
#include <JavaScriptCore/JSONObject.h>

#include "EventEmitter.h"
#include "JSEventEmitter.h"

#include <JavaScriptCore/JSModuleLoader.h>
#include <JavaScriptCore/ModuleRegistryEntry.h>
#include <JavaScriptCore/Completion.h>
#include <JavaScriptCore/JSModuleNamespaceObject.h>
#include <JavaScriptCore/JSMap.h>
#include <JavaScriptCore/JSMapInlines.h>

#include "../modules/ObjectModule.h"
#include "BunLoaderAnswer.h"
#include "BunLoaderFault.h"
#include "JSCommonJSModule.h"
#include "IsolatedModuleCache.h"
#include "ModuleGraph.h"
#include "../modules/_NativeModule.h"

#include "JSCommonJSExtensions.h"

#include "BunProcess.h"

namespace Bun {
using namespace JSC;
using namespace Zig;
using namespace WebCore;

extern "C" BunLoaderType Bun__getDefaultLoader(JSC::JSGlobalObject*, const BunString* specifier);
extern "C" bool BunLoader__packageTypeModule(JSC::JSGlobalObject*, const ResolvedFile*);

static JSC::JSPromise* rejectedInternalPromise(JSC::JSGlobalObject* globalObject, JSC::JSValue value)
{
    auto& vm = JSC::getVM(globalObject);
    JSPromise* promise = JSPromise::create(vm, globalObject->promiseStructure());
    auto scope = DECLARE_THROW_SCOPE(vm);
    scope.throwException(globalObject, value);
    return promise->rejectWithCaughtException(vm, scope);
}

static JSC::JSPromise* resolvedInternalPromise(JSC::JSGlobalObject* globalObject, JSC::JSValue value)
{
    auto& vm = JSC::getVM(globalObject);
    JSPromise* promise = JSPromise::create(vm, globalObject->promiseStructure());
    promise->fulfill(vm, value);
    return promise;
}

// Converts an object from InternalModuleRegistry into { ...obj, default: obj }
static JSC::SyntheticSourceProvider::LazySyntheticSourceGenerator generateInternalModuleSourceCode(JSC::JSGlobalObject* globalObject, InternalModuleRegistry::Field moduleId)
{
    return [moduleId](JSC::JSGlobalObject* lexicalGlobalObject,
               JSC::Identifier moduleKey,
               Vector<JSC::Identifier, 4>& exportNames,
               JSC::MarkedArgumentBuffer& exportValues) -> JSC::JSObject* {
        auto& vm = JSC::getVM(lexicalGlobalObject);
        GlobalObject* globalObject = uncheckedDowncast<GlobalObject>(lexicalGlobalObject);
        auto throwScope = DECLARE_THROW_SCOPE(vm);

        JSValue requireResult = globalObject->internalModuleRegistry()->requireId(globalObject, vm, moduleId);
        RETURN_IF_EXCEPTION(throwScope, nullptr);
        auto* object = requireResult.getObject();
        ASSERT_WITH_MESSAGE(object, "Expected object from requireId %s", moduleKey.string().string().utf8().legacyCStringPointer());

        JSC::EnsureStillAliveScope stillAlive(object);

        PropertyNameArrayBuilder properties(vm, PropertyNameMode::Strings, PrivateSymbolMode::Exclude);
        object->getOwnPropertyNames(object, globalObject, properties, DontEnumPropertiesMode::Exclude);
        RETURN_IF_EXCEPTION(throwScope, nullptr);

        auto len = properties.size() + 1;
        exportNames.reserveCapacity(len);
        exportValues.ensureCapacity(len);

        bool hasDefault = false;
        bool hasLazyExports = false;

        for (auto& entry : properties) {
            if (entry == vm.propertyNames->defaultKeyword) [[unlikely]] {
                hasDefault = true;
            }
            exportNames.append(entry);

            PropertySlot slot(object, PropertySlot::InternalMethodType::GetOwnProperty);
            bool hasOwn = object->methodTable()->getOwnPropertySlot(object, globalObject, entry, slot);
            RETURN_IF_EXCEPTION(throwScope, nullptr);
            // Accessors are how builtins defer loading (fs.ReadStream pulls in node:stream); JSC reads them off `object` on
            // first binding. An accessor user code defined on the exports object is read now instead (see isBunDefinedGetter).
            if (hasOwn && (slot.isCustom() || (slot.isAccessor() && Zig::isBunDefinedGetter(slot.getterSetter()->getter())))) {
                exportValues.append(JSValue());
                hasLazyExports = true;
                continue;
            }

            JSValue value = hasOwn ? slot.getValue(globalObject, entry) : object->get(globalObject, entry);
            RETURN_IF_EXCEPTION(throwScope, nullptr);
            exportValues.append(value);
        }

        if (!hasDefault) {
            exportNames.append(vm.propertyNames->defaultKeyword);
            exportValues.append(object);
        }

        return hasLazyExports ? object : nullptr;
    };
}

static OnLoadResult handleOnLoadObjectResult(Zig::GlobalObject* globalObject, JSC::JSObject* object)
{
    OnLoadResult result {};
    result.type = OnLoadResultTypeObject;
    auto& vm = JSC::getVM(globalObject);
    auto scope = DECLARE_THROW_SCOPE(vm);
    auto& builtinNames = WebCore::builtinNames(vm);
    auto exportsValue = object->getIfPropertyExists(globalObject, builtinNames.exportsPublicName());
    if (scope.exception()) [[unlikely]] {
        result.type = OnLoadResultTypeError;
        result.value.error = scope.exception();
        (void)scope.tryClearException();
        return result;
    }
    if (exportsValue) {
        if (exportsValue.isObject()) {
            result.value.object = exportsValue;
            return result;
        }
    }

    scope.throwException(globalObject, createTypeError(globalObject, "\"object\" loader must return an \"exports\" object"_s));
    result.type = OnLoadResultTypeError;
    result.value.error = scope.exception();
    (void)scope.tryClearException();
    return result;
}

// A `bun:loader` table's `{ loader: "commonjs", exports, namespace }`: `exports`, any value, and `namespace`, an object
// or undefined (none: an import gets the names Bun derives from `module.exports`), read once each.
static OnLoadResult handleOnLoadCommonJSResult(Zig::GlobalObject* globalObject, JSC::JSObject* object)
{
    OnLoadResult result {};
    result.type = OnLoadResultTypeError;
    auto& vm = JSC::getVM(globalObject);
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSValue exportsValue = object->get(globalObject, WebCore::builtinNames(vm).exportsPublicName());
    if (scope.exception()) [[unlikely]] {
        result.value.error = scope.exception();
        (void)scope.tryClearException();
        return result;
    }
    JSValue namesValue = object->get(globalObject, JSC::Identifier::fromString(vm, "namespace"_s));
    if (scope.exception()) [[unlikely]] {
        result.value.error = scope.exception();
        (void)scope.tryClearException();
        return result;
    }
    if (!namesValue.isObject() && !namesValue.isUndefined()) {
        scope.throwException(globalObject, createTypeError(globalObject, "table.load's commonjs answer has a namespace that is not an object"_s));
        result.value.error = scope.exception();
        (void)scope.tryClearException();
        return result;
    }
    result.type = OnLoadResultTypeCommonJS;
    result.value.commonJS = { exportsValue, namesValue.getObject() };
    return result;
}

JSC::JSPromise* PendingVirtualModuleResult::internalPromise()
{
    return uncheckedDowncast<JSC::JSPromise>(internalField(2).get());
}

const ClassInfo PendingVirtualModuleResult::s_info = { "PendingVirtualModule"_s, &Base::s_info, nullptr, nullptr, CREATE_METHOD_TABLE(PendingVirtualModuleResult) };

PendingVirtualModuleResult* PendingVirtualModuleResult::create(VM& vm, Structure* structure)
{
    PendingVirtualModuleResult* mod = new (NotNull, allocateCell<PendingVirtualModuleResult>(vm)) PendingVirtualModuleResult(vm, structure);
    return mod;
}
Structure* PendingVirtualModuleResult::createStructure(VM& vm, JSGlobalObject* globalObject, JSValue prototype)
{
    return Bun::createClassStructure(vm, globalObject, prototype, JSC::TypeInfo(ObjectType, StructureFlags), info());
}

PendingVirtualModuleResult::PendingVirtualModuleResult(VM& vm, Structure* structure)
    : Base(vm, structure)
{
}

void PendingVirtualModuleResult::finishCreation(VM& vm, const WTF::String& specifier, const WTF::String& referrer)
{
    Base::finishCreation(vm);
    Base::internalField(0).set(vm, this, JSC::jsString(vm, specifier));
    Base::internalField(1).set(vm, this, JSC::jsString(vm, referrer));
    Base::internalField(2).set(vm, this, JSC::JSPromise::create(vm, globalObject()->promiseStructure()));
}

template<typename Visitor>
void PendingVirtualModuleResult::visitChildrenImpl(JSCell* cell, Visitor& visitor)
{
    auto* thisObject = uncheckedDowncast<PendingVirtualModuleResult>(cell);
    ASSERT_GC_OBJECT_INHERITS(thisObject, info());
    Base::visitChildren(thisObject, visitor);
}

DEFINE_VISIT_CHILDREN(PendingVirtualModuleResult);

PendingVirtualModuleResult* PendingVirtualModuleResult::create(JSC::JSGlobalObject* globalObject, const WTF::String& specifier, const WTF::String& referrer, bool wasModuleLock, BunLoaderType defaultLoader)
{
    auto* virtualModule = create(globalObject->vm(), static_cast<Zig::GlobalObject*>(globalObject)->pendingVirtualModuleResultStructure());
    virtualModule->finishCreation(globalObject->vm(), specifier, referrer);
    virtualModule->wasModuleMock = wasModuleLock;
    virtualModule->defaultLoader = defaultLoader;
    return virtualModule;
}

OnLoadResult handleOnLoadResultNotPromise(Zig::GlobalObject* globalObject, JSC::JSValue objectValue, BunString* specifier, bool wasModuleMock, bool loadTableAnswer, BunLoaderType defaultLoader)
{
    OnLoadResult result = {};
    result.type = OnLoadResultTypeError;
    auto& vm = JSC::getVM(globalObject);
    result.value.error = JSC::jsUndefined();
    auto scope = DECLARE_THROW_SCOPE(vm);
    BunLoaderType loader = defaultLoader == BunLoaderTypeNone ? Bun__getDefaultLoader(globalObject, specifier) : defaultLoader;

    if (JSC::Exception* exception = dynamicDowncast<JSC::Exception>(objectValue)) {
        result.value.error = exception->value();
        scope.release();
        return result;
    }

    if (wasModuleMock) {
        if (!objectValue.isObject()) [[unlikely]] {
            scope.throwException(globalObject, JSC::createTypeError(globalObject, "mock(module, fn) requires a function that returns an object"_s));
            result.value.error = scope.exception();
            (void)scope.tryClearException();
            result.type = OnLoadResultTypeError;
            return result;
        }
        result.type = OnLoadResultTypeObject;
        result.value.object = objectValue;
        return result;
    }

    JSC::JSObject* object = objectValue.getObject();
    if (!object) [[unlikely]] {
        scope.throwException(globalObject, JSC::createError(globalObject, "Expected module mock to return an object"_s));
        result.value.error = scope.exception();
        (void)scope.tryClearException();
        result.type = OnLoadResultTypeError;
        return result;
    }

    auto loaderValue = object->getIfPropertyExists(globalObject, JSC::Identifier::fromString(vm, "loader"_s));
    if (scope.exception()) [[unlikely]] {
        result.value.error = scope.exception();
        (void)scope.tryClearException();
        return result;
    }
    if (loaderValue) {
        if (!loaderValue.isUndefinedOrNull()) {
            // If a loader is passed, we must validate it
            loader = BunLoaderTypeNone;

            JSC::JSString* loaderJSString = loaderValue.toStringOrNull(globalObject);
            if (auto ex = scope.exception()) [[unlikely]] {
                result.value.error = ex;
                (void)scope.tryClearException();
                return result;
            }
            if (loaderJSString) {
                WTF::String loaderString = loaderJSString->value(globalObject);
                RETURN_IF_EXCEPTION(scope, result);
                if (loaderString == "js"_s) {
                    loader = BunLoaderTypeJS;
                } else if (loaderString == "object"_s) {
                    RELEASE_AND_RETURN(scope, handleOnLoadObjectResult(globalObject, object));
                } else if (loadTableAnswer && loaderString == "commonjs"_s) {
                    RELEASE_AND_RETURN(scope, handleOnLoadCommonJSResult(globalObject, object));
                } else if (loaderString == "jsx"_s) {
                    loader = BunLoaderTypeJSX;
                } else if (loaderString == "ts"_s) {
                    loader = BunLoaderTypeTS;
                } else if (loaderString == "tsx"_s) {
                    loader = BunLoaderTypeTSX;
                } else if (loaderString == "json"_s) {
                    loader = BunLoaderTypeJSON;
                } else if (loaderString == "toml"_s) {
                    loader = BunLoaderTypeTOML;
                } else if (loaderString == "yaml"_s) {
                    loader = BunLoaderTypeYAML;
                } else if (loaderString == "md"_s) {
                    loader = BunLoaderTypeMD;
                } else if (loaderString == "xml"_s) {
                    loader = BunLoaderTypeXML;
                }
            }
        }
    }

    if (loader == BunLoaderTypeNone) [[unlikely]] {
        throwException(globalObject, scope, createError(globalObject, "Expected loader to be one of \"js\", \"jsx\", \"object\", \"ts\", \"tsx\", \"toml\", \"yaml\", \"json\", \"xml\", or \"md\""_s));
        result.value.error = scope.exception();
        (void)scope.tryClearException();
        return result;
    }

    result.value.sourceText.loader = loader;
    result.value.sourceText.value = JSValue {};
    result.value.sourceText.string = {};

    auto contentsValue = object->getIfPropertyExists(globalObject, JSC::Identifier::fromString(vm, "contents"_s));
    if (scope.exception()) [[unlikely]] {
        result.value.error = scope.exception();
        (void)scope.tryClearException();
        return result;
    }
    if (contentsValue) {
        if (contentsValue.isString()) {
            JSC::JSString* contentsJSString = contentsValue.toStringOrNull(globalObject);
            RETURN_IF_EXCEPTION(scope, result);
            if (contentsJSString) {
                auto contents = contentsJSString->view(globalObject);
                RETURN_IF_EXCEPTION(scope, result);
                result.value.sourceText.string = Zig::toEncodedSlice(contents.data);
                result.value.sourceText.value = contents.owner;
            }
        } else if (JSC::JSArrayBufferView* view = dynamicDowncast<JSC::JSArrayBufferView>(contentsValue)) {
            // Copy the bytes. While the transpiler reads them, another thread can write to a SharedArrayBuffer and a macro can overwrite or detach any buffer.
            if (!result.sourceTextCopy.tryAppend(view->span())) [[unlikely]] {
                throwOutOfMemoryError(globalObject, scope);
                result.value.error = scope.exception();
                (void)scope.tryClearException();
                return result;
            }
            result.value.sourceText.string = EncodedSlice { result.sourceTextCopy.span().data(), result.sourceTextCopy.size() };
            result.value.sourceText.value = contentsValue;
        }
    }

    if (result.value.sourceText.value.isEmpty()) [[unlikely]] {
        throwException(globalObject, scope, createError(globalObject, "Expected \"contents\" to be a string or an ArrayBufferView"_s));
        result.value.error = scope.exception();
        (void)scope.tryClearException();
        return result;
    }

    result.type = OnLoadResultTypeCode;
    return result;
}

static OnLoadResult handleOnLoadResult(Zig::GlobalObject* globalObject, JSC::JSValue objectValue, BunString* specifier, bool wasModuleMock = false, BunLoaderType defaultLoader = BunLoaderTypeNone)
{
    if (dynamicDowncast<JSC::JSPromise>(objectValue)) {
        OnLoadResult result = {};
        result.type = OnLoadResultTypePromise;
        result.value.promise = objectValue;
        result.wasMock = wasModuleMock;
        return result;
    }

    return handleOnLoadResultNotPromise(globalObject, objectValue, specifier, wasModuleMock, false, defaultLoader);
}

JSC::JSPromise* handlePendingVirtualModuleResult(Zig::GlobalObject* globalObject, JSC::JSPromise* promise, BunString* specifier, BunString* referrer, bool wasModuleMock, BunLoaderType defaultLoader)
{
    auto& vm = JSC::getVM(globalObject);
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSFunction* performPromiseThenFunction = globalObject->performPromiseThenFunction();
    auto callData = JSC::getCallData(performPromiseThenFunction);
    ASSERT(callData.type != CallData::Type::None);
    auto specifierString = specifier->toWTFString(BunString::ZeroCopy);
    auto referrerString = referrer->toWTFString(BunString::ZeroCopy);
    PendingVirtualModuleResult* pendingModule = PendingVirtualModuleResult::create(globalObject, specifierString, referrerString, wasModuleMock, defaultLoader);
    JSC::JSPromise* internalPromise = pendingModule->internalPromise();
    MarkedArgumentBuffer arguments;
    arguments.append(promise);
    arguments.append(globalObject->thenable(jsFunctionOnLoadObjectResultResolve));
    arguments.append(globalObject->thenable(jsFunctionOnLoadObjectResultReject));
    arguments.append(jsUndefined());
    arguments.append(pendingModule);
    ASSERT(!arguments.hasOverflowed());
    JSC::profiledCall(globalObject, ProfilingReason::Microtask, performPromiseThenFunction, callData, jsUndefined(), arguments);
    RETURN_IF_EXCEPTION(scope, {});
    return internalPromise;
}

template<bool allowPromise>
JSValue serveOnLoadResult(
    Zig::GlobalObject* globalObject,
    const OnLoadResult& onLoadResult,
    ErrorableResolvedSource* res,
    BunString* specifier,
    BunString* referrer,
    bool wasModuleMock,
    JSCommonJSModule* commonJSModule,
    const KeyedText* keyed)
{
    auto& vm = JSC::getVM(globalObject);
    auto scope = DECLARE_THROW_SCOPE(vm);

    const auto reject = [&](JSC::JSValue exception) -> JSValue {
        if constexpr (allowPromise) {
            return rejectedInternalPromise(globalObject, exception);
        } else {
            throwException(globalObject, scope, exception);
            return exception;
        }
    };

    const auto resolve = [&](JSValue code) -> JSValue {
        res->success = true;
        if constexpr (allowPromise) {
            scope.release();
            return resolvedInternalPromise(globalObject, code);
        } else {
            return code;
        }
    };

    const auto rejectOrResolve = [&](JSValue code) -> JSValue {
        if (auto* exception = scope.exception()) {
            if constexpr (allowPromise) {
                TRY_CLEAR_EXCEPTION(scope, {});
                RELEASE_AND_RETURN(scope, rejectedInternalPromise(globalObject, exception));
            } else {
                return exception;
            }
        }

        res->success = true;

        if constexpr (allowPromise) {
            scope.release();
            return resolvedInternalPromise(globalObject, code);
        } else {
            return code;
        }
    };

    switch (onLoadResult.type) {
    case OnLoadResultTypeCode: {
        if (keyed) {
            JSValue code = keyedTranspile(globalObject, *keyed, onLoadResult.value.sourceText, *res, commonJSModule);
            if (!scope.exception() && !res->success) {
                RELEASE_AND_RETURN(scope, reject(JSValue::decode(res->result.err)));
            }
            RELEASE_AND_RETURN(scope, rejectOrResolve(code));
        }
        Bun__transpileVirtualModule(globalObject, specifier, referrer, &onLoadResult.value.sourceText.string, onLoadResult.value.sourceText.loader, res);
        if (!res->success) {
            RELEASE_AND_RETURN(scope, reject(JSValue::decode(res->result.err)));
        }

        // A table's own data answer is what Bun's own request of a file holding its text gives: the parsed value as a
        // `require`'s exports, or the data module. A `require` of a path whose ES module the module loader already
        // fetched never gets here (plainRequireDecision).
        if (onLoadResult.fromTable && Bun::isDataModule(res->result.value)) {
            String path = specifier->toWTFString();
            if (!commonJSModule) {
                JSValue data = Bun::dataModuleSource(globalObject, res->result.value, path);
                if (scope.exception()) [[unlikely]]
                    RELEASE_AND_RETURN(scope, rejectOrResolve({}));
                RELEASE_AND_RETURN(scope, resolve(data));
            }
            requireTranspiledSource<false>(globalObject->bunVM(), vm, globalObject, globalObject->moduleLoader(), res, commonJSModule, path, jsString(vm, path), nullptr, nullptr, scope);
            if (scope.exception()) [[unlikely]] {
                return rejectOrResolve({});
            }
            // The value is the table's answer, no read of the file by Bun's own `require`.
            commonJSModule->fromOwnRead = false;
            return commonJSModule;
        }

        auto provider = Zig::SourceProvider::create(globalObject, res->result.value);
        return resolve(JSC::JSSourceCode::create(vm, JSC::SourceCode(provider)));
    }
    case OnLoadResultTypeError: {
        RELEASE_AND_RETURN(scope, reject(onLoadResult.value.error));
    }

    case OnLoadResultTypeObject: {
        JSC::JSObject* object = onLoadResult.value.object.getObject();
        if (commonJSModule) {
            const auto& __esModuleIdentifier = vm.propertyNames->__esModule;
            JSValue esModuleValue;
            if (loaderFault(LoaderFault::ESModuleOwnKey)) [[unlikely]] {
                bool own = object->hasOwnProperty(globalObject, __esModuleIdentifier);
                if (scope.exception()) [[unlikely]] {
                    return rejectOrResolve({});
                }
                if (own)
                    esModuleValue = object->get(globalObject, __esModuleIdentifier);
            } else {
                esModuleValue = object->getIfPropertyExists(globalObject, __esModuleIdentifier);
            }
            if (scope.exception()) [[unlikely]] {
                return rejectOrResolve({});
            }
            if (esModuleValue && esModuleValue.toBoolean(globalObject)) {
                auto defaultValue = object->getIfPropertyExists(globalObject, vm.propertyNames->defaultKeyword);
                if (scope.exception()) [[unlikely]] {
                    return rejectOrResolve({});
                }
                bool takesDefault = defaultValue && !defaultValue.isUndefined();
                if (loaderFault(LoaderFault::DefaultTruthy)) [[unlikely]]
                    takesDefault = defaultValue && defaultValue.toBoolean(globalObject);
                else if (loaderFault(LoaderFault::DefaultIn)) [[unlikely]]
                    takesDefault = !!defaultValue;
                if (takesDefault) {
                    commonJSModule->setExportsObject(defaultValue);
                    commonJSModule->hasEvaluated = true;
                    return commonJSModule;
                }
            }
        }

        RELEASE_AND_RETURN(scope, rejectOrResolve(createObjectModuleSourceCode(globalObject, object, specifier->toWTFString(BunString::ZeroCopy))));
    }

    case OnLoadResultTypePromise: {
        RELEASE_AND_RETURN(scope, handlePendingVirtualModuleResult(globalObject, uncheckedDowncast<JSC::JSPromise>(onLoadResult.value.promise), specifier, referrer, wasModuleMock));
    }

    // Only the require's binder takes before record making; other requests choose in the generator.
    case OnLoadResultTypeCommonJS: {
        const auto& answer = onLoadResult.value.commonJS;
        ASSERT(keyed);
        ASSERT(keyed->file);
        bool ignoreESModuleAnnotation = BunLoader__packageTypeModule(globalObject, keyed->file);
        if (scope.exception()) [[unlikely]] {
            return rejectOrResolve({});
        }
        if (commonJSModule) {
            commonJSModule->setCommonJSAnswer(vm, answer.exports, answer.names, ignoreESModuleAnnotation);
            return commonJSModule;
        }
        auto* source = createCommonJSAnswerModule(globalObject, jsString(vm, specifier->toWTFString()), answer.exports, answer.names, ignoreESModuleAnnotation, keyed->binder);
        if (scope.exception()) [[unlikely]] {
            return rejectOrResolve({});
        }
        RELEASE_AND_RETURN(scope, rejectOrResolve(source));
    }
    default: {
        __builtin_unreachable();
    }
    }
}

template JSValue serveOnLoadResult<true>(Zig::GlobalObject*, const OnLoadResult&, ErrorableResolvedSource*, BunString*, BunString*, bool, JSCommonJSModule*, const KeyedText*);
template JSValue serveOnLoadResult<false>(Zig::GlobalObject*, const OnLoadResult&, ErrorableResolvedSource*, BunString*, BunString*, bool, JSCommonJSModule*, const KeyedText*);

template<bool allowPromise>
static JSValue handleVirtualModuleResult(
    Zig::GlobalObject* globalObject,
    JSValue virtualModuleResult,
    ErrorableResolvedSource* res,
    BunString* specifier,
    BunString* referrer,
    bool wasModuleMock = false,
    JSCommonJSModule* commonJSModule = nullptr,
    BunLoaderType defaultLoader = BunLoaderTypeNone)
{
    auto scope = DECLARE_THROW_SCOPE(JSC::getVM(globalObject));
    auto onLoadResult = handleOnLoadResult(globalObject, virtualModuleResult, specifier, wasModuleMock, defaultLoader);
    RETURN_IF_EXCEPTION(scope, {});
    RELEASE_AND_RETURN(scope, serveOnLoadResult<allowPromise>(globalObject, onLoadResult, res, specifier, referrer, wasModuleMock, commonJSModule));
}

extern "C" void Bun__onFulfillAsyncModule(
    Zig::GlobalObject* globalObject,
    JSC::EncodedJSValue encodedPromiseValue,
    JSC::EncodedJSValue encodedModuleLoader,
    ErrorableResolvedSource* res,
    const BunString* specifier,
    const BunString* referrer)
{
    auto& vm = JSC::getVM(globalObject);
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSC::JSPromise* promise = uncheckedDowncast<JSC::JSPromise>(JSC::JSValue::decode(encodedPromiseValue));
    // The loader that fetched: a Bun.ModuleGraph's, or (empty) the global object's.
    JSValue moduleLoader = JSC::JSValue::decode(encodedModuleLoader);
    Bun::JSModuleGraph* graph = moduleLoader ? Bun::moduleGraphOfLoader(globalObject, uncheckedDowncast<JSC::JSModuleLoader>(moduleLoader)) : nullptr;

    if (!res->success) {
        RELEASE_AND_RETURN(scope, promise->reject(vm, JSValue::decode(res->result.err)));
    }

    auto* specifierValue = Bun::toJS(globalObject, *specifier);
    RETURN_IF_EXCEPTION(scope, );

    // The new C++ module loader does not create a registry entry until *after*
    // this fetch promise resolves (provideFetch runs inside the
    // ModuleLoadTopSettled microtask). Two concurrent dynamic imports of the
    // same key therefore each get their own embedder fetch promise, and the
    // loser of that race must still resolve so its loadModule chain can reach
    // the (idempotent) provideFetch and reuse the already-loaded record.
    // The old #6946/#12910 short-circuit was for the JS loader's *shared*
    // entry.fetch promise; under the new loader returning here would strand
    // the loser's promise pending forever.
    //
    // FIXME(module-loader): the loser still re-transpiled the file. The right
    // fix is for JSModuleLoader::loadModule to ensureRegistered() *before*
    // calling fetch so concurrent importers share the entry's fetchPromise
    // instead of each round-tripping through the embedder.

    if (res->result.value.isCommonJSModule) {
        auto created = Bun::createCommonJSModule(globalObject, graph, specifierValue, res->result.value, nullptr);
        EXCEPTION_ASSERT(created.has_value() == !scope.exception());
        if (created.has_value()) {
            JSSourceCode* code = JSSourceCode::create(vm, WTF::move(created.value()));
            promise->resolve(globalObject, vm, code);
            scope.assertNoExceptionExceptTermination();
        } else {
            auto* exception = scope.exception();
            if (!vm.isTerminationException(exception)) {
                (void)scope.tryClearException();
                promise->reject(vm, exception);
                scope.assertNoExceptionExceptTermination();
            }
        }
    } else {
        auto provider = Zig::SourceProvider::create(globalObject, res->result.value);
        if (Bun::IsolatedModuleCache::canUse(vm, globalObject->bunVM())) {
            Bun::IsolatedModuleCache::insert(vm, specifier->toWTFString(BunString::ZeroCopy), provider.get());
        }
        promise->resolve(globalObject, vm, JSC::JSSourceCode::create(vm, JSC::SourceCode(WTF::move(provider))));
        scope.assertNoExceptionExceptTermination();
    }
}

BuiltinModule fetchBuiltinModuleWithoutResolution(
    Zig::GlobalObject* globalObject,
    const BunString* specifier,
    ErrorableResolvedSource* res)
{
    using Kind = BuiltinModule::Kind;
    void* bunVM = globalObject->bunVM();
    auto& vm = JSC::getVM(globalObject);
    auto scope = DECLARE_THROW_SCOPE(vm);
    if (Bun__fetchBuiltinModule(bunVM, globalObject, specifier, res)) {
        ASSERT(res->success);

        auto tag = res->result.value.tag;
        switch (tag) {
        // require("bun")
        case SyntheticModuleType::BunObject: {
            return { Kind::Exports, globalObject->bunObject() };
        }
        // require("module"), require("node:module")
        case SyntheticModuleType::NodeModule: {
            return { Kind::Exports, globalObject->m_nodeModuleConstructor.getInitializedOnMainThread(globalObject) };
        }
        // require("process"), require("node:process")
        case SyntheticModuleType::NodeProcess: {
            return { Kind::Exports, globalObject->processObject() };
        }

        case SyntheticModuleType::ESM: {
            return { Kind::Source };
        }

        // A text file embedded by `bun build --compile`: the string is `module.exports`.
        case SyntheticModuleType::ExportDefaultObject: {
            return { Kind::Exports, JSC::JSValue::decode(res->result.value.jsvalue_for_export) };
        }

        default: {
            if (tag & SyntheticModuleType::InternalModuleRegistryFlag) {
                constexpr auto mask = (SyntheticModuleType::InternalModuleRegistryFlag - 1);
                auto result = globalObject->internalModuleRegistry()->requireId(globalObject, vm, static_cast<InternalModuleRegistry::Field>(tag & mask));
                RETURN_IF_EXCEPTION(scope, {});
                return { Kind::Exports, result };
            }
            return { Kind::Source };
        }
        }
    }
    return {};
}

JSValue resolveAndFetchBuiltinModule(
    Zig::GlobalObject* globalObject,
    const BunString* specifier)
{
    auto& vm = JSC::getVM(globalObject);
    auto scope = DECLARE_THROW_SCOPE(vm);
    ErrorableResolvedSource res;
    if (Bun__resolveAndFetchBuiltinModule(specifier, &res)) {
        ASSERT(res.success);

        auto tag = res.result.value.tag;
        switch (tag) {
        // require("bun")
        case SyntheticModuleType::BunObject: {
            return globalObject->bunObject();
        }
        // require("module"), require("node:module")
        case SyntheticModuleType::NodeModule: {
            return globalObject->m_nodeModuleConstructor.getInitializedOnMainThread(globalObject);
        }
        // require("process"), require("node:process")
        case SyntheticModuleType::NodeProcess: {
            return globalObject->processObject();
        }

        case SyntheticModuleType::ESM: {
            return {};
        }

        default: {
            if (tag & SyntheticModuleType::InternalModuleRegistryFlag) {
                constexpr auto mask = (SyntheticModuleType::InternalModuleRegistryFlag - 1);
                auto result = globalObject->internalModuleRegistry()->requireId(globalObject, vm, static_cast<InternalModuleRegistry::Field>(tag & mask));
                RETURN_IF_EXCEPTION(scope, {});
                return result;
            }

            return {};
        }
        }
    }
    return {};
}

void evaluateCommonJSCustomExtension(
    Zig::GlobalObject* globalObject,
    JSCommonJSModule* target,
    String filename,
    JSValue filenameValue,
    JSValue extension)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    if (!extension) {
        throwTypeError(globalObject, scope, makeString("require.extension is not a function"_s));
        return;
    }
    JSC::CallData callData = JSC::getCallData(extension.asCell());
    if (callData.type == JSC::CallData::Type::None) {
        throwTypeError(globalObject, scope, makeString("require.extension is not a function"_s));
        return;
    }
    MarkedArgumentBuffer arguments;
    arguments.append(target);
    arguments.append(filenameValue);
    JSC::profiledCall(globalObject, ProfilingReason::API, extension, callData, target, arguments);
    RETURN_IF_EXCEPTION(scope, );
}

JSValue fetchCommonJSModule(
    Zig::GlobalObject* globalObject,
    JSCommonJSModule* target,
    JSValue specifierValue,
    String specifierWtfString,
    BunString* referrer,
    BunString* typeAttribute,
    JSValue originalSpecifier)
{
    void* bunVM = globalObject->bunVM();
    auto& vm = JSC::getVM(globalObject);
    auto scope = DECLARE_THROW_SCOPE(vm);
    ErrorableResolvedSource resValue;
    ErrorableResolvedSource* res = &resValue;
    // An ES module reached from here is loaded by the requiring module's loader.
    JSC::JSModuleLoader* loader = Bun::moduleLoaderOf(globalObject, scope, target->moduleGraph());
    RETURN_IF_EXCEPTION(scope, {});

    BunString specifier = Bun::toString(specifierWtfString);

    // A load's own `node:module` record, which an owned require reaches (BunLoaderResolveOrigin.h), is an ES module
    // that only the module loader serves.
    if (globalObject->m_loadTables.tableOfBoundModuleKey(specifierWtfString))
        RELEASE_AND_RETURN(scope, jsNumber(-1));

    // A key that a load made keeps the ES record that an import made: a table's answer could give the `require` another
    // module (BunLoaderKeyedLoad.h requireImportedRecord). A build.module() or mock.module() module registered under
    // the key is asked first, as Bun's own `require` asks that module before its registry check.
    if (!typeAttribute && !target->moduleGraph() && globalObject->m_loadTables.hasOwnedKeys() && globalObject->m_loadTables.isOwnedKey(specifierWtfString) && !Bun::servesVirtualModule(globalObject, specifierWtfString)) {
        JSValue imported = Bun::requireImportedRecord(globalObject, loader, target, specifierWtfString, referrer, originalSpecifier);
        RETURN_IF_EXCEPTION(scope, {});
        if (imported)
            RELEASE_AND_RETURN(scope, imported);
    }

    // A key of a registered load, such as the one the plain table's `record` named for a plain path, is made through
    // the load's table (BunLoaderPlainLoad.h).
    if (!target->moduleGraph() && globalObject->m_loadTables.hasTables()) {
        JSValue loadRecord = Bun::requireLoadRecord(globalObject, target, specifierWtfString, referrer, typeAttribute, originalSpecifier);
        RETURN_IF_EXCEPTION(scope, {});
        if (loadRecord)
            RELEASE_AND_RETURN(scope, loadRecord);
    }

    bool wasModuleMock = false;

    // Past every table, Bun's own require of a key that a load made fills its target as the load's own module of the
    // key, also once the load is dropped (BunLoaderKeyedLoad.h LoadTables::recordOwnModule).
    auto recordOwnTarget = [&] {
        auto& tables = globalObject->m_loadTables;
        if (!typeAttribute && !target->moduleGraph() && tables.hasOwnedKeys() && tables.isOwnedKey(specifierWtfString))
            tables.recordOwnModule(specifierWtfString, target);
    };

    // When "bun test" is enabled, allow users to override builtin modules
    // This is important for being able to trivially mock things like the filesystem.
    if (isBunTest) {
        JSC::JSValue virtualModuleResult = Bun::runVirtualModule(globalObject, &specifier, wasModuleMock);
        RETURN_IF_EXCEPTION(scope, {});
        PlainRequireAnswer plain;
        bool planned = Bun::plainRequireDecision(globalObject, target, specifierWtfString, virtualModuleResult, wasModuleMock, plain);
        RETURN_IF_EXCEPTION(scope, {});
        if (planned ? !!plain.served : !!virtualModuleResult) {
            // The plain table's read is served as it is, so the answer is not read again.
            JSValue promiseOrCommonJSModule = planned
                ? serveOnLoadResult<true>(globalObject, plain.served->checked, res, &specifier, referrer, wasModuleMock, target)
                : handleVirtualModuleResult<true>(globalObject, virtualModuleResult, res, &specifier, referrer, wasModuleMock, target);
            RETURN_IF_EXCEPTION(scope, {});

            // If we assigned module.exports to the virtual module, we're done here.
            if (promiseOrCommonJSModule == target) {
                // A plain table's own answer and a mock.module() module are no user hook's decision.
                if (!wasModuleMock && (!planned || plain.servesDecision()))
                    Bun::markDecidedUnmade(globalObject, target, specifierWtfString, !typeAttribute && !target->moduleGraph());
                RELEASE_AND_RETURN(scope, target);
            }
            JSPromise* promise = uncheckedDowncast<JSPromise>(promiseOrCommonJSModule);
            switch (promise->status()) {
            case JSPromise::Status::Rejected: {
                promise->markAsHandled();
                JSC::throwException(globalObject, scope, promise->result());
                RELEASE_AND_RETURN(scope, JSValue {});
            }
            case JSPromise::Status::Pending: {
                JSC::throwTypeError(globalObject, scope, makeString("require() async module \""_s, globalObject->m_loadTables.fileNameOfKey(specifierWtfString), "\" is unsupported. use \"await import()\" instead."_s));
                RELEASE_AND_RETURN(scope, JSValue {});
            }
            case JSPromise::Status::Fulfilled: {
                if (!res->success) {
                    throwException(scope, res->result.err, globalObject);
                    RELEASE_AND_RETURN(scope, {});
                }
                if (!wasModuleMock) {
                    auto* jsSourceCode = uncheckedDowncast<JSSourceCode>(promise->result());
                    JSC::VM::SynchronousModuleQueue queue;
                    queue.prev = vm.m_synchronousModuleQueue;
                    vm.m_synchronousModuleQueue = &queue;
                    loader->provideFetch(globalObject, JSC::Identifier::fromString(vm, specifierWtfString), JSC::ScriptFetchParameters::Type::JavaScript, jsSourceCode);
                    if (!scope.exception()) JSC::JSModuleLoader::drainSynchronousModuleQueue(globalObject);
                    vm.m_synchronousModuleQueue = queue.prev;
                    RETURN_IF_EXCEPTION(scope, {});
                }
                RELEASE_AND_RETURN(scope, jsNumber(-1));
            }
            }
        }
    }

    auto builtin = fetchBuiltinModuleWithoutResolution(globalObject, &specifier, res);
    RETURN_IF_EXCEPTION(scope, {});
    switch (builtin.kind) {
    case BuiltinModule::Kind::Source: {
        // A file embedded in a standalone executable is served by the builtin probe.
        // A CommonJS one is evaluated right here like any require()d CJS file (the
        // module loader path would find `target` already in the require map and
        // never give it its source); only ES modules go through the loader, which
        // fetches its own copy — this one is released with `res`.
        if (res->result.value.isCommonJSModule) {
            recordOwnTarget();
            target->evaluate(globalObject, specifierWtfString, res->result.value);
            RETURN_IF_EXCEPTION(scope, {});
            RELEASE_AND_RETURN(scope, target);
        }
        RELEASE_AND_RETURN(scope, jsNumber(-1));
    }
    case BuiltinModule::Kind::Exports: {
        target->setExportsObject(builtin.exports);
        target->hasEvaluated = true;
        RELEASE_AND_RETURN(scope, target);
    }
    case BuiltinModule::Kind::None:
        break;
    }

    // When "bun test" is NOT enabled, disable users from overriding builtin modules
    if (!isBunTest) {
        JSC::JSValue virtualModuleResult = Bun::runVirtualModule(globalObject, &specifier, wasModuleMock);
        RETURN_IF_EXCEPTION(scope, {});
        PlainRequireAnswer plain;
        bool planned = Bun::plainRequireDecision(globalObject, target, specifierWtfString, virtualModuleResult, wasModuleMock, plain);
        RETURN_IF_EXCEPTION(scope, {});
        if (planned ? !!plain.served : !!virtualModuleResult) {
            // The plain table's read is served as it is, so the answer is not read again.
            JSValue promiseOrCommonJSModule = planned
                ? serveOnLoadResult<true>(globalObject, plain.served->checked, res, &specifier, referrer, wasModuleMock, target)
                : handleVirtualModuleResult<true>(globalObject, virtualModuleResult, res, &specifier, referrer, wasModuleMock, target);
            RETURN_IF_EXCEPTION(scope, {});

            // If we assigned module.exports to the virtual module, we're done here.
            if (promiseOrCommonJSModule == target) {
                // A plain table's own answer and a mock.module() module are no user hook's decision.
                if (!wasModuleMock && (!planned || plain.servesDecision()))
                    Bun::markDecidedUnmade(globalObject, target, specifierWtfString, !typeAttribute && !target->moduleGraph());
                RELEASE_AND_RETURN(scope, target);
            }
            JSPromise* promise = uncheckedDowncast<JSPromise>(promiseOrCommonJSModule);
            switch (promise->status()) {
            case JSPromise::Status::Rejected: {
                promise->markAsHandled();
                JSC::throwException(globalObject, scope, promise->result());
                RELEASE_AND_RETURN(scope, JSValue {});
            }
            case JSPromise::Status::Pending: {
                JSC::throwTypeError(globalObject, scope, makeString("require() async module \""_s, globalObject->m_loadTables.fileNameOfKey(specifierWtfString), "\" is unsupported. use \"await import()\" instead."_s));
                RELEASE_AND_RETURN(scope, JSValue {});
            }
            case JSPromise::Status::Fulfilled: {
                if (!res->success) {
                    throwException(scope, res->result.err, globalObject);
                    RELEASE_AND_RETURN(scope, {});
                }
                if (!wasModuleMock) {
                    auto* jsSourceCode = uncheckedDowncast<JSSourceCode>(promise->result());
                    JSC::VM::SynchronousModuleQueue queue;
                    queue.prev = vm.m_synchronousModuleQueue;
                    vm.m_synchronousModuleQueue = &queue;
                    loader->provideFetch(globalObject, JSC::Identifier::fromString(vm, specifierWtfString), JSC::ScriptFetchParameters::Type::JavaScript, jsSourceCode);
                    if (!scope.exception()) JSC::JSModuleLoader::drainSynchronousModuleQueue(globalObject);
                    vm.m_synchronousModuleQueue = queue.prev;
                    RETURN_IF_EXCEPTION(scope, {});
                }
                RELEASE_AND_RETURN(scope, jsNumber(-1));
            }
            }
        }
    }

    recordOwnTarget();

    bool hasAlreadyLoadedESMVersionSoWeShouldntTranspileItTwice = [&]() -> bool {
        auto* entry = loader->registryEntry(JSC::Identifier::fromString(vm, specifierWtfString));
        return entry && entry->status() >= JSC::ModuleRegistryEntry::Status::Fetched;
    }();

    if (hasAlreadyLoadedESMVersionSoWeShouldntTranspileItTwice) {
        RELEASE_AND_RETURN(scope, jsNumber(-1));
    }

    if (Bun::IsolatedModuleCache::canUse(vm, bunVM, typeAttribute)) {
        if (auto* cached = Bun::IsolatedModuleCache::lookup(vm, specifierWtfString)) {
            if (cached->sourceType() == JSC::SourceProviderSourceType::Program) {
                // The wrapper override only affects CJS evaluation; if it's
                // active, fall through and re-transpile so the override can run.
                if (!globalObject->hasOverriddenModuleWrapper) {
                    target->evaluate(globalObject, Ref(*cached), cached->m_tag == ResolvedSourceTagPackageJSONTypeModule);
                    RETURN_IF_EXCEPTION(scope, {});
                    RELEASE_AND_RETURN(scope, target);
                }
            } else {
                JSC::VM::SynchronousModuleQueue queue;
                queue.prev = vm.m_synchronousModuleQueue;
                vm.m_synchronousModuleQueue = &queue;
                loader->provideFetch(globalObject, JSC::Identifier::fromString(vm, specifierWtfString), JSC::ScriptFetchParameters::Type::JavaScript, JSC::SourceCode(Ref(*cached)));
                if (!scope.exception()) JSC::JSModuleLoader::drainSynchronousModuleQueue(globalObject);
                vm.m_synchronousModuleQueue = queue.prev;
                RETURN_IF_EXCEPTION(scope, {});
                RELEASE_AND_RETURN(scope, jsNumber(-1));
            }
        }
    }

    RELEASE_AND_RETURN(scope, fetchCommonJSModuleNonBuiltin<false>(bunVM, vm, globalObject, &specifier, specifierValue, referrer, typeAttribute, res, target, specifierWtfString, BunLoaderTypeNone, scope));
}

template<bool isExtension>
JSValue fetchCommonJSModuleNonBuiltin(
    void* bunVM,
    JSC::VM& vm,
    Zig::GlobalObject* globalObject,
    BunString* specifier,
    JSC::JSValue specifierValue,
    BunString* referrer,
    BunString* typeAttribute,
    ErrorableResolvedSource* res,
    JSCommonJSModule* target,
    String specifierWtfString,
    BunLoaderType forceLoaderType,
    JSC::ThrowScope& scope)
{
    JSC::JSModuleLoader* loader = Bun::moduleLoaderOf(globalObject, scope, target->moduleGraph());
    RETURN_IF_EXCEPTION(scope, {});
    Bun__transpileFile(bunVM, globalObject, specifier, referrer, typeAttribute, res, false, !isExtension, forceLoaderType);
    return requireTranspiledSource<isExtension>(bunVM, vm, globalObject, loader, res, target, specifierWtfString, specifierValue, typeAttribute, nullptr, scope);
}

template<bool isExtension>
JSValue requireTranspiledSource(
    void* bunVM,
    JSC::VM& vm,
    Zig::GlobalObject* globalObject,
    JSC::JSModuleLoader* loader,
    ErrorableResolvedSource* res,
    JSCommonJSModule* target,
    const String& specifierWtfString,
    JSC::JSValue specifierValue,
    BunString* typeAttribute,
    const LoadTextIdentity* keyed,
    JSC::ThrowScope& scope,
    const ResolvedFile* file)
{
    if (res->success && res->result.value.isCommonJSModule) {
        if constexpr (isExtension) {
            target->evaluateWithPotentiallyOverriddenCompile(globalObject, specifierWtfString, specifierValue, res->result.value);
        } else if (keyed) {
            target->evaluate(globalObject, specifierWtfString, res->result.value, false, keyed);
        } else {
            target->evaluate(globalObject, specifierWtfString, res->result.value);
        }
        RETURN_IF_EXCEPTION(scope, {});
        RELEASE_AND_RETURN(scope, target);
    }

    if (!res->success) {
        throwException(scope, res->result.err, globalObject);
        RELEASE_AND_RETURN(scope, {});
    }

    // The JSONForObjectLoader tag is source code returned from Bun that needs
    // to go through the JSON parser in JSC.
    //
    // We don't use JSON.parse directly in JS because we want the top-level keys of the JSON
    // object to be accessible as named imports.
    //
    // We don't use Bun's JSON parser because JSON.parse is faster and
    // handles stack overflow better.
    //
    // When parsing tsconfig.*.json or jsconfig.*.json, we go through Bun's JSON
    // parser instead to support comments and trailing commas.
    if (res->result.value.tag == SyntheticModuleType::JSONForObjectLoader) {
        WTF::String jsonSource = res->result.value.source_code.toWTFString(BunString::NonNull);
        JSC::JSValue value = JSC::JSONParseWithException(globalObject, jsonSource);
        RETURN_IF_EXCEPTION(scope, {});

        target->putDirect(vm, WebCore::clientData(vm)->builtinNames().exportsPublicName(), value, 0);
        target->hasEvaluated = true;
        target->hasBody = true;
        target->fromOwnRead = !keyed || keyed->ownRead;
        RELEASE_AND_RETURN(scope, target);

    }
    // TOML and JSONC may go through here
    else if (res->result.value.tag == SyntheticModuleType::ExportsObject || res->result.value.tag == SyntheticModuleType::ExportDefaultObject) {
        JSC::JSValue value = JSC::JSValue::decode(res->result.value.jsvalue_for_export);
        if (!value) {
            JSC::throwException(globalObject, scope, JSC::createSyntaxError(globalObject, "Failed to parse Object"_s));
            RELEASE_AND_RETURN(scope, {});
        }

        target->putDirect(vm, WebCore::clientData(vm)->builtinNames().exportsPublicName(), value, 0);
        target->hasEvaluated = true;
        target->hasBody = true;
        target->fromOwnRead = !keyed || keyed->ownRead;
        RELEASE_AND_RETURN(scope, target);
    } else if (res->result.value.tag == SyntheticModuleType::CommonJSCustomExtension) {
        if constexpr (isExtension) {
            ASSERT_NOT_REACHED();
            JSC::throwException(globalObject, scope, JSC::createSyntaxError(globalObject, "Recursive extension. This is a bug in Bun"_s));
            RELEASE_AND_RETURN(scope, {});
        }
        const ResolvedFile* readFile = keyed ? keyed->file : file;
        if (keyed) {
            target->m_loadTableId = keyed->tableId;
            target->m_loadKey = specifierWtfString;
            String path = readFile ? readFile->path.toWTFString() : globalObject->m_loadTables.plainPathOfKey(specifierWtfString);
            if (readFile) {
                [[maybe_unused]] auto* previousFile = target->m_keyedReadFile;
                {
                    SetForScope readScope { target->m_keyedReadFile, readFile };
                    evaluateCommonJSCustomExtension(globalObject, target, path, jsString(vm, path), JSC::JSValue::decode(res->result.value.cjsCustomExtension));
                }
                ASSERT(target->m_keyedReadFile == previousFile);
            } else
                evaluateCommonJSCustomExtension(globalObject, target, path, jsString(vm, path), JSC::JSValue::decode(res->result.value.cjsCustomExtension));
        } else if (readFile) {
            String path = readFile->path.toWTFString();
            evaluateCommonJSCustomExtension(globalObject, target, path, jsString(vm, path), JSC::JSValue::decode(res->result.value.cjsCustomExtension));
        } else
            evaluateCommonJSCustomExtension(globalObject, target, specifierWtfString, specifierValue, JSC::JSValue::decode(res->result.value.cjsCustomExtension));
        RETURN_IF_EXCEPTION(scope, {});
        RELEASE_AND_RETURN(scope, target);
    }

    auto&& provider = Zig::SourceProvider::create(globalObject, res->result.value);
    if (keyed)
        provider->setLoadIdentity(keyed->tableId, keyed->text);
    else if (Bun::IsolatedModuleCache::canUse(vm, bunVM, typeAttribute))
        Bun::IsolatedModuleCache::insert(vm, specifierWtfString, provider.get());
    // provideFetch() now drives the C++ loader pipeline (parse -> module record)
    // via internal microtasks. We're about to hand this entry to require(esm)'s
    // synchronous load path, so run those reactions through the loader's
    // private queue instead of leaving them on the user microtask queue we're
    // currently inside of.
    {
        JSC::VM::SynchronousModuleQueue queue;
        queue.prev = vm.m_synchronousModuleQueue;
        vm.m_synchronousModuleQueue = &queue;
        loader->provideFetch(globalObject, JSC::Identifier::fromString(vm, specifierWtfString), JSC::ScriptFetchParameters::Type::JavaScript, JSC::SourceCode(provider));
        if (!scope.exception()) JSC::JSModuleLoader::drainSynchronousModuleQueue(globalObject);
        vm.m_synchronousModuleQueue = queue.prev;
    }
    RETURN_IF_EXCEPTION(scope, {});
    RELEASE_AND_RETURN(scope, jsNumber(-1));
}

extern "C" JSC::JSPromise* JSC__JSModuleLoader__resolveAndLoadAndEvaluateModule(JSC::JSGlobalObject* globalObject, const BunString* specifier)
{
    auto& vm = JSC::getVM(globalObject);
    auto scope = DECLARE_TOP_EXCEPTION_SCOPE(vm);
    auto key = globalObject->moduleLoader()->resolve(globalObject, JSC::Identifier::fromString(vm, specifier->toWTFString()), {}, nullptr, /* useImportMap */ true);
    if (scope.exception()) [[unlikely]]
        return nullptr;

    auto* promise = JSC::loadAndEvaluateModule(globalObject, key.string(), nullptr, nullptr);
    EXCEPTION_ASSERT(!!promise == !scope.exception());
    return promise;
}

// Explicit instantiations of fetchCommonJSModuleNonBuiltin
template JSValue fetchCommonJSModuleNonBuiltin<true>(
    void* bunVM,
    JSC::VM& vm,
    Zig::GlobalObject* globalObject,
    BunString* specifier,
    JSC::JSValue specifierValue,
    BunString* referrer,
    BunString* typeAttribute,
    ErrorableResolvedSource* res,
    JSCommonJSModule* target,
    String specifierWtfString,
    BunLoaderType forceLoaderType,
    JSC::ThrowScope& scope);
template JSValue fetchCommonJSModuleNonBuiltin<false>(
    void* bunVM,
    JSC::VM& vm,
    Zig::GlobalObject* globalObject,
    BunString* specifier,
    JSC::JSValue specifierValue,
    BunString* referrer,
    BunString* typeAttribute,
    ErrorableResolvedSource* res,
    JSCommonJSModule* target,
    String specifierWtfString,
    BunLoaderType forceLoaderType,
    JSC::ThrowScope& scope);
template JSValue requireTranspiledSource<false>(void*, JSC::VM&, Zig::GlobalObject*, JSC::JSModuleLoader*, ErrorableResolvedSource*, JSCommonJSModule*, const String&, JSC::JSValue, BunString*, const LoadTextIdentity*, JSC::ThrowScope&, const ResolvedFile*);
template JSValue requireTranspiledSource<true>(void*, JSC::VM&, Zig::GlobalObject*, JSC::JSModuleLoader*, ErrorableResolvedSource*, JSCommonJSModule*, const String&, JSC::JSValue, BunString*, const LoadTextIdentity*, JSC::ThrowScope&, const ResolvedFile*);

extern "C" bool isBunTest;

template<bool allowPromise>
static JSValue fetchESMSourceCodeBody(
    Zig::GlobalObject* globalObject,
    Bun::JSModuleGraph* graph,
    JSC::JSString* specifierJS,
    ErrorableResolvedSource* res,
    BunString* specifier,
    BunString* referrer,
    BunString* typeAttribute,
    ScriptFetchParameters::Type rawType,
    JSCommonJSModule* binder,
    Zig::GlobalObject::KeyedNewClaimFrame& claim,
    JSValue originalSpecifier)
{
    void* bunVM = globalObject->bunVM();
    auto& vm = JSC::getVM(globalObject);
    auto scope = DECLARE_THROW_SCOPE(vm);

    const auto reject = [&](JSC::JSValue exception) -> JSValue {
        if constexpr (allowPromise) {
            RELEASE_AND_RETURN(scope, rejectedInternalPromise(globalObject, exception));
        } else {
            throwException(globalObject, scope, exception);
            return {};
        }
    };

    const auto rejectOrResolve = [&](JSValue code) -> JSValue {
        if (auto* exception = scope.exception()) {
            if constexpr (!allowPromise) {
                scope.release();
                return {};
            }

            (void)scope.tryClearException();
            RELEASE_AND_RETURN(scope, rejectedInternalPromise(globalObject, exception));
        }

        if constexpr (allowPromise) {
            auto* ret = resolvedInternalPromise(globalObject, code);
            scope.release();
            return ret;
        } else {
            return code;
        }
    };

    bool wasModuleMock = false;

    // A key that a load made keeps the CommonJS record that a `require` made: a table's answer could give the import
    // another module (BunLoaderKeyedLoad.h fetchRequiredRecord). Where nothing answered (`ownRead`), the import reads the
    // file for itself, as Bun's own import of a file that a `require` loaded does: no table and no hook is asked again,
    // and the transpile below gives that record (createCommonJSModule) or a module of the import's own. A `require`'s
    // own fetch of the entry that it binds (`binder`) is no later request of the record that it placed, and that record
    // gets what Bun's own `require` keeps there also where no table serves the key and Bun's own fetch below reads the
    // file: a CommonJS text, a data value or a replaced handler's exports. A build.module() or mock.module() module
    // registered under the key serves it instead, as Bun's own import asks that module before it reads anything.
    bool ownRead = false;
    HookCallFailure callFailure { HookCallFailure::None };
    std::optional<ResolvedFile> file;
    if (!binder && globalObject->m_loadTables.hasOwnedKeys() && !graph && !typeAttribute) {
        WTF::String key = specifier->toWTFString();
        bool owned = globalObject->m_loadTables.isOwnedKey(key);
        if (owned && Bun::servesVirtualModule(globalObject, key))
            claim.cleanupEligible = false;
        else if (owned) {
            JSValue required = Bun::fetchRequiredRecord(globalObject, specifierJS, key, referrer, ownRead, file, &callFailure);
            if (auto* exception = scope.exception()) {
                if (callFailure == HookCallFailure::CallThrew) {
                    scope.release();
                    return {};
                }
                (void)scope.tryClearException();
                RELEASE_AND_RETURN(scope, reject(exception));
            }
            if (required) {
                if (auto* promise = dynamicDowncast<JSC::JSPromise>(required))
                    RELEASE_AND_RETURN(scope, promise);
                RELEASE_AND_RETURN(scope, rejectOrResolve(required));
            }
        }
    }

    // A module under a registered key is loaded through its load's table (BunLoaderKeyedLoad.h).
    if (!ownRead && globalObject->m_loadTables.hasTables() && !graph) {
        bool retiredToVirtual = false;
        JSValue keyed = Bun::fetchKeyedSource<allowPromise>(globalObject, specifier, referrer, typeAttribute, nullptr, binder, &file, &callFailure, &retiredToVirtual, rawType, originalSpecifier);
        if (retiredToVirtual)
            claim.cleanupEligible = false;
        if (auto* exception = scope.exception()) {
            if (callFailure == HookCallFailure::CallThrew) {
                scope.release();
                return {};
            }
            (void)scope.tryClearException();
            RELEASE_AND_RETURN(scope, reject(exception));
        }
        if (keyed) {
            if (auto* promise = dynamicDowncast<JSC::JSPromise>(keyed))
                RELEASE_AND_RETURN(scope, promise);
            RELEASE_AND_RETURN(scope, rejectOrResolve(keyed));
        }
    }

    // A plain path that the realm's plain table holds is loaded through it (BunLoaderPlainLoad.h).
    bool plainLoadsFile = false;
    if (!ownRead && globalObject->m_loadTables.plainTable().isInstalled() && !graph) {
        JSValue plain = Bun::fetchPlainSource<allowPromise>(globalObject, specifier, referrer, typeAttribute, plainLoadsFile);
        if (auto* exception = scope.exception()) {
            (void)scope.tryClearException();
            RELEASE_AND_RETURN(scope, reject(exception));
        }
        if (plain) {
            if (auto* promise = dynamicDowncast<JSC::JSPromise>(plain))
                RELEASE_AND_RETURN(scope, promise);
            RELEASE_AND_RETURN(scope, rejectOrResolve(plain));
        }
    }

    // When "bun test" is enabled, allow users to override builtin modules
    // This is important for being able to trivially mock things like the filesystem.
    if (isBunTest && !plainLoadsFile && !ownRead) {
        JSC::JSValue virtualModuleResult = Bun::runVirtualModule(globalObject, specifier, wasModuleMock);
        RETURN_IF_EXCEPTION(scope, {});
        if (virtualModuleResult) {
            RELEASE_AND_RETURN(scope, handleVirtualModuleResult<allowPromise>(globalObject, virtualModuleResult, res, specifier, referrer, wasModuleMock));
        }
    }

    if (Bun__fetchBuiltinModule(bunVM, globalObject, specifier, res)) {
        ASSERT(res->success);

        // This can happen if it's a `bun build --compile`'d CommonJS file
        if (res->result.value.isCommonJSModule) {
            auto created = Bun::createCommonJSModule(globalObject, graph, specifierJS, res->result.value, Bun::fileReadBinder(globalObject, binder));
            EXCEPTION_ASSERT(created.has_value() == !scope.exception());
            if (created.has_value()) {
                RELEASE_AND_RETURN(scope, rejectOrResolve(JSSourceCode::create(vm, WTF::move(created.value()))));
            }

            if constexpr (allowPromise) {
                auto* exception = scope.exception();
                (void)scope.tryClearException();
                RELEASE_AND_RETURN(scope, rejectedInternalPromise(globalObject, exception));
            } else {
                scope.release();
                return {};
            }
        }

        auto moduleKey = specifier->toWTFString(BunString::ZeroCopy);

        // bun:wrap and a few other builtins return real JS source (not a
        // synthetic generator). Their providers are identical across globals,
        // so check the isolation cache before re-creating one.
        const bool useIsolationCacheForBuiltin = Bun::IsolatedModuleCache::canUse(vm, bunVM, typeAttribute);
        if (useIsolationCacheForBuiltin) {
            if (auto* cached = Bun::IsolatedModuleCache::lookup(vm, moduleKey)) {
                RELEASE_AND_RETURN(scope, rejectOrResolve(JSC::JSSourceCode::create(vm, JSC::SourceCode(Ref(*cached)))));
            }
        }

        auto tag = res->result.value.tag;
        switch (tag) {
        case SyntheticModuleType::ESM: {
            auto&& provider = Zig::SourceProvider::create(globalObject, res->result.value, JSC::SourceProviderSourceType::Module, true);
            if (useIsolationCacheForBuiltin)
                Bun::IsolatedModuleCache::insert(vm, moduleKey, provider.get());
            RELEASE_AND_RETURN(scope, rejectOrResolve(JSSourceCode::create(vm, JSC::SourceCode(provider))));
        }

#define CASE(str, name)                                                                                                                              \
    case (SyntheticModuleType::name): {                                                                                                              \
        auto source = JSC::SourceCode(JSC::SyntheticSourceProvider::create(generateNativeModule_##name, JSC::SourceOrigin(), WTF::move(moduleKey))); \
        RELEASE_AND_RETURN(scope, rejectOrResolve(JSSourceCode::create(vm, WTF::move(source))));                                                     \
    }
            BUN_FOREACH_ESM_NATIVE_MODULE(CASE)
#undef CASE

#define LAZY_CASE(str, name)                                                                                                                                        \
    case (SyntheticModuleType::name): {                                                                                                                             \
        auto source = JSC::SourceCode(JSC::SyntheticSourceProvider::createWithLazyExports(generateNativeModule_##name, JSC::SourceOrigin(), WTF::move(moduleKey))); \
        RELEASE_AND_RETURN(scope, rejectOrResolve(JSSourceCode::create(vm, WTF::move(source))));                                                                    \
    }
            BUN_FOREACH_LAZY_ESM_NATIVE_MODULE(LAZY_CASE)
#undef LAZY_CASE

        // A text file embedded by `bun build --compile`: the string is the default export.
        case SyntheticModuleType::ExportDefaultObject: {
            JSC::JSValue value = JSC::JSValue::decode(res->result.value.jsvalue_for_export);
            if (!value) {
                RELEASE_AND_RETURN(scope, reject(JSC::createSyntaxError(globalObject, "Failed to parse Object"_s)));
            }
            RELEASE_AND_RETURN(scope, rejectOrResolve(createJSValueExportDefaultObjectSourceCode(globalObject, value, WTF::move(moduleKey))));
        }

        // CommonJS modules from src/js/*
        default: {
            if (tag & SyntheticModuleType::InternalModuleRegistryFlag) {
                constexpr auto mask = (SyntheticModuleType::InternalModuleRegistryFlag - 1);
                auto source = JSC::SourceCode(JSC::SyntheticSourceProvider::createWithLazyExports(generateInternalModuleSourceCode(globalObject, static_cast<InternalModuleRegistry::Field>(tag & mask)), JSC::SourceOrigin(URL(makeString("builtins://"_s, moduleKey))), moduleKey));
                RELEASE_AND_RETURN(scope, rejectOrResolve(JSSourceCode::create(vm, WTF::move(source))));
            } else {
                auto&& provider = Zig::SourceProvider::create(globalObject, res->result.value, JSC::SourceProviderSourceType::Module, true);
                if (useIsolationCacheForBuiltin)
                    Bun::IsolatedModuleCache::insert(vm, moduleKey, provider.get());
                RELEASE_AND_RETURN(scope, rejectOrResolve(JSC::JSSourceCode::create(vm, JSC::SourceCode(provider))));
            }
        }
        }
    }

    // When "bun test" is NOT enabled, disable users from overriding builtin modules
    if (!isBunTest && !plainLoadsFile && !ownRead) {
        JSC::JSValue virtualModuleResult = Bun::runVirtualModule(globalObject, specifier, wasModuleMock);
        RETURN_IF_EXCEPTION(scope, {});
        if (virtualModuleResult) {
            RELEASE_AND_RETURN(scope, handleVirtualModuleResult<allowPromise>(globalObject, virtualModuleResult, res, specifier, referrer, wasModuleMock));
        }
    }

    const bool useIsolationCache = Bun::IsolatedModuleCache::canUse(vm, bunVM, typeAttribute);
    if (useIsolationCache) {
        if (auto* cached = Bun::IsolatedModuleCache::lookup(vm, specifier->toWTFString(BunString::ZeroCopy))) {
            if (cached->sourceType() != JSC::SourceProviderSourceType::Program) {
                RELEASE_AND_RETURN(scope, rejectOrResolve(JSC::JSSourceCode::create(vm, JSC::SourceCode(Ref(*cached)))));
            }
            // Mirror the guard in fetchCommonJSModule: a Module.wrap override only
            // affects CJS evaluation, so don't serve a cached Program-type provider
            // when one is active in this global — fall through to re-transpile.
            if (!globalObject->hasOverriddenModuleWrapper) {
                auto created = Bun::createCommonJSModule(globalObject, graph, specifierJS, Ref(*cached), cached->m_tag == ResolvedSourceTagPackageJSONTypeModule, Bun::fileReadBinder(globalObject, binder));
                EXCEPTION_ASSERT(created.has_value() == !scope.exception());
                if (created.has_value()) {
                    RELEASE_AND_RETURN(scope, rejectOrResolve(JSSourceCode::create(vm, WTF::move(created.value()))));
                }
                if constexpr (allowPromise) {
                    auto* exception = scope.exception();
                    (void)scope.tryClearException();
                    RELEASE_AND_RETURN(scope, rejectedInternalPromise(globalObject, exception));
                } else {
                    scope.release();
                    return {};
                }
            }
        }
    }

    if (!file && !graph && globalObject->m_loadTables.hasOwnedKeys()) {
        String key = specifier->toWTFString();
        if (globalObject->m_loadTables.isOwnedKey(key)) {
            file.emplace(resolveFile(globalObject, key, binder && globalObject->requireBinderReads(binder)));
            RETURN_IF_EXCEPTION(scope, {});
        }
    }
    if constexpr (allowPromise) {
        auto* pendingCtx = file
            ? BunLoader__transpileFile(globalObject, specifier, &*file, referrer, typeAttribute, BunLoaderTypeNone, res, true)
            : Bun__transpileFile(bunVM, globalObject, specifier, referrer, typeAttribute, res, true, false, BunLoaderTypeNone, graph ? JSValue::encode(graph->loader()) : JSC::EncodedJSValue {});
        if (pendingCtx) {
            return pendingCtx;
        }
    } else {
        // Bun's own `require` reads the file before the module loader fetches it, so the own fetch of a `require` that
        // bound the entry without that read (requireBinderReads) makes it first: what that `require` keeps in its
        // record goes there, and an ES module that the read gave is this fetch's source, as Bun's own `require` hands
        // the module loader the module its read gave (fetchCommonJSModule) and reads the file once.
        bool read = false;
        if (binder && globalObject->requireBinderReads(binder)) {
            ErrorableResolvedSource required;
            if (file)
                BunLoader__transpileFile(globalObject, specifier, &*file, referrer, typeAttribute, BunLoaderTypeNone, &required, false, true);
            else
                Bun__transpileFile(bunVM, globalObject, specifier, referrer, typeAttribute, &required, false, true, BunLoaderTypeNone);
            // Only a require that no hook decided binds unread, so with no live table its record is the load's own
            // module of a key that a load made (BunLoaderKeyedLoad.h LoadTables::recordOwnModule).
            if (required.success && !graph && !typeAttribute && globalObject->m_loadTables.hasOwnedKeys()) {
                String key = specifier->toWTFString();
                if (globalObject->m_loadTables.isOwnedKey(key))
                    globalObject->m_loadTables.recordOwnModule(key, binder);
            }
            JSValue taken;
            if (!required.success)
                throwException(scope, required.result.err, globalObject);
            else if (required.result.value.isCommonJSModule) {
                auto created = Bun::createCommonJSModule(globalObject, graph, specifierJS, required.result.value, binder);
                if (created.has_value())
                    taken = JSSourceCode::create(vm, WTF::move(created.value()));
            } else {
                String key = specifier->toWTFString();
                if (Bun::requireBinderTakes(globalObject, binder, key, required, nullptr, file ? &*file : nullptr))
                    taken = JSSourceCode::create(vm, Bun::requiredCommonJSModuleSource(key));
            }
            if (auto* exception = scope.exception()) {
                (void)scope.tryClearException();
                RELEASE_AND_RETURN(scope, reject(exception));
            }
            if (taken)
                RELEASE_AND_RETURN(scope, rejectOrResolve(taken));
            if (!required.result.value.isCommonJSModule) {
                // The read's strings move to `res`, so `required` must not release them.
                res->result = required.result;
                res->success = true;
                required.success = false;
                read = true;
            }
        }
        if (!read) {
            if (file)
                BunLoader__transpileFile(globalObject, specifier, &*file, referrer, typeAttribute, BunLoaderTypeNone, res);
            else
                Bun__transpileFile(bunVM, globalObject, specifier, referrer, typeAttribute, res, false, false, BunLoaderTypeNone);
        }
    }

    if (res->success && res->result.value.isCommonJSModule) {
        auto created = Bun::createCommonJSModule(globalObject, graph, specifierJS, res->result.value, Bun::fileReadBinder(globalObject, binder));
        EXCEPTION_ASSERT(created.has_value() == !scope.exception());
        if (created.has_value()) {
            RELEASE_AND_RETURN(scope, rejectOrResolve(JSSourceCode::create(vm, WTF::move(created.value()))));
        }

        if constexpr (allowPromise) {
            auto* exception = scope.exception();
            (void)scope.tryClearException();
            RELEASE_AND_RETURN(scope, rejectedInternalPromise(globalObject, exception));
        } else {
            scope.release();
            return {};
        }
    }

    if (!res->success) {
        throwException(scope, res->result.err, globalObject);
        auto* exception = scope.exception();
        (void)scope.tryClearException();
        RELEASE_AND_RETURN(scope, reject(exception));
    }

    // The JSONForObjectLoader tag is source code returned from Bun that needs
    // to go through the JSON parser in JSC.
    //
    // We don't use JSON.parse directly in JS because we want the top-level keys of the JSON
    // object to be accessible as named imports.
    //
    // We don't use Bun's JSON parser because JSON.parse is faster and
    // handles stack overflow better.
    //
    // When parsing tsconfig.*.json or jsconfig.*.json, we go through Bun's JSON
    // parser instead to support comments and trailing commas.
    if (res->result.value.tag == SyntheticModuleType::JSONForObjectLoader) {
        WTF::String jsonSource = res->result.value.source_code.toWTFString(BunString::NonNull);
        JSC::JSValue value = JSC::JSONParseWithException(globalObject, jsonSource);
        if (scope.exception()) [[unlikely]] {
            auto* exception = scope.exception();
            (void)scope.tryClearException();
            RELEASE_AND_RETURN(scope, reject(exception));
        }

        // JSON can become strings, null, numbers, booleans so we must handle "export default 123"
        RELEASE_AND_RETURN(scope, rejectOrResolve(createJSValueModuleSourceCode(globalObject, value, specifier->toWTFString(BunString::ZeroCopy))));
    }
    // TOML and JSONC may go through here
    else if (res->result.value.tag == SyntheticModuleType::ExportsObject) {
        JSC::JSValue value = JSC::JSValue::decode(res->result.value.jsvalue_for_export);
        if (!value) {
            RELEASE_AND_RETURN(scope, reject(JSC::createSyntaxError(globalObject, "Failed to parse Object"_s)));
        }

        // JSON can become strings, null, numbers, booleans so we must handle "export default 123"
        RELEASE_AND_RETURN(scope, rejectOrResolve(createJSValueModuleSourceCode(globalObject, value, specifier->toWTFString(BunString::ZeroCopy))));
    } else if (res->result.value.tag == SyntheticModuleType::ExportDefaultObject) {
        JSC::JSValue value = JSC::JSValue::decode(res->result.value.jsvalue_for_export);
        if (!value) {
            RELEASE_AND_RETURN(scope, reject(JSC::createSyntaxError(globalObject, "Failed to parse Object"_s)));
        }

        // JSON can become strings, null, numbers, booleans so we must handle "export default 123"
        RELEASE_AND_RETURN(scope, rejectOrResolve(createJSValueExportDefaultObjectSourceCode(globalObject, value, specifier->toWTFString(BunString::ZeroCopy))));
    }

    auto provider = Zig::SourceProvider::create(globalObject, res->result.value);
    if (useIsolationCache) {
        Bun::IsolatedModuleCache::insert(vm, specifier->toWTFString(BunString::ZeroCopy), provider.get());
    }
    RELEASE_AND_RETURN(scope, rejectOrResolve(JSC::JSSourceCode::create(vm, JSC::SourceCode(WTF::move(provider)))));
}

template<bool allowPromise>
static JSValue fetchESMSourceCode(
    Zig::GlobalObject* globalObject,
    Bun::JSModuleGraph* graph,
    JSC::JSString* specifierJS,
    ErrorableResolvedSource* res,
    BunString* specifier,
    BunString* referrer,
    BunString* typeAttribute,
    ScriptFetchParameters::Type rawType,
    JSCommonJSModule* binder,
    JSValue originalSpecifier)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    Zig::GlobalObject::KeyedNewClaimFrame frame;
    bool linked = false;
    if (!graph && !binder) {
        Identifier identifier = Bun::toIdentifier(vm, *specifier);
        auto* entry = globalObject->moduleLoader()->getRegisteredMayBeNull(identifier, rawType);
        if (entry && entry->status() == ModuleRegistryEntry::Status::New) {
            auto* existing = globalObject->m_keyedNewClaimFrames;
            while (existing && existing->entry != entry)
                existing = existing->prev;
            if (!existing) {
                auto& tables = globalObject->m_loadTables;
                frame.entry = entry;
                frame.key = identifier.string();
                frame.rawType = rawType;
                frame.prev = globalObject->m_keyedNewClaimFrames;
                frame.cleanupEligible = (tables.hasOwnedKeys() || tables.hasTables())
                    && !tables.isVirtualKey(frame.key)
                    && (tables.isOwnedKey(frame.key) || tables.tableOfKey(frame.key) || tables.tableOfBoundModuleKey(frame.key));
                globalObject->m_keyedNewClaimFrames = &frame;
                linked = true;
            }
        }
    }
    // Registry replacement must not let an optimized build recycle the captured cell before the identity check.
    EnsureStillAliveScope keepEntryAlive(frame.entry);
    JSValue result = fetchESMSourceCodeBody<allowPromise>(globalObject, graph, specifierJS, res, specifier, referrer, typeAttribute, rawType, binder, frame, originalSpecifier);
    if (scope.exception() && !vm.hasPendingTerminationException() && frame.cleanupEligible) {
        JSC::Strong<JSC::Exception> originalException(vm, scope.exception());
        JSValue errorValue = originalException->value();
        (void)scope.tryClearException();
        auto* loader = globalObject->moduleLoader();
        auto* current = loader->getRegisteredMayBeNull(Identifier::fromString(vm, frame.key), frame.rawType);
        if (current == frame.entry && current->status() == ModuleRegistryEntry::Status::New) {
            EXCEPTION_ASSERT(!scope.exception());
            current->setFetchError(globalObject, errorValue);
            EXCEPTION_ASSERT(!scope.exception());
            loader->removeFailedFetchEntry(current);
            EXCEPTION_ASSERT(!scope.exception());
        }
        scope.throwException(globalObject, originalException.get());
    }
    bool failed = scope.exception();
    if (linked) {
        ASSERT(globalObject->m_keyedNewClaimFrames == &frame);
        globalObject->m_keyedNewClaimFrames = frame.prev;
    }
    scope.release();
    return failed ? JSValue {} : result;
}

JSValue fetchESMSourceCodeSync(
    Zig::GlobalObject* globalObject,
    Bun::JSModuleGraph* graph,
    JSC::JSString* specifierJS,
    ErrorableResolvedSource* res,
    BunString* specifier,
    BunString* referrer,
    BunString* typeAttribute,
    ScriptFetchParameters::Type rawType,
    JSCommonJSModule* binder,
    JSValue originalSpecifier)
{
    return fetchESMSourceCode<false>(globalObject, graph, specifierJS, res, specifier, referrer, typeAttribute, rawType, binder, originalSpecifier);
}

JSValue fetchESMSourceCodeAsync(
    Zig::GlobalObject* globalObject,
    Bun::JSModuleGraph* graph,
    JSC::JSString* specifierJS,
    ErrorableResolvedSource* res,
    BunString* specifier,
    BunString* referrer,
    BunString* typeAttribute,
    ScriptFetchParameters::Type rawType)
{
    return fetchESMSourceCode<true>(globalObject, graph, specifierJS, res, specifier, referrer, typeAttribute, rawType, nullptr, {});
}
}

using namespace Bun;

BUN_DEFINE_HOST_FUNCTION(jsFunctionEvictIsolationSourceProviderCache, (JSC::JSGlobalObject * globalObject, JSC::CallFrame* callFrame))
{
    auto& vm = JSC::getVM(globalObject);
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSC::JSValue arg = callFrame->argument(0);
    if (arg.isUndefined()) {
        Bun::IsolatedModuleCache::clear(vm);
        return JSC::JSValue::encode(JSC::jsUndefined());
    }
    auto* str = arg.toStringOrNull(globalObject);
    RETURN_IF_EXCEPTION(scope, {});
    if (str) {
        WTF::String key = str->value(globalObject);
        RETURN_IF_EXCEPTION(scope, {});
        Bun::IsolatedModuleCache::evict(vm, key);
    }
    return JSC::JSValue::encode(JSC::jsUndefined());
}

BUN_DEFINE_HOST_FUNCTION(jsFunctionOnLoadObjectResultResolve, (JSC::JSGlobalObject * globalObject, JSC::CallFrame* callFrame))
{
    auto& vm = JSC::getVM(globalObject);
    ErrorableResolvedSource res;
    JSC::JSValue objectResult = callFrame->argument(0);
    PendingVirtualModuleResult* pendingModule = uncheckedDowncast<PendingVirtualModuleResult>(callFrame->argument(1));
    JSC::JSValue specifierString = pendingModule->internalField(0).get();
    JSC::JSValue referrerString = pendingModule->internalField(1).get();
    pendingModule->internalField(0).set(vm, pendingModule, JSC::jsUndefined());
    pendingModule->internalField(1).set(vm, pendingModule, JSC::jsUndefined());
    JSC::JSPromise* promise = pendingModule->internalPromise();

    auto scope = DECLARE_THROW_SCOPE(vm);
    WTF::String specifierWtf = specifierString.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, {});
    WTF::String referrerWtf = referrerString.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, {});
    BunString specifier = Bun::toString(specifierWtf);
    BunString referrer = Bun::toString(referrerWtf);

    bool wasModuleMock = pendingModule->wasModuleMock;

    BunLoaderType defaultLoader = loaderFault(LoaderFault::AWithoutB) ? BunLoaderTypeNone : pendingModule->defaultLoader;
    JSC::JSValue result = handleVirtualModuleResult<false>(static_cast<Zig::GlobalObject*>(globalObject), objectResult, &res, &specifier, &referrer, wasModuleMock, nullptr, defaultLoader);
    if (!scope.exception() && !res.success) [[unlikely]] {
        throwException(globalObject, scope, result);
    }
    if (scope.exception()) [[unlikely]] {
        auto retValue = JSValue::encode(promise->rejectWithCaughtException(vm, scope));
        pendingModule->internalField(2).set(vm, pendingModule, JSC::jsUndefined());
        return retValue;
    }
    scope.release();
    promise->resolve(globalObject, vm, result);
    pendingModule->internalField(2).set(vm, pendingModule, JSC::jsUndefined());
    return JSValue::encode(jsUndefined());
}

BUN_DEFINE_HOST_FUNCTION(jsFunctionOnLoadObjectResultReject, (JSC::JSGlobalObject * globalObject, JSC::CallFrame* callFrame))
{
    auto& vm = JSC::getVM(globalObject);
    JSC::JSValue reason = callFrame->argument(0);
    PendingVirtualModuleResult* pendingModule = uncheckedDowncast<PendingVirtualModuleResult>(callFrame->argument(1));
    pendingModule->internalField(0).set(vm, pendingModule, JSC::jsUndefined());
    pendingModule->internalField(1).set(vm, pendingModule, JSC::jsUndefined());
    JSC::JSPromise* promise = pendingModule->internalPromise();

    pendingModule->internalField(2).set(vm, pendingModule, JSC::jsUndefined());
    promise->reject(vm, reason);

    return JSValue::encode(reason);
}
