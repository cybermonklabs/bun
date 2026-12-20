#pragma once

#include "root.h"

namespace Zig {
class GlobalObject;
}

namespace Bun {

// `process.getBuiltinModule(id)` in a realm that holds a load table: the default export of the load's own `node:module`
// record when `id` is `module` or `node:module`, the calling frame runs a text of one of the load's keys and
// `table.builtin` answers that the load owns the call; the empty value for Bun's own result.
JSC::JSValue ownedBuiltinModule(Zig::GlobalObject*, JSC::CallFrame*, const WTF::String& id);

JSC_DECLARE_HOST_FUNCTION(jsBunLoader_runText);

}
