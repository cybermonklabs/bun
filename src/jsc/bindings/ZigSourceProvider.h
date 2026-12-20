#include "headers.h"
#include "root.h"

#pragma once

namespace JSC {
class Structure;
class Identifier;
class SourceCode;
class SourceCodeKey;
class SourceProvider;
} // namespace JSC

#include <JavaScriptCore/CachedBytecode.h>
#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/JSTypeInfo.h>
#include <JavaScriptCore/SourceProvider.h>
#include <JavaScriptCore/Structure.h>

struct bun_ModuleInfoDeserialized;

namespace Zig {

class GlobalObject;

// A provider that wraps another one has a SourceID of its own, which `bun test --coverage` has to learn of.
void addCodeCoverageSourceID(JSC::VM&, JSC::SourceProvider& provider);
JSC::SourceOrigin toSourceOrigin(const String& sourceURL, bool isBuiltin);
class SourceProvider final : public JSC::SourceProvider {
    WTF_DEPRECATED_MAKE_FAST_ALLOCATED(SourceProvider);
    using Base = JSC::SourceProvider;
    using SourceOrigin = JSC::SourceOrigin;

public:
    static Ref<SourceProvider> create(
        Zig::GlobalObject*,
        ResolvedSource& resolvedSource,
        JSC::SourceProviderSourceType sourceType = JSC::SourceProviderSourceType::Module,
        bool isBuiltIn = false);
    ~SourceProvider();
    unsigned hash() const override;
    StringView source() const override;

    // The load and text number `bun:loader` gave this text of its key (the source URL); 0 for any other text. A numbered
    // text keeps the source map its key has now: compiling the key's file again replaces the key's map while closures of
    // this text still run.
    void setLoadIdentity(uint64_t tableId, unsigned text);

    // `provider` when setLoadIdentity numbered it, else null. A JSC::SourceProvider carries no type, and providers
    // JavaScriptCore makes itself, such as those of eval and node:vm code, can carry a key as their URL.
    static SourceProvider* withLoadIdentity(JSC::SourceProvider* provider);

    // The provider that table `tableId` of the realm `realm` (Bun::LoadTables::realm) numbered `text` of `url`, while
    // it lives; null otherwise.
    static RefPtr<SourceProvider> numberedText(uint64_t realm, uint64_t tableId, const WTF::String& url, unsigned text);

    // The lengths of the wrapper start and end that a keyed `_compile` put around its content, kept when it wrapped it
    // because user code can assign `Module.wrapper` again later; 0 for any other text.
    void setCompileWrapper(unsigned start, unsigned end)
    {
        m_compileWrapperStart = start;
        m_compileWrapperEnd = end;
    }
    unsigned compileWrapperStart() const { return m_compileWrapperStart; }

    // What this provider runs, without a keyed `_compile`'s wrapper, sharing its characters.
    WTF::String runText() const
    {
        return WTF::String(m_source.copyRef()).substringSharingImpl(m_compileWrapperStart, m_source->length() - m_compileWrapperStart - m_compileWrapperEnd);
    }

    // Maps a 1-based `position` of this numbered text through the map it kept, as a stack trace mapped its frames while
    // it was its key's current text, where a position no mapping covers stays; false when its key had no map then.
    bool mapThroughLoadSourceMap(JSC::LineColumn& position) const;

    RefPtr<JSC::CachedBytecode> cachedBytecode() const final
    {
        return m_cachedBytecode.copyRef();
    };

