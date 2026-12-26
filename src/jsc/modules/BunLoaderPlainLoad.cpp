#include "root.h"

#include "BunLoaderPlainLoad.h"

#include "BunLoaderAnswer.h"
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

// `table.load(path, user)` of the plain table that holds `path` now, given the read of the user's hooks' answer (null:
// none matched): the read to serve, the table's, which `owned` holds, or for a null answer the hook's, or null for Bun's
// own load of the file. A table that a hook replaced or dropped is not asked, so the decision is Bun's, as with no
// table.
static const CheckedAnswer* askPlainTable(Zig::GlobalObject* globalObject, const String& path, const CheckedAnswer* user, std::optional<CheckedAnswer>& owned)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSObject* table = globalObject->m_loadTables.plainTable().objectHolding(path);
    if (!table)
        return user;
    MarkedArgumentBuffer arguments;
    arguments.append(jsString(vm, path));
    arguments.append(user ? user->answer : jsNull());
    ASSERT(!arguments.hasOverflowed());
    JSValue answer = callLoadTable(globalObject, table, "load"_s, arguments);
    RETURN_IF_EXCEPTION(scope, nullptr);
    if (answer.isUndefinedOrNull())
        return user;
    RELEASE_AND_RETURN(scope, checkTableAnswer(globalObject, path, answer, user, owned, false));
}

// An import's module once the user's hooks answered `decision` (null: none matched): the plain table's answer, or the
// decision, served as Bun's own import serves a hook's answer, in the fetch's mode; the empty value with `loadFile` set
// for Bun's own load of the file.
template<bool allowPromise>
static JSValue loadPlain(Zig::GlobalObject* globalObject, const PlainFetch& fetch, const CheckedAnswer* decision, bool& loadFile)
{
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    std::optional<CheckedAnswer> owned;
    const CheckedAnswer* served = askPlainTable(globalObject, fetch.path, decision, owned);
    RETURN_IF_EXCEPTION(scope, {});
    if (!served) {
        loadFile = true;
        return {};
    }
    BunString path = Bun::toString(fetch.path);
    BunString referrer = Bun::toString(fetch.referrer);
    RELEASE_AND_RETURN(scope, serveAnswer<allowPromise>(globalObject, *served, { &path, &referrer, nullptr, nullptr }));
}

// An import's module once a pending answer of the user's hooks settled with `value`, which is a decision, so the plain
// table installed then is asked and its null serves the decision.
static JSValue loadPlainSettled(Zig::GlobalObject* globalObject, const PlainFetch& fetch, JSValue value)
{
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    CheckedAnswer decision = settleUserHooks(globalObject, fetch.path, value);
    RETURN_IF_EXCEPTION(scope, {});
    bool loadFile = false;
    RELEASE_AND_RETURN(scope, loadPlain<false>(globalObject, fetch, &decision, loadFile));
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

// The loaders of a table's answer whose text Bun's transpile makes a data value (isDataModule).
static bool isDataLoader(BunLoaderType loader)
{
    return loader == BunLoaderTypeJSON || loader == BunLoaderTypeTOML || loader == BunLoaderTypeYAML || loader == BunLoaderTypeXML;
}

} // namespace PlainLoad

