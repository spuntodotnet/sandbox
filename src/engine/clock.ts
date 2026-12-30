/**
 * The clock of a box. Nothing kept it: the init sets it once, from a time written in MMDS before the boot (so ~2 s
 * late), and from then on it runs on the TSC alone, which the host's own NTP correction does not reach — over a
 * second a day seen, 25 s on a box up for 19 days. Here a preamble of the bootstrap reads the host's clock through
 * `/dev/ptp0` (KVM's virtual PTP clock: no network, microseconds) and brings the box to it:
 *
 * - **at the boot**, before anything of the caller's runs: set at once, forward only;
 * - **then, every `SPUNTO_FC_CLOCK_SYNC` seconds**: slewed by the kernel (`adjtime`, 0.5 ms per second at most, so 25 s
 *   take 14 h). Never a jump, never backwards: a database sees a clock a little fast or slow, no more;
 * - **after a resume, once**: set at once, forward only, as at the boot. The init has just made its clock jump over the
 *   pause, to a time the host wrote before it: a busy box whose init ran late stayed as late (327 s seen, 2026-12-30:
 *   a week of slewing).
 *
 * A box whose clock something else keeps (chrony, ntpd, timesyncd: the kernel's `STA_UNSYNC` is off) is left alone.
 *
 * In the bootstrap, not in the init: the init is on every box's own disk, a change of it reaches new images only (and
 * unpacks them all again), where the bootstrap is the host's at every boot. It needs the image's perl (essential in
 * Debian and Ubuntu): busybox reads no PTP clock. Without it the box keeps the clock it had, and its log says so.
 */

/** Seconds between two looks, `SPUNTO_FC_CLOCK_SYNC`; 0, unset or anything else: off (the default). At least 60. */
export function clockSyncEvery(raw = process.env.SPUNTO_FC_CLOCK_SYNC): number {
  const v = (raw ?? "").trim()
  if (!/^[0-9]{1,6}$/.test(v)) return 0
  const n = Number(v)
  return n === 0 ? 0 : Math.max(60, n)
}

/**
 * `perl -e CLOCK_PERL set|slew`: how far the box's clock is from the host's (`+`: the box is behind), and what was done.
 * x86_64 syscalls by number (the only guests there are): 228 clock_gettime, 227 clock_settime, 159 adjtimex. No quote
 * of either kind that a single-quoted shell string would not take.
 */
export const CLOCK_PERL = [
  "sub keep { print qq(kept: @_\\n); exit 1 }",
  'open(my $f, "<", "/dev/ptp0") or keep("no /dev/ptp0");',
  "my $ptp = ((~fileno($f)) << 3) | 3;", // FD_TO_CLOCKID
  'sub at { my $b = "\\0" x 16; syscall(228, $_[0], $b) == 0 or keep("clock_gettime: $!"); unpack("q2", $b) }',
  // The box's clock before and after the host's: the closest pair of five says how far apart they are.
  "my ($off, $gap);",
  "for (1..5) {",
  "  my ($as, $an) = at(0); my ($ps, $pn) = at($ptp); my ($bs, $bn) = at(0);",
  "  my $g = ($bs - $as) * 1e9 + $bn - $an;",
  "  ($off, $gap) = (($ps - $as) * 1e9 + $pn - $an - $g / 2, $g) if !defined $gap || $g < $gap;",
  "}",
  'my $tx = "\\0" x 208;', // struct timex: modes at 0, offset at 8, status at 40
  'syscall(159, $tx) >= 0 or keep("adjtimex: $!");',
  'keep("something else keeps it") unless unpack("l", substr($tx, 40, 4)) & 0x40;', // STA_UNSYNC
  'my $s = sprintf("%+.3f s", $off / 1e9);',
  'if ($ARGV[0] eq "set" && $off > 0) {',
  "  my ($rs, $rn) = at(0); my $t = $rn + $off; my $c = int($t / 1e9);",
  '  my $b = pack("q2", $rs + $c, int($t - $c * 1e9));',
  '  syscall(227, 0, $b) == 0 or keep("clock_settime: $!");',
  '  print "$s: set\\n"; exit 0',
  "}",
  '$tx = "\\0" x 208; substr($tx, 0, 4) = pack("L", 0x8001); substr($tx, 8, 8) = pack("q", int($off / 1e3));', // ADJ_OFFSET_SINGLESHOT, in µs
  'syscall(159, $tx) >= 0 or keep("adjtimex: $!");',
  'print "$s: slewed\\n"; exit(abs($off) > 1e8 ? 2 : 0)', // 2: worth a line (over 0.1 s)
].join("\n")

/** Seconds between two looks at whether the box was resumed. */
const STEP = 10

/**
 * The preamble, `""` when it is off. The first part waits (some ms), the loop is detached. One loop per box, as
 * `idleReclaimOf`: a bootstrap started again finds it alive, and never sets the clock again (`clock.set`, on a tmpfs:
 * gone with the boot) — the caller's programs may be there by then. Lines in the bootstrap's log and on the console:
 * the first, one a resume, and one an hour at most while it is over 0.1 s off.
 *
 * A resume is seen by the time the init writes in `resumed-at` (`/proc/uptime`, frozen with the box). The init sets the
 * clock after that, from the old time: done first, our jump would be undone. It ends with `/etc/hosts` (`settle`), newer
 * then than `resumed-at`; four looks at most, for a pause so short that the two dates say nothing.
 */
export function clockSyncOf(every = clockSyncEvery()): string {
  if (!every) return ""
  return [
    "# spunto clock",
    "(",
    "B=/.spunto/busybox",
    "D=/run/spunto",
    "$B mkdir -p $D",
    'say() { echo "[spunto-clock] $1"; echo "[spunto-clock] $1" > /dev/console 2>/dev/null; }',
    `C='${CLOCK_PERL}'`,
    'if ! command -v perl > /dev/null 2>&1; then [ -e $D/clock.set ] || say "kept: no perl in this image"; : > $D/clock.set; exit 0; fi',
    'if [ ! -e $D/clock.set ]; then : > $D/clock.set; say "$(perl -e "$C" set 2>&1)"; fi',
    'if [ -s $D/clock.pid ] && o=$($B cat $D/clock.pid) && [ -n "$o" ] && kill -0 "$o" 2>/dev/null; then exit 0; fi',
    "(",
    "$B sh -c 'echo $PPID' > $D/clock.pid",
    "n=0; s=0; w=0; was=; { read was _ < $D/resumed-at; } 2>/dev/null",
    `while $B sleep ${STEP}; do`,
    "  at=; { read at _ < $D/resumed-at; } 2>/dev/null",
    '  if [ "$at" != "$was" ]; then',
    "    w=$((w + 1)); [ /etc/hosts -nt $D/resumed-at ] || [ $w -ge 4 ] || continue",
    '    was=$at; w=0; s=0; n=0; say "resumed: $(perl -e "$C" set 2>&1)"; continue',
    "  fi",
    `  s=$((s + ${STEP})); [ $s -ge ${every} ] || continue`,
    "  s=0",
    '  m=$(perl -e "$C" slew 2>&1); r=$?',
    `  if [ $r -eq 2 ]; then [ $((n % ${Math.max(1, Math.round(3600 / every))})) -eq 0 ] && say "$m"; n=$((n + 1)); else n=0; fi`,
    "done",
    ") &",
    ") < /dev/null >> /var/log/spunto-bootstrap.log 2>&1",
    "",
  ].join("\n")
}
