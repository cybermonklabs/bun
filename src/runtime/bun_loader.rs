//! The steps of Bun's own resolution and loading that `bun:loader`'s keyed load
//! (`src/jsc/bindings/BunLoaderKeyedLoad.cpp`) runs around a registered load's table.

use bun_ast::Loader;
use bun_bundler::options::ModuleType;
use bun_jsc::virtual_machine::{ResolveMode, VirtualMachine};
use bun_jsc::{ErrorableResolvedSource, ErrorableString, JSGlobalObject, SysErrorJsc};
use bun_options_types::LoaderExt as _;
use bun_options_types::schema::api;

use crate::jsc_hooks::{get_loader_and_virtual_source, module_type_of, transpile_virtual_source};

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
            let other_namespace = bun_jsc::module_loader::plugin_namespace_and_path(path.to_utf8().slice())
                .is_some_and(|(namespace, _)| namespace.len() > 1);
            *answer = path;
            if other_namespace { OTHER_NAMESPACE_ANSWER } else { FILE_ANSWER }
        }
    }
}

/// Bun's own resolution of `specifier` from `source` once the `onResolve` hooks
/// answered `answer` (null when none did), as `Zig__GlobalObject__resolve` gives it.
#[unsafe(no_mangle)]
extern "C" fn BunLoader__resolveAfterOnResolve(
    res: &mut ErrorableString,
    global: &JSGlobalObject,
    specifier: &bun_core::String,
    source: &bun_core::String,
    query: &mut bun_core::String,
    answer: Option<&bun_core::String>,
) {
    bun_jsc::mark_binding();
    match VirtualMachine::resolve_after_on_resolve::<true>(
        global,
        specifier,
        source,
        Some(query),
        ResolveMode::Esm,
        answer.cloned(),
    ) {
        Ok(Ok(path)) => *res = ErrorableString::ok(path),
        Ok(Err(value)) => *res = ErrorableString::err(value),
        Err(_) => debug_assert!(global.has_exception()),
    }
}

/// Bun's own `import` of `key` reads the key's plain path with a JavaScript-family loader.
const READ_JS: i32 = 1;
/// Bun's own `import` of `key` uses another loader; `BunLoaderKeyedLoad.cpp` hands the key to it.
const OTHER_LOADER: i32 = 0;
/// The read failed; `ret` holds the error.
const READ_FAILED: i32 = -1;

/// The loader Bun's own `import` of `key` with `type_attribute` uses, and, when it is a
/// JavaScript-family loader, the bytes Bun reads from the key's plain path.
#[unsafe(no_mangle)]
extern "C" fn BunLoader__readKeyedFile(
    global: &JSGlobalObject,
    key: &bun_core::String,
    type_attribute: Option<&bun_core::String>,
    loader: &mut api::Loader,
    source: &mut bun_core::String,
    ret: &mut ErrorableResolvedSource,
) -> i32 {
    bun_jsc::mark_binding();
    let jsc_vm: *mut VirtualMachine = global.bun_vm_ptr();
    let key_utf8 = key.to_utf8();
    let type_attribute_str: Option<&[u8]> = type_attribute.and_then(|s| s.as_utf8());
    let mut virtual_source: Option<bun_ast::Source> = None;
    let mut blob: Option<crate::webcore::Blob> = None;
    // SAFETY: `jsc_vm` is the live per-thread VM.
    let Ok(lr) = (unsafe {
        get_loader_and_virtual_source(
            key_utf8.slice(),
            jsc_vm,
            &mut virtual_source,
            &mut blob,
            type_attribute_str,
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
    match bun_sys::File::read_from(bun_core::Fd::cwd(), lr.path.text) {
        Ok(bytes) => {
            *source = bun_core::String::clone_utf8(&bytes);
            *loader = picked.to_api();
            READ_JS
        }
        Err(err) => {
            *ret = ErrorableResolvedSource::err(SysErrorJsc::to_js(&err, global));
            READ_FAILED
        }
    }
}

/// Transpiles `source_code` with `loader` as the text of `key`, under the key, with
/// the module type Bun gives the key's plain path. `written` receives what
/// [`note_written_specifiers`] found, as `linked`, NUL, `written`, NUL, ... (empty when
/// the linker renamed nothing).
#[unsafe(no_mangle)]
extern "C" fn BunLoader__transpileKeyed(
    global: &JSGlobalObject,
    key: &bun_core::String,
    referrer: &bun_core::String,
    source_code: &bun_core::EncodedSlice,
    loader: api::Loader,
    ret: &mut ErrorableResolvedSource,
    written: &mut bun_core::String,
) {
    bun_jsc::mark_binding();
    let jsc_vm: *mut VirtualMachine = global.bun_vm_ptr();
    let key_utf8 = key.to_utf8();
    let mut virtual_source: Option<bun_ast::Source> = None;
    let mut blob: Option<crate::webcore::Blob> = None;
    // SAFETY: `jsc_vm` is the live per-thread VM.
    let module_type = match unsafe {
        get_loader_and_virtual_source(key_utf8.slice(), jsc_vm, &mut virtual_source, &mut blob, None)
    } {
        Ok(lr) => module_type_of(&lr),
        Err(_) => ModuleType::Unknown,
    };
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
