#!/bin/sh
set -eu

version=0.0.26
archive="blood-$version-linux-x86_64.tar.gz"
sha256=48d8559540831112ae35d5699db990eec5176566eee8e3ac29505fd34e62c1e6
dir=$(mktemp -d "$RUNNER_TEMP/blood.XXXXXXXX")
cd "$dir"
curl -fsSL --retry 3 "https://github.com/anomalyco/blood/releases/download/v$version/$archive" -o "$archive"
printf '%s  %s\n' "$sha256" "$archive" | sha256sum -c -
tar -xzf "$archive"
rm "$archive"
./blood --version | grep -Fx 'blood 0.0.26 (#9278c48e, store vintage #33f2e756)'
printf '%s\n' "$dir" >> "$GITHUB_PATH"
