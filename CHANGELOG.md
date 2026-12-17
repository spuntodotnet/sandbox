# Changelog

## Unreleased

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
