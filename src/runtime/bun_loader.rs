//! The steps of Bun's own resolution and loading that `bun:loader`'s keyed load
//! (`src/jsc/modules/BunLoaderKeyedLoad.cpp`) and plain table
//! (`src/jsc/modules/BunLoaderPlainLoad.cpp`) run around a table.

use core::ffi::c_void;
use std::sync::Arc;

use bun_ast::Loader;
use bun_bundler::options::ModuleType;
use bun_jsc::virtual_machine::{ResolveMode, VirtualMachine};
use bun_jsc::{ErrorableResolvedSource, ErrorableString, JSGlobalObject, JSValue, ResolveMessage};
use bun_options_types::LoaderExt as _;
use bun_options_types::schema::api;
use bun_sourcemap::ParsedSourceMap;

use crate::jsc_hooks::{
    RequireLoader, get_loader_and_virtual_source, module_type_of, package_module_type, read_source,
    require_loader, transpile_virtual_source, transpiles_concurrently,
};

/// No `onResolve` hook answered.
const NO_ANSWER: i32 = 0;
/// A hook answered a path of namespace `file`.
const FILE_ANSWER: i32 = 1;
/// A hook answered a path of another namespace, which decides alone.
const OTHER_NAMESPACE_ANSWER: i32 = 2;
/// An exception is pending.
const THREW: i32 = -1;

/// Runs the user's `onResolve` hooks for `specifier` imported from `importer` as
/// Bun's own resolution runs them, writing the first answer into `answer`.
#[unsafe(no_mangle)]
extern "C" fn BunLoader__runOnResolve(
    global: &JSGlobalObject,
    specifier: &bun_core::String,
    importer: &bun_core::String,
    answer: &mut bun_core::String,
) -> i32 {
    bun_jsc::mark_binding();
    match bun_jsc::virtual_machine::run_on_resolve(global, specifier, importer) {
        Err(_) => THREW,
        Ok(None) => NO_ANSWER,
        Ok(Some(Err(error))) => {
            let _ = global.throw_value(error);
            THREW
        }
        Ok(Some(Ok(path))) => {
            // A one-letter namespace is a Windows drive, as Bun's own resolution reads it.
            let other_namespace =
                bun_jsc::module_loader::plugin_namespace_and_path(path.to_utf8().slice())
                    .is_some_and(|(namespace, _)| namespace.len() > 1);
            *answer = path;
            if other_namespace {
                OTHER_NAMESPACE_ANSWER
            } else {
                FILE_ANSWER
            }
        }
    }
}

/// Bun's own resolution of `specifier` from `source` once the `onResolve` hooks
/// answered `answer` (null when none did), as `Zig__GlobalObject__resolve` gives it
/// for an `import`, or as `Bun__resolveSync` gives it for a `require` (`require`);
/// with `paths`, as `Bun__resolveSyncWithPaths` searches them. A resolution that
/// fails sets `res` to its `ResolveMessage`; an answer of the hooks that Bun refuses
/// is thrown, as a throw of theirs is.
///
/// # Safety
/// `paths` must be null or point to `paths_len` initialized strings that outlive the call.
#[unsafe(no_mangle)]
unsafe extern "C" fn BunLoader__resolveAfterOnResolve(
    res: &mut ErrorableString,
    global: &JSGlobalObject,
    specifier: &bun_core::String,
    source: &bun_core::String,
    query: &mut bun_core::String,
    answer: Option<&bun_core::String>,
    require: bool,
    paths: *const bun_core::String,
    paths_len: usize,
) {
    bun_jsc::mark_binding();
    let custom_paths = paths_len != 0;
    if custom_paths {
        // SAFETY: the caller's `paths` holds `paths_len` strings for the duration of this call.
        let paths = unsafe { core::slice::from_raw_parts(paths, paths_len) };
        let vm = global.bun_vm().as_mut();
        debug_assert!(vm.transpiler.resolver.custom_dir_paths.is_none());
        // SAFETY: `paths` outlives the resolution below, and the slot is cleared before this returns.
        vm.transpiler.resolver.custom_dir_paths = Some(unsafe { bun_ptr::detach_lifetime(paths) });
    }
    scopeguard::defer! {
        if custom_paths {
            global.bun_vm().as_mut().transpiler.resolver.custom_dir_paths = None;
        }
    }
    match VirtualMachine::resolve_after_on_resolve::<true>(
        global,
        specifier,
        source,
        Some(query),
        if require {
            ResolveMode::Require
        } else {
            ResolveMode::Esm
        },
        answer.cloned(),
    ) {
        Ok(Ok(path)) => *res = ErrorableString::ok(path),
        Ok(Err(value)) if value.as_class_ref::<ResolveMessage>().is_some() => {
            *res = ErrorableString::err(value)
        }
        Ok(Err(value)) => {
            let _ = global.throw_value(value);
        }
        Err(_) => debug_assert!(global.has_exception()),
    }
}

