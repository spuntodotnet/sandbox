/** `mkfs` on a zvol ZFS was too busy to open: tried again, on that answer only. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"

const host = vi.hoisted(() => ({ commands: [] as string[], answers: [] as string[] }))
vi.mock("node:child_process", async (orig) => ({
  ...(await orig<typeof import("node:child_process")>()),
  // One answer per command: what it says on stderr, "" for a success.
  execFile: (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, out: string, errOut: string) => void) => {
    host.commands.push([cmd, ...args].join(" "))
    const said = host.answers.shift() ?? ""
    setImmediate(() => cb(said ? new Error("failed") : null, "", said))
    return {}
  },
}))

const zvols = mkdtempSync(join(tmpdir(), "fc-mkfs-"))
process.env.SPUNTO_FC_ZVOL_DIR = zvols
const { mkfs } = await import("../src/engine/zfs")

const disk = "default/spunto/images/x"
mkdirSync(join(zvols, "default/spunto/images"), { recursive: true })
writeFileSync(join(zvols, disk), "")
// As the machine said it, 2026-12-23.
const busy = `${zvols}/${disk}: Unknown code B 0 while setting up superblock`

describe("mkfs on a disk just made", () => {
  beforeEach(() => {
    host.commands = []
    host.answers = []
    vi.spyOn(console, "warn").mockReset().mockImplementation(() => {})
  })

  it("is tried again when ZFS was too busy to open the disk, and says so", async () => {
    host.answers = [busy, "mkfs.ext4: Unknown error 512 while trying to determine filesystem size", ""]
    await mkfs(disk, "workspace", ["-m", "0"], [1, 1, 1])
    expect(host.commands).toEqual(Array(3).fill(`mkfs.ext4 -q -F -m 0 -L workspace ${zvols}/${disk}`))
    expect(vi.mocked(console.warn).mock.calls.map(([l]) => l)).toEqual([
      `[firecracker] ${disk}: ZFS too busy to open it, mkfs tried again in 1 ms (1/3)`,
      `[firecracker] ${disk}: ZFS too busy to open it, mkfs tried again in 1 ms (2/3)`,
    ])
  })

  it("gives up after the last wait, with what mkfs said", async () => {
    host.answers = Array(9).fill(busy)
    await expect(mkfs(disk, "spunto-root", [], [1, 1])).rejects.toThrow("Unknown code B 0")
    expect(host.commands.length).toBe(3)
  })

  it.each(["Input/output error while writing out and closing file system", "No space left on device", "Unknown code B 01", "Unknown code ____ 5"])("never on another error: %s", async (said) => {
    host.answers = [said]
    await expect(mkfs(disk, "spunto-root", [], [1, 1])).rejects.toThrow(said)
    expect(host.commands.length).toBe(1)
    expect(console.warn).not.toHaveBeenCalled()
  })
})
