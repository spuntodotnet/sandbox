# busybox for the boxes

busybox 1.35.0 as published by busybox.net (`/.spunto/busybox` in a box), plus one change: its TLS client announces
`signature_algorithms` in the ClientHello (`signature-algorithms.patch`). Without it, servers that no longer sign with
SHA-1 (Go's `crypto/tls`) refuse `wget https://…` with a handshake failure.

    busybox/build.sh <out dir> [<dir with the two archives>]

Both archives are pinned by SHA-256 in `VERSION` (busybox's source, Bootlin's musl toolchain); `config` gives the same
402 applets as busybox.net's own `1.35.0-x86_64-linux-musl` binary. Two builds give the same bytes: `busybox.sha256`,
which `.github/workflows/busybox.yml` checks before it publishes `ghcr.io/spuntodotnet/spunto-fc-busybox`, and the
engine (`src/engine/busybox.ts`) before it uses it.

## Which boxes get it

`/var/lib/spunto-fc/guest-busybox` on the host, read at every cold boot: a handle or a sandbox id per line, `*` for
every box, `!<id>` for never, `#` for a comment. No list: nobody. **Write it beside, then rename it**: a list saved half
way, `*` without the `!<id>` lines that follow it, is a valid one, and a box booting at that moment is not left out.

    printf '*\n!<id>\n' > /var/lib/spunto-fc/guest-busybox.new
    mv /var/lib/spunto-fc/guest-busybox.new /var/lib/spunto-fc/guest-busybox

A line that is none of these refuses the whole list: nobody gets it. An id no box answers to is ignored, `!<id>` too (a
box left out may be destroyed), so **a typo in a `!<id>` leaves nobody out**: the journal warns about it at the next cold
boot (`leaves out "<id>", no box here`). Check the ids against `sbx ls` before the list goes in.

**Licence**: busybox is GPL-2.0-only (`LICENSE`), and so is what is in this directory — not Apache-2.0 like the rest of
the repository. Its source archive, the patch, the config and the build script are published beside the binary.
