#pragma once

#include "root.h"
#include "headers-handwritten.h"
#include <utility>

namespace Bun {

enum class FileResolution : int32_t {
    Exception = -1,
    NotResolved = 0,
    Resolved = 1,
};

// Rust borrows packageJSON from this VM's resolver cache; path and queryOwner each own one BunString reference.
struct ResolvedFile {
    BunString path {};
    BunString queryOwner {};
    size_t queryStart { 0 };
    const void* packageJSON { nullptr };

    ResolvedFile() = default;
    ResolvedFile(const ResolvedFile&) = delete;
    ResolvedFile& operator=(const ResolvedFile&) = delete;
    ResolvedFile(ResolvedFile&& other)
        : path(std::exchange(other.path, BunString {}))
        , queryOwner(std::exchange(other.queryOwner, BunString {}))
        , queryStart(other.queryStart)
        , packageJSON(std::exchange(other.packageJSON, nullptr))
    {
    }
    ResolvedFile& operator=(ResolvedFile&& other)
    {
        if (this != &other) {
            path.deref();
            queryOwner.deref();
            path = std::exchange(other.path, BunString {});
            queryOwner = std::exchange(other.queryOwner, BunString {});
            queryStart = other.queryStart;
            packageJSON = std::exchange(other.packageJSON, nullptr);
        }
        return *this;
    }
    ~ResolvedFile()
    {
        path.deref();
        queryOwner.deref();
    }
};

}

extern "C" Bun::FileResolution BunLoader__resolveFile(JSC::JSGlobalObject*, const BunString* key, bool require, Bun::ResolvedFile*, JSC::EncodedJSValue* failure);
