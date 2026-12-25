//! The steps of Bun's own resolution and loading that `bun:loader`'s keyed load
//! (`src/jsc/modules/BunLoaderKeyedLoad.cpp`) and plain table
//! (`src/jsc/modules/BunLoaderPlainLoad.cpp`) run around a table.

use core::ffi::c_void;
use std::io::Write as _;
use std::sync::Arc;

use bun_ast::{ImportKind, ImportRecord, Loader};
use bun_bundler::options::ModuleType;
use bun_bundler::transpiler::{MAX_EMPTY_LEN, parses_empty};
use bun_collections::HashMap;
use bun_core::strings;
use bun_jsc::resolved_source::Tag as ResolvedSourceTag;
use bun_jsc::virtual_machine::{ResolveMode, VirtualMachine};
use bun_jsc::{
    ErrorableResolvedSource, ErrorableString, JSGlobalObject, JSValue, JsResult, ResolveMessage,
    ResolvedSource,
};
use bun_options_types::LoaderExt as _;
use bun_options_types::schema::api;
use bun_sourcemap::ParsedSourceMap;

use crate::jsc_hooks::{
    RequireLoader, empty_commonjs_source, get_loader_and_virtual_source, module_type_of,
    package_module_type, read_source, require_loader, takes_empty_commonjs,
    transpile_virtual_source, transpiles_concurrently,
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

/// Bun's own `import` or `require` of `key` reads the key's plain path with a JavaScript-family loader.
const READ_JS: i32 = 1;
/// Bun's own `import` or `require` of `key` uses another loader, written into `loader`.
const OTHER_LOADER: i32 = 0;
/// The read failed; `ret` holds the error.
const READ_FAILED: i32 = -1;
/// Bun's own `require` of `key` calls the handler that user code assigned to `Module._extensions`; `ret` holds it as
/// `Bun__transpileFile` gives it.
const REQUIRE_HANDLER: i32 = 2;

/// The loader Bun's own `import`, or with `require` its own `require`, of `key` with `type_attribute`, the request's
/// `type` attribute (none for an untyped request), uses, and, when it is a JavaScript-family loader, the text Bun's own
/// read of the key's plain path gives: of the file that Bun's own resolution of `key` in that request's mode gives,
/// as for `BunLoader__packageTypeModule` ([`loaded_path`]). A `require` picks as Bun's own `require` of that file does
/// ([`require_loader`]). An exception that the resolution throws is left pending.
#[unsafe(no_mangle)]
extern "C" fn BunLoader__readKeyedFile(
    global: &JSGlobalObject,
    key: &bun_core::String,
    type_attribute: Option<&bun_core::String>,
    require: bool,
    loader: &mut api::Loader,
    source: &mut bun_core::String,
    ret: &mut ErrorableResolvedSource,
) -> i32 {
    bun_jsc::mark_binding();
    let jsc_vm: *mut VirtualMachine = global.bun_vm_ptr();
    let mode = if require {
        ResolveMode::Require
    } else {
        ResolveMode::Esm
    };
    let Ok(loaded) = loaded_path(global, key, mode) else {
        return OTHER_LOADER;
    };
    let path_utf8 = loaded.as_ref().unwrap_or(key).to_utf8();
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
            type_attribute.and_then(|s| s.as_utf8()),
        )
    }) else {
        return OTHER_LOADER;
    };
    if lr.virtual_source.is_some() {
        return OTHER_LOADER;
    }
    // SAFETY: `jsc_vm` is the live per-thread VM.
    let vm = unsafe { &*jsc_vm };
    let picked = if require {
        // The registry matches the plain path's extension, which the key's query would hide.
        match require_loader(vm, lr.path.text, &lr) {
            RequireLoader::Loader(picked) => picked,
            RequireLoader::Handler(handler) => {
                *ret = ErrorableResolvedSource::ok(ResolvedSource {
                    cjs_custom_extension_index: handler.get(),
                    tag: ResolvedSourceTag::CommonJsCustomExtension,
                    ..Default::default()
                });
                return REQUIRE_HANDLER;
            }
        }
    } else {
        // The synchronous pick of `Bun__transpileFile` for an `import`.
        lr.loader.unwrap_or_else(|| {
            if !(vm.has_loaded || vm.is_in_preload) || lr.path.name().ext.is_empty() {
                Loader::Tsx
            } else {
                Loader::File
            }
        })
    };
    *loader = forced_loader(picked);
    if !picked.is_java_script_like() {
        return OTHER_LOADER;
    }
    let Some(text) = read_source(global, lr.path.text, ret) else {
        return READ_FAILED;
    };
    *source = text;
    READ_JS
}

