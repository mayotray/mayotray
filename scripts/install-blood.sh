#!/bin/sh
set -eu

version=0.0.30
archive="blood-$version-linux-x86_64.tar.gz"
sha256=634709a5df3dcea0b6922ad6d48c426cfe92987f1457c4a13e678ab4915cf1ab
dir=$(mktemp -d "$RUNNER_TEMP/blood.XXXXXXXX")
cd "$dir"
curl -fsSL --retry 3 "https://github.com/anomalyco/blood/releases/download/v$version/$archive" -o "$archive"
printf '%s  %s\n' "$sha256" "$archive" | sha256sum -c -
tar -xzf "$archive"
rm "$archive"
./blood --version | grep -Fx 'blood 0.0.30 (#b47e811c, store vintage #0a10e4f8)'
printf '%s\n' "$dir" >> "$GITHUB_PATH"
