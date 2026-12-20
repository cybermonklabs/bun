#include "root.h"

#include "BunLoaderModuleWrapper.h"
#include "JavaScriptCore/JSArray.h"
#include "JavaScriptCore/JSGlobalObjectInlines.h"
#include "ZigGlobalObject.h"

namespace Bun {

using namespace JSC;

// `moduleWrapper()` of `bun:loader`: the pair that `setModuleWrapper` (NodeModuleModule.cpp) stored while it holds
// an override of `Module.wrapper`, which Bun's CommonJS loading compiles around each module; null otherwise.
JSC_DEFINE_HOST_FUNCTION(jsBunLoader_moduleWrapper, (JSGlobalObject * lexicalGlobalObject, CallFrame*))
{
    auto* globalObject = defaultGlobalObject(lexicalGlobalObject);
    if (!globalObject->hasOverriddenModuleWrapper)
        return JSValue::encode(jsNull());

    auto& vm = lexicalGlobalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    MarkedArgumentBuffer pair;
    pair.append(jsString(vm, globalObject->m_moduleWrapperStart));
    pair.append(jsString(vm, globalObject->m_moduleWrapperEnd));
    ASSERT(!pair.hasOverflowed());
    RELEASE_AND_RETURN(scope, JSValue::encode(constructArray(lexicalGlobalObject, static_cast<ArrayAllocationProfile*>(nullptr), pair)));
}

}
