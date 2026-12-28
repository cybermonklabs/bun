#include "root.h"

#include "BunLoaderCompileCommonJS.h"

#include "BunLoaderFault.h"
#include "BunLoaderKeyedLoad.h"
#include "BunLoaderUserLoadHooks.h"
#include "CodeGenerationFromStrings.h"
#include "headers.h"
#include "helpers.h"
#include "JSCommonJSModule.h"
#include "ModuleGraph.h"
#include "ModuleLoader.h"
#include "ZigGlobalObject.h"
#include "ZigSourceProvider.h"

#include <JavaScriptCore/Completion.h>
#include <JavaScriptCore/FunctionExecutable.h>
#include <JavaScriptCore/JSArray.h>
#include <JavaScriptCore/JSBoundFunction.h>
#include <JavaScriptCore/JSCInlines.h>
#include <JavaScriptCore/JSSourceCode.h>
#include <wtf/Scope.h>
#include <wtf/SetForScope.h>
#include <wtf/text/MakeString.h>

extern "C" BunLoaderType Bun__getDefaultLoader(JSC::JSGlobalObject*, const BunString* specifier);
// src/runtime/bun_loader.rs
extern "C" BunLoaderType BunLoader__loaderNamed(const BunString* name);
extern "C" bool BunLoader__readFile(JSC::JSGlobalObject*, const BunString* path, BunString* source, ErrorableResolvedSource*);

namespace Bun {

using namespace JSC;

namespace CompileCommonJS {

// `table.require(key, record)` of the load `tableId`, where `record` is the body's module: a keyed CommonJS body's
// `require` and `module.require`. Empty when a callback dropped the table, and the body then gets Bun's own.
static JSValue requireOfKey(Zig::GlobalObject* globalObject, uint64_t tableId, const String& key, JSCommonJSModule* record)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSObject* table = globalObject->m_loadTables.objectOfId(tableId);
    if (!table)
        return {};
    MarkedArgumentBuffer arguments;
    arguments.append(jsString(vm, key));
    if (record && !loaderFault(LoaderFault::FilenameNoModule))
        arguments.append(record);
    ASSERT(!arguments.hasOverflowed());
    JSValue require = callLoadTable(globalObject, table, "require"_s, arguments);
    RETURN_IF_EXCEPTION(scope, {});
    if (!require.isCallable()) {
        throwTypeError(globalObject, scope, "table.require must return a function"_s);
        return {};
    }
    return require;
}

static void readWrapperPair(JSGlobalObject* globalObject, JSValue wrapper, String& start, String& end)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    if (!isJSArray(wrapper) || asArray(wrapper)->length() != 2) {
        throwTypeError(globalObject, scope, "compileCommonJS expects wrapper to be null or two strings"_s);
        return;
    }
    JSValue startValue = asArray(wrapper)->getIndex(globalObject, 0);
    RETURN_IF_EXCEPTION(scope, );
    JSValue endValue = asArray(wrapper)->getIndex(globalObject, 1);
    RETURN_IF_EXCEPTION(scope, );
    if (!startValue.isString() || !endValue.isString()) {
        throwTypeError(globalObject, scope, "compileCommonJS expects wrapper to be null or two strings"_s);
        return;
    }
    start = startValue.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, );
    end = endValue.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, );
}

static EncodedJSValue moduleOfKeyUnderFault(Zig::GlobalObject* globalObject, const String& key, JSValue parent)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    auto* parentModule = dynamicDowncast<JSCommonJSModule>(parent);
    JSValue given = parent;
    if (loaderFault(LoaderFault::ModuleOfKeyNullParent) && parent.isUndefined())
        given = jsNull();
    else if (loaderFault(LoaderFault::ModuleOfKeyParentGraphIgnored) && parentModule)
        given = JSValue();
    auto* module = JSCommonJSModule::create(globalObject, key, constructEmptyObject(globalObject), false, given);
    RETURN_IF_EXCEPTION(scope, {});
    if (loaderFault(LoaderFault::ModuleOfKeyUserMade))
        module->madeByBun = false;
    else if (loaderFault(LoaderFault::ModuleOfKeyGraph) && !parentModule)
        module->setModuleGraph(vm, currentModuleGraph(globalObject));
    else if (loaderFault(LoaderFault::ModuleOfKeyParentGraphIgnored) && parentModule)
        module->m_parent = JSC::Weak<JSCommonJSModule>(parentModule);
    return JSValue::encode(module);
}

} // namespace CompileCommonJS

