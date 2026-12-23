#pragma once

#include "../bindings/ZigGlobalObject.h"
#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/JSSourceCode.h>

namespace Zig {

// The names and values of an object answer's module: each own enumerable string-keyed property of `object`, read now.
// Record reuse reads an import's object answer the same way (requiredCommonJSModuleSourceReadingAnswer), and a
// `bun:loader` commonjs answer's namespace is derived the same way (JSCommonJSModule::toSyntheticSource).
void objectModuleExports(JSC::JSGlobalObject*, JSC::JSObject* object, Vector<JSC::Identifier, 4>& exportNames, JSC::MarkedArgumentBuffer& exportValues);

// These create the source for a synthetic module that exports a JS value. The loader can instantiate the
// source zero or more times, so the value lives as long as the JSSourceCode.

// Exports the own enumerable string-keyed properties of `exports`.
JSC::JSSourceCode* createObjectModuleSourceCode(GlobalObject*, JSC::JSObject* exports, WTF::String&& sourceURL);

// Exports `value` as the default export. If it's a non-array object, its properties are also exported.
JSC::JSSourceCode* createJSValueModuleSourceCode(GlobalObject*, JSC::JSValue value, WTF::String&& sourceURL);

// Exports `value` as the default export and nothing else.
JSC::JSSourceCode* createJSValueExportDefaultObjectSourceCode(GlobalObject*, JSC::JSValue value, WTF::String&& sourceURL);

} // namespace Zig
