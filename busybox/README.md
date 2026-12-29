# busybox for the boxes

busybox 1.35.0 as published by busybox.net (`/.spunto/busybox` in a box), plus one change: its TLS client announces
`signature_algorithms` in the ClientHello (`signature-algorithms.patch`). Without it, servers that no longer sign with
SHA-1 (Go's `crypto/tls`) refuse `wget https://…` with a handshake failure.

    busybox/build.sh <out dir> [<dir with the two archives>]

Both archives are pinned by SHA-256 in `VERSION` (busybox's source, Bootlin's musl toolchain); `config` gives the same
402 applets as busybox.net's own `1.35.0-x86_64-linux-musl` binary. Two builds give the same bytes: `busybox.sha256`,
which `.github/workflows/busybox.yml` checks before it publishes `ghcr.io/spuntodotnet/spunto-fc-busybox`, and the
engine (`src/engine/busybox.ts`) before it uses it.

**Licence**: busybox is GPL-2.0-only (`LICENSE`), and so is what is in this directory — not Apache-2.0 like the rest of
the repository. Its source archive, the patch, the config and the build script are published beside the binary.