    // Taken from the ResolvedSource at create(); freed in the destructor (or
    // earlier by BunAnalyzeTranspiledModule once consumed).
    bun_ModuleInfoDeserialized* m_moduleInfo { nullptr };
    uint32_t m_tag { 0 };
    bool m_alreadyBundled { false };
    uint64_t m_loadTableId { 0 };
    unsigned m_loadText { 0 };
    // The realm that made this provider, the only one whose tables can number it.
    uint64_t m_loadRealm { 0 };

private:
    SourceProvider(void* bunVM, ResolvedSource& resolvedSource, Ref<WTF::StringImpl>&& sourceImpl,
        JSC::SourceTaintedOrigin taintedness,
        const SourceOrigin& sourceOrigin, WTF::String&& sourceURL,
        const TextPosition& startPosition, JSC::SourceProviderSourceType sourceType)
        : Base(sourceOrigin, WTF::move(sourceURL), String(), taintedness, startPosition, sourceType, resolvedSource.is_static ? JSC::SourceProvenance::Static : JSC::SourceProvenance::GeneratedAtRuntime)
        , m_moduleInfo(std::exchange(resolvedSource.module_info, nullptr))
        , m_tag(resolvedSource.tag)
        , m_alreadyBundled(resolvedSource.already_bundled)
        , m_bunVM(bunVM)
        , m_source(WTF::move(sourceImpl))
    {
    }

    // Stored directly (not via the creating global) so the destructor stays
    // valid when the provider outlives its global under --isolate caching.
    void* m_bunVM;
    RefPtr<JSC::CachedBytecode> m_cachedBytecode;
    Ref<WTF::StringImpl> m_source;
    unsigned m_hash = 0;
    // The source map setLoadIdentity kept (src/runtime/bun_loader.rs), released in the destructor.
    const void* m_loadSourceMap { nullptr };
    unsigned m_compileWrapperStart { 0 };
    unsigned m_compileWrapperEnd { 0 };
};

} // namespace Zig

namespace Bun {

// JSC's bytecode encoder aborts on a string of 2^27 or more characters unless it encodes against a string table.
// Call this after `source`'s unlinked code is generated.
bool hasStringTooLongForBytecodeCache(JSC::VM&, const JSC::SourceCode& source);

// Bytecode that is a section of the executable: not owned, and there for the life of the process. `entryOffset` is where
// the module's cache entry starts in `bytes` when they are the one payload of a link.
inline Ref<JSC::CachedBytecode> embeddedBytecode(std::span<uint8_t> bytes, uint32_t entryOffset)
{
    Ref<JSC::CachedBytecode> bytecode = JSC::CachedBytecode::create(bytes, nullptr, {});
    bytecode->setPayloadIsPersistent();
    bytecode->setEntryOffset(entryOffset);
    return bytecode;
}

// bun_bundler::bytecode_order::CodeNamesRef. `functions` is sorted by (start, kind), each once; none for a text without names.
struct BytecodeOrderNamesRef {
    uint64_t module;
    const JSC::BytecodeOrderNames::Function* functions;
    size_t functionCount;

    JSC::BytecodeOrderNames view() const
    {
        static_assert(sizeof(JSC::BytecodeOrderNames::Function) == 16 && offsetof(JSC::BytecodeOrderNames::Function, key) == 0 && offsetof(JSC::OrderFunctionKey, kind) == 4 && offsetof(JSC::BytecodeOrderNames::Function, name) == 8, "FunctionIdentity");
        static_assert(!static_cast<uint8_t>(JSC::OrderFunctionKind::Function) && static_cast<uint8_t>(JSC::OrderFunctionKind::InnerBody) == 1 && static_cast<uint8_t>(JSC::OrderFunctionKind::ClassFields) == 2 && static_cast<uint8_t>(JSC::OrderFunctionKind::DefaultConstructor) == 3, "FunctionKind");
        std::span span { functions, functionCount };
        ASSERT(std::ranges::is_sorted(span, {}, &JSC::BytecodeOrderNames::Function::key));
        ASSERT(std::ranges::adjacent_find(span, {}, &JSC::BytecodeOrderNames::Function::key) == span.end());
        return { module, span };
    }
};

JSC_DECLARE_HOST_FUNCTION(jsSourceHasLineStarts);

} // namespace Bun
