# Changelog

## Unreleased

- **A build that could not be fetched from its bucket, or sent there, says why.** When `zfs receive` stopped, its log said `write EPIPE` or
  `aborted`: it now says what `zfs` said. A download cut short is said as such.
  - Of what a bucket answers, only the status and S3's `<Code>` are in an error or a log, never the first words of its body.
- **A build goes to its bucket, and comes from it, by IPv4 when the bucket has an IPv4 address**, by IPv6 only when it has none, as the
  copies of a sandbox do since 0.8.11. A machine with no way out by IPv4 can no longer reach a bucket that has both kinds of address.
  - A part of a build that stands still, or that S3 refuses with `RequestTimeout` (a 400), a 408 or a 429, is sent again by a new connection, for up to
    10 minutes, where three attempts within seconds were all. The journal has a line for each attempt that failed.
  - A download that stands still for 5 minutes ends, and the build starts over from its recipe: it waited forever.
  - An upload no longer follows a redirection.

## 0.8.11

- **An export to a bucket gets over a connection that stands still.** S3 says so with a 400 (`RequestTimeout`), which was taken for a
  refusal: the export ended at once. Such a part is now sent again.
  - So is a part whose connection takes nothing for 3 s, or that has no answer 30 s after its last byte. Both waited 5 minutes.
    From the sixth attempt at a part, 20 s and 60 s: the network may simply be slow.
  - Always by a new connection, for up to 10 minutes a part, where three attempts within seconds were all. About 90 s when no connection
    can be made at all.
  - Exports and imports go by IPv4 when the bucket has an IPv4 address, by IPv6 only when it has none: uploads over IPv6 stalled on one
    provider's network, where IPv4 did not. A machine with no way out by IPv4 can no longer reach a bucket that has
    both kinds of address.
  - The error says which disk, and how much of the part was given to the kernel in how long. The journal has a line for each attempt that
    failed, with the bucket's IP address too, and whether the connection was new or reused.

## 0.8.10

- **A copy of a sandbox's disks can be sent to an S3 bucket, and a sandbox made from it, on another machine too**
  (`POST /v1/snapshots/{id}/export`, `GET` the same, `POST /v1/snapshots/import`, `snapshots.export`, `sbx snapshots export`,
  `engine.exportTemplate`, `templateExportStatus`, `importTemplate`). By signed addresses: the machine holds no key. The
  sandbox runs on meanwhile. An object per disk, its size and sha256 said by the export and checked by the import: one that is cut short,
  changed or not a disk never makes a snapshot, and leaves nothing behind.
  - `disks` of a snapshot of the disks says what each can take once sent (`maxBytes`): how many parts to sign.
  - `SPUNTO_FC_TRANSFER_MB_S` bounds what an export reads and an import writes a second (50 MB by default, `0` for no limit).
  - A sandbox made `from` an import that is not there, or not whole, is refused (`not_found`): never the plain image in its place.
  - The local copy stays until it is deleted. Deleted right after a create from it, the create has its disks all the same. The source's own
    snapshot goes with the copy and the last sandbox made from it: it stayed for good when the sandboxes outlived the copy.
- **A sandbox that dies as it starts is said dead, at once.** A call that waits for it (create, `start`, `fork`, `restart`, `update`)
  answers 502 with the reason within a few seconds. It waited for the agent to the end, 2 minutes (15 for a create or a
  fork), and a `restart` or an `update` could answer 200 for a sandbox already `stopped`.
  - Stopped or paused by someone during a `restart` or an `update`: 200 and `state` `stopped`, before its agent answers too.
  - Its agent alone missing, its kernel alive: waited for as before.
- **A host command that dies early no longer stops the daemon.** One gone before it read its input (the probe of a sandbox's
  agent), or a `zfs receive` or `zfs send` that failed while a build was still moving from or to its bucket: an error nobody
  listened to ended the process. It is now that command's failure alone.

## 0.8.9

- **`POST /v1/sandboxes?wait=false` answers at once**, as the docs said and as `start`, `stop`, `pause` and `fork` do. Only
  `wait: false` in the body was read; it still is.
