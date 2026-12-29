#!/bin/sh
# Builds the boxes' busybox: the version published by busybox.net + signature-algorithms.patch, the config of
# busybox.net's own binary, a pinned musl toolchain. Same inputs, same bytes (CI checks them against busybox.sha256).
#   busybox/build.sh <out dir> [<dir where the two archives are, or are kept>]   → <out>/busybox, <out>/busybox.sha256
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/VERSION"
mkdir -p "$1"; OUT=$(cd "$1" && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
CACHE=${2:-$T}; mkdir -p "$CACHE"; CACHE=$(cd "$CACHE" && pwd)
SRC=busybox-$BUSYBOX_VERSION.tar.bz2
get() {
  [ -f "$CACHE/$1" ] || { curl -fsSL --retry 3 -o "$CACHE/$1.part" "$2" && mv "$CACHE/$1.part" "$CACHE/$1"; }
  echo "$3  $CACHE/$1" | sha256sum -c - >/dev/null
}
get "$SRC" "https://busybox.net/downloads/$SRC" "$BUSYBOX_SHA256"
get "$TOOLCHAIN.tar.xz" "https://toolchains.bootlin.com/downloads/releases/toolchains/x86-64/tarballs/$TOOLCHAIN.tar.xz" "$TOOLCHAIN_SHA256"
tar xjf "$CACHE/$SRC" -C "$T"; tar xJf "$CACHE/$TOOLCHAIN.tar.xz" -C "$T"
cd "$T/busybox-$BUSYBOX_VERSION"
patch -p1 < "$HERE/signature-algorithms.patch"
cp "$HERE/config" .config
export LC_ALL=C TZ=UTC KCONFIG_NOTIMESTAMP=1 SOURCE_DATE_EPOCH=1640562803
P="$T/$TOOLCHAIN/bin/x86_64-linux-"
sed -i 's/^CONFIG_CROSS_COMPILER_PREFIX=.*/CONFIG_CROSS_COMPILER_PREFIX=""/; s/^CONFIG_SYSROOT=.*/CONFIG_SYSROOT=""/; s/^CONFIG_EXTRA_CFLAGS=.*/CONFIG_EXTRA_CFLAGS=""/' .config
yes '' | make CROSS_COMPILE="$P" oldconfig >/dev/null
make CROSS_COMPILE="$P" -j"$(nproc)" busybox >"$T/log" 2>&1 || { tail -40 "$T/log" >&2; exit 1; }
install -m755 busybox "$OUT/busybox"
cd "$OUT" && sha256sum busybox | tee busybox.sha256