/// Bun's own `import` of `key` reads the key's plain path with a JavaScript-family loader.
const READ_JS: i32 = 1;
/// Bun's own `import` of `key` uses another loader; `BunLoaderKeyedLoad.cpp` hands the key to it.
const OTHER_LOADER: i32 = 0;
/// The read failed; `ret` holds the error.
const READ_FAILED: i32 = -1;

/// The loader Bun's own untyped `import` of `key` uses, and, when it is a JavaScript-family
/// loader, the text Bun's own read of the key's plain path gives.
#[unsafe(no_mangle)]
extern "C" fn BunLoader__readKeyedFile(
    global: &JSGlobalObject,
    key: &bun_core::String,
    loader: &mut api::Loader,
    source: &mut bun_core::String,
    ret: &mut ErrorableResolvedSource,
) -> i32 {
    bun_jsc::mark_binding();
    let jsc_vm: *mut VirtualMachine = global.bun_vm_ptr();
    let key_utf8 = key.to_utf8();
    let mut virtual_source: Option<bun_ast::Source> = None;
    let mut blob: Option<crate::webcore::Blob> = None;
    // SAFETY: `jsc_vm` is the live per-thread VM.
    let Ok(lr) = (unsafe {
        get_loader_and_virtual_source(
            key_utf8.slice(),
            jsc_vm,
            global,
            &mut virtual_source,
            &mut blob,
            None,
        )
    }) else {
        return OTHER_LOADER;
    };
    if lr.virtual_source.is_some() {
        return OTHER_LOADER;
    }
    // The synchronous pick of `Bun__transpileFile` for an `import`.
    let picked = lr.loader.unwrap_or_else(|| {
        // SAFETY: `jsc_vm` is the live per-thread VM.
        let vm = unsafe { &*jsc_vm };
        if !(vm.has_loaded || vm.is_in_preload) || lr.path.name().ext.is_empty() {
            Loader::Tsx
        } else {
            Loader::File
        }
    });
    if !picked.is_java_script_like() {
        return OTHER_LOADER;
    }
    let Some(text) = read_source(global, lr.path.text, ret) else {
        return READ_FAILED;
    };
    *source = text;
    *loader = picked.to_api();
    READ_JS
}

/// `requireUnderKey`'s read of the plain path of a key whose text it compiles as JavaScript.
#[unsafe(no_mangle)]
extern "C" fn BunLoader__readFile(
    global: &JSGlobalObject,
    path: &bun_core::String,
    source: &mut bun_core::String,
    ret: &mut ErrorableResolvedSource,
) -> bool {
    bun_jsc::mark_binding();
    let Some(text) = read_source(global, path.to_utf8().slice(), ret) else {
        return false;
    };
    *source = text;
    true
}

/// `requireStep` answers with the loader Bun's own `require` compiles the file with.
const STEP_LOADER: i32 = 0;
/// `requireStep` answers with the handler Bun's own `require` calls in place of a loader.
const STEP_HANDLER: i32 = 1;