- **A sandbox that exists can be changed, with one restart** (`sbx update`, `POST /v1/sandboxes/{id}/update`, `box.update`,
  `engine.update`): its variables (only those named, `null` takes one away), its size or its CPU and memory, more or less,
  its disks (at once, never smaller), its labels. Its disks' content stays. Its image cannot change.
  - Everything is checked first (bounds, memory, room in the pool, length of the env): a refusal leaves it running.
  - It does not boot with its new settings: it gets the old ones back and boots, `updateFailed` says why.
  - `sbx update --next-restart` (`apply: "next-boot"`) stops nothing: the next start after a stop applies it. `pending` in
    `sbx inspect` says what waits, `current` what it runs with: names of variables, never a value.
  - A paused sandbox is refused, unless its memory may be lost (`--drop-memory`). A resume never applies what waits. A
    fork or a snapshot has the settings in service.
  - `--dry-run` (`dryRun: true`, for `restart` too) looks at everything and does nothing: refused as the real call, or `restarting`
    as it would be. A yes holds no room: another sandbox may take the memory before the real call.
  - Refused for what the sandbox is doing, not for what was asked: 409 and a `reason`, `busy`, `paused` or `frozen` (`restart` too).
    The `code` is `invalid` all the same. Only these two calls answer so.
- **`sbx restart`** (`POST /v1/sandboxes/{id}/restart`, `box.restart`, `engine.restart`): a clean shutdown, then a boot.
  `describe` has a new `transition`, `restarting`.
- **The API's OpenAPI file is valid and whole**: every operation named, with its errors and the fields it really answers. It is
  on https://sandbox.spunto.net/openapi.yaml. A full disk pool is a 400 `invalid` there, as it always was, not a 409.
- **A pause starts sooner when another one is under way.** Its turn came once the box before it was off; it now comes as
  soon as that box's memory is written. What follows, a `zpool sync` then the end of its process, writes none of that memory
  and takes many seconds on busy disks.
- The journal says how long each step of a pause took, at the end of its `… snapshot in … ms` line:
  `; steps: prepare 90 ms, limit 15 ms, write 640 ms, merge 210 ms, unlimit 12 ms, sync 1450 ms, end 80 ms`.

## 0.8.8

- **A pause can be kept from freezing the other boxes for seconds: one at a time, its writes bounded.** A pause writes the box's memory twice on the disks all
  the boxes share, and ZFS kept their reads waiting: no network, no answer from the metadata service meanwhile. Pauses
  now go one at a time, and `SPUNTO_FC_PAUSE_WRITE_MB_S` bounds what each writes a second (off by default: see the README).
  - A box that waits for its turn still runs. A start gives it back at once, as it was, never paused; a stop or a destroy
    does not wait either. No pause waits more than 10 minutes.
  - A start asked for while the box's memory is being written lifts that bound for the rest of its pause.
  - A start refused for lack of memory says in its journal line how many pauses were waiting. Without that bound, it also
    lets the next one go at once, two at a time at most.
  - A start asked for while a box whose memory could not be saved is shutting down waits for that, then boots it.
  - The journal says how much each pause wrote, how fast, and how long it waited, at the end of its `… snapshot in … ms` line.

## 0.8.7

- **A start refused for lack of memory leaves a line in the journal** (`sbx-… refused (kind "sandbox",
  8192 MB of RAM, reserve counted): not enough memory…`). Only its caller knew.
- Two images unpacked at the same time no longer write `could not prune the image…` to the journal: their clean-up ran
  twice at once, and the second one found the disk already gone.
- **A create no longer fails when the machine's disks are very busy** (`/dev/zvol/… did not appear`). The engine waited 5 s
  for the device of a new disk; it now waits 30, and says so in the journal past 5.
- **A box that exists can be given another bootstrap** (`setBootstrap`, in the engine only), for its next cold boot: a
  platform can update its agent there without making the box again. The one of its create is kept and can be brought
  back (`original: true`), only while the box is stopped and has not been started since the caller looked:
  `describe` now says how many `starts` it had.

## 0.8.6

- **A sandbox someone waits in front of no longer waits behind the others when the machine is full**
  (`cloud.interactive: "1"`). For the memory it goes with the services: the reserve is not asked of it, and it is killed
  after the other sandboxes. `start` now takes `labels`, added to those the box has, so that an existing box can get it;
  `"0"` takes it back.

## 0.8.5

- **When the machine runs out of memory, databases go last.** The kernel killed the biggest box, whatever it was. The
  engine now ranks them by their `cloud.kind` label: builds and tests first, then sandboxes and jobs, then services, databases
  last. A box labelled `cloud.restartable: "1"` (a CI runner) goes with the first ones. Running boxes get their rank
  when the daemon starts, the others at each start. A box can still be killed at its own memory limit.
