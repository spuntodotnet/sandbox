import { execFile } from "node:child_process"
import { basename } from "node:path"

import { step, traced } from "./trace"
import { SandboxError } from "./types"

// ── Host commands ───────────────────────────────────────────────────────────

/** Tools whose first argument says what they do (`zfs clone`), and whose arguments hold no secret: kept on their span. */
const SPELLED = new Set(["zfs", "zpool", "systemctl", "systemd-run", "ip", "tc", "iptables", "udevadm", "mkfs.ext4", "blockdev", "fallocate", "snapshot-editor", "mount", "umount", "cp"])

/**
 * A command on the host: a span of its own inside an operation (`zfs clone`), never with a script's
 * or a URL's text. One that fails is not an error of its span: many are probes (`zfs list` of what
 * is not there, `iptables -C`) — a real failure is the error of the step that gave up on it.
 */
export function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<string> {
  if (!traced()) return exec(cmd, args, opts)
  const tool = basename(cmd)
  const spelled = SPELLED.has(tool)
  const sub = spelled && args[0] && !args[0].startsWith("-") ? ` ${args[0]}` : ""
  return step(`${tool}${sub}`, { "process.executable.name": tool, ...(spelled ? { "process.command_args": [tool, ...args] } : {}) }, () => exec(cmd, args, opts), { quiet: true })
}

/** `env`: added to the daemon's, for this child alone — never on its command line, never on its span. */
type RunOptions = { timeoutMs?: number; input?: string; env?: Record<string, string> }

function exec(cmd: string, args: string[], opts: RunOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout: opts.timeoutMs ?? 60_000, maxBuffer: 64 * 1024 * 1024, ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}) }, (err, stdout, stderr) => {
      if (err) reject(new SandboxError(`${cmd} ${args.join(" ")}: ${(stderr || err.message).trim().slice(-2000)}`))
      else resolve(stdout)
    })
    if (opts.input === undefined) return
    // A command gone before it read its input: EPIPE, which unheard would take the whole daemon down. Its exit code says what happened.
    child.stdin?.on("error", () => {})
    child.stdin?.end(opts.input)
  })
}
export const sh = (script: string, timeoutMs?: number) => run("bash", ["-o", "pipefail", "-ec", script], { timeoutMs })
export const ok = (p: Promise<unknown>) => p.then(() => true, () => false)
export const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

export const ms = (t0: number) => Math.round(performance.now() - t0)
