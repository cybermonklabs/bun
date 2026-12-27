#pragma once

#include "root.h"

#include "JSWrappingFunction.h"

namespace Bun {

// A distinct wrapper of `callback` whose calls run `call`, which callWrappedHook serves; the wrappers that one `call`
// makes are told apart from all others by it (wrappedHook).
JSC::JSObject* wrapHook(Zig::GlobalObject*, JSC::JSObject* callback, Zig::NativeFunctionPtr call);

// The callback of `wrapper` when `wrapper` is a wrapper that wrapHook made with `call`; null for any other function.
JSC::JSObject* wrappedHook(JSC::JSObject* wrapper, Zig::NativeFunctionPtr call);

// A call of a wrapper that wrapHook made: its callback's, with the same receiver, arguments, result and throw.
JSC::EncodedJSValue callWrappedHook(JSC::JSGlobalObject*, JSC::CallFrame*);

JSC_DECLARE_HOST_FUNCTION(callLoadContinuation);

// The callback an `onLoad` or `onResolve` registration of `callback`, in any namespace, registers in its place, marked
// as a load's own, when `callback` is a wrapper that ownHook made; null for any other function. A marked hook runs for
// every request it matches, the routed ones that skip a nativeOnlyResolveHook registration included.
JSC::JSObject* ownHookCallback(JSC::JSObject* callback);

JSC_DECLARE_HOST_FUNCTION(jsBunLoader_ownHook);

}
