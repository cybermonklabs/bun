#pragma once

#include "root.h"

namespace Bun {

// `requireStep(path)` of `bun:loader`: what Bun's own `require` of the plain path `path` does next, from Bun's state:
// the settled decision of the user's `file` `onLoad` hooks, else the handler that user code assigned to
// `Module._extensions`, else the loader.
JSC_DECLARE_HOST_FUNCTION(jsBunLoader_requireStep);

// `requireUnderKey(key, step)` of `bun:loader`: Bun's own `require` of the key's plain path, served under the key from
// the step that `requireStep` gave, running no hook.
JSC_DECLARE_HOST_FUNCTION(jsBunLoader_requireUnderKey);

}
