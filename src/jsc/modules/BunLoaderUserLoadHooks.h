#pragma once

#include "root.h"
#include <wtf/text/WTFString.h>

namespace JSC {
class JSSourceCode;
}

namespace Zig {
class GlobalObject;
}

namespace Bun {
struct OwnedLoadRequest;
JSC::JSValue requireUnderKeyImpl(Zig::GlobalObject*, JSC::JSValue key, JSC::JSValue step, const OwnedLoadRequest* attribution = nullptr);

namespace UserLoadHooks {
// Hands `source` to the module loader as the key's ES module source, draining its reactions synchronously.
void provideKeyedSource(Zig::GlobalObject*, const WTF::String& key, JSC::JSSourceCode*);
// Sets `holder.exports` to the key's ES record as Bun's require gives it, and returns it.
JSC::JSValue requireKeyedRecord(Zig::GlobalObject*, const WTF::String& key, JSC::JSObject* holder = nullptr);
}

// `requireStep(path)` of `bun:loader`: what Bun's own `require` of the plain path `path` does next, from Bun's state:
// the settled decision of the user's `file` `onLoad` hooks, else the handler that user code assigned to
// `Module._extensions`, else the loader.
JSC_DECLARE_HOST_FUNCTION(jsBunLoader_requireStep);

// `requireUnderKey(key, step)` of `bun:loader`: Bun's own `require` of the key's plain path, served under the key from
// the step that `requireStep` gave, running no hook; with no live load holding the key's query, Bun's own `require` of
// the key, with its own resolution and `onResolve` hooks, whatever the step.
JSC_DECLARE_HOST_FUNCTION(jsBunLoader_requireUnderKey);
JSC::JSValue createBunLoaderRequireUnderKey(Zig::GlobalObject*);

}
