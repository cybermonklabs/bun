#pragma once

#include "root.h"
#include "headers-handwritten.h"

#include <JavaScriptCore/JSCInlines.h>
#include <JavaScriptCore/ScriptFetchParameters.h>
#include "BunClientData.h"

BUN_DECLARE_HOST_FUNCTION(jsFunctionOnLoadObjectResultResolve);
BUN_DECLARE_HOST_FUNCTION(jsFunctionOnLoadObjectResultReject);
BUN_DECLARE_HOST_FUNCTION(jsFunctionEvictIsolationSourceProviderCache);

namespace Zig {
class GlobalObject;
}

namespace JSC {
class JSModuleLoader;
class JSPromise;
}

namespace Bun {
class JSModuleGraph;
struct ResolvedFile;

using namespace JSC;

class JSCommonJSModule;

typedef uint8_t OnLoadResultType;
const OnLoadResultType OnLoadResultTypeError = 0;
const OnLoadResultType OnLoadResultTypeCode = 1;
const OnLoadResultType OnLoadResultTypeObject = 2;
const OnLoadResultType OnLoadResultTypePromise = 3;
const OnLoadResultType OnLoadResultTypeCommonJS = 4;

struct CodeString {
    EncodedSlice string;
    JSC::JSValue value;
    BunLoaderType loader;
};

// A `bun:loader` table's commonjs answer: the key's record's `module.exports`, and the object whose own enumerable
// names an import of that record gets, or null for the names Bun derives from `module.exports`.
struct CommonJSAnswer {
    JSC::JSValue exports;
    JSC::JSObject* names;
};

union OnLoadResultValue {
    CodeString sourceText;
    JSC::JSValue object;
    JSC::JSValue promise;
    JSC::JSValue error;
    CommonJSAnswer commonJS;
};

struct OnLoadResult {
    OnLoadResultValue value;
    OnLoadResultType type;
    bool wasMock;
    // A table's own answer (checkTableAnswer): it serves its text in the file's place, so a data value is served as Bun
    // serves the file's, where a hook's answer keeps Bun's handling of a hook's.
    bool fromTable;
    // Backs `value.sourceText.string` when `contents` is a typed array.
    // No inline capacity, so moving the struct doesn't invalidate the pointer.
    WTF::Vector<uint8_t> sourceTextCopy;
};

// What Bun makes of a settled `onLoad` answer for `specifier`: its code and loader, its `exports`, or the error it
// refuses the answer with. Only a `bun:loader` table's `load` answer (`loadTableAnswer`) may be a commonjs answer.
OnLoadResult handleOnLoadResultNotPromise(Zig::GlobalObject*, JSC::JSValue, BunString* specifier, bool wasModuleMock, bool loadTableAnswer = false, BunLoaderType defaultLoader = BunLoaderTypeNone);

// What Bun makes of a pending `onLoad` answer for `specifier` (handleVirtualModuleResult): a promise that, once the answer
// settles, takes what Bun makes of its value, which is validated and, for contents, compiled, but not run
// (jsFunctionOnLoadObjectResultResolve), or the answer's rejection. `defaultLoader`, unless none, is the loader of an
// answer that names none, in place of the one that `specifier`'s extension gives.
JSC::JSPromise* handlePendingVirtualModuleResult(Zig::GlobalObject*, JSC::JSPromise* answer, BunString* specifier, BunString* referrer, bool wasModuleMock, BunLoaderType defaultLoader = BunLoaderTypeNone);

struct KeyedText;

// What Bun makes of a validated `onLoad` answer for `specifier` (handleVirtualModuleResult): with `allowPromise`, an
// internal promise that the module's source fulfils and that a refusal or a compile error rejects, or `commonJSModule`
// itself when an object answer gives it its __esModule default as its exports or a commonjs answer fills it; else the
// source, or a throw. `keyed` compiles a code answer under a load's key (keyedTranspile) in place of
// Bun__transpileVirtualModule.
template<bool allowPromise>
JSC::JSValue serveOnLoadResult(Zig::GlobalObject*, const OnLoadResult&, ErrorableResolvedSource*, BunString* specifier, BunString* referrer, bool wasModuleMock, JSCommonJSModule* commonJSModule, const KeyedText* keyed = nullptr);

extern "C" bool isBunTest;

class PendingVirtualModuleResult : public JSC::JSInternalFieldObjectImpl<3> {
public:
    using Base = JSC::JSInternalFieldObjectImpl<3>;

    template<typename, JSC::SubspaceAccess mode> static JSC::GCClient::IsoSubspace* subspaceFor(JSC::VM& vm)
    {
        if constexpr (mode == JSC::SubspaceAccess::Concurrently)
            return nullptr;
        return WebCore::subspaceForImpl<PendingVirtualModuleResult, WebCore::UseCustomHeapCellType::No>(vm, BUN_SUBSPACE_SLOTS(m_clientSubspaceForPendingVirtualModuleResult, m_subspaceForPendingVirtualModuleResult));
    }

