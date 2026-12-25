#pragma once

#include "root.h"
#include "BunLoaderKeyedLoad.h"
#include "ModuleLoader.h"
#include <optional>

namespace Bun {

// The one read of a settled answer of the user's `file` `onLoad` hooks or of a table's `load`, by Bun's validator
// (handleOnLoadResultNotPromise): its code and loader, its `exports`, or the error it refuses the answer with. It owns
// the bytes of a typed-array `contents`, which OnLoadResult keeps with no inline capacity, so a move keeps the slice
// valid; a copy would leave it pointing into the original.
struct CheckedAnswer {
    JSC::JSValue answer;
    OnLoadResult checked;

    CheckedAnswer(JSC::JSValue, OnLoadResult&&);
    CheckedAnswer(CheckedAnswer&&) = default;
    CheckedAnswer& operator=(CheckedAnswer&&) = default;
    CheckedAnswer(const CheckedAnswer&) = delete;
    CheckedAnswer& operator=(const CheckedAnswer&) = delete;
};

struct UserHooksAnswer {
    enum class State : uint8_t { None,
        Settled,
        Pending };
    State state { State::None };
    // Pending: the hook's promise.
    JSC::JSValue promise;
    // Settled: the validator's read of the answer.
    std::optional<CheckedAnswer> settled;
};

// Runs the user's `file` `onLoad` hooks about `path` once (Bun__runVirtualModule): no hook, a settled answer that Bun's
// validator accepted, or a pending one. A throw of a hook and the runner's refusal propagate, and the validator's
// refusal of a settled answer is thrown with Bun's own error.
UserHooksAnswer askUserHooks(Zig::GlobalObject*, const WTF::String& path);
// The validator's read of a pending answer's value, once it settled; its refusal is thrown.
CheckedAnswer settleUserHooks(Zig::GlobalObject*, const WTF::String& path, JSC::JSValue value);
// The validator's read of an answer of the user's hooks that Bun's own `require` asked for (fetchCommonJSModule); its
// refusal is thrown.
CheckedAnswer checkUserAnswer(Zig::GlobalObject*, const WTF::String& path, JSC::JSValue value);

// A text that serveOnLoadResult compiles under a key in place of Bun__transpileVirtualModule (keyedTranspile). Its
// constructor has no default, so each construction names `binder`, and one that leaves it out does not compile.
struct KeyedText {
    KeyedText(const WTF::String& key, uint64_t tableId, unsigned text, ASCIILiteral report, KeyedModuleType moduleType, const WTF::String& referrer, bool entryTakes, JSCommonJSModule* binder)
        : key(key)
        , tableId(tableId)
        , text(text)
        , report(report)
        , moduleType(moduleType)
        , referrer(referrer)
        , entryTakes(entryTakes)
        , binder(binder)
    {
    }

    WTF::String key;
    uint64_t tableId;
    // The number `load` was asked with; 0: the next number of the key's table, taken when an entry takes the text.
    unsigned text;
    // `by` of the `table.compiled` report of a JavaScript-family text that an entry takes; null for none, which only a
    // table's own answer gets (loadUnderTable).
    ASCIILiteral report;
    KeyedModuleType moduleType;
    WTF::String referrer;
    // Whether the entry that gets the compiled text takes it: only then does the text take its number, make its report
    // and keep what its imports wrote, before its module runs. Any other text is compiled for its errors only.
    bool entryTakes;
    // A `require`'s own fetch of the import entry it binds: the record that it placed takes a CommonJS text, or a data
    // value of a table's own answer (KeyedFetch::binder); null for every other text.
    JSCommonJSModule* binder;
    // The CommonJS module that Bun's require cache held for the key when `table.load` was asked for this text, which a
    // commonjs answer fills even where `load` replaced it (createCommonJSAnswerModule); null for none, and for a text
    // that no `load` was asked for. Only loadUnderTable sets it.
    JSCommonJSModule* heldAtLoad { nullptr };
};

// Bun's transpile of `code` as the keyed text `keyed` (transpileKeyedText): the module source of what Bun printed, or
// null, with `res` holding the transpiler's error, or with an exception pending. A CommonJS result where the text's
// module type is not Text is a CommonJS module; given `target`, a `require`'s module, its body runs there as Bun's own
// `require` runs a file's body (requireTranspiledSource), which gives `target`, and the key counts as made before the
// body runs, so that an import of the key from the body binds that record and asks no table. With none, an import's
// CommonJS module binds the record that Bun's require cache already holds for the key, and then the text is not
// reported and keeps no written specifiers, unless that record is the one whose own `require` made the fetch
// (`keyed.binder`); a new record is made before the report, so that a `require` of the key from `table.compiled` meets
// it. A data value of a table's own answer goes to the record of a `require`, `target` or `keyed.binder`, as Bun's own
// `require` of a file holding the text keeps it there (requireTranspiledSource, requireBinderTakes); a hook's data
// answer keeps Bun's own handling.
JSC::JSValue keyedTranspile(Zig::GlobalObject*, const KeyedText& keyed, const CodeString& code, ErrorableResolvedSource& res, JSCommonJSModule* target);

// The request that serveAnswer serves an answer for. Its constructor has no default, so each construction names
// `target`, and one that leaves it out does not compile.
struct ServeRequest {
    ServeRequest(BunString* path, BunString* referrer, JSCommonJSModule* target, const KeyedText* keyed)
        : path(path)
        , referrer(referrer)
        , target(target)
        , keyed(keyed)
    {
    }

