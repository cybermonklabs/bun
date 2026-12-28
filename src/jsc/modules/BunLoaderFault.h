#pragma once

#include <cstdint>
#include <cstdlib>
#include <cstring>

namespace Bun {

// The planted faults of INFRA-8096's fault build, which is never released. BUN_LOADER_FAULT names at most one of them;
// unset, every site keeps the product's behaviour.
enum class LoaderFault : uint8_t {
    None,
    // refusePendingRequire compiles the settled answer with no default loader.
    NoneLoader,
    // The pending result drops the loader that the refusal gave it (Design 6: A without B).
    AWithoutB,
    // requireStep's refusal runs outside its path-argument scope.
    NoPathScope,
    // requireUnderKey's supplier call runs outside its pending-require-key scope.
    NoPendingKeyScope,
    // The refusal takes the loader of the key's plain path (Design 6 v1's rule).
    V1PlainPath,
    // The shape test of an object answer for a `require` reads `__esModule` only as an own property.
    ESModuleOwnKey,
    // The shape test takes `default` only when it is truthy.
    DefaultTruthy,
    // The shape test takes `default` whenever the property exists.
    DefaultIn,
    // A failed import evicts a module under a load's key by its own filename.
    EvictByFilename,
    // A `require` of a made key whose ES module body threw binds the failed record.
    M4Rethrows,
    // No record is the load's own module, so an import of a key gives a module of its own.
    ImportOwnModule,
    // requireParentFilename gives the shown path back unchanged.
    ParentFilenameShown,
    // A user's `module.filename` assignment leaves the shown path in place.
    SetterKeepsShown,
    // `module.filename` keeps the key at a key that a load made or recorded: the shown path is never decided. A
    // makeModuleRecord module is outside it, since its m_filename is already the plain path.
    CapKeepsKey,
};

// The fault that BUN_LOADER_FAULT names, read once. A name not listed plants nothing, so a misspelt name shows as a
// fault that its cells do not catch, never as one that they do.
inline LoaderFault activeLoaderFault()
{
    static const LoaderFault active = [] {
        static constexpr struct {
            const char* name;
            LoaderFault fault;
        } faults[] = {
            { "none-loader", LoaderFault::NoneLoader },
            { "a-without-b", LoaderFault::AWithoutB },
            { "no-path-scope", LoaderFault::NoPathScope },
            { "no-pending-key-scope", LoaderFault::NoPendingKeyScope },
            { "v1-plain-path", LoaderFault::V1PlainPath },
            { "esmodule-own-key", LoaderFault::ESModuleOwnKey },
            { "default-truthy", LoaderFault::DefaultTruthy },
            { "default-in", LoaderFault::DefaultIn },
            { "evict-by-filename", LoaderFault::EvictByFilename },
            { "m4-rethrows", LoaderFault::M4Rethrows },
            { "import-own-module", LoaderFault::ImportOwnModule },
            { "parent-filename-shown", LoaderFault::ParentFilenameShown },
            { "setter-keeps-shown", LoaderFault::SetterKeepsShown },
            { "cap-keeps-key", LoaderFault::CapKeepsKey },
        };
        if (const char* value = getenv("BUN_LOADER_FAULT")) {
            for (const auto& entry : faults) {
                if (!strcmp(value, entry.name))
                    return entry.fault;
            }
        }
        return LoaderFault::None;
    }();
    return active;
}

inline bool loaderFault(LoaderFault fault)
{
    return activeLoaderFault() == fault;
}

}
