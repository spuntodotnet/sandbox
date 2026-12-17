# Changelog

## Unreleased

- **Free page reporting at order 5.** Every box now boots with `page_reporting.page_reporting_order=5` on its
  kernel command line (the kernel's default is 9, 2 MiB blocks, which leaves a busy box's fragmented free
  memory resident on the host). `SPUNTO_FC_PAGE_REPORTING_ORDER` (0 to 10; 9 = the kernel's default) sets it.
  **Boxes already running keep their order until their next cold boot**; a box restored from a memory snapshot
  keeps the kernel line it was booted with. Skipped when `SPUNTO_FC_FREE_PAGE_REPORTING=0`.
- **Idle reclaim of the guest's page cache**, off by default: `SPUNTO_FC_IDLE_RECLAIM=<seconds>` starts, in each
  box that boots afterwards, a loop of the bootstrap's preamble that writes `1` to `drop_caches` when the box is
  idle (1-minute load < 0.10) and holds more than `SPUNTO_FC_IDLE_RECLAIM_MIN_MB` (512) of file pages.
- No change to the init (image hashes are unchanged).
