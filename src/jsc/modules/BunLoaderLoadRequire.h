#pragma once

#include "root.h"

namespace Zig {
class GlobalObject;
class ImportMetaObject;
}

namespace Bun {

// GlobalObject::moduleLoaderCreateImportMetaProperties: JSC makes `import.meta` once per module record whose text uses
// it, while it links the record, before the record's body runs. For a record under a registered key,
// `import.meta.require` is what `table.require(key)` returns. That is also the module's lexical `require`: Bun's
// transpiler hoists `var {require}=import.meta;` into an ES module that uses a free `require`, so the module's text
// stays as Bun prints it. A key that Bun's own virtual-module path serves (LoadTables::isVirtualKey) is that
// module's, whose `require` is Bun's own.
void setKeyedImportMetaRequire(Zig::GlobalObject*, Zig::ImportMetaObject*, JSC::JSValue key);

}