/// What Bun's own `require` of `path` does once the user's `onLoad` hooks did not decide: calls the handler that
/// user code assigned to `Module._extensions`, written into `handler`, or compiles the file with the loader named in
/// `loader`.
#[unsafe(no_mangle)]
extern "C" fn BunLoader__requireStep(
    global: &JSGlobalObject,
    path: &bun_core::String,
    handler: &mut JSValue,
    loader: &mut bun_core::String,
) -> i32 {
    bun_jsc::mark_binding();
    let jsc_vm: *mut VirtualMachine = global.bun_vm_ptr();
    let path_utf8 = path.to_utf8();
    let mut virtual_source: Option<bun_ast::Source> = None;
    let mut blob: Option<crate::webcore::Blob> = None;
    // SAFETY: `jsc_vm` is the live per-thread VM.
    let Ok(lr) = (unsafe {
        get_loader_and_virtual_source(
            path_utf8.slice(),
            jsc_vm,
            global,
            &mut virtual_source,
            &mut blob,
            None,
        )
    }) else {
        let error = global
            .err(
                bun_jsc::ErrCode::ERR_MODULE_NOT_FOUND,
                format_args!("Blob not found"),
            )
            .to_js();
        let _ = global.throw_value(error);
        return THREW;
    };
    // SAFETY: `jsc_vm` is the live per-thread VM.
    match require_loader(unsafe { &*jsc_vm }, path_utf8.slice(), &lr) {
        RequireLoader::Loader(picked) => {
            *loader = bun_core::String::static_(<&'static str>::from(picked));
            STEP_LOADER
        }
        RequireLoader::Handler(assigned) => {
            *handler = assigned.get();
            STEP_HANDLER
        }
    }
}

/// The loader that `requireStep` names `name`, as `Bun__transpileFile` takes a loader it is to use, or `_none`.
#[unsafe(no_mangle)]
extern "C" fn BunLoader__loaderNamed(name: &bun_core::String) -> u8 {
    let name = name.to_utf8();
    match name.slice() {
        b"jsonc" => api::Loader::jsonc as u8,
        b"bunsh" => api::Loader::bunsh as u8,
        b"sqlite_embedded" => api::Loader::sqlite_embedded as u8,
        bytes => Loader::from_string(bytes)
            .filter(|loader| <&'static str>::from(*loader).as_bytes() == bytes)
            .map_or(api::Loader::_none as u8, |loader| loader.to_api() as u8),
    }
}

/// The module type Bun's own `import` with no plugin registered gives the plain path outside a synchronous load: its
/// `package.json`'s alone ([`package_module_type`]) when `Bun__transpileFile` would hand it to the concurrent
/// transpiler ([`transpiles_concurrently`]), else [`module_type_of`].
const PACKAGE_MODULE_TYPE: i32 = 1;
/// The module type Bun gives the key's plain path ([`module_type_of`]), and CommonJS where that gives none.
const COMMON_JS_MODULE_TYPE: i32 = 2;
/// No module type, so the contents decide: what Bun gives a plugin's `onLoad` text, for an `import` and a `require`
/// alike (`Bun__transpileVirtualModule`).
const TEXT_MODULE_TYPE: i32 = 3;

/// Transpiles `source_code` with `loader` as the text of `key`, under the key, with the module type that
/// `module_type_from` names: [`PACKAGE_MODULE_TYPE`], [`COMMON_JS_MODULE_TYPE`], [`TEXT_MODULE_TYPE`], or else (0)
/// the one Bun gives the key's plain path ([`module_type_of`]), as Bun's own `require` does. `written` receives what
/// [`note_written_specifiers`] found, as `linked`, NUL, `written`, NUL, ... (empty when the linker renamed nothing).
#[unsafe(no_mangle)]
extern "C" fn BunLoader__transpileKeyed(
    global: &JSGlobalObject,
    key: &bun_core::String,
    referrer: &bun_core::String,
    source_code: &bun_core::EncodedSlice,
    loader: api::Loader,
    module_type_from: i32,
    ret: &mut ErrorableResolvedSource,
    written: &mut bun_core::String,
) {
    bun_jsc::mark_binding();
    let jsc_vm: *mut VirtualMachine = global.bun_vm_ptr();
    let key_utf8 = key.to_utf8();
    let mut virtual_source: Option<bun_ast::Source> = None;
    let mut blob: Option<crate::webcore::Blob> = None;
    let mut module_type = if module_type_from == TEXT_MODULE_TYPE {
        ModuleType::Unknown
    } else {
        // SAFETY: `jsc_vm` is the live per-thread VM.
        match unsafe {
            get_loader_and_virtual_source(
                key_utf8.slice(),
                jsc_vm,
                global,
                &mut virtual_source,
                &mut blob,
                None,
            )
        } {
            Ok(lr) if module_type_from == PACKAGE_MODULE_TYPE => {
                // SAFETY: `jsc_vm` is the live per-thread VM.
                if transpiles_concurrently(unsafe { &*jsc_vm }, &lr, false, true, false) {
                    package_module_type(&lr)
                } else {
                    module_type_of(&lr)
                }
            }
            Ok(lr) => module_type_of(&lr),
            Err(_) => ModuleType::Unknown,
        }
    };
    if module_type_from == COMMON_JS_MODULE_TYPE && module_type == ModuleType::Unknown {
        // `compileCommonJS` is given CommonJS text; a JSX probe has no `module` or `exports` that would say so.
        module_type = ModuleType::Cjs;
    }
    let mut pairs: Vec<(Box<[u8]>, Box<[u8]>)> = Vec::new();
    transpile_virtual_source(
        global,
        key,
        referrer,
        source_code,
        Loader::from_api(loader),
        module_type,
        &mut pairs,
        ret,
    );
    if pairs.is_empty() {
        return;
    }
    let mut joined: Vec<u8> = Vec::new();
    for (linked, as_written) in &pairs {
        joined.extend_from_slice(linked);
        joined.push(0);
        joined.extend_from_slice(as_written);
        joined.push(0);
    }
    *written = bun_core::String::clone_utf8(&joined);
}

/// The keyed load's second pass over a text's import records: `written` holds each record's
/// specifier before the linker ran and `linked` the same records' after. Pushes, in source order,
/// `(linked, written)` for each record the linker renamed, and for each record written as the
/// target of such a rename, since both reach one module request that the table is asked about.
pub(crate) fn note_written_specifiers<'a>(
    written: &[Box<[u8]>],
    linked: impl Iterator<Item = &'a [u8]> + Clone,
    out: &mut Vec<(Box<[u8]>, Box<[u8]>)>,
) {
    let renamed: Vec<&[u8]> = linked
        .clone()
        .zip(written)
        .filter(|(after, before)| *after != &***before)
        .map(|(after, _)| after)
        .collect();
    if renamed.is_empty() {
        return;
    }
    for (after, before) in linked.zip(written) {
        if after != &**before || renamed.contains(&after) {
            out.push((Box::from(after), before.clone()));
        }
    }
}

/// The source map Bun's stack traces read for `url` now, retained for a text of `url` that
/// `bun:loader` numbers (`Zig::SourceProvider::setLoadIdentity`), or null when there is none.
/// Compiling the key's file again replaces the map of `url` while closures of the older text
/// still run, and `call-site` maps their frames through the older text's own map.
///
/// # Safety
/// `vm` must be the live per-thread VM.
#[unsafe(no_mangle)]
unsafe extern "C" fn BunLoader__retainSourceMap(
    vm: *mut VirtualMachine,
    url: &bun_core::String,
) -> *const c_void {
    let url = url.to_utf8();
    // SAFETY: per fn contract.
    match unsafe { (*vm).source_mappings.get(url.slice()) } {
        Some(map) => Arc::into_raw(map).cast::<c_void>(),
        None => core::ptr::null(),
    }
}

/// Releases a map that [`BunLoader__retainSourceMap`] retained.
///
/// # Safety
/// `map` must come from [`BunLoader__retainSourceMap`] and be released once.
#[unsafe(no_mangle)]
unsafe extern "C" fn BunLoader__releaseSourceMap(map: *const c_void) {
    // SAFETY: per fn contract, `map` holds the strong reference that `Arc::into_raw` kept.
    drop(unsafe { Arc::from_raw(map.cast::<ParsedSourceMap>()) });
}

/// Maps the zero-based generated position `line`:`column` through `map` in place, as a stack
/// trace maps a frame (`SavedSourceMap::resolve_mapping`); false, leaving both unchanged, when no
/// mapping covers it.
///
/// # Safety
/// `map` must be a map that [`BunLoader__retainSourceMap`] retained and that is not yet released.
#[unsafe(no_mangle)]
unsafe extern "C" fn BunLoader__remapPosition(
    map: *const c_void,
    line: &mut i32,
    column: &mut i32,
) -> bool {
    // SAFETY: per fn contract.
    let map = unsafe { &*map.cast::<ParsedSourceMap>() };
    let generated_line = bun_core::Ordinal::from_zero_based(*line);
    let generated_column = bun_core::Ordinal::from_zero_based(*column);
    let Some(mapping) = map.find_mapping(generated_line, generated_column) else {
        return false;
    };
    *line = mapping.original.lines.zero_based();
    *column = mapping.original.columns.zero_based();
    true
}
