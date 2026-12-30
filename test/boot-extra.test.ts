import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { BOOT_EXTRA_MAX, bootExtraPreamble, checkBootExtra } from "../src/engine/boot-extra"
import { BOOTSTRAP_MAX } from "../src/engine/growfs"
import { _test } from "../src/engine"

describe("a box's boot extra", () => {
  /** The preamble before a bootstrap, by a real shell: `run` is one start of the bootstrap, `boot` empties /run. */
  const box = (script: string) => {
    const dir = mkdtempSync(join(tmpdir(), "extra-"))
    writeFileSync(join(dir, "bb"), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 })
    mkdirSync(join(dir, "run"))
    const src = bootExtraPreamble(script).replaceAll("/.spunto/busybox", `${dir}/bb`).replaceAll("/run/spunto", `${dir}/run`)
      .replaceAll("/dev/console", `${dir}/console`).replaceAll("/var/log/spunto-bootstrap.log", `${dir}/log`)
      .replaceAll(`> ${dir}/console`, `>> ${dir}/console`)
    const run = () => execFileSync("sh", ["-c", `${src}echo bootstrap`], { encoding: "utf8", timeout: 10_000, env: { ...process.env, B: "box", D: "box", S: "box", OUT: join(dir, "out") } })
    const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "")
    const until = async (fn: () => boolean) => { for (let i = 0; i < 200 && !fn(); i++) await new Promise((r) => setTimeout(r, 10)); expect(fn()).toBe(true) }
    return { run, read, until, exited: () => until(() => read("console").includes("exited")) }
  }

  it("runs once a boot, beside the bootstrap, whatever is in it", async () => {
    const script = `cat > "$OUT" <<'EOF'\nit's "quoted" $HOME \`x\` é\nEOF\necho said\nexit 3`
    const b = box(script)
    expect(b.run()).toBe("bootstrap\n")
    await b.exited()
    expect(b.read("out")).toBe(`it's "quoted" $HOME \`x\` é\n`)
    expect(b.read("log")).toBe("said\n")
    expect(b.read("console")).toBe("[spunto] boot extra: started\n[spunto] boot extra: exited 3\n")
    // The bootstrap exits and is started again: not a second time.
    expect(b.run()).toBe("bootstrap\n")
    await new Promise((r) => setTimeout(r, 200))
    expect(b.read("log")).toBe("said\n")
  })

  it("gives the script the box's own env, whatever its names", async () => {
    const b = box('echo "$B $D $S" > "$OUT"')
    b.run()
    await b.exited()
    expect(b.read("out")).toBe("box box box\n")
  })

  it("never holds the bootstrap back: a script that does not parse, one that does not end", async () => {
    const broken = box("if then ( ' fi")
    expect(broken.run()).toBe("bootstrap\n")
    await broken.exited()
    const t = Date.now()
    expect(box("sleep 3").run()).toBe("bootstrap\n")
    expect(Date.now() - t).toBeLessThan(2000)
  })

  it("is refused when it is no script, too long, or leaves the bootstrap no room", () => {
    for (const bad of [undefined, null, 5, {}, "a\0b", "x".repeat(BOOT_EXTRA_MAX + 1), "é".repeat(BOOT_EXTRA_MAX / 2 + 1)]) expect(() => checkBootExtra(bad, "")).toThrow(expect.objectContaining({ code: "invalid" }))
    expect(checkBootExtra("x".repeat(BOOT_EXTRA_MAX), "")).toHaveLength(BOOT_EXTRA_MAX)
    expect(() => checkBootExtra("true", "x".repeat(BOOTSTRAP_MAX - 100))).toThrow(/no room/)
    for (const none of ["", " \n"]) expect(checkBootExtra(none, "")).toBeUndefined()
    expect(spawnSync("sh", ["-n"], { input: bootExtraPreamble("x".repeat(BOOT_EXTRA_MAX)) }).status).toBe(0)
  })

  it("joins the bootstrap before the caller's own, or the box boots without it", () => {
    const vm: any = { handle: "h", sandboxId: "s", name: "Box", size: "default", image: "i", net: 1, env: {}, bootstrap: "echo hello", state: "running" }
    const text = () => Buffer.from(_test.mmdsData(vm).spunto.bootstrap, "base64").toString()
    expect(text()).toBe("echo hello")
    vm.bootExtra = "echo more"
    expect(text()).toBe(`${bootExtraPreamble("echo more")}echo hello`)
    vm.bootstrap = "x".repeat(BOOTSTRAP_MAX - 100)
    expect(text()).toBe(vm.bootstrap)
  })
})