using namespace CompileCommonJS;

JSObject* loadTableOfRecord(Zig::GlobalObject* globalObject, const JSCommonJSModule* record)
{
    return record->m_loadTableId ? globalObject->m_loadTables.objectOfId(record->m_loadTableId) : nullptr;
}

JSValue keyedTextRequire(Zig::GlobalObject* globalObject, JSCommonJSModule* record, bool passModule)
{
    if (!record->m_keyedTextTableId)
        return {};
    return requireOfKey(globalObject, record->m_keyedTextTableId, record->m_keyedTextKey, passModule ? record : nullptr);
}

EncodedJSValue compileUnderLoad(Zig::GlobalObject* globalObject, JSCommonJSModule* record, const String& content, JSValue filename, const String& filenameString)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    EncodedJSValue encodedFilename = JSValue::encode(filename);
#if OS(WINDOWS)
    JSValue dirname = JSValue::decode(Bun__Path__dirname(globalObject, true, &encodedFilename, 1));
#else
    JSValue dirname = JSValue::decode(Bun__Path__dirname(globalObject, false, &encodedFilename, 1));
#endif
    RETURN_IF_EXCEPTION(scope, {});
    String dirnameString = dirname.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, {});

    uint64_t tableId = record->m_loadTableId;
    String key = record->m_loadKey;
    unsigned text = globalObject->m_loadTables.nextText(tableId, key);
    callCompiled(globalObject, globalObject->m_loadTables.objectOfId(tableId), key, text, jsString(vm, content), "compile"_s);
    RETURN_IF_EXCEPTION(scope, {});
    JSValue require = requireOfKey(globalObject, tableId, key, loaderFault(LoaderFault::FilenameCompileNoModule) ? nullptr : record);
    RETURN_IF_EXCEPTION(scope, {});

    unsigned wrapperStart = 0;
    String wrappedContent = wrapCommonJSForCompile(globalObject, content, &wrapperStart);
    unsigned wrapperEnd = wrappedContent.length() - wrapperStart - content.length();
    ResolvedSource wrapped {};
    wrapped.source_code = Bun::toStringRef(wrappedContent);
    wrapped.source_url = Bun::toStringRef(key);
    auto provider = Zig::SourceProvider::create(globalObject, wrapped, SourceProviderSourceType::Program);
    provider->setLoadIdentity(tableId, text);
    provider->setCompileWrapper(wrapperStart, wrapperEnd);
    record->fromOwnRead = false;
    record->sourceCode = SourceCode(WTF::move(provider));
    evaluateCommonJSModuleOnce(vm, globalObject, record, jsString(vm, dirnameString), jsString(vm, filenameString), require);
    RETURN_IF_EXCEPTION(scope, {});
    return JSValue::encode(jsUndefined());
}

