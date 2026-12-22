#include "root.h"

#include "BunLoaderPlainLoad.h"

#include "BunLoaderKeyedLoad.h"
#include "helpers.h"
#include "JSCommonJSModule.h"
#include "ModuleGraph.h"
#include "ModuleLoader.h"
#include "ObjectModule.h"
#include "ZigGlobalObject.h"
#include "ZigSourceProvider.h"

#include <JavaScriptCore/IteratorOperations.h>
#include <JavaScriptCore/JSCInlines.h>
#include <JavaScriptCore/JSModuleLoader.h>
#include <JavaScriptCore/JSNativeStdFunction.h>
#include <JavaScriptCore/JSPromise.h>
#include <JavaScriptCore/JSSet.h>
#include <JavaScriptCore/JSSourceCode.h>
#include <JavaScriptCore/ModuleRegistryEntry.h>
#include <JavaScriptCore/ScriptFetchParameters.h>
#include <wtf/SetForScope.h>

namespace Bun {

using namespace JSC;

JSObject* PlainTable::objectHolding(const String& path) const
{
    JSObject* object = m_object.get();
    return object && !path.isNull() && m_paths.contains(path) ? object : nullptr;
}

uint64_t PlainTable::install(VM& vm, JSCell* owner, JSObject* object, HashSet<String>&& paths, bool definesRecord)
{
    m_id = ++m_lastId;
    m_object.set(vm, owner, object);
    m_paths = WTF::move(paths);
    m_definesRecord = definesRecord;
    return m_id;
}

void PlainTable::drop(uint64_t id)
{
    if (!m_id || id != m_id)
        return;
    m_id = 0;
    m_object.clear();
    m_paths.clear();
}

std::optional<PlainTable::PendingImport> PlainTable::takePendingImport(const String& referrer)
{
    auto pending = std::exchange(m_pendingImport, std::nullopt);
    if (!pending || pending->referrer != referrer)
        return std::nullopt;
    return pending;
}

namespace PlainLoad {

// What an `import` of a plain path carries past a pending answer of the user's `onLoad` hook.
struct PlainFetch {
    String path;
    String referrer;
    String type;
};

// `load` is not asked about a path that a build.module() or mock.module() function serves: that function's module
// serves it, as on Bun's own load. `record` is asked about such a path as about any other (recordOfImport).
static bool asksAbout(Zig::GlobalObject* globalObject, const String& path)
{
    if (!globalObject->m_loadTables.plainTable().objectHolding(path))
        return false;
    auto& plugins = globalObject->onLoadPlugins;
    return !plugins.hasVirtualModules() || !plugins.virtualModules->contains(path);
}

// `table.load(path, user)` with the settled decision of the user's hooks (empty: none matched): the answer Bun serves as
// it serves a hook's decision, or the empty value for the file. A decision Bun refuses fails the load with Bun's own
// error before the table is asked; a pending answer's value is a decision, null and undefined included, as Bun's own
// load gives it to Bun's validator (jsFunctionOnLoadObjectResultResolve). A table that a hook replaced or dropped
// leaves the decision to Bun, as with no table.
static JSValue askLoad(Zig::GlobalObject* globalObject, const String& path, JSValue decision)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSValue user = jsNull();
    if (decision) {
        BunString pathZ = Bun::toString(path);
        OnLoadResult checked = handleOnLoadResultNotPromise(globalObject, decision, &pathZ, false);
        RETURN_IF_EXCEPTION(scope, {});
        if (checked.type == OnLoadResultTypeError) {
            throwException(globalObject, scope, checked.value.error);
            return {};
        }
        user = decision;
    }
    JSObject* table = globalObject->m_loadTables.plainTable().objectHolding(path);
    if (!table)
        return user.isNull() ? JSValue() : user;
    MarkedArgumentBuffer arguments;
    arguments.append(jsString(vm, path));
    arguments.append(user);
    ASSERT(!arguments.hasOverflowed());
    JSValue answer = callLoadTable(globalObject, table, "load"_s, arguments);
    RETURN_IF_EXCEPTION(scope, {});
    return answer.isUndefinedOrNull() ? JSValue() : answer;
}

// The module source of an answer, as Bun's own import serves a hook's decision (handleVirtualModuleResult).
static JSValue sourceOfAnswer(Zig::GlobalObject* globalObject, const PlainFetch& fetch, JSValue answer)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    BunString path = Bun::toString(fetch.path);
    OnLoadResult result = handleOnLoadResultNotPromise(globalObject, answer, &path, false);
    RETURN_IF_EXCEPTION(scope, {});
    switch (result.type) {
    case OnLoadResultTypeCode: {
        BunString referrer = Bun::toString(fetch.referrer);
        ErrorableResolvedSource res;
        Bun__transpileVirtualModule(globalObject, &path, &referrer, &result.value.sourceText.string, result.value.sourceText.loader, &res);
        RETURN_IF_EXCEPTION(scope, {});
        if (!res.success) {
            throwException(globalObject, scope, JSValue::decode(res.result.err));
            return {};
        }
        auto provider = Zig::SourceProvider::create(globalObject, res.result.value);
        RELEASE_AND_RETURN(scope, JSSourceCode::create(vm, SourceCode(WTF::move(provider))));
    }
    case OnLoadResultTypeObject:
        RELEASE_AND_RETURN(scope, Zig::createObjectModuleSourceCode(globalObject, result.value.object.getObject(), String(fetch.path)));
    default:
        throwException(globalObject, scope, result.value.error);
        return {};
    }
}