    JS_EXPORT_PRIVATE static PendingVirtualModuleResult* create(VM&, Structure*);
    static PendingVirtualModuleResult* create(JSC::JSGlobalObject* globalObject, const WTF::String& specifier, const WTF::String& referrer, bool wasModuleMock, BunLoaderType defaultLoader);
    static Structure* createStructure(VM&, JSGlobalObject*, JSValue);

    JSC::JSPromise* internalPromise();

    DECLARE_EXPORT_INFO;
    DECLARE_VISIT_CHILDREN;

    PendingVirtualModuleResult(JSC::VM&, JSC::Structure*);
    void finishCreation(JSC::VM&, const WTF::String& specifier, const WTF::String& referrer);

    bool wasModuleMock = false;
    BunLoaderType defaultLoader = BunLoaderTypeNone;
};

// `graph`: the Bun.ModuleGraph whose loader is fetching, or null. A CommonJS file
// becomes a module of that graph's require cache. `binder`: the record that a require placed, when this is that
// require's own fetch of the import entry it binds (functionEsmLoadSync); null for every other fetch.
JSValue fetchESMSourceCodeSync(
    Zig::GlobalObject* globalObject,
    Bun::JSModuleGraph* graph,
    JSString* spceifierJS,
    ErrorableResolvedSource* res,
    BunString* specifier,
    BunString* referrer,
    BunString* typeAttribute,
    JSC::ScriptFetchParameters::Type rawType,
    JSCommonJSModule* binder,
    JSValue originalSpecifier = {});

JSValue fetchESMSourceCodeAsync(
    Zig::GlobalObject* globalObject,
    Bun::JSModuleGraph* graph,
    JSString* spceifierJS,
    ErrorableResolvedSource* res,
    BunString* specifier,
    BunString* referrer,
    BunString* typeAttribute,
    JSC::ScriptFetchParameters::Type rawType);

JSValue fetchCommonJSModule(
    Zig::GlobalObject* globalObject,
    JSCommonJSModule* moduleObject,
    JSValue specifierValue,
    String specifier,
    BunString* referrer,
    BunString* typeAttribute,
    JSValue originalSpecifier);

void evaluateCommonJSCustomExtension(Zig::GlobalObject*, JSCommonJSModule*, WTF::String filename, JSC::JSValue filenameValue, JSC::JSValue extension);

template<bool isExtension>
JSValue fetchCommonJSModuleNonBuiltin(
    void* bunVM,
    JSC::VM& vm,
    Zig::GlobalObject* globalObject,
    BunString* specifier,
    JSC::JSValue specifierValue,
    BunString* referrer,
    BunString* typeAttribute,
    ErrorableResolvedSource* res,
    JSCommonJSModule* target,
    String specifierWtfString,
    BunLoaderType forceLoaderType,
    JSC::ThrowScope& scope);

// A `bun:loader` load's text under its key: the load's table, the number that load gave the text, and whether the text
// is Bun's own read of the key's file (JSCommonJSModule::fromOwnRead).
struct LoadTextIdentity {
    uint64_t tableId;
    unsigned text;
    bool ownRead;
    const ResolvedFile* file;
};

// What Bun's own `require` makes of `res`, its transpile for `target` (fetchCommonJSModuleNonBuiltin): `target` once a
// CommonJS body ran in it or a data value, file value or extension handler gave its exports, else -1 once `loader` holds
// the module. A data or file value in `target` is Bun's own read of the file (JSCommonJSModule::fromOwnRead) unless
// `keyed` holds a load's text. `keyed` gives a load's source its number under the key, keeps it out of the --isolate
// cache, makes a CommonJS body's `require` the table's, and calls an extension handler with the resolved file and
// `target` bound to the load, so that a saved builtin handler or `_compile` that it calls compiles under the key,
// reports to `table.compiled` and gives the body `table.require`.
// A carried file alone does not grant table identity to a native fallback.
template<bool isExtension>
JSValue requireTranspiledSource(
    void* bunVM,
    JSC::VM& vm,
    Zig::GlobalObject* globalObject,
    JSC::JSModuleLoader* loader,
    ErrorableResolvedSource* res,
    JSCommonJSModule* target,
    const String& specifierWtfString,
    JSC::JSValue specifierValue,
    BunString* typeAttribute,
    const LoadTextIdentity* keyed,
    JSC::ThrowScope& scope,
    const ResolvedFile* file = nullptr);

JSValue resolveAndFetchBuiltinModule(
    Zig::GlobalObject* globalObject,
    const BunString* specifier);

struct BuiltinModule {
    enum class Kind : uint8_t {
        /// Not a builtin; `res` is untouched.
        None,
        /// `exports` is the module's exports value.
        Exports,
        /// `res` holds the module's source; the caller evaluates it.
        Source,
    };
    Kind kind = Kind::None;
    JSValue exports {};
};

BuiltinModule fetchBuiltinModuleWithoutResolution(
    Zig::GlobalObject* globalObject,
    const BunString* specifier,
    ErrorableResolvedSource* res);

} // namespace Bun
