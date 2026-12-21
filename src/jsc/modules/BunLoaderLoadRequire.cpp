#include "root.h"

#include "BunLoaderLoadRequire.h"

#include "BunLoaderKeyedLoad.h"
#include "ImportMetaObject.h"
#include "ZigGlobalObject.h"

#include <JavaScriptCore/JSCInlines.h>
#include <JavaScriptCore/LazyPropertyInlines.h>

namespace Bun {

using namespace JSC;

void setKeyedImportMetaRequire(Zig::GlobalObject* globalObject, Zig::ImportMetaObject* importMeta, JSValue key)
{
    if (!key.isString())
        return;
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    String keyString = key.toWTFString(globalObject);
    RETURN_IF_EXCEPTION(scope, );
    JSObject* table = globalObject->m_loadTables.objectOfKey(keyString);
    if (!table || globalObject->m_loadTables.isVirtualKey(keyString))
        return;

    MarkedArgumentBuffer arguments;
    arguments.append(key);
    ASSERT(!arguments.hasOverflowed());
    JSValue require = callLoadTable(globalObject, table, "require"_s, arguments);
    RETURN_IF_EXCEPTION(scope, );
    if (!require.isCallable()) {
        throwTypeError(globalObject, scope, "table.require must return a function"_s);
        return;
    }
    importMeta->requireProperty.set(vm, importMeta, require.asCell());
}

}