- **A machine can keep memory free for its services and databases** (`SPUNTO_FC_ADMIT_RESERVE_MB`, off by default).
  Below that reserve, sandboxes, jobs, builds and tests are refused (`capacity`, "not enough memory…"), and the others still
  start. A box started in the last 10 minutes counts for half of its RAM, even if it has not used it yet: many starts
  in a row no longer all see the same free memory.
- `SPUNTO_FC_ADMIT_FLOOR_MB` (off by default): the free memory a new service or database needs. Not asked of one that
  starts again, nor of a create with `replaces: true`.
- `checkRoom` takes `labels` and `replaces`, as `create` does. `info` gives `memoryReserveMb` and `memoryFloorMb` when
  they are set.
- A box labelled `cloud.kind: test` (the tests of a pull request) can wait, as a job or a build: it is also paused
  among the first when the pool is nearly full, on a machine with two tiers.

## 0.8.4

- **The host's journal keeps its history on a machine with many sandboxes.** Each sandbox runs as a user of its own, so
  journald opened a file for each and, past its limit of 100, deleted everything older than the last rotation. The
  installer now sets `SplitMode=none` and `SystemMaxFiles=1000` (`journald.conf.d/50-spunto-sandbox.conf`) and restarts
  journald; sandboxes keep running. A user of the host without the `adm` or `systemd-journal` group no longer reads
  their own lines with `journalctl`.
- A box with one disk no longer writes `can't open /sys/class/block/vdb/size` to the journal every second (systemd 253
  and later; from the box's next start).

## 0.8.3

- **A box that has used all of its RAM and writes a lot to its disk is no longer killed.** The host's cache of its
  writes counts in the limit of its unit (its RAM and 256 MB), and there was nothing below that limit to slow it down.
  A `MemoryHigh` 128 MB lower now makes it wait for its disk. The pause of such a box could end the same way, and lose
  its processes: its RAM is a file the VMM writes. Boxes get the limit at their next start. Above 8 GB of RAM both
  limits also grow a little, for the page tables.
- The message of a killed box says which limit was reached: its own, or the one of `vms.slice`. It always blamed the
  second.

## 0.8.2

- **A box being paused keeps its processes when the daemon restarts at that moment.** Its memory was saved, but the
  registry said so only once its VMM had gone: a daemon stopped in between left a box that booted from its disk. It is
  now written before, and the next daemon finishes the pause.
- **A box that was resumed late gets the right time within a minute** (`SPUNTO_FC_CLOCK_SYNC`). The guest's init sets
  the clock at a resume to a time read before it; a busy box, whose init ran minutes later, stayed minutes late, and
  slewing took days. The clock loop now sets it once after each resume, forward only. It needs perl in the image, and
  is there from a box's next cold boot.

## 0.8.1

- **A box whose env has a variable named `B` or `SH` starts.** The guest's init has variables of these names, and the
  box's took their place: it was `running` with its bootstrap never started. `AGENTPID`, `AGENTSIG` and `RESUMED` sent
  the agent's files elsewhere, and an `IFS` with a `/` kept an image without a shell from starting. Programs in the box
  get the values as given (but `IFS`, which no shell takes from its environment). The init is not changed: no image is
  unpacked again, and a box already there is fixed at its next cold boot (not at a resume from a pause).
- What launches the guest agent (`sandboxd`) and the script of `setBootExtra` no longer changes a variable of the box's
  env that has the name of one of its own (`B`, `D`, `S`, `v`…). For `sandboxd`, in the boxes made from now on.

## 0.8.0

- **A box deleted for good takes its volumes with it, even when the box itself is gone already.** A rebuild destroys
  the box keeping its volumes, then makes it again. When that create was refused (the pool full), a later `destroy`
  found no box, answered done, and the volumes stayed on the machine with nothing to find them. A `destroy` with
  `sandboxId` and without `keepVolumes` now takes them. A caller that only repairs something must say `keepVolumes`.
- **A box can be given a script to run at each cold boot, beside its own bootstrap** (`setBootExtra`, in the engine
  only). For a platform that takes over boxes another one made: their bootstrap is the one of their create, for good.
  It runs in the background, once a boot, and never holds the bootstrap back. 4096 bytes at most; an empty one takes it
  away. A box made again, or a copy, does not have it.

## 0.7.0

- **A snapshot of the disks alone has what the box just wrote.** With `sandboxd`, a file written some seconds before
  could be there, empty: it was still in the guest's memory. The guest now runs `sync` first, 10 s at most. One that
  does not answer is copied all the same, and the answer says so (`synced: false`).
- **Breaking: a box has one disk unless it asks for more.** A create with no `volumes` used to add a 20 GB disk on
  `/workspace`. It now makes the system disk alone, and `/workspace` is a folder on it: it goes with the box. A new
  `small` or `default` box has 40 GB in all, where it had 40 and 20 (20 GB for `nano` and `micro`, 50 for `large`, 60
  for `xlarge`); to give it more, grow `root`. For a disk that outlives a rebuild, ask for a volume with
  `persist: "keep"`. The boxes there are keep their disks, and so does a box created again with a `/workspace` still on
  the machine. `SPUNTO_FC_SINGLE_DISK_DEFAULT=0` brings the former default back, per machine.
- **Breaking: `grow` takes one disk by its name, `{ disk, gb }`.** `rootGb` and `workspaceGb` are refused, with what to
  write instead, and gone from the answer: read `disks.root` and `disks.workspace`. `grow` with neither still only
  says the sizes, now on a full pool too.
- **A create is refused when ZFS cannot say whether the box's `/workspace` is on the machine**, rather than made
  without it.
- **Two creates of one box at once make one box.** Both passed the check that the box is not there; the second took
  the first's place, failed on its disk (`dataset is busy`), and left the first's VMM running, known to nobody, on a
  network the engine then gave to another box, whose create failed. The same create twice now has one answer, that box.
  One that asks for another image is refused, while that box is made and after: it used to be answered as done. The
  same goes for two builds of one recipe.
- **A create that fails stops what it started** at once, rather than at the next create or destroy of the box.

## 0.6.16

- **A busy box answers as soon as it is resumed.** The guest scheduler's clock was moved over the time a box had been
  paused, and programs busy at the pause could keep all the others from running: no agent, no network, for several
  minutes at times. That clock now goes on from where it was. The box's date is still set right at the resume.

## 0.6.15

- **A box's system disk gives all of its size, whatever the image.** An image's disk is made at 10 GB and grown to the
  box's size; the filesystem on it followed with the image's perl, python3 or resize2fs, so an image with none of them
  (Alpine, distroless) kept 10 GB, at a boot as after a `grow`. A small static program of the engine's own (`growfs/`,
  built reproducibly, carried by the engine) now asks the guest's kernel for it, at the boot and each time a disk is
  resized: the system disk and every volume, while they are mounted, never down. The boxes there are get it at their
  next cold boot; one resumed from its memory, at the cold boot after. It holds no boot back: a line of the box's
  console says what it grew, or could not, with both sizes. `SPUNTO_FC_GUEST_GROWFS=0` turns it off. A box whose
  own bootstrap is close to the longest the guest can start (over about 118 kB) goes without, with a line in the
  journal. No image is unpacked again.