template<bool allowPromise>
JSValue fetchPlainSource(Zig::GlobalObject* globalObject, BunString* specifier, BunString* referrer, BunString*, bool& loadFile)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    String path = specifier->toWTFString();
    if (!PlainLoad::asksAbout(globalObject, path) || globalObject->m_loadTables.plainTable().definesRecord())
        return {};
    PlainLoad::PlainFetch fetch { path, referrer->toWTFString() };

    UserHooksAnswer user = askUserHooks(globalObject, path);
    RETURN_IF_EXCEPTION(scope, {});
    if (user.state == UserHooksAnswer::State::Pending) {
        // A pending or rejected answer of the user's hook is awaited, as Bun's own import awaits it.
        auto* continuation = JSNativeStdFunction::create(vm, globalObject, 1, String(), [fetch = WTF::move(fetch)](JSGlobalObject* lexicalGlobalObject, CallFrame* callFrame) -> EncodedJSValue {
            return JSValue::encode(PlainLoad::loadPlainSettled(defaultGlobalObject(lexicalGlobalObject), fetch, callFrame->argument(0)));
        });
        JSObject* loaded = uncheckedDowncast<JSPromise>(user.promise)->then(globalObject, continuation, jsUndefined());
        RETURN_IF_EXCEPTION(scope, {});
        if (auto* loadedPromise = dynamicDowncast<JSPromise>(loaded))
            return loadedPromise;
        RELEASE_AND_RETURN(scope, JSPromise::resolvedPromise(globalObject, loaded));
    }
    RELEASE_AND_RETURN(scope, PlainLoad::loadPlain<allowPromise>(globalObject, fetch, user.settled ? &*user.settled : nullptr, loadFile));
}

template JSValue fetchPlainSource<true>(Zig::GlobalObject*, BunString*, BunString*, BunString*, bool&);
template JSValue fetchPlainSource<false>(Zig::GlobalObject*, BunString*, BunString*, BunString*, bool&);

bool plainRequireDecision(Zig::GlobalObject* globalObject, JSCommonJSModule* target, const String& path, JSValue decision, bool wasModuleMock, PlainRequireAnswer& answer)
{
    if (wasModuleMock || target->moduleGraph() || !PlainLoad::asksAbout(globalObject, path) || globalObject->m_loadTables.plainTable().definesRecord())
        return false;
    // Bun's own refusal of a pending answer asks no table.
    if (decision && dynamicDowncast<JSPromise>(decision))
        return false;
    auto scope = DECLARE_THROW_SCOPE(globalObject->vm());
    if (decision) {
        answer.user.emplace(checkUserAnswer(globalObject, path, decision));
        RETURN_IF_EXCEPTION(scope, false);
    }
    answer.served = PlainLoad::askPlainTable(globalObject, path, answer.user ? &*answer.user : nullptr, answer.table);
    RETURN_IF_EXCEPTION(scope, false);
    // A table's own data answer stands for a file holding its text, which Bun's own `require` does not read where the
    // module loader already fetched an ES module of the path: none is served, so the answer is not parsed, and Bun's own
    // registry check binds that module (fetchCommonJSModule).
    const CheckedAnswer* served = answer.served;
    if (served && served->checked.fromTable && served->checked.type == OnLoadResultTypeCode && PlainLoad::isDataLoader(served->checked.value.sourceText.loader)) {
        auto* entry = globalObject->moduleLoader()->registryEntry(Identifier::fromString(globalObject->vm(), path));
        if (entry && entry->status() >= ModuleRegistryEntry::Status::Fetched)
            answer.served = nullptr;
    }
    return true;
}

