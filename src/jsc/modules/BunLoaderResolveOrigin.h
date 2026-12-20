#pragma once

#include "root.h"
#include "headers-handwritten.h"
#include <span>
#include <wtf/Vector.h>
#include <wtf/text/WTFString.h>

namespace Zig {
class GlobalObject;
}

namespace Bun {

// One `requireWithOwner` call of a live owner. resolveOwnedRequire takes the owner's table, by its id and object, before
// the user's hooks run, so a table that a hook drops or replaces still finishes the request.
struct OwnedRequire {
    WTF::String ownerKey;
    uint64_t tableId { 0 };
    JSC::JSObject* table { nullptr };
    WTF::Vector<WTF::String> queries;

    // Whether `key` is the key of a file in a load: an absolute path and a query of the owner's table or of a live table.
    bool isFileKey(Zig::GlobalObject*, const WTF::String& key) const;
};

// The callback an `onResolve` registration of `callback` registers in its place when `callback` is a wrapper that
// nativeOnlyResolveHook made; null for any other function.
JSC::JSObject* nativeOnlyResolveCallback(JSC::JSObject* callback);

// $resolveSync for an owned request whose specifier is a string: the user's hooks, apart from registrations of
// nativeOnlyResolveHook wrappers, then the owner's `table.resolve`, then Bun's own resolution in its `require` mode,
// searching `paths` when there are any. The empty value leaves the request to Bun's own resolution: no live table
// holds the owner key's query any more, the base is not a string, or the specifier is empty.
JSC::JSValue resolveOwnedRequire(Zig::GlobalObject*, OwnedRequire&, JSC::JSValue specifier, JSC::JSValue from, std::span<const BunString> paths);

JSC_DECLARE_HOST_FUNCTION(jsBunLoader_nativeOnlyResolveHook);
JSC_DECLARE_HOST_FUNCTION(jsBunLoader_requireWithOwner);

}