- **Destroying a box left out of the busybox list no longer stops the others from getting it.** A `!<id>` in
  `/var/lib/spunto-fc/guest-busybox` that is no box here is ignored, with a `WARNING` in the journal; it refused the
  whole list. A typo there leaves nobody out, so read the journal after changing the list. A line that is not an id
  still refuses all of it.
- **A box cut short just after it was made answers again at its next start** (`sandboxd`). Its agent, kept on its disk,
  could be left empty by a host that lost its power, and `sbx start` waited for ever. The agent is written for good
  before it is used, and checked at every start: a damaged one is taken again from the host. For the boxes made from
  now on.
- **A box and its copy can be destroyed at the same time.** The first one's destroy could fail on a copy that had just
  gone (`cannot promote …: dataset does not exist`); it stayed in error until it was tried again.
- **A registry that cannot be read is an error, not an empty machine.** On any error reading
  `/var/lib/spunto-fc/registry.json`, the engine went on as if it had no box: each was `missing`, a destroy answered
  yes, and the next write replaced the file. Every operation now fails and says so until the file is repaired; the
  boxes that run go on. The registry of the write before is kept beside it, as `registry.json.prev`. No file at all,
  nor a `registry.json.prev`, is still a new machine.

## 0.6.14

- **A box's own busybox can be brought up to date.** The one in `/.spunto/busybox` is what `wget https://…` is in an image
  without a wget of its own, and servers that no longer sign with SHA-1 (Go's TLS) refused it. The new one is the same
  busybox 1.35.0 with that one thing fixed (`busybox/`, built reproducibly, published with its source). Nobody gets it
  unless `/var/lib/spunto-fc/guest-busybox` says so: a handle or an id per line, `*` for every box, `!<id>` for never. A
  mistake in the list, or a `!<id>` that is no box here, refuses all of it, and the journal says why. It is swapped in at
  a box's next cold boot, whole or not at all, and the old one stays beside as `busybox.old`; a box resumed from its
  memory keeps its own. Whatever goes wrong, the box boots with the one it has. No image is unpacked again.
  `SPUNTO_FC_GUEST_BUSYBOX=0` turns it off.
- **The guest kernel is Linux 6.18.71** (6.18.55 until now), the same configuration. A box gets it at its next cold
  boot. One paused with its memory under the old kernel is loaded, shut down cleanly and booted on the new one at its
  next start: its disk is intact, its programs start over, once. A fork or a memory
  snapshot of a box still on the old one starts from its disks. `SPUNTO_FC_KERNEL_VERSION=6.18.55-s2` keeps a machine on
  the old kernel, and every start of the daemon says which one it uses.
- **An image that could not be unpacked leaves no disk behind.** The disk a failed unpack had just made stayed until
  the same image was asked for again, and the pruning, which goes by the records, never saw it. It is destroyed at
  once now; the error is still the unpack's. One left by an earlier version stays.

## 0.6.13

- **An image nothing uses goes after 30 days**, the only one of its repository too: until now the newest one stayed
  for good. A use is a box or a build made from it, or anything still a clone of it, so an image with clones never
  goes. For the images already there the last use is not known: their 30 days start at the first look after the
  upgrade. One that went is pulled and unpacked again when it is asked for: a slower first start, and its registry
  must still have it. `SPUNTO_FC_KEEP_UNUSED_IMAGE_DAYS` sets the days, `0` keeps them for good.
  `SPUNTO_FC_PRUNE_DRY_RUN=1` lists what would go, and the day of those to come.
- **An image or a build whose disk is not there any more is forgotten** with one line in the journal, a day
  after its last use at the earliest. Only when ZFS says it does not exist, and not while a job works on it.
- **A line of the pruning says more**: the size of the image or the build, and when it was last used.
- **A disk ZFS was too busy to open is tried again.** `mkfs.ext4` failed with `Unknown code B 0` when ZFS had much to
  do, and the box, the build, the image or the volume being made failed with it.

## 0.6.12

- **A box's clock can follow the host's.** `SPUNTO_FC_CLOCK_SYNC=300` (seconds between two looks, 60 at least; unset or
  `0`: off, as before). Until now it was set once at the boot, ~2 s late, then drifted by a second a day or more. At
  the boot it is set to the host's before the bootstrap runs; from then on it is slewed, 0.5 ms per second at most:
  never a jump, never backwards. Read from `/dev/ptp0`, no network. A clock something else keeps (chrony, ntpd) is
  left alone. In the bootstrap, not in the init: no image is unpacked again, and a box already there has it at its
  next boot. The image needs `perl` (Debian and Ubuntu have it; Alpine does not): without it nothing changes, and the
  box's log says so.

## 0.6.11

- **A build nothing uses goes after 30 days**, the newest of its base image too: until now that one stayed for good,
  even for a recipe nobody runs any more. A use is a box made from it, or anything still a clone of it, so a build
  with clones never goes. For the builds already there the last use is not known: their 30 days start at the first
  look after the upgrade. A box that asks for one that went boots the plain image, with `ignoredFrom`, as for any
  build gone from the machine. `SPUNTO_FC_KEEP_UNUSED_BUILD_DAYS` sets the days, `0` keeps them for good.
  `SPUNTO_FC_PRUNE_DRY_RUN=1` lists what would go, and the day of those to come.
- **A box the pool panic holds says so.** `describe`, `GET /v1/sandboxes` and the client have `frozen: "pool_full"` and
  `frozenAt` for as long as it is paused, `detail` says it resumes on its own, and `sbx ls` shows it. `state` is still
  `running`: a caller that starts whatever is not running does nothing to it. A `start` wakes nothing and answers at
  once, with `frozen`: `sbx start` waited 30 s and more for an agent that cannot answer. Until now only the host's
  journal told.
- **The panic's lines name the boxes** it pauses and resumes: the handle, and the name of the box.

## 0.6.10

- **The pool panic can pause in two tiers: what can wait first, production last.** `SPUNTO_FC_PANIC_FIRST_POOL_FREE_PCT`
  is the share of the pool free under which the boxes whose label `cloud.kind` is `job`, `build` or `sandbox`, and the
  builders of `build`, are paused. The others — `service`, `database`, no label, a kind not known — are paused under
  `SPUNTO_FC_PANIC_POOL_FREE_PCT` only. Unset: one tier, as before, builders left alone. A value that is not a share of
  the pool, or not above the panic, is no first tier, with a warning at the start. Keep it under the reserve
  (`SPUNTO_FC_MIN_POOL_FREE_PCT`), or a box just let in is paused at once.
- **The second tier resumes first**, the first tier at a later look, if the room is still there. The first tier has a
  threshold of its own, `SPUNTO_FC_PANIC_FIRST_RESUME_PCT` (unset: the reserve, a point above the first tier's
  threshold at least), never under the second's. `SPUNTO_FC_PANIC_MIN_PAUSE_SEC` counts from each box's own pause.
- **A paused builder's time does not count** towards the 2 h a recipe may take.
- **Every look of a panic pauses what is not paused yet**: a box started, resumed or made since, and one whose pause
  failed. Until now nothing more was paused as long as one box was. The others keep the time of their pause.
- **A snapshot or a fork no longer wakes a box the panic holds**, and a box the panic lets go of during its snapshot
  resumes once the snapshot is taken. A paused box stopped then started at once is no longer taken for paused.
- **A fork is refused under the reserve, like a new box** ("the machine's disk pool is nearly full", `invalid`),
  before its source is paused; a member's model (`fork({ model: true })`) too.
- `SPUNTO_FC_PANIC_DRY_RUN=1` says what each tier would pause.
- **A VMM that does not answer no longer holds up the panic.** A look waits 3 s at most for each box, to pause it or to
  resume it, then goes on; until now it waited up to a minute, and so did the next look. The request itself goes on: a
  late answer is recorded when it comes, and the box resumes like the others. Nothing more is asked of that box
  meanwhile; a request that fails is made again at the next look. Said once per box, not at every look.
- **A pool with 0 bytes free is a full pool, no longer an unknown one.** At 0 the panic did not pause, looked every 30 s
  only, new boxes, forks and grows were let in, RAM was written into the pool, and `poolFreeGb` was absent. Now the
  boxes are paused, the looks are close, those operations are refused, a pause of a box shuts it down instead of saving
  its RAM, `POOL LOW` is said and the pruning turns aggressive, and `poolFreeGb` is 0. An answer of `zfs` that is not a
  number is still unknown, and changes nothing. The span attribute `zfs.pool.free_bytes` is absent then, no longer 0.

## 0.6.9

- **The pool panic looks every 5 s once the pool is low** (under `SPUNTO_FC_POOL_ALERT_PCT` free, or with boxes
  paused), every 30 s otherwise as before; the first look comes 5 s after the daemon's start. `SPUNTO_FC_PANIC_WATCH_SEC`
  (default 5) sets the close interval. A look starts only once the one before is over, and one that fails does not stop
  the next.
- **The pool panic pauses, and resumes, 16 boxes at a time** rather than one after the other: a box keeps writing until
  its own pause. One that does not answer no longer holds up the others.
- **`SPUNTO_FC_PANIC_RESUME_PCT`**: the share of the pool free above which the paused boxes resume, on its own rather
  than at the reserve of the new boxes. Always above `SPUNTO_FC_PANIC_POOL_FREE_PCT` (a value at or under it is that one
  plus a point, with a warning). Unset: the reserve, as before. `SPUNTO_FC_PANIC_MIN_PAUSE_SEC` applies either way.
- **Raising `SPUNTO_FC_MIN_POOL_FREE_PCT` no longer makes the pruning aggressive up to twice its value.** The reserve's
  share counts double up to 10 % of the pool only (what the default 5 % gives): with a reserve of 10 %, the `POOL LOW`
  line and the aggressive pruning start under 10 %, not 20 %. Never under the reserve itself. Nothing changes with
  the defaults, nor with a reserve of 5 % or less.
- **A build is refused under the reserve, like a new box** ("the machine's disk pool is nearly full", `invalid`). Until
  now only the fetch of a build from the bucket was, and it then fell back to running the recipe on the full pool.
  A build already made is still given back, and a box made again over a disk it already has is still accepted.

## 0.6.8

- **A destroy that gave up on a busy zvol is taken up again within the minute.** A box whose `zfs destroy` said
  "dataset is busy" for 5 s stayed `destroying` with its disks until the next start of the daemon (2026-12-21: a CI
  box, 40 GB of root and 20 of workspace, busy at 00:49, free by 01:08). The busy retry of a box's disks now lasts a minute (a quarter
  of a second, then two), and a sweep every minute (`sweepDestroying`) runs the destroy again of a box that stays
  `destroying` with its error. One whose destroy is going on (no error) is left alone. Nothing else changes: the
  same `removeVm`, the same disks.

