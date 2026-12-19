#!/usr/bin/env bash
# Publishes one run's builds as a release of this repository, or, for a stub run, makes the same release as a draft,
# reads it back and deletes it.
#
#   publish.sh member|stub <dist> <commit>
#
# <dist> holds the build jobs' artifacts: one directory per platform with its zips and build-info.txt. The release
# gets every zip, SHASUMS256.txt over them, and a body that names the commit, the run, each SHA-256, each platform's
# `bun --version` and `bun --revision`, and the WebKit each build linked. Reading it back checks that the release holds
# exactly those files and that GitHub's digest of each is the file's SHA-256.
#
# member: tag omp-bun-1.4.5-<first 12 hex of the commit>, made at the commit. A release of that tag that another run
# made is left as it is and fails the job, because Oh My Pi pins its archives by digest; one that this run made (an
# earlier attempt) is completed.
# stub: tag omp-bun-stub-<run id>-<attempt>. A draft makes no tag; the job checks that none exists once the draft is
# deleted.
set -euo pipefail

die() {
  echo "publish.sh: $*" >&2
  exit 1
}

[ $# -eq 3 ] || die "usage: publish.sh member|stub <dist> <commit>"
mode=$1
dist=$2
commit=$3
[ "$mode" = member ] || [ "$mode" = stub ] || die "mode is member or stub, not $mode"
[[ $commit =~ ^[0-9a-f]{40}$ ]] || die "not a commit: $commit"
repo=${GITHUB_REPOSITORY:?}
run_url="${GITHUB_SERVER_URL:-https://github.com}/$repo/actions/runs/${GITHUB_RUN_ID:?}"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT

# The value of key $2 in build-info.txt $1.
info() {
  sed -n "s/^$2=//p" "$1"
}

infos=()
for triplet in bun-linux-x64 bun-darwin-aarch64; do
  found=$(grep -lx "triplet=$triplet" "$dist"/*/build-info.txt) || die "no build-info.txt in $dist is for $triplet"
  infos+=("$found")
done
for file in "${infos[@]}"; do
  [ "$(info "$file" commit)" = "$commit" ] || die "$file is for commit $(info "$file" commit), not $commit"
  while IFS='=' read -r key sha; do
    zip=${key#zip.}
    cp "$(dirname "$file")/$zip" "$stage/$zip"
    actual=$(sha256sum "$stage/$zip" | cut -d' ' -f1)
    [ "$actual" = "$sha" ] || die "$zip has sha256 $actual, its build recorded $sha"
  done < <(grep '^zip\.' "$file")
done
(cd "$stage" && sha256sum -- *.zip >SHASUMS256.txt)
cat "$stage/SHASUMS256.txt"

{
  echo "Bun $(info "${infos[0]}" version) built from source by this fork's CI (\`omp-bun.yml\`), from commit [$commit](${GITHUB_SERVER_URL:-https://github.com}/$repo/commit/$commit)."
  if [ "$mode" = stub ]; then
    echo
    echo "Stub run: official Bun 1.4.5 packed in place of a build, as a draft that is deleted once read back."
  fi
  echo
  echo "Run: $run_url (attempt ${GITHUB_RUN_ATTEMPT:-1})."
  echo
  echo "| Asset | SHA-256 |"
  echo "| --- | --- |"
  while read -r sha name; do
    echo "| \`$name\` | \`$sha\` |"
  done <"$stage/SHASUMS256.txt"
  echo
  echo "| Build | \`bun --version\` | \`bun --revision\` | WebKit | WebKit SHA-256 |"
  echo "| --- | --- | --- | --- | --- |"
  for file in "${infos[@]}"; do
    echo "| $(info "$file" triplet) | $(info "$file" version) | $(info "$file" revision) | $(info "$file" webkit_url) | \`$(info "$file" webkit_sha256)\` |"
  done
  echo
  for file in "${infos[@]}"; do
    echo "- $(info "$file" triplet): \`$(info "$file" command)\`"
  done
} >"$stage/body.md"
cat "$stage/body.md"

files=("$stage"/*.zip "$stage/SHASUMS256.txt")

# Checks release JSON $1 against the staged files.
read_back() {
  local want got
  want=$(for file in "${files[@]}"; do echo "$(basename "$file") sha256:$(sha256sum "$file" | cut -d' ' -f1)"; done | sort)
  got=$(jq -r '.assets[] | "\(.name) \(.digest)"' <<<"$1" | sort)
  [ "$got" = "$want" ] || die "the release holds
$got
and should hold
$want"
  grep -qF "$run_url" <<<"$(jq -r .body <<<"$1")" || die "the release's body does not name this run"
  echo "publish.sh: read back $(jq -r .html_url <<<"$1"): every asset's digest is the file's SHA-256"
}

if [ "$mode" = member ]; then
  tag="omp-bun-1.4.5-${commit:0:12}"
  if existing=$(gh api "repos/$repo/releases/tags/$tag" 2>/dev/null); then
    grep -qF "$run_url" <<<"$(jq -r .body <<<"$existing")" ||
      die "release $tag exists and this run ($run_url) did not make it; its assets stay as they are"
    gh release upload "$tag" "${files[@]}" --repo "$repo" --clobber
    gh release edit "$tag" --repo "$repo" --notes-file "$stage/body.md"
  else
    gh release create "$tag" "${files[@]}" --repo "$repo" --target "$commit" --title "$tag" \
      --notes-file "$stage/body.md" --latest=false
  fi
  read_back "$(gh api "repos/$repo/releases/tags/$tag")"
  target=$(gh api "repos/$repo/git/ref/tags/$tag" --jq .object.sha)
  [ "$target" = "$commit" ] || die "tag $tag points at $target, not $commit"
else
  tag="omp-bun-stub-$GITHUB_RUN_ID-${GITHUB_RUN_ATTEMPT:-1}"
  # A draft that an earlier attempt of this run left behind.
  for id in $(gh api "repos/$repo/releases" --paginate \
    --jq ".[] | select(.draft and (.tag_name | startswith(\"omp-bun-stub-$GITHUB_RUN_ID-\"))) | .id"); do
    gh api -X DELETE "repos/$repo/releases/$id"
  done
  gh release create "$tag" "${files[@]}" --repo "$repo" --draft --target "$commit" --title "$tag" \
    --notes-file "$stage/body.md"
  ids=$(gh api "repos/$repo/releases" --paginate --jq ".[] | select(.draft and .tag_name == \"$tag\") | .id")
  [ "$(grep -c . <<<"$ids")" -eq 1 ] || die "expected one draft of $tag, found: $ids"
  read_back "$(gh api "repos/$repo/releases/$ids")"
  gh api -X DELETE "repos/$repo/releases/$ids"
  if gh api "repos/$repo/releases/$ids" >/dev/null 2>&1; then die "draft $ids of $tag is still there"; fi
  if gh api "repos/$repo/git/ref/tags/$tag" >/dev/null 2>&1; then die "tag $tag exists, and a draft should make none"; fi
  echo "publish.sh: draft $tag made, read back and deleted; no tag was made"
fi