// The module source once a hook's pending answer settled: of the table's answer, or for a null answer Bun's own load
// of the file, which runs no hook again.
static JSValue sourceAfterPendingHook(Zig::GlobalObject* globalObject, const PlainFetch& fetch, JSValue decision)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSValue answer = askLoad(globalObject, fetch.path, decision);
    RETURN_IF_EXCEPTION(scope, {});
    if (answer)
        RELEASE_AND_RETURN(scope, sourceOfAnswer(globalObject, fetch, answer));
    SetForScope fileLoad { globalObject->m_loadTables.plainTable().fileLoad(), fetch.path };
    BunString specifier = Bun::toString(fetch.path);
    BunString referrer = Bun::toString(fetch.referrer);
    BunString type = Bun::toString(fetch.type);
    ErrorableResolvedSource res;
    RELEASE_AND_RETURN(scope, fetchESMSourceCodeSync(globalObject, nullptr, jsString(vm, fetch.path), &res, &specifier, &referrer, fetch.type.isNull() ? nullptr : &type));
}

// `table.resolve(specifier, referrer, type, user, mode)`: the key of the host copy, or null for Bun's own
// resolution. A table that the user's hooks replaced or dropped is not asked.
static String askResolve(Zig::GlobalObject* globalObject, const String& specifier, const String& referrer, const String& type, const String& user, ASCIILiteral mode)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSObject* table = globalObject->m_loadTables.plainTable().objectHolding(referrer);
    if (!table)
        return String();
    MarkedArgumentBuffer arguments;
    arguments.append(jsString(vm, specifier));
    arguments.append(jsString(vm, referrer));
    arguments.append(type.isNull() ? jsNull() : jsString(vm, type));
    arguments.append(user.isNull() ? jsNull() : jsString(vm, user));
    arguments.append(jsString(vm, String(mode)));
    ASSERT(!arguments.hasOverflowed());
    JSValue answer = callLoadTable(globalObject, table, "resolve"_s, arguments);
    RETURN_IF_EXCEPTION(scope, {});
    if (answer.isUndefinedOrNull())
        return String();
    if (JSObject* object = answer.getObject()) {
        JSValue key = object->get(globalObject, Identifier::fromString(vm, "key"_s));
        RETURN_IF_EXCEPTION(scope, {});
        if (key.isString()) {
            String made = key.toWTFString(globalObject);
            RETURN_IF_EXCEPTION(scope, {});
            globalObject->m_loadTables.recordMadeKey(made);
            return made;
        }
    }
    throwTypeError(globalObject, scope, "table.resolve must return { key: string } or null"_s);
    return {};
}