BoundBuiltinLoad builtinLoaderUnderLoad(Zig::GlobalObject* globalObject, JSCommonJSModule* record, JSValue filename, const String& path, BunLoaderType loader)
{
    JSObject* table = loadTableOfRecord(globalObject, record);
    if (!table || (!isJavaScriptLoader(loader) && loader != BunLoaderTypeJSON))
        return BoundBuiltinLoad::Native;
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    uint64_t tableId = record->m_loadTableId;
    String key = record->m_loadKey;
    const ResolvedFile* capturedFile = record->m_keyedReadFile;
    bool usesCapturedFile = capturedFile && path == capturedFile->path.toWTFString();
    if (!usesCapturedFile && path != globalObject->m_loadTables.plainPathOfKey(key)) {
        MarkedArgumentBuffer arguments;
        arguments.append(jsString(vm, path));
        ASSERT(!arguments.hasOverflowed());
        JSValue answer = callLoadTable(globalObject, table, "keyOf"_s, arguments);
        RETURN_IF_EXCEPTION(scope, BoundBuiltinLoad::Served);
        if (answer.isUndefinedOrNull())
            return BoundBuiltinLoad::OutsideLoad;
        if (answer.isString()) {
            key = answer.toWTFString(globalObject);
            RETURN_IF_EXCEPTION(scope, BoundBuiltinLoad::Served);
            globalObject->m_loadTables.recordMadeKey(key);
        }
        if (!answer.isString() || globalObject->m_loadTables.idOfKey(key) != tableId || globalObject->m_loadTables.plainPathOfKey(key) != path) {
            throwTypeError(globalObject, scope, makeString("table.keyOf must return null or a key of its own load for "_s, path));
            return BoundBuiltinLoad::Served;
        }
    }

    if (loader == BunLoaderTypeJSON) {
        SetForScope pathOnly { globalObject->m_loadTables.pathArgument(), path };
        BunString pathZ = Bun::toString(path);
        BunString empty = Zig::BunStringEmpty;
        ErrorableResolvedSource res;
        fetchCommonJSModuleNonBuiltin<true>(globalObject->bunVM(), vm, globalObject, &pathZ, filename, &empty, &empty, &res, record, path, loader, scope);
        RETURN_IF_EXCEPTION(scope, BoundBuiltinLoad::Served);
        return BoundBuiltinLoad::Served;
    }

    std::optional<ResolvedFile> ownFile;
    if (!usesCapturedFile) {
        ownFile.emplace(resolveFile(globalObject, key, true));
        RETURN_IF_EXCEPTION(scope, BoundBuiltinLoad::Served);
    }
    const ResolvedFile& file = usesCapturedFile ? *capturedFile : *ownFile;
    BunString pathZ = file.path;
    BunString read = Zig::BunStringEmpty;
    ErrorableResolvedSource readError;
    if (!BunLoader__readFile(globalObject, &pathZ, &read, &readError)) {
        Zig::throwException(scope, readError.result.err, globalObject);
        return BoundBuiltinLoad::Served;
    }
    String source = read.transferToWTFString();
    ErrorableResolvedSource res;
    String written;
    transpileKeyedText(globalObject, key, &file, tableId, String(), Zig::toEncodedSlice(source.impl()), loader, res, KeyedModuleType::Path, String(), &written);
    RETURN_IF_EXCEPTION(scope, BoundBuiltinLoad::Served);
    if (!res.success) {
        Zig::throwException(scope, res.result.err, globalObject);
        return BoundBuiltinLoad::Served;
    }
    auto& resolved = res.result.value;
    // The text takes a number, is reported and keeps what its imports wrote only once an entry takes it, before it runs
    // (loader.d.ts, compiled): the key's ES entry while it is New, or the record while it takes a text (takesText).
    auto takeText = [&]() -> unsigned {
        auto takeScope = DECLARE_THROW_SCOPE(vm);
        unsigned text = globalObject->m_loadTables.nextText(tableId, key);
        callCompiled(globalObject, table, key, text, jsString(vm, source), "require"_s, loader);
        RETURN_IF_EXCEPTION(takeScope, 0);
        KeyedLoad::keepWrittenSpecifiers(globalObject, key, tableId, WTF::move(written));
        return text;
    };

    if (!resolved.isCommonJSModule) {
        bool entryTakes = KeyedLoad::requireEntryTakes(globalObject, key);
        RETURN_IF_EXCEPTION(scope, BoundBuiltinLoad::Served);
        if (entryTakes) {
            unsigned text = takeText();
            RETURN_IF_EXCEPTION(scope, BoundBuiltinLoad::Served);
            auto provider = Zig::SourceProvider::create(globalObject, resolved);
            provider->setLoadIdentity(tableId, text);
            UserLoadHooks::provideKeyedSource(globalObject, key, JSSourceCode::create(vm, SourceCode(WTF::move(provider))));
            RETURN_IF_EXCEPTION(scope, BoundBuiltinLoad::Served);
        }
        // As Bun's own handler does (builtinLoader): its builtin's frame stands under an error that the require throws,
        // a pending refusal names the filename that the handler was given, the text that its caller wrote, and a
        // CommonJS text that the require's own fetch of the key reads goes to the record.
        JSFunction* requireESM = globalObject->requireESMFromHijackedExtension();
        MarkedArgumentBuffer arguments;
        arguments.append(jsString(vm, key));
        arguments.append(filename);
        ASSERT(!arguments.hasOverflowed());
        record->takesFetchText = true;
        scope.release();
        JSC::call(globalObject, requireESM, JSC::getCallData(requireESM), record, arguments);
        return BoundBuiltinLoad::Served;
    }

    if (record->m_overriddenCompile) {
        // The replacement gets the text, as from Bun's own handler; only what it passes to Bun's own `_compile` goes to
        // the record, and that call reports it (compileUnderLoad), so this text is not reported.
        // Bun's own `_compile`, called by the replacement, runs the text under the key it was read for.
        String recordKey = std::exchange(record->m_loadKey, key);
        auto restoreKey = WTF::makeScopeExit([&] {
            record->m_loadKey = WTF::move(recordKey);
        });
        scope.release();
        record->evaluateWithPotentiallyOverriddenCompile(globalObject, path, filename, resolved);
        return BoundBuiltinLoad::Served;
    }

    if (globalObject->hasOverriddenModuleWrapper) [[unlikely]]
        wrapCommonJSForRequire(resolved, globalObject->m_moduleWrapperStart, globalObject->m_moduleWrapperEnd);
    record->ignoreESModuleAnnotation = resolved.tag == ResolvedSourceTagPackageJSONTypeModule;
    if (!takesText(record, record))
        return BoundBuiltinLoad::Served;
    unsigned text = takeText();
    RETURN_IF_EXCEPTION(scope, BoundBuiltinLoad::Served);
    auto provider = Zig::SourceProvider::create(globalObject, resolved, SourceProviderSourceType::Program);
    provider->setLoadIdentity(tableId, text);
    JSValue require = requireOfKey(globalObject, tableId, key, loaderFault(LoaderFault::FilenameSavedHandlerNoModule) ? nullptr : record);
    RETURN_IF_EXCEPTION(scope, BoundBuiltinLoad::Served);
    record->fromOwnRead = false;
    record->sourceCode = SourceCode(WTF::move(provider));
    scope.release();
    evaluateCommonJSModuleOnce(vm, globalObject, record, record->m_dirname.get(), record->m_filename.get(), require);
    return BoundBuiltinLoad::Served;
}

