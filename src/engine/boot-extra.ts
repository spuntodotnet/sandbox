import { SandboxError } from "./types"
import { BOOTSTRAP_MAX } from "./growfs"

/**
 * A script a box runs at each cold boot beside its bootstrap (`setBootExtra`, BUG-120). A box's bootstrap is the one of
 * its create, for good: a platform that takes over boxes another one made could not have them start anything of its own
 * at a boot, short of making them again. Kept in the registry with the box, gone with it, and never in a copy of it.
 *
 * The bootstrap comes first: this one runs in the background, in a session of its own, from a file (a mistake in it is
 * its own, where a line that does not parse would have kept the whole bootstrap from starting), and a box with no room
 * for it boots without. How long it may take is the script's business: nothing here waits for it, nor stops it.
 */
export const BOOT_EXTRA_MAX = 4096

/** What it adds to the bootstrap. Once a boot: a bootstrap that exits is started again, and `/run` goes with the boot. */
export function bootExtraPreamble(script: string | undefined): string {
  if (!script) return ""
  return [
    "# spunto boot extra",
    "(",
    // No variable of its own: one the box's env has too would reach the script with our value, not the caller's.
    "/.spunto/busybox mkdir /run/spunto/boot-extra 2>/dev/null || exit 0",
    `/.spunto/busybox echo '${Buffer.from(script).toString("base64")}' | /.spunto/busybox base64 -d > /run/spunto/boot-extra/script || exit 0`,
    'echo "[spunto] boot extra: started" > /dev/console',
    "if command -v sh >/dev/null 2>&1; then /.spunto/busybox setsid sh /run/spunto/boot-extra/script",
    "else /.spunto/busybox setsid /.spunto/busybox sh /run/spunto/boot-extra/script; fi",
    'echo "[spunto] boot extra: exited $?" > /dev/console',
    ") < /dev/null >> /var/log/spunto-bootstrap.log 2>&1 &",
    "",
  ].join("\n")
}

/** `script` as asked, checked: `invalid` for a mistake, undefined for none (it takes away the one there is). `rest`: the bootstrap it joins. */
export function checkBootExtra(script: unknown, rest: string): string | undefined {
  if (typeof script !== "string") throw new SandboxError("script is a string: a shell script, or an empty one to take away the one there is", "invalid")
  if (!script.trim()) return undefined
  if (script.includes("\0")) throw new SandboxError("script holds a NUL byte", "invalid")
  const bytes = Buffer.byteLength(script)
  if (bytes > BOOT_EXTRA_MAX) throw new SandboxError(`script is ${bytes} bytes: ${BOOT_EXTRA_MAX} at most`, "invalid")
  if (!hasRoom(script, rest)) throw new SandboxError("this sandbox's bootstrap leaves no room for a boot script beside it", "invalid")
  return script
}

const hasRoom = (script: string, rest: string) => Buffer.byteLength(bootExtraPreamble(script) + rest) <= BOOTSTRAP_MAX

/** At a boot: what `checkBootExtra` measured may have grown since (a newer engine's own lines). The box boots without it then, and it is said. */
export function bootExtraFor(handle: string, script: string | undefined, rest: string): string {
  if (!script) return ""
  if (hasRoom(script, rest)) return bootExtraPreamble(script)
  console.error(`[firecracker] ${handle}: boots without its boot extra, no room for it in its bootstrap`)
  return ""
}