// `table.record(path, mode, type)` of a table that defines `record`: the key of a registered load that it names, or
// null for Bun's own load of `path`. Any other answer throws before anything is loaded. A table that the user's hooks
// replaced or dropped is not asked.
static String askRecord(Zig::GlobalObject* globalObject, const String& path, ASCIILiteral mode, const String& type)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    auto& plain = globalObject->m_loadTables.plainTable();
    JSObject* table = plain.objectHolding(path);
    if (!table || !plain.definesRecord())
        return String();
    MarkedArgumentBuffer arguments;
    arguments.append(jsString(vm, path));
    arguments.append(jsString(vm, String(mode)));
    arguments.append(type.isNull() ? jsNull() : jsString(vm, type));
    ASSERT(!arguments.hasOverflowed());
    JSValue answer = callLoadTable(globalObject, table, "record"_s, arguments);
    RETURN_IF_EXCEPTION(scope, {});
    if (answer.isUndefinedOrNull())
        return String();
    if (JSObject* object = answer.getObject()) {
        JSValue keyValue = object->get(globalObject, Identifier::fromString(vm, "key"_s));
        RETURN_IF_EXCEPTION(scope, {});
        if (keyValue.isString()) {
            String key = keyValue.toWTFString(globalObject);
            RETURN_IF_EXCEPTION(scope, {});
            globalObject->m_loadTables.recordMadeKey(key);
            if (globalObject->m_loadTables.tableOfKey(key))
                return key;
            throwTypeError(globalObject, scope, makeString("table.record must name a key of a registered load, not \""_s, key, "\""_s));
            return {};
        }
    }
    throwTypeError(globalObject, scope, "table.record must return { key: string } or null"_s);
    return {};
}

// The key that `table.record` names for an unowned import of `resolved` with the type attribute `type`. A path that a
// build.module() or mock.module() function serves is asked about too: the table's routing of its own paths comes
// first, and a null answer leaves the path to that function's module, as Bun's own resolution does.
static std::optional<Identifier> recordOfImport(Zig::GlobalObject* globalObject, const String& resolved, const String& type)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    String key = askRecord(globalObject, resolved, "import"_s, type);
    RETURN_IF_EXCEPTION(scope, std::nullopt);
    if (key.isNull())
        return std::nullopt;
    return Identifier::fromString(vm, key);
}

// The key that `table.record` names for an unowned import of `path`, else `path`.
static std::optional<Identifier> importOfPath(Zig::GlobalObject* globalObject, const String& path, const String& type)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    auto bound = recordOfImport(globalObject, path, type);
    RETURN_IF_EXCEPTION(scope, std::nullopt);
    return bound ? *bound : Identifier::fromString(vm, path);
}

// The key that `table.record` names for an unowned `require` of `path`, else `path`.
static JSValue requireOfPath(Zig::GlobalObject* globalObject, const String& path)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    String key = askRecord(globalObject, path, "require"_s, String());
    RETURN_IF_EXCEPTION(scope, {});
    return jsString(vm, key.isNull() ? path : key);
}

} // namespace PlainLoad

JSValue fetchPlainSource(Zig::GlobalObject* globalObject, BunString* specifier, BunString* referrer, BunString* typeAttribute, bool& loadFile)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    String path = specifier->toWTFString();
    auto& plain = globalObject->m_loadTables.plainTable();
    if (plain.fileLoad() == path) {
        loadFile = true;
        return {};
    }
    if (!PlainLoad::asksAbout(globalObject, path) || plain.definesRecord())
        return {};
    PlainLoad::PlainFetch fetch { path, referrer->toWTFString(), typeAttribute ? typeAttribute->toWTFString() : String() };

    BunString pathZ = Bun::toString(path);
    JSValue decision = JSValue::decode(Bun__runVirtualModule(globalObject, &pathZ));
    RETURN_IF_EXCEPTION(scope, {});
    if (auto* promise = decision ? dynamicDowncast<JSPromise>(decision) : nullptr) {
        // A pending or rejected answer of the user's hook is awaited, as Bun's own import awaits it.
        auto* continuation = JSNativeStdFunction::create(vm, globalObject, 1, String(), [fetch = WTF::move(fetch)](JSGlobalObject* lexicalGlobalObject, CallFrame* callFrame) -> EncodedJSValue {
            return JSValue::encode(PlainLoad::sourceAfterPendingHook(defaultGlobalObject(lexicalGlobalObject), fetch, callFrame->argument(0)));
        });
        JSObject* loaded = promise->then(globalObject, continuation, jsUndefined());
        RETURN_IF_EXCEPTION(scope, {});
        if (auto* loadedPromise = dynamicDowncast<JSPromise>(loaded))
            return loadedPromise;
        RELEASE_AND_RETURN(scope, JSPromise::resolvedPromise(globalObject, loaded));
    }

    JSValue answer = PlainLoad::askLoad(globalObject, path, decision);
    RETURN_IF_EXCEPTION(scope, {});
    if (!answer) {
        loadFile = true;
        return {};
    }
    RELEASE_AND_RETURN(scope, PlainLoad::sourceOfAnswer(globalObject, fetch, answer));
}