## 0.6.7

- **A box whose only volume is `workspace` (with a size) can be RAM-snapshotted, forked and archived**, as a box from
  before volumes can. It has the same layout — `ws/<sandboxId>` as the first drive — so `snapshot`, `fork` and `archive`
  take it as they take that one, and the templates they make carry its `volumes` (a box from them has the same
  `workspace` volume, cloned, never made empty). Until now they refused any box with `volumes`, so a platform that
  sends `workspace` as a named volume (`{ name: "workspace", size, mount: "/workspace", persist: "keep" }`) instead of
  the implicit one would have lost them. A box with other data volumes still refuses the three, as before.

## 0.6.6

- **A box with no data disk (`volumes: []`) can be RAM-snapshotted, forked and archived.** `snapshot`, `fork` and
  `archive` took only boxes from before volumes, and refused every box with `volumes` — `[]` included. They now
  refuse only a box with data volumes; one with the system disk alone takes the system disk alone: its freeze
  snapshots `<vm>-root`, its fork and snapshot templates carry `volumes: []` (so a box from them has no workspace
  either), and its archive holds `root` — `targets.ws` is no longer required, and `archive.ws` is absent. A
  template of a box with two disks stays a two-disk template: `volumes: []` with `from` is still refused
  (`invalid`), never a conversion. Boxes with data volumes still refuse the three, as before.