JSC_DEFINE_HOST_FUNCTION(jsBunLoader_compileCommonJS, (JSGlobalObject * lexicalGlobalObject, CallFrame* callFrame))
{
    auto* globalObject = defaultGlobalObject(lexicalGlobalObject);
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSObject* request = callFrame->argument(0).getObject();
    if (!request)
        return throwVMTypeError(globalObject, scope, "compileCommonJS expects a request object"_s);

    JSValue keyValue = request->get(globalObject, Identifier::fromString(vm, "key"_s));
    RETURN_IF_EXCEPTION(scope, {});
    JSValue sourceValue = request->get(globalObject, Identifier::fromString(vm, "source"_s));
    RETURN_IF_EXCEPTION(scope, {});
    if (!keyValue.isString() || !sourceValue.isString())
        return throwVMTypeError(globalObject, scope, "compileCommonJS expects key and source to be strings"_s);
    String key = keyValue.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, {});
    globalObject->m_loadTables.recordMadeKey(key);
    String source = sourceValue.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, {});

    JSValue loaderValue = request->get(globalObject, Identifier::fromString(vm, "loader"_s));
    RETURN_IF_EXCEPTION(scope, {});
    BunLoaderType loader = BunLoaderTypeNone;
    if (loaderValue.isUndefinedOrNull()) {
        // The loader map's pick for the plain path, never the extension registry.
        // Bun::toString takes no reference, so the String must outlive the call that reads it.
        String plainPath = globalObject->m_loadTables.plainPathOfKey(key);
        BunString path = Bun::toString(plainPath);
        loader = Bun__getDefaultLoader(globalObject, &path);
    } else if (loaderValue.isString()) {
        String name = loaderValue.toWTFString(globalObject);
        RETURN_IF_EXCEPTION(scope, {});
        BunString nameZ = Bun::toString(name);
        loader = BunLoader__loaderNamed(&nameZ);
    }
    if (!isJavaScriptLoader(loader))
        return throwVMTypeError(globalObject, scope, "compileCommonJS expects loader to be js, jsx, ts, tsx or null"_s);

    JSValue reachValue = request->get(globalObject, Identifier::fromString(vm, "reach"_s));
    RETURN_IF_EXCEPTION(scope, {});
    String reach;
    if (reachValue.isString()) {
        reach = reachValue.toWTFString(globalObject);
        RETURN_IF_EXCEPTION(scope, {});
    }
    if (reach != "require"_s && reach != "import"_s)
        return throwVMTypeError(globalObject, scope, "compileCommonJS expects reach to be \"require\" or \"import\""_s);

    JSValue wrapper = request->get(globalObject, Identifier::fromString(vm, "wrapper"_s));
    RETURN_IF_EXCEPTION(scope, {});
    String start;
    String end;
    bool overridden = false;
    if (!wrapper.isUndefinedOrNull()) {
        readWrapperPair(globalObject, wrapper, start, end);
        RETURN_IF_EXCEPTION(scope, {});
        // Bun's own pair written to Module.wrapper is no override (setModuleWrapper).
        overridden = start != commonJSDefaultWrapperStart || end != commonJSDefaultWrapperEnd;
        if (overridden)
            THROW_AND_RETURN_IF_CODE_GENERATION_FROM_STRINGS_IS_STRICT(globalObject, scope, {});
    }

    ResolvedFile file = resolveFile(globalObject, key, reach == "require"_s);
    RETURN_IF_EXCEPTION(scope, {});
    uint64_t tableId = globalObject->m_loadTables.idOfKey(key);
    ErrorableResolvedSource forced;
    transpileKeyedText(globalObject, key, &file, tableId, String(), Zig::toEncodedSlice(source.impl()), loader, forced, KeyedModuleType::CommonJS);
    RETURN_IF_EXCEPTION(scope, {});
    // The module type decides only the exports kind (js_parser/parse/parse_entry.rs:1914-1972). With no type,
    // "use strict", require, __filename or __dirname make CommonJS a text whose ES syntax is no import or export
    // statement and no top-level await, such as import.meta, which a CommonJS type makes an ES module; so only an ES
    // result is compiled again.
    ErrorableResolvedSource contents;
    if (forced.success && !forced.result.value.isCommonJSModule) {
        transpileKeyedText(globalObject, key, &file, tableId, String(), Zig::toEncodedSlice(source.impl()), loader, contents, KeyedModuleType::Text);
        RETURN_IF_EXCEPTION(scope, {});
    }
    ErrorableResolvedSource& res = contents.success && contents.result.value.isCommonJSModule ? contents : forced;
    if (!res.success) {
        Zig::throwException(scope, res.result.err, globalObject);
        return {};
    }
    auto& resolved = res.result.value;
    if (!resolved.isCommonJSModule)
        return throwVMTypeError(globalObject, scope, makeString("compileCommonJS does not compile "_s, key, ": Bun compiles it as an ES module"_s));
    if (overridden) {
        if (reach == "require"_s) {
            wrapCommonJSForRequire(resolved, start, end);
        } else {
            // As createCommonJSModule wraps the text an `import` reaches: the transpiler's wrapper stays inside.
            resolved.source_code = Bun::toStringRef(makeString(start, resolved.source_code.transferToWTFString(), end));
            resolved.is_static = false;
        }
    }

    unsigned text = tableId ? globalObject->m_loadTables.nextText(tableId, key) : 0;
    auto provider = Zig::SourceProvider::create(globalObject, resolved, SourceProviderSourceType::Program);
    if (!loaderFault(LoaderFault::CompileNoLoadIdentity))
        provider->setLoadIdentity(tableId, text);
    WTF::NakedPtr<JSC::Exception> exception;
    JSValue fn = JSC::evaluate(globalObject, SourceCode(WTF::move(provider)), jsUndefined(), exception);
    if (exception) {
        scope.throwException(globalObject, exception.get());
        return {};
    }
    if (!fn.isCallable())
        return throwVMTypeError(globalObject, scope, "Expected CommonJS module to have a function wrapper. If you weren't messing around with Bun's internals, this is a bug in Bun"_s);
    // evaluateCommonJSModuleOnce passes import.meta as a sixth argument to a function with more than five parameters.
    unsigned argumentCount = 5;
    if (auto* function = dynamicDowncast<JSFunction>(fn); function && !function->isHostFunction() && function->jsExecutable()->parameterCount() > 5)
        argumentCount = 6;

    JSObject* result = constructEmptyObject(globalObject, globalObject->objectPrototype(), 3);
    result->putDirect(vm, Identifier::fromString(vm, "fn"_s), fn);
    result->putDirect(vm, Identifier::fromString(vm, "argumentCount"_s), jsNumber(argumentCount));
    result->putDirect(vm, Identifier::fromString(vm, "text"_s), text ? jsNumber(text) : jsNull());
    return JSValue::encode(result);
}

