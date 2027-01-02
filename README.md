# Spunto Sandbox

**Firecracker microVMs on your own Linux machine.** An OCI image in, a microVM in seconds. A pause
keeps the memory, a resume brings every process back where it was, a fork copies a running VM.

```sh
curl -fsSL https://sandbox.spunto.net/install.sh | sudo sh

sbx run ubuntu:24.04 --name hello        # a microVM, from any Docker image
sbx exec hello -- uname -a
sbx pause hello                          # RAM written, nothing runs, nothing is lost
sbx resume hello                         # same processes, back in milliseconds
sbx fork hello --name hello-2            # a second VM, same memory, same processes
sbx update hello --size default -e A=1   # more memory, a variable: one restart, its files kept
```

```ts
import { Sandbox } from "@spunto/sandbox"

const box = await Sandbox.create({ image: "node:24" })
const { stdout } = await box.exec("node -v")
await box.pause()             // RAM kept, nothing running
await box.resume()            // same processes, back in milliseconds
const copy = await box.fork() // a second box, same memory
```

It is the engine that runs [Spunto Cloud](https://spunto.net) in production. It was written there
first; this repository is that code, with a daemon, a CLI and an SDK around it so that it runs on
your machine without the rest of Spunto.

## What a box is

- **A microVM**, not a container: its own kernel (ours, built reproducibly, Docker works inside),
  its own disks, its own network namespace. Each VMM runs under Firecracker's **jailer** — a chroot,
  a uid of its own, no capability.
- **Made from any OCI image**, pulled and unpacked inside a throwaway microVM (an image is an archive
  from anywhere: the host never untars it).
- **One disk**, `/`, a copy-on-write clone of the image, and the **volumes** you ask for, each at the path you choose.
  ZFS underneath: a clone costs nothing, a box only takes what it writes.
- **Out to the internet only**: no box reaches the host, another box, a private network or a cloud's
  metadata server, nor send from an address not its own; outgoing port 25 is closed. Nothing comes in: the host reaches the box from its
  namespace, and `sbx port-forward` / `box.connect(port)` are how you reach a port.
- **Bounded**: CPU (a quota and an equal weight per box), network (a ceiling per box, equal shares
  when the uplink is full), memory (a box only starts if the machine has room for it — never one
  the OOM killer would take a minute later).

## Measured

On a GCP `n2-standard-8` with nested virtualization (so slower than bare metal), `small` boxes:

| | |
|---|---|
| `sbx run ubuntu:24.04`, first time (pull + unpack + boot) | 7.6 s |
| `sbx run ubuntu:24.04`, image already there | 2.5 s |
| `sbx pause` (RAM written) / `sbx resume` (agent answering) | 0.8 s / 0.34 s |
| `sbx fork` of a running box: source paused / copy running | 63 ms / 1.2 s |
| A box from a memory snapshot (daemon side) | 0.36 s |

On Spunto Cloud's bare-metal machines, a resume is 55 to 77 ms on the daemon's side. The design
notes, and every number with how it was measured: [docs](https://sandbox.spunto.net/docs/design).

## Reclaiming idle boxes' page cache

`SPUNTO_FC_IDLE_RECLAIM=<seconds>` (off by default; at least 60) makes each box that boots afterwards drop its
clean page cache when it is idle (see `src/engine/reclaim.ts` for the conditions and
`SPUNTO_FC_IDLE_RECLAIM_MIN_MB` / `_COOLDOWN`). **Recommended: `600`.** Measured on a production machine, the
anon memory of `vms.slice` went from 114.6 to 96.8 GB with no new OOM kill. Each effective pass logs one line
(`[spunto-reclaim] box=… freed=…MiB file_before=…MiB file_after=…MiB took=…ms`) on the box's console, i.e. in
the host's `journalctl -u spunto-fc-<handle>`.

## How fast a pause writes

`SPUNTO_FC_PAUSE_WRITE_MB_S=<MB/s>` (`0` by default: as fast as the disks go) bounds what a pause writes a second, in MB
(10^6 bytes), at each of its two steps: the box's memory to `/var/lib/spunto-fc/scratch`, then from there into the pool.
Pauses go one at a time whatever its value. The longest wait of the neighbours of a 3.7 GB pause, for their disks or the
metadata service, on a test machine (ZFS 2.2.2, NVMe mirror, two other boxes writing 60 MB/s each):

| MB/s | longest wait | the pause |
|---|---|---|
| `0` | 4.7 s | 20 s |
| `300` | 2.8 s | 31 s |
| `200` | 2.1 s | 41 s |
| `100` | 1.4 s | 76 s |

With it set, a start refused for lack of memory does not let a second pause go at once; only one that waited 10 minutes
goes beside another.

Each pause says in the journal what it wrote, how fast, and how long it waited for its turn. A box started while its memory
is being written is let go at once: the rest of its pause goes at full speed, which its neighbours feel. A copy of a running
box (`fork`, `snapshot`) is not bounded. Nothing to install: the first step is held by the box's cgroup (`io.max`: a plain
disk, LVM or md under it, not ZFS), the second by stopping and restarting the copy.

## How fast a copy goes to a bucket and back

An export (`POST /v1/snapshots/{id}/export`) reads the pool of every box, an import writes into it. `SPUNTO_FC_TRANSFER_MB_S` (default
50) bounds each of them, in MB a second of the disk's own bytes: before the object's compression, and the pool's. So 50 MB/s is 20 s
per GB of data in the sandbox, however little of it travels. `0` removes the limit: an import then makes the other boxes wait for
their disks. One export and one import go at a time on a machine, the next ones wait for their turn: count it in how long the signed
addresses must last.

An export keeps a part and a little more in the daemon's memory: 64 MiB parts took it 175 MiB, 512 MiB parts 660.

An import is refused (`capacity`) when its disks would not fit above what the machine keeps free, and stopped if the pool gets there
meanwhile.

## Disk cache of the boxes' drives

`SPUNTO_FC_DRIVE_CACHE=unsafe|writeback` (default `unsafe`) sets Firecracker's `cache_type` on the writable drives of
the boxes that **cold boot** afterwards (the root and the data/volume drives; the unpacker's throwaway disk is left
alone). Unknown value: `unsafe`, with a warning in the daemon's log.

- `unsafe` (Firecracker's default): nothing is sent. The virtio-blk device does **not** advertise
  `VIRTIO_BLK_F_FLUSH`, so the guest's `flush`/`fsync`/barriers are ignored: after a hard stop (host crash, OOM kill
  of the VMM, power loss) the ext4 journal and a SQLite WAL have no ordering guarantee.
- `writeback`: `"cache_type":"Writeback"` is sent on `PUT /drives/<id>`. The device advertises
  `VIRTIO_BLK_F_FLUSH`; the guest negotiates it and its `flush`/`fsync` are honoured: Firecracker runs an `fsync`
  on the backing file, i.e. **on the zvol**. Each synchronous write of a box (a SQLite commit with
  `synchronous=full`, an ext4 journal commit) then costs a synchronous write on ZFS on the host: latency on
  fsync-heavy workloads, and load on the pool's ZIL/SLOG. What it costs here is **to be measured**:
  `scripts/bench/drive-cache.sh`.

The field is sent only when `writeback` is asked, as with `discard`: a Firecracker that does not know it is never
offered it. Firecracker's `PATCH /drives/<id>` (used to re-read a grown disk) has no `cache_type`, so nothing is
re-sent there. A box restored from a RAM snapshot keeps the cache type its device had when it was frozen (it is part
of the device state saved in the snapshot; not re-checked on a real machine yet): the setting reaches an existing box at
its next cold boot.

## Requirements

- Linux **x86_64** with **KVM** (`/dev/kvm`: bare metal, or a cloud VM with nested virtualization)
- **systemd**, cgroup v2
- **ZFS**: a pool of yours, or `--create-pool 100G` for one in a file (to try it)
- root, for the daemon (the VMMs themselves run unprivileged, each jailed)

Not macOS, not ARM — not yet.

## In this repository

| | |
|---|---|
| `src/engine/` | the engine: ZFS, the jailer, networks, the guest's init, snapshots, forks, builds — traced against `@opentelemetry/api` ([traces](https://sandbox.spunto.net/docs/tracing)) |
| `src/daemon/` | `spunto-sandboxd`: the engine behind a REST API on a unix socket ([openapi.yaml](openapi.yaml), also on https://sandbox.spunto.net/openapi.yaml) |
| `src/client/` | `@spunto/sandbox`, the TypeScript SDK |
| `src/cli/` | `sbx` |
| `guest/` | `sbx-agent`, the static Go binary in every box (exec, terminals, files, ports) — [protocol](guest/protocol.md) |
| `kernel/` | the guest kernel's config and its reproducible build |
| `busybox/` | the boxes' own busybox: its patch, config and reproducible build (GPL-2.0) |
| `growfs/` | what grows a box's filesystems to their disks, whatever its image has: one C file and its reproducible build |
| `docs/` | the site ([Spunto Boiler](https://boiler.spunto.net) on a Node server, `boiler start`): `cd docs && npm ci && npm run dev`. Its documentation is written in [Spunto CMS](https://cms.spunto.net) (the list « Doc Sandbox »), with the snapshot `docs/content/docs.json` as a fallback. Its home is `docs/components/home-page.tsx` (the design system's landing blocks) over `docs/lib/home.ts` (words, links, figures with their sources), checked by `docs/lib/home.test.ts` and at build |
| `video/` | the videos of [From zero](https://sandbox.spunto.net/docs/from-zero), in Remotion: `cd video && npm ci && npm run dev` |
| `install.sh` | the installer |

```sh
npm ci && npm test          # unit tests: the engine against a fake host, the agent for real
npm run build               # dist/: sandboxd.mjs, sbx.mjs, sbx-agent (needs Go), client.mjs, engine.mjs
scripts/up.sh && scripts/try.sh   # a throwaway GCP machine with KVM and ZFS, this tree installed on it
```

## License

[Apache-2.0](LICENSE). Built on [Firecracker](https://github.com/firecracker-microvm/firecracker).