## 0.6.5

- **`engine.list({ compact: true })`** (the operator's `list`, `ctl list`): `{ at, vms }` only, one short line per
  box — `handle`, `sandboxId`, `name`, `state`, `registryState`, `size`, `memoryMib`, `cpus`, `image`, `createdAt`,
  `labels` — with no templates, images, builds or env. `state` is the real one: a box the registry holds `running`
  whose systemd unit is stopped (`systemctl stop`, a crash) is `stopped`, like `describe`; `registryState` is what the
  registry says. A read: nothing is written. Without the option the answer is unchanged. For a platform that wants to
  cross the machine's boxes with its own: the daemon passes `{ compact: true }` through its `list` operation.
- **`SPUNTO_FC_DRIVE_CACHE=unsafe|writeback`** (default `unsafe`): the `cache_type` of the writable drives at cold
  boot. `unsafe` sends nothing (as before: Firecracker's `Unsafe`, no `VIRTIO_BLK_F_FLUSH`, the guest's fsync is
  ignored); `writeback` sends `"cache_type":"Writeback"` on `PUT /drives/<id>`: the guest's flush/fsync are honoured
  and each one is an fsync of the zvol on the host (synchronous-write latency on ZFS: to be measured, nothing
  measured yet). Unknown value: `unsafe` plus a warning. Not sent by `PATCH /drives` (Firecracker's PartialDrive
  has no such field) nor to the image unpacker's drives. A box restored from a snapshot keeps the cache type frozen
  in it. `scripts/bench/drive-cache.sh` compares both settings on a KVM host (not run yet).

## 0.6.4

- **Host info** (`GET /v1/host`, `firecrackerHostInfo`): `vmsSliceMaxMb`, the ceiling of `vms.slice` (`MemoryMax`)
  in MiB, whole number (124554051584 bytes → 118784). **Absent** (neither 0 nor null) when the ceiling is
  `infinity`, unset or unreadable. Optional and additive, next to `vmsSliceMemoryMb`, `vmsSliceRamMb`,
  `memAvailableGb` and `oomKills`.
- **Idle reclaim says what it does.** Each effective pass of the guest's reclaim loop (`SPUNTO_FC_IDLE_RECLAIM`;
  not each look) writes one line, to the box's serial console and to its `/var/log/spunto-bootstrap.log`:
  `[spunto-reclaim] box=<hostname> freed=<n>MiB file_before=<n>MiB file_after=<n>MiB took=<n>ms`. The figure is
  `Active(file)+Inactive(file)` of `/proc/meminfo` (not `Cached`, which counts tmpfs/shm that a drop cannot free),
  read before and after the drop; `took` is the `drop_caches` write, from `/proc/uptime` (10 ms resolution). On
  the host the console is the journal of the unit: `journalctl -u spunto-fc-<handle>` (the daemon's logs).
  Applies to boxes that boot (or cold-start) after the upgrade: the loop is in the bootstrap's preamble.
- **Reclaim: recommended value.** The default stays **off** in the code. Recommended: `SPUNTO_FC_IDLE_RECLAIM=600`
  (a look every 10 min; floor and cooldown unchanged). Measured on the Strasbourg machine with it on: the anon
  memory of `vms.slice` went from 114.6 to 96.8 GB, with no new OOM kill.
- To read the memory fields together: `vmsRssGb` (and `vmsSliceMemoryMb`) is the slice's occupation as
  `MemoryCurrent` reports it, page cache included; `vmsSliceRamMb` is the occupation without the slice's own
  droppable cache (what the boxes really hold), so `vmsSliceRamMb` ≤ `vmsSliceMemoryMb`.

## 0.6.3

- **An OOM kill is said.** `describe` (and the daemon's sandbox view) of a box whose VMM the kernel killed gives
  `reason: "oom_killed"` and `reasonAt` (ISO time the unit ended), next to the unchanged `state: "error"`, `exit`
  and `detail`; kept in the registry like `died`, cleared by a start or a stop. Read from the unit's end record
  (`exited.sh` now also writes the unit cgroup's `oom_kill` from `memory.events`, a fourth field; old records
  still parse): only on a proof, `Result=oom-kill` or a non-zero `oom_kill` in the unit's own cgroup (new with
  each unit, so non-zero means it rose during its life). A SIGKILL / exit 137 alone is no proof (`kill -9` by
  hand, systemd's SIGKILL after a stop's timeout): it stays `state: "error"` with `exit`/`detail`, without
  `reason`. A stop, pause or destroy asked for never leaves a record (`reason` and `died` absent). Clients that
  ignore the fields keep working.
- **Host info** (`GET /v1/host`, `firecrackerHostInfo`): `memAvailableGb` (`MemAvailable`), `vmsRssGb` (memory of
  `vms.slice`, the admission's own measure) and `oomKills` (`oom_kill` of `vms.slice/memory.events`: kills since
  the slice exists, i.e. the machine's boot). All optional scalars, absent when unreadable.
- No change to the init (image hashes are unchanged). The idle page-cache drop of the guest already exists
  (`SPUNTO_FC_IDLE_RECLAIM`, 0.6.2).

## 0.6.2

- **Free page reporting at order 5.** Every box now boots with `page_reporting.page_reporting_order=5` on its
  kernel command line (the kernel's default is 9, 2 MiB blocks, which leaves a busy box's fragmented free
  memory resident on the host). `SPUNTO_FC_PAGE_REPORTING_ORDER` (0 to 10; 9 = the kernel's default) sets it.
  **Boxes already running keep their order until their next cold boot**; a box restored from a memory snapshot
  keeps the kernel line it was booted with. Skipped when `SPUNTO_FC_FREE_PAGE_REPORTING=0`.
- **Idle reclaim of the guest's page cache**, off by default: `SPUNTO_FC_IDLE_RECLAIM=<seconds>` starts, in each
  box that boots afterwards, a loop of the bootstrap's preamble that writes `1` to `drop_caches` when the box is
  idle (1-minute load < 0.10), holds more than `SPUNTO_FC_IDLE_RECLAIM_MIN_MB` (512) of file pages and has under
  32 MiB of `Dirty`+`Writeback` (no `sync`: `drop_caches=1` frees clean pages only). After each drop it waits
  `SPUNTO_FC_IDLE_RECLAIM_COOLDOWN` seconds (default 1800; a CI job between two steps looks idle). One loop per
  box: its pid is in `/run/spunto/reclaim.pid`, and a bootstrap that restarts by itself finds it and starts
  none. It logs a line at start and one per drop (cache size, load) in `/var/log/spunto-bootstrap.log`; a
  missing `/proc` skips a look, never ends the loop. **A box restored from a snapshot keeps its old page
  reporting order and its loop as it was.** `scripts/e2e/memory-and-disks.sh` checks it on a real machine.
- No change to the init (image hashes are unchanged).