/// `loader` as `Bun__transpileFile` takes a loader it is to use: `to_api` would give jsonc as json, bunsh as file and
/// sqlite_embedded as sqlite.
fn forced_loader(loader: Loader) -> api::Loader {
    match loader {
        Loader::Jsonc => api::Loader::jsonc,
        Loader::Bunsh => api::Loader::bunsh,
        Loader::SqliteEmbedded => api::Loader::sqlite_embedded,
        loader => loader.to_api(),
    }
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

fn loaded_path(
    global: &JSGlobalObject,
    key: &bun_core::String,
    mode: ResolveMode,
) -> JsResult<Option<bun_core::String>> {
    let resolved = match VirtualMachine::resolve_after_on_resolve::<true>(
        global,
        key,
        key,
        None,
        mode,
        None,
    )? {
        Ok(path) => path,
        Err(_) => return Ok(None),
    };
    let key_utf8 = key.to_utf8();
    let key_bytes = key_utf8.slice();
    let plain = match bun_jsc::virtual_machine::key_query_start(global, key_bytes) {
        Some(query) => &key_bytes[..query],
        None => key_bytes,
    };
    let unchanged = resolved.to_utf8().slice() == plain;
    Ok((!unchanged).then_some(resolved))
}

/// Whether the `package.json` nearest the file that Bun's own import of the plain path of `key` reads has
/// `"type": "module"`, as Bun's own transpile reads it for a CommonJS file there, which it then tags
/// `PackageJsonTypeModule` so that its record ignores an `__esModule` marker
/// (`JSCommonJSModule::ignoreESModuleAnnotation`). That file is the one that Bun's own resolution of `key` gives
/// ([`loaded_path`]), which follows a symlink as Bun's own import does, under its `--preserve-symlinks` setting; where
/// that resolution gives the plain path unchanged or finds no file, the plain path is read, split as Bun splits `key`.
/// False with an exception pending where the resolution threw.
#[unsafe(no_mangle)]
extern "C" fn BunLoader__packageTypeModule(
    global: &JSGlobalObject,
    key: &bun_core::String,
) -> bool {
    bun_jsc::mark_binding();
    let Ok(loaded) = loaded_path(global, key, ResolveMode::Esm) else {
        return false;
    };
    let path_utf8 = loaded.as_ref().unwrap_or(key).to_utf8();
    let mut virtual_source: Option<bun_ast::Source> = None;
    let mut blob: Option<crate::webcore::Blob> = None;
    // SAFETY: `global`'s VM is the live per-thread VM.
    match unsafe {
        get_loader_and_virtual_source(
            path_utf8.slice(),
            global.bun_vm_ptr(),
            global,
            &mut virtual_source,
            &mut blob,
            None,
        )
    } {
        Ok(lr) => package_module_type(&lr) == ModuleType::Esm,
        Err(_) => false,
    }
}

/// Whether `path` names a file now, a symlink counting as its target, as `LoadTables::recordAnswer` asks about the
/// plain path of a key that `table.resolve` answered.
#[unsafe(no_mangle)]
extern "C" fn BunLoader__namesFile(path: &bun_core::String) -> bool {
    bun_jsc::mark_binding();
    let path_utf8 = path.to_utf8();
    let zpath = bun_core::ZBox::from_bytes(path_utf8.slice());
    matches!(
        bun_sys::exists_at_type(bun_sys::Fd::cwd(), &zpath),
        Ok(bun_sys::ExistsAtType::File)
    )
}

/// Whether `value` is the error of Bun's own resolution failure of `specifier`: a `ResolveMessage` whose resolve
/// metadata names exactly that specifier.
#[unsafe(no_mangle)]
extern "C" fn BunLoader__resolveFailureOf(value: JSValue, specifier: &bun_core::String) -> bool {
    bun_jsc::mark_binding();
    let Some(message) = value.as_class_ref::<ResolveMessage>() else {
        return false;
    };
    let bun_ast::Metadata::Resolve(resolve) = &message.msg.metadata else {
        return false;
    };
    resolve.specifier.slice(&message.msg.data.text) == specifier.to_utf8().slice()
}

/// `requireStep` answers with the loader Bun's own `require` compiles the file with.
const STEP_LOADER: i32 = 0;
/// `requireStep` answers with the handler Bun's own `require` calls in place of a loader.
const STEP_HANDLER: i32 = 1;

/// What Bun's own `require` of `path` does once the user's `onLoad` hooks did not decide: calls the handler that
/// user code assigned to `Module._extensions`, written into `handler`, or compiles the file with the loader named in
/// `loader`. The file is the one that Bun's own resolution of `path` in its `require` mode gives, as for
/// `BunLoader__packageTypeModule` ([`loaded_path`]), where `path` is all path, as the caller holds it for this call.
#[unsafe(no_mangle)]
extern "C" fn BunLoader__requireStep(
    global: &JSGlobalObject,
    path: &bun_core::String,
    handler: &mut JSValue,
    loader: &mut bun_core::String,
) -> i32 {
    bun_jsc::mark_binding();
    let jsc_vm: *mut VirtualMachine = global.bun_vm_ptr();
    let Ok(loaded) = loaded_path(global, path, ResolveMode::Require) else {
        return THREW;
    };
    let path_utf8 = loaded.as_ref().unwrap_or(path).to_utf8();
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
/// the one Bun gives the key's plain path ([`module_type_of`]), as Bun's own `require` does; each as Bun's own `import`
/// with `type_attribute`, the request's `type` attribute (none for an untyped request), reads the plain path, which is
/// the file that Bun's own resolution of `key` gives, as for `BunLoader__packageTypeModule` ([`loaded_path`]). A text
/// that parses empty, of a `.cjs` or `.cts` plain path, is the synthetic CommonJS module where the plain path's own
/// module type applies, as Bun's own load on the JS thread gives it ([`takes_empty_commonjs`]). `written` receives
/// what [`note_written_specifiers`] found, as `linked`, NUL, `written`, NUL, `site`, NUL, ..., where `site` is
/// `line:column` for an `import()` and empty for any other record (empty when the linker renamed nothing). An
/// exception that the resolution throws is left pending, and nothing is transpiled.
#[unsafe(no_mangle)]
extern "C" fn BunLoader__transpileKeyed(
    global: &JSGlobalObject,
    key: &bun_core::String,
    referrer: &bun_core::String,
    source_code: &bun_core::EncodedSlice,
    loader: api::Loader,
    module_type_from: i32,
    type_attribute: Option<&bun_core::String>,
    ret: &mut ErrorableResolvedSource,
    written: &mut bun_core::String,
) {
    bun_jsc::mark_binding();
    let jsc_vm: *mut VirtualMachine = global.bun_vm_ptr();
    let loader = Loader::from_api(loader);
    let mut virtual_source: Option<bun_ast::Source> = None;
    let mut blob: Option<crate::webcore::Blob> = None;
    let mut empty_commonjs = false;
    let mut module_type = if module_type_from == TEXT_MODULE_TYPE {
        ModuleType::Unknown
    } else {
        let Ok(loaded) = loaded_path(global, key, ResolveMode::Esm) else {
            return;
        };
        let path_utf8 = loaded.as_ref().unwrap_or(key).to_utf8();
        // SAFETY: `jsc_vm` is the live per-thread VM.
        match unsafe {
            get_loader_and_virtual_source(
                path_utf8.slice(),
                jsc_vm,
                global,
                &mut virtual_source,
                &mut blob,
                type_attribute.and_then(|s| s.as_utf8()),
            )
        } {
            Ok(lr) if module_type_from == PACKAGE_MODULE_TYPE => {
                // SAFETY: `jsc_vm` is the live per-thread VM.
                if transpiles_concurrently(unsafe { &*jsc_vm }, &lr, false, true, false) {
                    package_module_type(&lr)
                } else {
                    empty_commonjs = takes_empty_commonjs(lr.path.text, loader);
                    module_type_of(&lr)
                }
            }
            Ok(lr) => {
                empty_commonjs = module_type_from != COMMON_JS_MODULE_TYPE
                    && takes_empty_commonjs(lr.path.text, loader);
                module_type_of(&lr)
            }
            Err(_) => ModuleType::Unknown,
        }
    };
    // A code unit is at least one UTF-8 byte, so a longer text does not parse empty.
    if empty_commonjs
        && source_code.len <= MAX_EMPTY_LEN
        && parses_empty(source_code.to_utf8().slice())
    {
        *ret = ErrorableResolvedSource::ok(empty_commonjs_source(key.clone()));
        return;
    }
    if module_type_from == COMMON_JS_MODULE_TYPE && module_type == ModuleType::Unknown {
        // `compileCommonJS` is given CommonJS text; a JSX probe has no `module` or `exports` that would say so.
        module_type = ModuleType::Cjs;
    }
    let mut pairs: Vec<(Box<[u8]>, Box<[u8]>, Option<[u32; 2]>)> = Vec::new();
    transpile_virtual_source(
        global,
        key,
        referrer,
        source_code,
        loader,
        module_type,
        &mut pairs,
        ret,
    );
    if pairs.is_empty() {
        return;
    }
    let mut joined: Vec<u8> = Vec::new();
    for (linked, as_written, site) in &pairs {
        joined.extend_from_slice(linked);
        joined.push(0);
        joined.extend_from_slice(as_written);
        joined.push(0);
        if let Some([line, column]) = site {
            let _ = write!(&mut joined, "{line}:{column}");
        }
        joined.push(0);
    }
    *written = bun_core::String::clone_utf8(&joined);
}

/// Which module request an import record of a keyed text makes.
pub(crate) enum WrittenRequest {
    /// One of the requests of the text's own record, which every record of its specifier reaches, apart from those of
    /// an `import()`.
    Static,
    /// An `import()` written with a string literal, a request of its own: where the literal starts in the text.
    Dynamic(Option<usize>),
}

/// An import record of a keyed text as the parser left it, before the linker ran.
pub(crate) struct WrittenRecord {
    specifier: Box<[u8]>,
    request: WrittenRequest,
}

impl WrittenRecord {
    /// `record` as the parser left it.
    pub(crate) fn of(record: &ImportRecord) -> Self {
        let request = if record.kind == ImportKind::Dynamic {
            WrittenRequest::Dynamic(usize::try_from(record.range.loc.start).ok())
        } else {
            WrittenRequest::Static
        };
        WrittenRecord {
            specifier: Box::from(record.path.text),
            request,
        }
    }
}

/// For each string literal of `source` that an `import(` call leads to, where the `import` keyword of its call starts:
/// the earliest `import` from which only white space, line terminators, comments and one `(` lead to the literal. An
/// `import` after the keyword stands in a comment there, and one before it reaches the keyword itself, which is none
/// of those.
fn import_keywords(source: &[u8]) -> HashMap<usize, usize> {
    let mut keywords = HashMap::new();
    let mut from = 0;
    while let Some(found) = strings::index_of(&source[from..], b"import") {
        let keyword = from + found;
        if let Some(literal) = call_argument(source, keyword + b"import".len()) {
            keywords.entry(literal).or_insert_with(|| keyword);
        }
        from = keyword + 1;
    }
    keywords
}

/// Where the first argument starts of a call whose callee ends at byte `after` of `source`: past one `(` and the white
/// space, line terminators and comments around it.
fn call_argument(source: &[u8], after: usize) -> Option<usize> {
    let open = skip_trivia(source, after)?;
    if source.get(open) != Some(&b'(') {
        return None;
    }
    skip_trivia(source, open + 1)
}

/// Byte `at` of `source` moved past the white space, line terminators and comments that start there; `None` for a
/// block comment that does not end.
fn skip_trivia(source: &[u8], mut at: usize) -> Option<usize> {
    loop {
        let rest = &source[at..];
        if rest.starts_with(b"//") {
            at += line_end(rest);
        } else if rest.starts_with(b"/*") {
            at += 2 + strings::index_of(&rest[2..], b"*/")? + 2;
        } else {
            match white_space_length(rest) {
                0 => return Some(at),
                length => at += length,
            }
        }
    }
}

/// The length of the JavaScript white space or line terminator that `rest` starts with, in bytes; 0 for none.
fn white_space_length(rest: &[u8]) -> usize {
    match rest {
        [b'\t' | b'\n' | b'\x0b' | b'\x0c' | b'\r' | b' ', ..] => 1,
        // U+00A0
        [0xC2, 0xA0, ..] => 2,
        // U+1680, U+2000 to U+200A, U+2028, U+2029, U+202F, U+205F, U+3000 and U+FEFF
        [0xE1, 0x9A, 0x80, ..]
        | [0xE2, 0x80, 0x80..=0x8A | 0xA8 | 0xA9 | 0xAF, ..]
        | [0xE2, 0x81, 0x9F, ..]
        | [0xE3, 0x80, 0x80, ..]
        | [0xEF, 0xBB, 0xBF, ..] => 3,
        _ => 0,
    }
}

/// Where the first line terminator of `rest` (`\n`, `\r`, U+2028 or U+2029) starts; its length when it has none.
fn line_end(rest: &[u8]) -> usize {
    let mut from = 0;
    while let Some(found) = strings::index_of_any(&rest[from..], b"\n\r\xE2") {
        let at = from + found;
        if rest[at] != 0xE2 || matches!(rest[at..], [0xE2, 0x80, 0xA8 | 0xA9, ..]) {
            return at;
        }
        from = at + 1;
    }
    rest.len()
}

/// The 1-based line and UTF-16 column of byte offsets of `source`, with `\n`, `\r`, `\r\n`, U+2028 and U+2029 each
/// ending a line, as Bun's source maps count lines (`LineOffsetTable`). An offset counts on from the line of the one
/// before it, unless it is earlier.
struct LineCounter<'a> {
    source: &'a [u8],
    line: usize,
    line_start: usize,
}

impl LineCounter<'_> {
    fn line_and_column(&mut self, offset: usize) -> Option<[u32; 2]> {
        if offset < self.line_start {
            self.line = 1;
            self.line_start = 0;
        }
        let before = self.source.get(..offset)?;
        loop {
            let end = self.line_start + line_end(&before[self.line_start..]);
            if end == before.len() {
                break;
            }
            self.line += 1;
            self.line_start = end
                + match before[end..] {
                    [b'\r', b'\n', ..] => 2,
                    [0xE2, ..] => 3,
                    _ => 1,
                };
        }
        let column = strings::element_length_utf8_into_utf16(&before[self.line_start..]) + 1;
        Some([u32::try_from(self.line).ok()?, u32::try_from(column).ok()?])
    }
}