JSValue plainRequireDecision(Zig::GlobalObject* globalObject, JSCommonJSModule* target, const String& path, JSValue decision, bool wasModuleMock)
{
    if (wasModuleMock || target->moduleGraph() || !PlainLoad::asksAbout(globalObject, path) || globalObject->m_loadTables.plainTable().definesRecord())
        return decision;
    if (decision && dynamicDowncast<JSPromise>(decision))
        return decision;
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    RELEASE_AND_RETURN(scope, PlainLoad::askLoad(globalObject, path, decision));
}

JSValue requireLoadRecord(Zig::GlobalObject* globalObject, JSCommonJSModule* target, const String& key, BunString* referrer)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    bool virtualModule = servesVirtualModule(globalObject, key);
    RETURN_IF_EXCEPTION(scope, {});
    if (virtualModule || !globalObject->m_loadTables.tableOfKey(key))
        return {};
    auto* loader = globalObject->moduleLoader();
    Identifier keyIdentifier = Identifier::fromString(vm, key);
    auto* entry = loader->registryEntry(keyIdentifier);
    if (!entry) {
        BunString keyZ = Bun::toString(key);
        bool decided = false;
        JSValue source = fetchKeyedSource(globalObject, &keyZ, referrer, nullptr, &decided, true);
        RETURN_IF_EXCEPTION(scope, {});
        if (auto* promise = dynamicDowncast<JSPromise>(source)) {
            scope.release();
            refusePendingRequire(globalObject, promise, key, referrer);
            return {};
        }
        // A CommonJS text went into `target` (createCommonJSModule), which the user's hooks did not decide on, and is
        // evaluated there, as Bun's own `require` evaluates a CommonJS file: the module loader never holds it, and a
        // later import reads the key again, as Bun's own import of the file does, unless a load made the key
        // (fetchRequiredRecord).
        if (!target->hasEvaluated && !target->sourceCode.isNull()) {
            target->load(vm, globalObject);
            RETURN_IF_EXCEPTION(scope, {});
            return target;
        }
        // Any other module goes to the module loader, as Bun's own `require` hands it a hook's text. A CommonJS text
        // that the hooks decided on is an ES module there (fetchKeyedSource), which never calls its wrapper, so its
        // body does not run, as natively, and a later import gets it without asking the hooks again.
        JSC::VM::SynchronousModuleQueue queue;
        queue.prev = vm.m_synchronousModuleQueue;
        vm.m_synchronousModuleQueue = &queue;
        loader->provideFetch(globalObject, keyIdentifier, ScriptFetchParameters::Type::JavaScript, source);
        if (!scope.exception())
            JSModuleLoader::drainSynchronousModuleQueue(globalObject);
        vm.m_synchronousModuleQueue = queue.prev;
        RETURN_IF_EXCEPTION(scope, {});
        return jsNumber(-1);
    }
    if (!entry->record())
        return jsNumber(-1);
    // Bun's own `require` gives its hooks' answer to its own handling of a hook's answer before its registry check binds
    // an ES module that an import loaded (fetchCommonJSModule): it refuses a pending answer, throws a refusal or a
    // compile error, makes an object answer's __esModule default the require's exports, and leaves the import's record
    // for any other answer.
    String path = globalObject->m_loadTables.plainPathOfKey(key);
    BunString pathZ = Bun::toString(path);
    JSValue decision = JSValue::decode(Bun__runVirtualModule(globalObject, &pathZ));
    RETURN_IF_EXCEPTION(scope, {});
    if (auto* promise = decision ? dynamicDowncast<JSPromise>(decision) : nullptr) {
        scope.release();
        refusePendingRequire(globalObject, promise, path, referrer);
        return {};
    }
    if (decision && !decision.isUndefinedOrNull()) {
        ErrorableResolvedSource res;
        JSValue handled = handleRequireVirtualModuleResult(globalObject, decision, &res, &pathZ, referrer, target);
        RETURN_IF_EXCEPTION(scope, {});
        if (handled == target)
            return target;
        auto* settled = uncheckedDowncast<JSPromise>(handled);
        if (settled->status() == JSPromise::Status::Rejected) {
            settled->markAsHandled();
            throwException(globalObject, scope, settled->result());
            return {};
        }
    }
    return jsNumber(-1);
}

