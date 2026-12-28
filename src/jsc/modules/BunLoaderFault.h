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
    // A keyed CommonJS body's `table.require` gets no module, at every place that asks it.
    FilenameNoModule,
    // An import's evaluation of a keyed CommonJS body asks `table.require` with no module.
    FilenameImportNoModule,
    // A saved builtin handler's keyed CommonJS body asks `table.require` with no module.
    FilenameSavedHandlerNoModule,
    // Bun's own `_compile` under a load asks `table.require` with no module.
    FilenameCompileNoModule,
    // An owned require takes the owner's table after it converts a non-string base.
    FilenameTableAfterBase,
    // An owned require's base that is neither an absolute path nor a `file://` URL becomes the owner's key.
    FilenameValueFromKey,
    // An owned require with a non-string base leaves the owner's table unasked.
    FilenameNonstringBypass,
    // An owned require's `file://` base loses its scheme.
    FilenameUrlAsPath,
    // nativeRequireOf binds a require of the module's filename at the call, not of the module.
    NativeRequireOfFixed,
    // nativeRequireOf binds any object as the module of its require.
    NativeRequireOfUnchecked,
    // makeModuleOfKey's module is not marked as made by Bun.
    ModuleOfKeyUserMade,
    // makeModuleOfKey gives an omitted parent as null.
    ModuleOfKeyNullParent,
    // makeModuleOfKey makes a module for a key that no live load holds.
    ModuleOfKeyUnchecked,
    // makeModuleOfKey converts a key that is not a string.
    ModuleOfKeyKeyConverted,
    // makeModuleOfKey's module with no module parent takes the current Bun.ModuleGraph.
    ModuleOfKeyGraph,
    // makeModuleOfKey's module with a module parent does not take that parent's Bun.ModuleGraph.
    ModuleOfKeyParentGraphIgnored,
    // compileCommonJS leaves the body's source unnumbered: its import() and owned calls are not its key's own.
    CompileNoLoadIdentity,
    // An own import() whose table answers null goes on to the plain route instead of Bun's own resolution.
    ImportNullToPlain,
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
            { "filename-no-module", LoaderFault::FilenameNoModule },
            { "filename-import-no-module", LoaderFault::FilenameImportNoModule },
            { "filename-saved-handler-no-module", LoaderFault::FilenameSavedHandlerNoModule },
            { "filename-compile-no-module", LoaderFault::FilenameCompileNoModule },
            { "filename-table-after-base", LoaderFault::FilenameTableAfterBase },
            { "filename-value-from-key", LoaderFault::FilenameValueFromKey },
            { "filename-nonstring-bypass", LoaderFault::FilenameNonstringBypass },
            { "filename-url-as-path", LoaderFault::FilenameUrlAsPath },
            { "native-require-of-fixed", LoaderFault::NativeRequireOfFixed },
            { "native-require-of-unchecked", LoaderFault::NativeRequireOfUnchecked },
            { "module-of-key-user-made", LoaderFault::ModuleOfKeyUserMade },
            { "module-of-key-null-parent", LoaderFault::ModuleOfKeyNullParent },
            { "module-of-key-unchecked", LoaderFault::ModuleOfKeyUnchecked },
            { "module-of-key-key-converted", LoaderFault::ModuleOfKeyKeyConverted },
            { "module-of-key-graph", LoaderFault::ModuleOfKeyGraph },
            { "module-of-key-parent-graph-ignored", LoaderFault::ModuleOfKeyParentGraphIgnored },
            { "compile-no-load-identity", LoaderFault::CompileNoLoadIdentity },
            { "import-null-to-plain", LoaderFault::ImportNullToPlain },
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