JSC_DEFINE_HOST_FUNCTION(jsBunLoader_makeModuleRecord, (JSGlobalObject * lexicalGlobalObject, CallFrame* callFrame))
{
    auto* globalObject = defaultGlobalObject(lexicalGlobalObject);
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSValue keyValue = callFrame->argument(0);
    JSValue parent = callFrame->argument(1);
    if (!keyValue.isString() || !(parent.isUndefinedOrNull() || parent.isObject()))
        return throwVMTypeError(globalObject, scope, "makeModuleRecord expects a key and a parent module or null"_s);
    String key = keyValue.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, {});
    globalObject->m_loadTables.recordMadeKey(key);
    uint64_t tableId = globalObject->m_loadTables.idOfKey(key);
    if (!tableId)
        return throwVMTypeError(globalObject, scope, makeString("No live load of this realm holds the query of "_s, key));
    auto* record = JSCommonJSModule::create(globalObject, globalObject->m_loadTables.plainPathOfKey(key), constructEmptyObject(globalObject), false, parent.isObject() ? parent : jsNull());
    RETURN_IF_EXCEPTION(scope, {});
    record->m_loadTableId = tableId;
    record->m_loadKey = WTF::move(key);
    return JSValue::encode(record);
}

JSC_DEFINE_HOST_FUNCTION(jsBunLoader_nativeRequireOf, (JSGlobalObject * lexicalGlobalObject, CallFrame* callFrame))
{
    auto* globalObject = defaultGlobalObject(lexicalGlobalObject);
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    auto* module = dynamicDowncast<JSCommonJSModule>(callFrame->argument(0));
    if (!module && loaderFault(LoaderFault::NativeRequireOfUnchecked) && callFrame->argument(0).isObject()) [[unlikely]]
        RELEASE_AND_RETURN(scope, JSValue::encode(JSBoundFunction::create(vm, globalObject, globalObject->requireFunctionUnbound(), callFrame->argument(0), ArgList(), 1, jsString(vm, String("require"_s)), makeSource("require"_s, SourceOrigin(), SourceTaintedOrigin::Untainted))));
    if (!module)
        return throwVMTypeError(globalObject, scope, "nativeRequireOf expects a CommonJS module"_s);
    if (loaderFault(LoaderFault::NativeRequireOfFixed)) [[unlikely]] {
        JSValue filename = module->get(globalObject, WebCore::clientData(vm)->builtinNames().filenamePublicName());
        RETURN_IF_EXCEPTION(scope, {});
        String path = filename.toWTFString(globalObject);
        RETURN_IF_EXCEPTION(scope, {});
        RELEASE_AND_RETURN(scope, JSValue::encode(JSCommonJSModule::createBoundRequireFunction(vm, globalObject, path)));
    }
    RELEASE_AND_RETURN(scope, JSValue::encode(nativeRequireOfModule(vm, globalObject, module)));
}

