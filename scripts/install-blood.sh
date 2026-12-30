#!/bin/sh
set -eu

version=0.0.28
archive="blood-$version-linux-x86_64.tar.gz"
sha256=6722f48ec0407017595c0539682077132385607710f1657e3766884a6483365b
dir=$(mktemp -d "$RUNNER_TEMP/blood.XXXXXXXX")
cd "$dir"
curl -fsSL --retry 3 "https://github.com/anomalyco/blood/releases/download/v$version/$archive" -o "$archive"
printf '%s  %s\n' "$sha256" "$archive" | sha256sum -c -
tar -xzf "$archive"
rm "$archive"
./blood --version | grep -Fx 'blood 0.0.28 (#de7e0ab5, store vintage #b6a0044a)'
printf '%s\n' "$dir" >> "$GITHUB_PATH"