JSValue requirePlainRecord(Zig::GlobalObject* globalObject, JSValue resolvedValue, JSValue parentModule)
{
    if (!resolvedValue.isString())
        return {};
    if (auto* parent = dynamicDowncast<JSCommonJSModule>(parentModule); parent && parent->moduleGraph())
        return {};
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    String resolved = resolvedValue.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, {});
    String key = PlainLoad::askRecord(globalObject, resolved, "require"_s, String());
    RETURN_IF_EXCEPTION(scope, {});
    return key.isNull() ? JSValue() : jsString(vm, key);
}

std::optional<PlainTable::PendingImport> takePlainDynamicImport(Zig::GlobalObject* globalObject, JSValue referrerValue)
{
    if (!referrerValue.isString())
        return std::nullopt;
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    String referrer = referrerValue.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, std::nullopt);
    return globalObject->m_loadTables.plainTable().takePendingImport(referrer);
}

std::optional<Identifier> resolvePlainImport(Zig::GlobalObject* globalObject, JSModuleLoader* loader, JSValue specifierValue, JSValue referrerValue, const std::optional<PlainTable::PendingImport>& dynamicImport)
{
    if (!referrerValue.isString())
        return std::nullopt;
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    auto& plain = globalObject->m_loadTables.plainTable();
    String referrer = referrerValue.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, std::nullopt);
    if (!plain.objectHolding(referrer) || moduleGraphOfLoader(globalObject, loader))
        return std::nullopt;
    if (dynamicImport && !dynamicImport->ownSource)
        return std::nullopt;

    String specifier = specifierValue.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, std::nullopt);
    std::optional<String> type = dynamicImport ? std::optional<String>(dynamicImport->type) : staticImportType(vm, loader, referrer, specifier);
    if (!type)
        return std::nullopt;

    // As Bun's own resolution reads it: a file URL as its path, and a build.module() or mock.module() name first, for
    // which `record` answers first where the table holds that path.
    String resolving = resolvingSpecifier(specifier);
    if (globalObject->onLoadPlugins.hasVirtualModules()) {
        if (auto virtualModule = globalObject->onLoadPlugins.resolveVirtualModule(resolving, referrer))
            RELEASE_AND_RETURN(scope, PlainLoad::importOfPath(globalObject, *virtualModule, *type));
    }

    String user;
    bool otherNamespace = runUserResolveHooks(globalObject, resolving, referrer, user);
    RETURN_IF_EXCEPTION(scope, std::nullopt);
    if (auto virtualModule = virtualModuleOfAnswer(globalObject, user, referrer))
        RELEASE_AND_RETURN(scope, PlainLoad::importOfPath(globalObject, *virtualModule, *type));
    if (!otherNamespace) {
        String key = PlainLoad::askResolve(globalObject, specifier, referrer, *type, user, "import"_s);
        RETURN_IF_EXCEPTION(scope, std::nullopt);
        if (!key.isNull())
            return Identifier::fromString(vm, key);
    }

    String resolved = resolveAfterUserHooks(globalObject, resolving, referrer, user, false);
    RETURN_IF_EXCEPTION(scope, std::nullopt);
    RELEASE_AND_RETURN(scope, PlainLoad::importOfPath(globalObject, resolved, *type));
}

std::optional<Identifier> bindPlainImport(Zig::GlobalObject* globalObject, JSModuleLoader* loader, JSValue specifierValue, JSValue referrerValue, const std::optional<PlainTable::PendingImport>& dynamicImport, const String& resolved)
{
    auto& plain = globalObject->m_loadTables.plainTable();
    if (!plain.definesRecord() || !plain.objectHolding(resolved) || moduleGraphOfLoader(globalObject, loader))
        return std::nullopt;
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    String referrer;
    if (referrerValue.isString()) {
        referrer = referrerValue.toWTFString(globalObject);
        RETURN_IF_EXCEPTION(scope, std::nullopt);
    }
    String type;
    if (dynamicImport)
        type = dynamicImport->type;
    else {
        String specifier = specifierValue.toWTFString(globalObject);
        RETURN_IF_EXCEPTION(scope, std::nullopt);
        // An importer that requests the specifier with two types does not say which request is resolving. `record` is
        // asked with no type, so that the untyped request still gets the record it names, and Bun's own load does not
        // make a second one.
        type = staticImportType(vm, loader, referrer, specifier).value_or(String());
    }
    RELEASE_AND_RETURN(scope, PlainLoad::recordOfImport(globalObject, resolved, type));
}

