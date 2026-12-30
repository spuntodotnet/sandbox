#!/bin/sh
# Builds growfs.c, static, with a pinned musl toolchain. Same inputs, same bytes (CI checks them against growfs.sha256).
#   growfs/build.sh <out dir> [<dir where the toolchain's archive is, or is kept>]   → <out>/growfs, <out>/growfs.sha256
#   growfs/build.sh --pin     the same, and what the engine carries: growfs.sha256, src/engine/growfs.bin.ts
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/VERSION"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
PIN=; [ "$1" != --pin ] || { PIN=1; shift; set -- "$T/out" "$@"; }
mkdir -p "$1"; OUT=$(cd "$1" && pwd)
CACHE=${2:-$T}; mkdir -p "$CACHE"; CACHE=$(cd "$CACHE" && pwd)
TAR=$TOOLCHAIN.tar.xz
[ -f "$CACHE/$TAR" ] || { curl -fsSL --retry 3 -o "$CACHE/$TAR.part" "https://toolchains.bootlin.com/downloads/releases/toolchains/x86-64/tarballs/$TAR" && mv "$CACHE/$TAR.part" "$CACHE/$TAR"; }
echo "$TOOLCHAIN_SHA256  $CACHE/$TAR" | sha256sum -c - >/dev/null
tar xJf "$CACHE/$TAR" -C "$T"
export LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=0
cd "$HERE"
"$T/$TOOLCHAIN/bin/x86_64-linux-gcc" -std=gnu11 -Os -Wall -Wextra -Werror -static -s -ffunction-sections -fdata-sections \
  -Wl,--gc-sections -Wl,--build-id=none -o "$OUT/growfs" growfs.c
cd "$OUT" && sha256sum growfs | tee growfs.sha256
[ -n "$PIN" ] || exit 0
cp growfs.sha256 "$HERE/growfs.sha256"
{
  echo "/** growfs/growfs.c built by growfs/build.sh --pin (CI builds it again and compares), gzip then base64. */"
  echo "export const GROWFS_GZ_B64 = \`"
  gzip -9nc growfs | base64 -w 116
  echo "\`"
} > "$HERE/../src/engine/growfs.bin.ts"
