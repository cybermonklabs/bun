#include "root.h"

#include "BunLoaderCallSite.h"

#include "BunLoaderKeyedLoad.h"
#include "BunProcess.h"
#include "ErrorStackTrace.h"
#include "headers-handwritten.h"
#include "ZigGlobalObject.h"
#include "ZigSourceProvider.h"

#include <JavaScriptCore/AbstractModuleRecord.h>
#include <JavaScriptCore/CodeBlock.h>
#include <JavaScriptCore/JSBoundFunction.h>
#include <JavaScriptCore/JSCInlines.h>
#include <JavaScriptCore/JSModuleLoader.h>
#include <JavaScriptCore/JSModuleNamespaceObject.h>
#include <JavaScriptCore/JSPromise.h>
#include <JavaScriptCore/ModuleRegistryEntry.h>
#include <JavaScriptCore/StackVisitor.h>
#include <JavaScriptCore/UnlinkedCodeBlock.h>
#include <wtf/text/MakeString.h>

namespace Bun {

using namespace JSC;

namespace BuiltinCallSite {

// The frame that made a call, with the position JavaScriptCore computes for it before Bun's source map.
struct CallingFrame {
    Zig::SourceProvider* provider { nullptr };
    JSCell* callee { nullptr };
    LineColumn position;
    String url;
};

// The first frame below the call that is not builtin code: host functions (the call itself, a bound function), frames
// that stack traces hide, and JavaScriptCore's and Bun's own JS (Function.prototype.call and apply, Reflect.apply,
// src/js) are passed over. A frame of another realm, of Wasm or of a text no load numbered, such as eval or
// new Function code in a keyed module, gives none.
static std::optional<CallingFrame> callingFrameOf(Zig::GlobalObject* globalObject, CallFrame* callFrame)
{
    std::optional<CallingFrame> found;
    StackVisitor::visit(callFrame, globalObject->vm(), [&](StackVisitor& visitor) -> WTF::IterationStatus {
        if (visitor->codeType() == StackVisitor::Frame::CodeType::Wasm)
            return WTF::IterationStatus::Done;
        CodeBlock* codeBlock = visitor->codeBlock();
        if (!codeBlock || Zig::isImplementationVisibilityPrivate(visitor) || codeBlock->unlinkedCodeBlock()->isBuiltinFunction())
            return WTF::IterationStatus::Continue;

        JSCell* callee = visitor->callee().isCell() ? visitor->callee().asCell() : nullptr;
        // The realm a stack trace maps the frame in (formatStackTrace).
        JSGlobalObject* frameGlobalObject = globalObject;
        if (JSObject* object = callee ? callee->getObject() : nullptr)
            frameGlobalObject = object->globalObject();
        if (frameGlobalObject != globalObject)
            return WTF::IterationStatus::Done;
        if (auto* provider = Zig::SourceProvider::withLoadIdentity(codeBlock->source().provider()))
            found = CallingFrame { provider, callee, visitor->computeLineAndColumn(), Zig::sourceURL(visitor) };
        return WTF::IterationStatus::Done;
    });
    return found;
}

// The line and column a stack trace shows for the frame: mapped through the source map of the text Bun transpiled, as
// formatStackTrace maps a frame of its own realm. A text is mapped through the map its key had when the text was
// numbered, so that a closure of an older text, still running after its key's file was compiled again, keeps the
// position a stack trace gave it then; a sourceURL directive names another map, which a stack trace reads by that URL.
static LineColumn stackTracePosition(Zig::GlobalObject* globalObject, const CallingFrame& frame)
{
    LineColumn position = frame.position;
    if (frame.url.isEmpty())
        return position;
    if (frame.url == frame.provider->sourceURL() && frame.provider->mapThroughLoadSourceMap(position))
        return position;
    OwnedZigStackFrames remapped(1);
    ZigStackFrame& remappedFrame = remapped[0];
    remappedFrame.position.line_zero_based = WTF::OrdinalNumber::fromOneBasedInt(position.line).zeroBasedInt();
    remappedFrame.position.column_zero_based = WTF::OrdinalNumber::fromOneBasedInt(position.column).zeroBasedInt();
    remappedFrame.position.byte_position = -1;
    remappedFrame.source_url = Bun::toStringRef(frame.url);
    remapped.remap(globalObject->bunVM());
    if (remappedFrame.remapped) {
        position.line = remappedFrame.position.line().oneBasedInt();
        position.column = remappedFrame.position.column().oneBasedInt();
    }
    return position;
}

// While user code has replaced process.getBuiltinModule, the replacement's own call of Bun's function decides, so only
// the replacement's own frame can be the calling frame. Any other frame is taken as the caller of a replacement that
// tail-called Bun's function, whose frame JavaScriptCore deleted, and that call is Bun's own; a call through a
// reference to Bun's function saved before the replacement leaves the same stack and is answered the same way.
// Replaced means an own property of process that is an accessor or a function other than Bun's. A bound function is
// taken as its target, so a bound copy of Bun's function replaces nothing, and under a bound replacement its target's
// frame is the replacement's own. Bun runs neither an accessor's getter nor a Proxy's handler, so under an accessor no
// frame is the replacement's own, and a Proxy is the replacement in place of its target.
static bool callsThroughReplacement(Zig::GlobalObject* globalObject, CallFrame* callFrame, const CallingFrame& frame)
{
    if (!globalObject->hasProcessObject())
        return false;
    auto& vm = globalObject->vm();
    JSValue installed = globalObject->processObject()->getDirect(vm, Identifier::fromString(vm, "getBuiltinModule"_s));
    if (!installed)
        return false;
    // An accessor's GetterSetter is not callable, so it is told apart before the callability test.
    if (installed.isGetterSetter())
        return true;
    if (!installed.isCallable())
        return false;
    JSObject* replacement = asObject(installed);
    while (auto* bound = dynamicDowncast<JSBoundFunction>(replacement))
        replacement = bound->targetFunction();
    return replacement != callFrame->jsCallee() && replacement != frame.callee;
}

// The default export of the load's own `node:module` record, the one every `{ boundModule: true }` answer binds. A
// record no import has bound yet is made here as a required ES module is (functionEsmLoadSync); it is synthetic, so it
// links and evaluates within the call.
static JSValue boundModuleDefaultExport(Zig::GlobalObject* globalObject, uint64_t tableId)
{
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    Identifier key = Identifier::fromString(vm, KeyedLoad::boundModuleKey(tableId));
    JSModuleLoader* loader = globalObject->moduleLoader();
    auto isLinked = [](ModuleRegistryEntry* entry) {
        return entry && entry->record() && entry->record()->moduleEnvironmentMayBeNull();
    };
    ModuleRegistryEntry* entry = loader->registryEntry(key);
    if (!isLinked(entry)) {
        JSPromise* promise = loader->loadModuleSync(globalObject, key, nullptr, nullptr);
        RETURN_IF_EXCEPTION(scope, {});
        if (promise->status() == JSPromise::Status::Rejected) {
            promise->markAsHandled();
            throwException(globalObject, scope, promise->result());
            return {};
        }
        entry = loader->registryEntry(key);
        if (!isLinked(entry)) {
            throwTypeError(globalObject, scope, makeString("The load's node:module record "_s, key.string(), " did not evaluate"_s));
            return {};
        }
    }
    auto* namespaceObject = entry->record()->getModuleNamespace(globalObject, false);
    RETURN_IF_EXCEPTION(scope, {});
    RELEASE_AND_RETURN(scope, namespaceObject->get(globalObject, vm.propertyNames->defaultKeyword));
}

} // namespace BuiltinCallSite

using namespace BuiltinCallSite;

JSValue ownedBuiltinModule(Zig::GlobalObject* globalObject, CallFrame* callFrame, const String& id)
{
    if (id != "module"_s && id != "node:module"_s)
        return {};
    auto& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    auto frame = callingFrameOf(globalObject, callFrame);
    if (!frame || callsThroughReplacement(globalObject, callFrame, *frame))
        return {};
    uint64_t tableId = frame->provider->m_loadTableId;
    JSObject* table = globalObject->m_loadTables.objectOfId(tableId);
    if (!table)
        return {};

    LineColumn position = stackTracePosition(globalObject, *frame);
    MarkedArgumentBuffer arguments;
    arguments.append(jsString(vm, frame->provider->sourceURL()));
    arguments.append(jsNumber(frame->provider->m_loadText));
    arguments.append(jsNumber(position.line));
    arguments.append(jsNumber(position.column));
    ASSERT(!arguments.hasOverflowed());
    JSValue answer = callLoadTable(globalObject, table, "builtin"_s, arguments);
    RETURN_IF_EXCEPTION(scope, {});
    // `builtin` may drop the table, and a dropped load serves no record.
    if (!answer.toBoolean(globalObject) || globalObject->m_loadTables.objectOfId(tableId) != table)
        return {};
    RELEASE_AND_RETURN(scope, boundModuleDefaultExport(globalObject, tableId));
}

}