JSValue requireLoadRecord(Zig::GlobalObject* globalObject, JSCommonJSModule* target, const String& key, BunString* referrer, BunString* typeAttribute)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    bool virtualModule = servesVirtualModule(globalObject, key);
    RETURN_IF_EXCEPTION(scope, {});
    if (virtualModule || !globalObject->m_loadTables.tableOfKey(key))
        return {};
    std::optional<ResolvedFile> file;
    auto* loader = globalObject->moduleLoader();
    Identifier keyIdentifier = Identifier::fromString(vm, key);
    // Bun's own typed `require` asks the user's hooks before its registry check (fetchKeyedSource). That check finds
    // the key's JavaScript entry, or else a typed asset of the key once it is fetched (fetchCommonJSModule): a typed
    // entry still Fetching, as while its record is made, is not the key's module yet.
    auto* entry = typeAttribute ? nullptr : loader->registryEntry(keyIdentifier);
    if (entry && entry->moduleType() != ScriptFetchParameters::Type::JavaScript && entry->status() < ModuleRegistryEntry::Status::Fetched)
        entry = nullptr;
    // The module loader takes a source only for a New entry of the key, as Bun's own `require` hands it one.
    auto provide = [&](JSValue source) -> JSValue {
        JSC::VM::SynchronousModuleQueue queue;
        queue.prev = vm.m_synchronousModuleQueue;
        vm.m_synchronousModuleQueue = &queue;
        loader->provideFetch(globalObject, keyIdentifier, ScriptFetchParameters::Type::JavaScript, source);
        if (!scope.exception())
            JSModuleLoader::drainSynchronousModuleQueue(globalObject);
        vm.m_synchronousModuleQueue = queue.prev;
        RETURN_IF_EXCEPTION(scope, {});
        return jsNumber(-1);
    };
    auto loadOwn = [&]() -> JSValue {
        BunString keyZ = Bun::toString(key);
        JSValue source = fetchKeyedSource<true>(globalObject, &keyZ, referrer, typeAttribute, target, nullptr, &file);
        RETURN_IF_EXCEPTION(scope, {});
        // The require is done: `target` holds what Bun's own `require` gives (requireTranspiledSource), or -1 binds an
        // ES module that the module loader took.
        if (!source || source == JSValue(target) || source.isNumber())
            return source;
        // Any other module goes to the module loader, as Bun's own `require` hands it a hook's text. A CommonJS text
        // that the hooks decided on is an ES module there (fetchKeyedSource), which never calls its wrapper, so its
        // body does not run, as natively, and a later import gets it without asking the hooks again.
        return provide(source);
    };
    if (!entry)
        return loadOwn();
    // Bun's own `require` asks its hooks before its registry check binds the module that an import fetched or is
    // fetching (fetchCommonJSModule): a pending answer is refused, and a settled one is served for the require's
    // record, so a refusal or a compile error is thrown, an object answer's __esModule default is the require's
    // exports, and any other answer leaves the import's entry to bind.
    file.emplace(resolveFile(globalObject, key, true));
    RETURN_IF_EXCEPTION(scope, {});
    String path = file->path.toWTFString();
    UserHooksAnswer user = askUserHooks(globalObject, path);
    RETURN_IF_EXCEPTION(scope, {});
    if (user.state == UserHooksAnswer::State::Pending) {
        scope.release();
        refusePendingRequire(globalObject, uncheckedDowncast<JSPromise>(user.promise), path, referrer);
        return {};
    }
    if (user.settled) {
        BunString pathZ = Bun::toString(path);
        JSValue served = serveAnswer<true>(globalObject, *user.settled, { &pathZ, referrer, target, nullptr });
        RETURN_IF_EXCEPTION(scope, {});
        JSValue result = requireResultOf(globalObject, served, target);
        RETURN_IF_EXCEPTION(scope, {});
        if (result == JSValue(target)) {
            markDecidedUnmade(globalObject, target, key);
            RELEASE_AND_RETURN(scope, target);
        }
        // The key's JavaScript entry takes the decision only while it is New: where the entry found was a typed asset
        // of the key, or the JavaScript entry whose first fetch, a static import's, is running now, as Bun's own
        // `require` hands such an entry a hook's text (fetchCommonJSModule).
        return provide(result);
    }
    // A JavaScript entry still New, whose first fetch, a static import's, is the one running now, has no fetch that the
    // `require` could make its own: the module loader marks it Fetching only once that fetch returns
    // (JSModuleLoader::hostLoadImportedModule), and functionEsmLoadSync makes a require's own fetch only for a Fetching
    // entry. With no hook deciding, the `require` reads the file as with no entry, as Bun's own `require` reads a file
    // whose entry is not past Fetching; the hooks it asks again match nothing, as here.
    if (entry->status() == ModuleRegistryEntry::Status::New)
        return loadOwn();
    target->bindsUnread = true;
    target->hooksUnmatched = true;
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
