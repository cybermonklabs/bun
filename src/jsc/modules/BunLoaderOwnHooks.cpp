#include "root.h"

#include "BunLoaderOwnHooks.h"

#include "JSWrappingFunction.h"
#include "ZigGlobalObject.h"

#include <JavaScriptCore/FunctionPrototype.h>
#include <JavaScriptCore/JSCInlines.h>

// src/jsc/bindings/JSWrappingFunction.cpp
extern "C" JSC::EncodedJSValue Bun__JSWrappingFunction__getWrappedFunction(JSC::EncodedJSValue, Zig::GlobalObject*);

namespace Bun {

using namespace JSC;

JSObject* wrapHook(Zig::GlobalObject* globalObject, JSObject* callback, Zig::NativeFunctionPtr call)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    BunString name = Zig::BunStringEmpty;
    auto* wrapper = Zig::JSWrappingFunction::create(vm, globalObject, &name, call, callback);
    RETURN_IF_EXCEPTION(scope, nullptr);
    // JSWrappingFunction gives its functions Object.prototype; this one is called like any function.
    wrapper->setPrototypeDirect(vm, globalObject->functionPrototype());
    RETURN_IF_EXCEPTION(scope, nullptr);
    return wrapper;
}

JSObject* wrappedHook(JSObject* wrapper, Zig::NativeFunctionPtr call)
{
    auto* wrapping = dynamicDowncast<Zig::JSWrappingFunction>(wrapper);
    if (!wrapping || wrapping->nativeFunction() != toTagged(call))
        return nullptr;
    return JSValue::decode(Bun__JSWrappingFunction__getWrappedFunction(JSValue::encode(wrapping), defaultGlobalObject(wrapping->globalObject()))).getObject();
}

EncodedJSValue callWrappedHook(JSGlobalObject* globalObject, CallFrame* callFrame)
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

JSC_DEFINE_HOST_FUNCTION(callLoadContinuation, (JSGlobalObject * globalObject, CallFrame* callFrame))
{
    return callWrappedHook(globalObject, callFrame);
}

namespace OwnHooks {

// Its address marks the wrappers that ownHook made (wrappedHook).
JSC_DEFINE_HOST_FUNCTION(callOwnHookCallback, (JSGlobalObject * globalObject, CallFrame* callFrame))
{
    return callWrappedHook(globalObject, callFrame);
}

} // namespace OwnHooks

JSObject* ownHookCallback(JSObject* callback)
{
    return wrappedHook(callback, OwnHooks::callOwnHookCallback);
}

JSC_DEFINE_HOST_FUNCTION(jsBunLoader_ownHook, (JSGlobalObject * lexicalGlobalObject, CallFrame* callFrame))
{
    auto* globalObject = defaultGlobalObject(lexicalGlobalObject);
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSValue callback = callFrame->argument(0);
    if (!callback.isCallable())
        return throwVMTypeError(globalObject, scope, "ownHook expects a function"_s);
    RELEASE_AND_RETURN(scope, JSValue::encode(wrapHook(globalObject, callback.getObject(), OwnHooks::callOwnHookCallback)));
}

}
