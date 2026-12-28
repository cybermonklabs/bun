#pragma once

#include "root.h"
#include "headers-handwritten.h"
#include <optional>
#include <span>
#include <wtf/Vector.h>
#include <wtf/text/WTFString.h>
#include <JavaScriptCore/JSDestructibleObject.h>

namespace Zig {
class GlobalObject;
}

namespace Bun {

struct OwnedLoadRequest {
    JSC::JSValue parent;
    JSC::JSValue id;
    JSC::JSValue specifier;
    JSC::JSValue parentFilename;
    JSC::JSValue options;
    JSC::JSValue requireResolved;
    int32_t argumentCount;
    bool admittedMissingFile { false };
};

class JSOwnedLoad final : public JSC::JSDestructibleObject {
public:
    using Base = JSC::JSDestructibleObject;
    static constexpr unsigned StructureFlags = Base::StructureFlags;
    static constexpr JSC::DestructionMode needsDestruction = JSC::NeedsDestruction;
    template<typename CellType, JSC::SubspaceAccess>
    static JSC::CompleteSubspace* subspaceFor(JSC::VM& vm) { return &vm.destructibleObjectSpace(); }
    DECLARE_INFO;
    DECLARE_VISIT_CHILDREN;
    enum class State : uint8_t { Unselected,
        Running,
        Selected,
        Closed };
    static JSOwnedLoad* create(Zig::GlobalObject*, const OwnedLoadRequest&);
    static void destroy(JSC::JSCell* cell) { static_cast<JSOwnedLoad*>(cell)->~JSOwnedLoad(); }
    State state() const { return m_state; }
    void setState(State state) { m_state = state; }
    OwnedLoadRequest request() const;
    bool close();
    // Whether the selection was a requireUnderKey of this request's own id that returned: Bun's own require owns that
    // key's entry from then on, so requireWithOwner writes no record into it.
    bool publishedOwnId() const { return m_publishedOwnId; }
    void setPublishedOwnId() { m_publishedOwnId = true; }

private:
    JSOwnedLoad(JSC::VM&, JSC::Structure*);
    State m_state { State::Unselected };
    int32_t m_argumentCount { 0 };
    bool m_admittedMissingFile { false };
    bool m_publishedOwnId { false };
    JSC::WriteBarrier<JSC::Unknown> m_parent;
    JSC::WriteBarrier<JSC::Unknown> m_id;
    JSC::WriteBarrier<JSC::Unknown> m_specifier;
    JSC::WriteBarrier<JSC::Unknown> m_parentFilename;
    JSC::WriteBarrier<JSC::Unknown> m_options;
    JSC::WriteBarrier<JSC::Unknown> m_requireResolved;
};

JSC::JSValue callOwnedRequire(Zig::GlobalObject*, const OwnedLoadRequest&, JSC::JSValue key);
void applyOwnedCommonJSChild(Zig::GlobalObject*, JSC::JSValue child, JSC::JSValue parent, ASCIILiteral phase, JSC::JSValue evaluate = JSC::jsUndefined());
// One `requireWithOwner` call of a live owner. resolveOwnedRequire takes the owner's table, by its id and object, before
// the user's hooks run, so a table that a hook drops or replaces still finishes the request.
struct OwnedRequire {
    WTF::String ownerKey;
    uint64_t tableId { 0 };
    JSC::JSObject* table { nullptr };
    WTF::Vector<WTF::String> queries;
    // The table answered a file key that Bun's resolution found no file for; the request's written specifier
    // resolved, which admitted it.
    bool admittedMissingFile { false };
};

// The callback an `onResolve` registration of `callback` registers in its place when `callback` is a wrapper that
// nativeOnlyResolveHook made; null for any other function.
JSC::JSObject* nativeOnlyResolveCallback(JSC::JSObject* callback);

// $resolveSync for an owned request whose specifier is a string: the user's hooks, apart from registrations of
// nativeOnlyResolveHook wrappers, then the owner's `table.resolve`, then Bun's own resolution in its `require` mode,
// searching `paths` when the request passed them (nullopt: none; an empty list searches nothing). With `paths`, Bun's
// own resolution of the specifier under them decides which file a table's file key loads. The empty value leaves the
// request to Bun's own resolution: no live table holds the owner key's query any more, or the specifier is empty. A
// base that is not a string is resolved, and its table asked, in the string form that Bun's own resolution gives it.
JSC::JSValue resolveOwnedRequire(Zig::GlobalObject*, OwnedRequire&, JSC::JSValue specifier, JSC::JSValue from, std::optional<std::span<const BunString>> paths);

JSC_DECLARE_HOST_FUNCTION(jsBunLoader_nativeOnlyResolveHook);
JSC_DECLARE_HOST_FUNCTION(jsBunLoader_requireWithOwner);
JSC::JSValue createBunLoaderRequireWithOwner(Zig::GlobalObject*);

}
