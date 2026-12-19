#!/usr/bin/env bash
# Builds Bun from <tree> for this host and packs it the way Bun's own release does.
#
#   build.sh build <tree> <commit> <out> <target flags>...   the release build of <commit>
#   build.sh stub <tree> <commit> <out> <target flags>...    configure only, then official Bun 1.4.5 in place of the build
#
# <target flags> are build.ts's --os, --arch and --abi. Both modes first run the build's own command with
# --configure-only, which checks the toolchain (clang's and rustc's LLVM, the sysroot) and writes build.ninja. The
# prebuilt WebKit's URL comes from there: the tarball is downloaded once, its SHA-256 recorded, and handed to the
# build through BUN_BUILD_PREFETCH_DIR (scripts/build/download.ts:177-195), so the recorded bytes are the ones the
# build links; Bun's build does not check them (scripts/build/deps/webkit.ts:203-215).
#
# <out> gets bun-<triplet>.zip holding bun-<triplet>/bun (scripts/build/ci.ts:240-285); on x64 Linux also
# bun-linux-x64-baseline.zip holding bun-linux-x64-baseline/bun, the name Bun's release gives its x64 build as well
# (.buildkite/scripts/upload-release.ts:30-33,142-183); and build-info.txt, which the publish job reads. The SHA-256 of
# bun-<triplet>.zip also goes to $GITHUB_OUTPUT as zip-sha256.
set -euo pipefail

readonly bun_rel_commit=a7733435cf40429e3b35c36072769df2052b80f1

die() {
  echo "build.sh: $*" >&2
  exit 1
}

sha256() {
  if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi | cut -d' ' -f1
}

first_line() {
  local output
  output=$("$@")
  printf '%s\n' "${output%%$'\n'*}"
}

# Sets jobs, the -j flag that build.ts passes on to ninja (scripts/build.ts:527-536, :175), or empty for ninja's
# default, and parallelism, what build-info.txt records of it. $1 is the cgroup v2 CPU quota as cpu.max holds it,
# "<quota> <period>" or "max <period>" for none, or empty where there is no cpu.max; $2 is the host's CPU count and $3
# the command that read it. A job under a CPU quota still sees every CPU of its host, so where the quota, rounded up to
# whole CPUs, is below that count, the build runs the jobs ninja would choose on a host with the quota's CPUs (ninja's
# GuessParallelism: 2 for one CPU, 3 for two, else CPUs + 2), as a hosted runner of that size does; a quota at or above
# the count leaves ninja's default.
choose_parallelism() {
  local cpu_max=$1 cpus=$2 counted_by=$3 quota="" period="" quota_cpus=""
  read -r quota period <<<"$cpu_max"
  if [ -n "$quota" ] && [ "$quota" != max ]; then
    quota_cpus=$(((quota + period - 1) / period))
  fi
  if [ -z "$quota_cpus" ]; then
    jobs=""
    parallelism="ninja default: no CPU quota; $counted_by reads $cpus"
  elif [ "$quota_cpus" -lt "$cpus" ]; then
    case $quota_cpus in
      1) jobs=-j2 ;;
      2) jobs=-j3 ;;
      *) jobs="-j$((quota_cpus + 2))" ;;
    esac
    parallelism="$jobs: ninja's rule on the CPU quota, cpu.max \"$cpu_max\" rounded up to $quota_cpus CPUs; $counted_by reads $cpus"
  else
    jobs=""
    parallelism="ninja default: the CPU quota, cpu.max \"$cpu_max\" rounded up to $quota_cpus CPUs, is not below what $counted_by reads ($cpus)"
  fi
}