PlainDynamicImport::PlainDynamicImport(Zig::GlobalObject* globalObject, JSModuleLoader* loader, const String& referrer, const ScriptFetchParameters* parameters)
{
    auto& plain = globalObject->m_loadTables.plainTable();
    if (!plain.isInstalled() || moduleGraphOfLoader(globalObject, loader))
        return;
    bool ownSource = false;
    if (plain.objectHolding(referrer)) {
        auto* provider = callerSourceProvider(globalObject->vm());
        ownSource = provider && provider->sourceURL() == referrer;
    }
    plain.setPendingImport({ referrer, importTypeOf(parameters), ownSource });
    m_table = &plain;
}

PlainDynamicImport::~PlainDynamicImport()
{
    if (m_table)
        m_table->clearPendingImport();
}

JSValue resolvePlainRequire(Zig::GlobalObject* globalObject, JSValue specifierValue, JSValue fromValue, JSValue parentModule)
{
    if (!fromValue.isString())
        return {};
    if (auto* parent = dynamicDowncast<JSCommonJSModule>(parentModule); parent && parent->moduleGraph())
        return {};
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    String from = fromValue.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, {});
    if (!globalObject->m_loadTables.plainTable().objectHolding(from))
        return {};
    String specifier = specifierValue.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, {});
    // Bun's own resolution refuses an empty id with its own error.
    if (specifier.isEmpty())
        return {};

    String resolving = resolvingSpecifier(specifier);
    String user;
    bool otherNamespace = runUserResolveHooks(globalObject, resolving, from, user);
    RETURN_IF_EXCEPTION(scope, {});
    if (auto virtualModule = virtualModuleOfAnswer(globalObject, user, from))
        RELEASE_AND_RETURN(scope, PlainLoad::requireOfPath(globalObject, *virtualModule));
    if (!otherNamespace) {
        String key = PlainLoad::askResolve(globalObject, specifier, from, String(), user, "require"_s);
        RETURN_IF_EXCEPTION(scope, {});
        if (!key.isNull())
            return jsString(vm, key);
    }

    String resolved = resolveAfterUserHooks(globalObject, resolving, from, user, true);
    RETURN_IF_EXCEPTION(scope, {});
    RELEASE_AND_RETURN(scope, PlainLoad::requireOfPath(globalObject, resolved));
}

JSC_DEFINE_HOST_FUNCTION(jsBunLoader_setPlainTable, (JSGlobalObject * lexicalGlobalObject, CallFrame* callFrame))
{
    auto* globalObject = defaultGlobalObject(lexicalGlobalObject);
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSObject* table = callFrame->argument(0).getObject();
    if (!table)
        return throwVMTypeError(globalObject, scope, "setPlainTable expects a plain table"_s);
    JSValue pathsValue = table->get(globalObject, Identifier::fromString(vm, "paths"_s));
    RETURN_IF_EXCEPTION(scope, {});
    if (!pathsValue.inherits<JSSet>())
        return throwVMTypeError(globalObject, scope, "table.paths must be a Set of strings"_s);
    HashSet<String> paths;
    forEachInIterable(globalObject, pathsValue, [&](VM&, JSGlobalObject* iterating, JSValue path) {
        auto innerScope = DECLARE_THROW_SCOPE(vm);
        if (!path.isString()) {
            throwTypeError(iterating, innerScope, "table.paths must be a Set of strings"_s);
            return;
        }
        String string = path.toWTFString(iterating);
        RETURN_IF_EXCEPTION(innerScope, );
        paths.add(WTF::move(string));
    });
    RETURN_IF_EXCEPTION(scope, {});
    JSValue record = table->get(globalObject, Identifier::fromString(vm, "record"_s));
    RETURN_IF_EXCEPTION(scope, {});
    uint64_t id = globalObject->m_loadTables.plainTable().install(vm, globalObject, table, WTF::move(paths), !record.isUndefined());
    return JSValue::encode(jsNumber(static_cast<double>(id)));
}

JSC_DEFINE_HOST_FUNCTION(jsBunLoader_dropPlainTable, (JSGlobalObject * lexicalGlobalObject, CallFrame* callFrame))
{
    JSValue id = callFrame->argument(0);
    if (id.isNumber())
        defaultGlobalObject(lexicalGlobalObject)->m_loadTables.plainTable().drop(static_cast<uint64_t>(id.asNumber()));
    return JSValue::encode(jsUndefined());
}

} // namespace Bun