JSC_DEFINE_HOST_FUNCTION(jsBunLoader_makeModuleOfKey, (JSGlobalObject * lexicalGlobalObject, CallFrame* callFrame))
{
    auto* globalObject = defaultGlobalObject(lexicalGlobalObject);
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSValue keyValue = callFrame->argument(0);
    if (!keyValue.isString() && !loaderFault(LoaderFault::ModuleOfKeyKeyConverted))
        return throwVMTypeError(globalObject, scope, "makeModuleOfKey expects a key"_s);
    String key = keyValue.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, {});
    globalObject->m_loadTables.recordMadeKey(key);
    if (!globalObject->m_loadTables.idOfKey(key) && !loaderFault(LoaderFault::ModuleOfKeyUnchecked))
        return throwVMTypeError(globalObject, scope, makeString("No live load of this realm holds the query of "_s, key));
    if (loaderFault(LoaderFault::ModuleOfKeyUserMade) || loaderFault(LoaderFault::ModuleOfKeyNullParent) || loaderFault(LoaderFault::ModuleOfKeyGraph) || loaderFault(LoaderFault::ModuleOfKeyParentGraphIgnored)) [[unlikely]]
        RELEASE_AND_RETURN(scope, moduleOfKeyUnderFault(globalObject, key, callFrame->argument(1)));
    // `parent` goes as given, so an omitted one reads undefined, as for `new Module(key)`; makeModuleRecord's null would
    // read null. Unlike that constructor, a module with no module parent takes no Bun.ModuleGraph, also inside
    // `graph.run`: a body that reaches its load's files there would get a second module of each in the graph's cache.
    RELEASE_AND_RETURN(scope, JSValue::encode(JSCommonJSModule::create(globalObject, key, constructEmptyObject(globalObject), false, callFrame->argument(1))));
}

} // namespace Bun
