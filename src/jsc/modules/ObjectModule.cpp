#include "ObjectModule.h"
#include <JavaScriptCore/JSModuleLoader.h>
#include <JavaScriptCore/JSPromise.h>
#include <JavaScriptCore/JSWeakMapInlines.h>
#include <JavaScriptCore/ModuleRegistryEntry.h>
#include <JavaScriptCore/ScriptFetchParameters.h>
#include <wtf/Box.h>
#include <wtf/Scope.h>

namespace Zig {

// `generator` references `value` without rooting it. A root would leak the realm, because the value can reach the
// module registry, which references the source. The weak map keeps the value alive only as long as the source.
static JSC::JSSourceCode* createSourceCode(GlobalObject* globalObject, JSC::JSValue value, JSC::SyntheticSourceProvider::SyntheticSourceGenerator&& generator, WTF::String&& sourceURL)
{
    auto& vm = JSC::getVM(globalObject);
    auto* sourceCode = JSC::JSSourceCode::create(vm,
        JSC::SourceCode(JSC::SyntheticSourceProvider::create(WTF::move(generator), JSC::SourceOrigin(), WTF::move(sourceURL))));
    if (value.isCell())
        globalObject->moduleSourceValueMap()->set(vm, sourceCode, value);
    return sourceCode;
}

void objectModuleExports(JSC::JSGlobalObject* globalObject, JSC::JSObject* object, Vector<JSC::Identifier, 4>& exportNames, JSC::MarkedArgumentBuffer& exportValues)
{
    auto& vm = JSC::getVM(globalObject);
    auto throwScope = DECLARE_THROW_SCOPE(vm);

    PropertyNameArrayBuilder properties(vm, PropertyNameMode::Strings,
        PrivateSymbolMode::Exclude);
    object->methodTable()->getOwnPropertyNames(object, globalObject, properties, DontEnumPropertiesMode::Exclude);
    RETURN_IF_EXCEPTION(throwScope, void());

    for (auto& entry : properties.releaseData()->propertyNameVector()) {
        JSValue value = object->get(globalObject, entry);
        RETURN_IF_EXCEPTION(throwScope, void());
        exportNames.append(entry);
        exportValues.append(value);
    }
}

// Whether `entry` is being made from the source of `provider`: the module loader makes an entry's record from the
// source its fetch gave, while the entry is still Fetching (ModuleRegistryEntry::fetchComplete follows).
static bool makesEntry(JSC::JSGlobalObject* globalObject, JSC::ModuleRegistryEntry* entry, const JSC::SourceProvider* provider)
{
    if (!entry || entry->status() != JSC::ModuleRegistryEntry::Status::Fetching)
        return false;
    auto* fetched = entry->ensureFetchPromise(globalObject);
    if (fetched->status() != JSC::JSPromise::Status::Fulfilled)
        return false;
    auto* source = dynamicDowncast<JSC::JSSourceCode>(fetched->result());
    return source && source->sourceCode().provider() == provider;
}

JSC::JSSourceCode* createObjectModuleSourceCode(GlobalObject* globalObject, JSC::JSObject* object, WTF::String&& sourceURL)
{
    auto provider = Box<const JSC::SourceProvider*>::create(nullptr);
    JSC::SyntheticSourceProvider::SyntheticSourceGenerator generator = [object, provider](JSC::JSGlobalObject* lexicalGlobalObject, JSC::Identifier moduleKey, Vector<JSC::Identifier, 4>& exportNames, JSC::MarkedArgumentBuffer& exportValues) -> void {
        JSC::EnsureStillAliveScope stillAlive(object);
        auto* global = defaultGlobalObject(lexicalGlobalObject);
        // Only the making of the key's JavaScript entry in the realm's loader from this source is counted
        // (LoadTables::recordInMaking): a typed import's or a Bun.ModuleGraph's record of the same key is another
        // entry, and so is the JavaScript entry while it waits for a source of its own, as a static import's entry does
        // while that import's answer is pending.
        auto* scriptEntry = global->moduleLoader()->getRegisteredMayBeNull(moduleKey, JSC::ScriptFetchParameters::Type::JavaScript);
        WTF::String key = makesEntry(global, scriptEntry, *provider) ? moduleKey.string() : WTF::String();
        if (!key.isNull())
            global->m_loadTables.beginRecord(key);
        auto endRecord = WTF::makeScopeExit([&] {
            if (!key.isNull())
                global->m_loadTables.endRecord(key);
        });
        objectModuleExports(global, object, exportNames, exportValues);
    };
    auto* sourceCode = createSourceCode(globalObject, object, WTF::move(generator), WTF::move(sourceURL));
    *provider = sourceCode->sourceCode().provider();
    return sourceCode;
}

static JSC::JSSourceCode* createObjectModuleSourceCodeForJSON(GlobalObject* globalObject, JSC::JSObject* object, WTF::String&& sourceURL)
{
    JSC::SyntheticSourceProvider::SyntheticSourceGenerator generator = [object](JSC::JSGlobalObject* lexicalGlobalObject, JSC::Identifier moduleKey, Vector<JSC::Identifier, 4>& exportNames, JSC::MarkedArgumentBuffer& exportValues) -> void {
        auto& vm = JSC::getVM(lexicalGlobalObject);
        auto scope = DECLARE_THROW_SCOPE(vm);
        GlobalObject* globalObject = reinterpret_cast<GlobalObject*>(lexicalGlobalObject);
        JSC::EnsureStillAliveScope stillAlive(object);

        PropertyNameArrayBuilder properties(vm, PropertyNameMode::Strings,
            PrivateSymbolMode::Exclude);
        object->getPropertyNames(globalObject, properties, DontEnumPropertiesMode::Exclude);
        RETURN_IF_EXCEPTION(scope, void());

        exportNames.append(vm.propertyNames->defaultKeyword);
        exportValues.append(object);

        for (auto& entry : properties.releaseData()->propertyNameVector()) {
            if (entry == vm.propertyNames->defaultKeyword) {
                continue;
            }

            exportNames.append(entry);

            JSValue value = object->get(globalObject, entry);
            RETURN_IF_EXCEPTION(scope, void());
            exportValues.append(value);
        }
    };
    return createSourceCode(globalObject, object, WTF::move(generator), WTF::move(sourceURL));
}

JSC::JSSourceCode* createJSValueModuleSourceCode(GlobalObject* globalObject, JSC::JSValue value, WTF::String&& sourceURL)
{
    if (value.isObject() && !JSC::isJSArray(value))
        return createObjectModuleSourceCodeForJSON(globalObject, value.getObject(), WTF::move(sourceURL));

    return createJSValueExportDefaultObjectSourceCode(globalObject, value, WTF::move(sourceURL));
}

JSC::JSSourceCode* createJSValueExportDefaultObjectSourceCode(GlobalObject* globalObject, JSC::JSValue value, WTF::String&& sourceURL)
{
    JSC::SyntheticSourceProvider::SyntheticSourceGenerator generator = [value](JSC::JSGlobalObject* lexicalGlobalObject, JSC::Identifier moduleKey, Vector<JSC::Identifier, 4>& exportNames, JSC::MarkedArgumentBuffer& exportValues) -> void {
        auto& vm = JSC::getVM(lexicalGlobalObject);
        exportNames.append(vm.propertyNames->defaultKeyword);
        exportValues.append(value);
        const Identifier& esModuleMarker = vm.propertyNames->__esModule;
        exportNames.append(esModuleMarker);
        exportValues.append(jsBoolean(true));
    };
    return createSourceCode(globalObject, value, WTF::move(generator), WTF::move(sourceURL));
}
} // namespace Zig
