#pragma once

#include "root.h"
#include "headers-handwritten.h"
#include <wtf/text/WTFString.h>

namespace Zig {
class GlobalObject;
}

namespace Bun {

class JSCommonJSModule;

// The table object of the live load that makeModuleRecord bound `record` to, or null: an unbound record, or one whose
// table was dropped, which Bun's own handlers treat as any record.
JSC::JSObject* loadTableOfRecord(Zig::GlobalObject*, const JSCommonJSModule* record);

// The `require` of a load's CommonJS text that a fetch made (JSCommonJSModule::m_keyedTextTableId), asked of its table
// at each evaluation as LoadTable.require says; empty for any other record, or once a callback dropped the table, and
// the body then gets Bun's own. A table's answer that is no function is thrown.
JSC::JSValue keyedTextRequire(Zig::GlobalObject*, JSCommonJSModule* record, bool passModule = true);

// Bun's own `_compile` on a record bound to a live load: `table.compiled(key, text, content, "compile")`, then the
// content wrapped as `_compile` wraps it, under the key, with `table.require(key, record)` as `require` and
// `module.require`.
JSC::EncodedJSValue compileUnderLoad(Zig::GlobalObject*, JSCommonJSModule* record, const WTF::String& content, JSC::JSValue filename, const WTF::String& filenameString);

enum class BoundBuiltinLoad : uint8_t {
    // Bun's own handler runs as for any record.
    Native,
    // `table.keyOf` placed the file outside the record's load: Bun's own handler runs it under its plain path.
    OutsideLoad,
    // The handler ran the file under a key of the record's load, or threw.
    Served,
};

// Bun's own builtin Module._extensions handler for `loader` on `record`, called with the file name `path`.
BoundBuiltinLoad builtinLoaderUnderLoad(Zig::GlobalObject*, JSCommonJSModule* record, JSC::JSValue filename, const WTF::String& path, BunLoaderType);

JSC_DECLARE_HOST_FUNCTION(jsBunLoader_compileCommonJS);
JSC_DECLARE_HOST_FUNCTION(jsBunLoader_makeModuleRecord);
JSC_DECLARE_HOST_FUNCTION(jsBunLoader_nativeRequireOf);
JSC_DECLARE_HOST_FUNCTION(jsBunLoader_makeModuleOfKey);

}