/// The keyed load's second pass over a text's import records: `written` holds each record as the
/// parser left it and `linked` the same records' specifiers after the linker ran, in the text
/// `source`. Pushes, in source order, `(linked, written, None)` for each record of the text's own
/// requests that the linker renamed, and for each such record written as the target of such a
/// rename, since both reach one module request that the table is asked about; and `(linked,
/// written, Some(site))` for each `import()` that the linker renamed, whose call the table is asked
/// about by its site: the line and column of its `import` keyword, where a stack trace shows it.
pub(crate) fn note_written_specifiers<'a>(
    written: &[WrittenRecord],
    linked: impl Iterator<Item = &'a [u8]> + Clone,
    source: &[u8],
    out: &mut Vec<(Box<[u8]>, Box<[u8]>, Option<[u32; 2]>)>,
) {
    let renamed: Vec<&[u8]> = linked
        .clone()
        .zip(written)
        .filter(|(after, before)| {
            matches!(before.request, WrittenRequest::Static) && *after != &*before.specifier
        })
        .map(|(after, _)| after)
        .collect();
    // Finding the call sites takes a pass over the whole text, which only a renamed import() needs.
    let mut keywords: Option<HashMap<usize, usize>> = None;
    let mut lines = LineCounter {
        source,
        line: 1,
        line_start: 0,
    };
    for (after, before) in linked.zip(written) {
        match before.request {
            WrittenRequest::Static => {
                if after != &*before.specifier || renamed.contains(&after) {
                    out.push((Box::from(after), before.specifier.clone(), None));
                }
            }
            WrittenRequest::Dynamic(Some(literal)) if after != &*before.specifier => {
                let keyword = keywords
                    .get_or_insert_with(|| import_keywords(source))
                    .get(&literal)
                    .copied();
                if let Some(site) = keyword.and_then(|keyword| lines.line_and_column(keyword)) {
                    out.push((Box::from(after), before.specifier.clone(), Some(site)));
                }
            }
            WrittenRequest::Dynamic(_) => {}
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