    // The specifier Bun's own handling serves the answer under: the plain path, or the key.
    BunString* path;
    BunString* referrer;
    // A `require`'s record, for which an object answer's __esModule default is the exports, and which a commonjs answer
    // fills; null for any other request.
    JSCommonJSModule* target;
    // A text served under a key; null: Bun__transpileVirtualModule.
    const KeyedText* keyed;
};

// Serves `answer` through Bun's own handling of a hook's answer (serveOnLoadResult), in the request's mode: with
// `allowPromise`, an internal promise that the module source fulfils or that a compile error rejects, or the target;
// else the source, or a throw.
template<bool allowPromise>
JSC::JSValue serveAnswer(Zig::GlobalObject*, const CheckedAnswer& answer, const ServeRequest&);

// For a non-null answer of a table's `load` about `path`: refuses a promise with a TypeError, since `load` answers
// synchronously; else the read to serve. That is `user`, the read of the user's hooks' answer, when the table answered
// that object; otherwise the validator's read of the table's answer, which `owned` holds, with its refusal thrown. Null
// with an exception pending. Only a load table's answer (`loadTable`), not the plain table's, may be a commonjs answer.
const CheckedAnswer* checkTableAnswer(Zig::GlobalObject*, const WTF::String& path, JSC::JSValue answer, const CheckedAnswer* user, std::optional<CheckedAnswer>& owned, bool loadTable);

// What Bun's own `require` makes of `served`, which serveAnswer<true> gave for `target` (fetchCommonJSModule): `target`
// when an object answer gave it its exports or a commonjs answer filled it, the module source to provide, or a refusal
// or a compile error thrown.
JSC::JSValue requireResultOf(Zig::GlobalObject*, JSC::JSValue served, JSCommonJSModule* target);

// Record reuse: `answer`, the user's hooks' answer for a later request of a key that a load made, whose live record
// answers that request, served as Bun serves it for the request's target (for a `require`, a record of its own, so
// that the interop reads of an object leave the request's record alone), so that an error of that handling fails the
// request as natively. Its value is not used, and it leaves no keyed trace: no text number, `compiled` report or table
// call.
void serveForLiveRecord(Zig::GlobalObject*, const CheckedAnswer& answer, const WTF::String& path, BunString* referrer, bool require);

// The reads that fetchCommonJSModule's frame owns for a `require` of a path of the plain table (plainRequireDecision),
// and the one it serves: `user` or `table`, or null for Bun's own load of the file.
struct PlainRequireAnswer {
    std::optional<CheckedAnswer> user;
    std::optional<CheckedAnswer> table;
    const CheckedAnswer* served { nullptr };

    // Whether Bun serves the user's hooks' decision, which the table passes on with a null answer or by answering that
    // object itself (askPlainTable, checkTableAnswer).
    bool servesDecision() const { return user && served == &*user; }
};

}
