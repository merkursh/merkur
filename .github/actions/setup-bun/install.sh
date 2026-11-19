#!/usr/bin/env bash
# Installs the Bun release `.bun-version` names, checked against the archive digest that
# `tools/bazel/bun/extensions.bzl` pins (`bun run build:bun-archives` writes both).
set -euo pipefail

pins=tools/bazel/bun/extensions.bzl
version=$(cat .bun-version)
pinned=$(sed -n 's/^BUN_VERSION = "\([0-9.]*\)"$/\1/p' "$pins")
if [ "$version" != "$pinned" ]; then
  echo "::error::.bun-version names $version but $pins pins $pinned; run bun run build:bun-archives" >&2
  exit 1
fi

case "$RUNNER_OS-$RUNNER_ARCH" in
  Linux-X64) key=linux_x64 ;;
  Linux-ARM64) key=linux_aarch64 ;;
  macOS-X64) key=darwin_x64 ;;
  macOS-ARM64) key=darwin_aarch64 ;;
  *)
    echo "::error::no pinned Bun archive for $RUNNER_OS-$RUNNER_ARCH" >&2
    exit 1
    ;;
esac
line=$(grep -E "^    \"$key\": \(\"[a-z0-9-]+\", \"[0-9a-f]{64}\"\),$" "$pins")
platform=$(sed -E 's/.*\("([a-z0-9-]+)", "[0-9a-f]{64}"\).*/\1/' <<<"$line")
digest=$(sed -E 's/.*"([0-9a-f]{64})".*/\1/' <<<"$line")

work="$RUNNER_TEMP/bun-$version"
mkdir -p "$work"
archive="$work/bun-$platform.zip"
curl --fail --silent --show-error --location --retry 3 --proto '=https' --tlsv1.2 \
  --output "$archive" \
  "https://github.com/oven-sh/bun/releases/download/bun-v$version/bun-$platform.zip"
if [ "$RUNNER_OS" = macOS ]; then
  actual=$(shasum -a 256 "$archive" | cut -d' ' -f1)
else
  actual=$(sha256sum "$archive" | cut -d' ' -f1)
fi
if [ "$actual" != "$digest" ]; then
  echo "::error::bun-$platform.zip is $actual, not the pinned $digest" >&2
  exit 1
fi
unzip -q -o "$archive" -d "$work"
bin="$HOME/.bun/bin"
mkdir -p "$bin"
install -m 0755 "$work/bun-$platform/bun" "$bin/bun"
ln -sf bun "$bin/bunx"
echo "$bin" >> "$GITHUB_PATH"
"$bin/bun" --version
