#!/bin/sh
# ICU's libraries for the images' Node, built from ICU's source release. Official Node keeps its ICU inside its own
# binary, and the Python app orders strings as Node's `localeCompare` does only with the ICU library of exactly that
# version (be/app/src/clinicle_app/core/jscollate.py). The one place for the version and the release's checksum.
#
#   build-icu.sh <prefix>    installs into <prefix>, an absolute path; <prefix>/ship holds the three libraries a
#                            program loads, <prefix>/LICENSE the release's licence
#
# Needs node (the one the libraries are for), g++, make and curl.
set -eu

version=78.3
unicode=17.0
sha256=3a2e7a47604ba702f345878308e6fefeca612ee895cf4a5f222e7955fabfe0c0

prefix=${1:?usage: build-icu.sh <prefix>}

# A Node image bumped to another ICU or Unicode stops here: this version and the app's tables go with it.
node_icu=$(node -p process.versions.icu)
node_unicode=$(node -p process.versions.unicode)
if [ "$node_icu" != "$version" ] || [ "$node_unicode" != "$unicode" ]; then
  echo "build-icu: this Node has ICU $node_icu and Unicode $node_unicode, not ICU $version and Unicode $unicode" >&2
  exit 1
fi

work=$(mktemp -d)
# Tried again after any failure, a dropped connection too: the build has nothing else to wait for.
curl --fail --location --retry 5 --retry-all-errors --output "$work/icu.tgz" \
  "https://github.com/unicode-org/icu/releases/download/release-$version/icu4c-$version-sources.tgz"
echo "$sha256  $work/icu.tgz" | sha256sum -c -
tar -xzf "$work/icu.tgz" -C "$work"
cd "$work/icu/source"
./runConfigureICU Linux --prefix="$prefix" --disable-tests --disable-samples --disable-extras
# Not a bare -j, which is unbounded and can use up the build machine's memory.
make -j"$(nproc)"
make install

major=${version%%.*}
mkdir -p "$prefix/ship"
# -a keeps libicuuc.so.78 a link to libicuuc.so.78.3, so each library ships once.
cp -a "$prefix"/lib/libicudata.so."$major"* "$prefix"/lib/libicui18n.so."$major"* "$prefix"/lib/libicuuc.so."$major"* \
  "$prefix/ship/"
cp "$work/icu/LICENSE" "$prefix/LICENSE"
