#!/bin/sh
set -eu

version=0.0.29
archive="blood-$version-linux-x86_64.tar.gz"
sha256=9b79537d6096747979ea1d63d92a14aacd4a041ab8e1b4c6e8e74329ab421083
dir=$(mktemp -d "$RUNNER_TEMP/blood.XXXXXXXX")
cd "$dir"
curl -fsSL --retry 3 "https://github.com/anomalyco/blood/releases/download/v$version/$archive" -o "$archive"
printf '%s  %s\n' "$sha256" "$archive" | sha256sum -c -
tar -xzf "$archive"
rm "$archive"
./blood --version | grep -Fx 'blood 0.0.29 (#60aab0c7, store vintage #0a10e4f8)'
printf '%s\n' "$dir" >> "$GITHUB_PATH"