[ $# -ge 4 ] || die "usage: build.sh build|stub <tree> <commit> <out> <target flags>..."
mode=$1
tree=$(cd "$2" && pwd)
commit=$3
mkdir -p "$4"
out=$(cd "$4" && pwd)
shift 4
here=$(cd "$(dirname "$0")" && pwd)
[ "$mode" = build ] || [ "$mode" = stub ] || die "mode is build or stub, not $mode"
[[ $commit =~ ^[0-9a-f]{40}$ ]] || die "not a commit: $commit"

os="" arch=""
for flag in "$@"; do
  case "$flag" in
    --os=*) os=${flag#--os=} ;;
    --arch=*) arch=${flag#--arch=} ;;
  esac
done
[ -n "$os" ] && [ -n "$arch" ] || die "the target flags need --os and --arch"
triplet="bun-$os-$arch"
cpu_max=""
if [ -r /sys/fs/cgroup/cpu.max ]; then cpu_max=$(cat /sys/fs/cgroup/cpu.max); fi
if [ "$(uname -s)" = Darwin ]; then
  choose_parallelism "$cpu_max" "$(sysctl -n hw.ncpu)" "sysctl -n hw.ncpu"
else
  choose_parallelism "$cpu_max" "$(nproc)" nproc
fi
command=(node scripts/build.ts --profile=release --ci=on "$@" --canary=off ${jobs:+"$jobs"})
build_dir="$tree/build/release"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
rust_channel=$(sed -n 's/^[[:space:]]*channel[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' "$tree/rust-toolchain.toml")

echo "+ GITHUB_SHA=$commit ${command[*]} --configure-only"
(cd "$tree" && GITHUB_SHA=$commit "${command[@]}" --configure-only)

webkit_urls=$(grep -oE 'https://github\.com/oven-sh/WebKit/releases/download/[^[:space:]]+\.tar\.gz' "$build_dir/build.ninja" | sort -u)
[ "$(printf '%s\n' "$webkit_urls" | grep -c .)" -eq 1 ] || die "build.ninja names these WebKit tarballs, not one: $webkit_urls"
webkit_url=$webkit_urls
prefetch="$scratch/prefetch"
mkdir -p "$prefetch/by-url"
webkit_key=$(printf '%s' "$webkit_url" | sha256)
webkit_tarball="$prefetch/by-url/${webkit_key:0:32}"
curl -fsSL --retry 5 --retry-all-errors -o "$webkit_tarball" "$webkit_url"
webkit_sha256=$(sha256 "$webkit_tarball")
echo "build.sh: WebKit $webkit_url sha256 $webkit_sha256"

exe="$build_dir/bun"
if [ "$mode" = build ]; then
  echo "+ GITHUB_SHA=$commit ${command[*]}"
  (cd "$tree" && GITHUB_SHA=$commit BUN_BUILD_PREFETCH_DIR=$prefetch "${command[@]}")
  expected=$commit
else
  cp "$("$here/bun-rel.sh" "$scratch/bun-rel")" "$exe"
  expected=$bun_rel_commit
fi
bun_revision=$("$exe" --print Bun.revision)
[ "$bun_revision" = "$expected" ] || die "$exe reports revision $bun_revision, expected $expected"

# Writes $out/$1.zip holding $1/bun, with cmake's zip writer as scripts/build/ci.ts makeZip does.
pack() {
  local stage="$scratch/stage-$1"
  mkdir -p "$stage/$1"
  cp "$exe" "$stage/$1/bun"
  rm -f "$out/$1.zip"
  (cd "$stage" && cmake -E tar cf "$out/$1.zip" --format=zip "$1")
  zips+=("$1.zip")
}
zips=()
pack "$triplet"
if [ "$triplet" = bun-linux-x64 ]; then
  pack bun-linux-x64-baseline
fi

{
  echo "mode=$mode"
  echo "commit=$commit"
  echo "triplet=$triplet"
  echo "command=GITHUB_SHA=$commit ${command[*]}"
  echo "parallelism=$parallelism"
  echo "version=$("$exe" --version)"
  echo "revision=$("$exe" --revision)"
  echo "bun_revision=$bun_revision"
  echo "webkit_url=$webkit_url"
  echo "webkit_sha256=$webkit_sha256"
  for zip in "${zips[@]}"; do
    echo "zip.$zip=$(sha256 "$out/$zip")"
  done
  echo "clang=$(first_line clang --version)"
  # RUSTUP_TOOLCHAIN keeps rustup from installing rust-toolchain.toml's whole component and target list.
  echo "rustc=$(RUSTUP_TOOLCHAIN=$rust_channel rustc --version)"
  echo "cmake=$(first_line cmake --version)"
  echo "node=$(node --version)"
  echo "host_bun=$("$HOME/.bun/bin/bun" --version)"
} >"$out/build-info.txt"
cat "$out/build-info.txt"

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  echo "zip-sha256=$(sha256 "$out/$triplet.zip")" >>"$GITHUB_OUTPUT"
fi
