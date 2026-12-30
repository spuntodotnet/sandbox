import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { gzipSync } from "node:zlib"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const root = vi.hoisted(() => {
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs")
  const { tmpdir } = require("node:os") as typeof import("node:os")
  const root = mkdtempSync(`${tmpdir()}/busybox-`)
  process.env.SPUNTO_FC_OPT = `${root}/opt`
  process.env.SPUNTO_FC_STATE = `${root}/state`
  return root
})
import { GUEST_BUSYBOX, GUEST_BUSYBOX_FILE, GUEST_BUSYBOX_LIST, _test, busyboxPreamble, ensureGuestBusybox, getsBusybox, readBusyboxList, resetGuestBusybox } from "../src/engine"
import { reg, resetRegistry } from "../src/engine/registry"

const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex")
const box = (id: string) => ({ handle: `sbx-${id}`, sandboxId: id, name: id, size: "default", image: "i", net: 1, env: { A: "b" }, bootstrap: "echo hello", state: "running" }) as any
const [a, b, c] = [box("one"), box("two"), box("three")]

describe("the boxes' busybox: who gets it", () => {
  const who = (text: string) => { const l = readBusyboxList(text, [a, b, c]); return { gets: [a, b, c].filter(l.gets).map((v) => v.sandboxId), error: l.error, unknown: l.unknown, out: l.unknownOut } }

  it("pins what busybox/ builds: its version and its sha256", () => {
    const dir = join(__dirname, "../busybox")
    const v = (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(readFileSync(join(dir, "VERSION"), "utf8"))![1]
    expect(GUEST_BUSYBOX.version).toBe(`${v("BUSYBOX_VERSION")}-${v("SPUNTO_REVISION")}`)
    expect(readFileSync(join(dir, "busybox.sha256"), "utf8").split(/\s+/)[0]).toBe(GUEST_BUSYBOX.sha256)
  })

  it("is those named, or all but those left out", () => {
    expect(who("")).toEqual({ gets: [], error: undefined, unknown: [], out: [] })
    expect(who("# nobody yet\n\n")).toMatchObject({ gets: [], error: undefined })
    expect(who("one\nsbx-three # by its handle\r\n")).toMatchObject({ gets: ["one", "three"], error: undefined })
    expect(who("*")).toMatchObject({ gets: ["one", "two", "three"] })
    expect(who("*\n!two\n!sbx-three")).toMatchObject({ gets: ["one"], error: undefined })
    expect(who("one\ntwo\n!two")).toMatchObject({ gets: ["one"] }) // left out wins
    expect(who("one\nfour")).toMatchObject({ gets: ["one"], unknown: ["four"] })
  })

  it("goes on without a `!<id>` no box answers to, and says which: a box left out may be destroyed", () => {
    expect(who("*\n!two\n!gone")).toEqual({ gets: ["one", "three"], error: undefined, unknown: [], out: ["gone"] })
    expect(who("one\nfour\n!gone")).toEqual({ gets: ["one"], error: undefined, unknown: ["four"], out: ["gone"] })
    expect(who("*\n!TWO")).toMatchObject({ gets: ["one", "two", "three"], out: ["TWO"] })
    expect(who("*\n!gone\n!!two")).toMatchObject({ gets: [], out: [] }) // a mistake still refuses it all
  })

  it("is nobody when the list has a mistake, `*` or not", () => {
    for (const bad of ["*\n! two", "*\n!", "*\n!!two", "*\n-two", "*\n!two !three", "*, !two", "* !two", "**", "all\n!*", "*\nnot two", "!two,!three\n*", "*\n\u0000", "*\n!two\ufffd"]) {
      const l = who(bad)
      expect(l.gets, bad).toEqual([])
      expect(l.error, bad).toBeTruthy()
    }
    expect(who("*\nnot two").error).toContain('line 2 is not a box\'s id')
  })

  describe("on the host", () => {
    let errors: string[]
    beforeEach(() => {
      rmSync(root, { recursive: true, force: true })
      mkdirSync(dirname(GUEST_BUSYBOX_LIST), { recursive: true })
      resetRegistry()
      resetGuestBusybox()
      for (const vm of [a, b, c]) reg().vms[vm.handle] = vm
      errors = []
      vi.spyOn(console, "error").mockImplementation((l) => void errors.push(String(l)))
      vi.spyOn(console, "log").mockImplementation(() => {})
    })
    afterEach(() => {
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
      delete process.env.SPUNTO_FC_GUEST_BUSYBOX
      GUEST_BUSYBOX.sha256 = pinned
    })
    const pinned = GUEST_BUSYBOX.sha256
    const list = (t: string) => writeFileSync(GUEST_BUSYBOX_LIST, t)
    const ghcr = (body: Buffer | null, status = 200) => {
      const f = vi.fn(async (url: string) => (url.includes("/token") ? Response.json({ token: "t" }) : body ? new Response(new Uint8Array(body), { status }) : Promise.reject(new Error("no route"))))
      vi.stubGlobal("fetch", f)
      return f
    }
    const sent = (vm = a, opts?: any) => {
      const { spunto } = _test.mmdsData(vm, opts) as any
      return { bootstrap: Buffer.from(spunto.bootstrap, "base64").toString(), busybox: spunto.busybox as string | undefined }
    }

    it("nobody without a list, with an unreadable one or a refused one, and the journal says it once", () => {
      expect(getsBusybox(a)).toBe(false)
      expect(errors).toEqual([])
      mkdirSync(GUEST_BUSYBOX_LIST) // root reads a file whatever its mode: a directory is what it cannot read
      expect([getsBusybox(a), getsBusybox(b)]).toEqual([false, false])
      expect(errors).toHaveLength(1)
      expect(errors[0]).toContain("cannot be read, no box gets a new busybox")
      rmSync(GUEST_BUSYBOX_LIST, { recursive: true })
      list("*\n!!two\n")
      expect([getsBusybox(a), getsBusybox(b), getsBusybox(c)]).toEqual([false, false, false])
      expect(errors).toHaveLength(2)
      expect(errors[1]).toMatch(/is refused, no box gets a new busybox: line 2 is not a box's id/)
      list("*\n!two\n!gone\nfour\n")
      expect([getsBusybox(a), getsBusybox(b), getsBusybox(c)]).toEqual([true, false, true])
      expect(errors).toHaveLength(3)
      expect(errors[2]).toMatch(/WARNING .* leaves out "gone", no box here: ignored .*; .*no box here is "four"/)
      // The box left out goes: the others still get it, and that is said.
      delete reg().vms[b.handle]
      expect([getsBusybox(a), getsBusybox(c)]).toEqual([true, true])
      expect(errors).toHaveLength(4)
      expect(errors[3]).toContain('leaves out "two", "gone"')
      reg().vms[b.handle] = b
      list("*\n!two\n")
      expect([getsBusybox(a), getsBusybox(b), getsBusybox(c)]).toEqual([true, false, true])
      process.env.SPUNTO_FC_GUEST_BUSYBOX = "0"
      expect(getsBusybox(a)).toBe(false)
    })

    it("goes to a listed box at a cold boot only, before the rest of its bootstrap", async () => {
      const bin = Buffer.from("a busybox")
      GUEST_BUSYBOX.sha256 = sha(bin)
      const f = ghcr(bin)
      await ensureGuestBusybox()
      expect(sha(readFileSync(GUEST_BUSYBOX_FILE))).toBe(sha(bin))
      expect(sent()).toEqual({ bootstrap: "echo hello", busybox: undefined })
      list("one\n")
      expect(sent().bootstrap).toMatch(/^# spunto busybox\n[\s\S]*\necho hello$/)
      expect(Buffer.from(sent().busybox!, "base64")).toEqual(gzipSync(bin, { level: 9 }))
      expect(sent(b)).toEqual({ bootstrap: "echo hello", busybox: undefined })
      for (const load of [{ resume: true }, { resume: false }, { reidentify: true }]) expect(sent(a, load)).toEqual({ bootstrap: "echo hello", busybox: undefined })
      // Kept: the next daemon asks ghcr.io for nothing.
      const calls = f.mock.calls.length
      resetGuestBusybox()
      await ensureGuestBusybox()
      expect(f.mock.calls).toHaveLength(calls)
      expect(sent().busybox).toBeTruthy()
    })

    it("holds no boot back: ghcr.io away, wrong bytes, a full host, a store with no room", async () => {
      list("*\n")
      const plain = { bootstrap: "echo hello", busybox: undefined }
      const f = ghcr(null)
      await ensureGuestBusybox()
      expect(errors.at(-1)).toMatch(/not here, boxes keep theirs: .*no route/)
      const calls = f.mock.calls.length
      expect(sent()).toEqual(plain)
      expect(errors.at(-1)).toContain("sbx-one: boots with the busybox it has")
      await ensureGuestBusybox() // not at every boot
      expect(f.mock.calls).toHaveLength(calls)

      resetGuestBusybox()
      ghcr(Buffer.from("something else"))
      await ensureGuestBusybox()
      expect(errors.at(-1)).toMatch(/sha256 [0-9a-f]{64}, expected/)
      expect(existsSync(GUEST_BUSYBOX_FILE)).toBe(false)
      expect(sent()).toEqual(plain)

      resetGuestBusybox()
      const bin = Buffer.from("a busybox")
      GUEST_BUSYBOX.sha256 = sha(bin)
      ghcr(bin)
      mkdirSync(join(root, "opt"), { recursive: true })
      writeFileSync(join(root, "opt/guest-busybox"), "") // cannot be written there
      await ensureGuestBusybox()
      expect(errors.at(-1)).toContain("boxes keep theirs")
      expect(sent()).toEqual(plain)

      rmSync(join(root, "opt/guest-busybox"))
      resetGuestBusybox()
      await ensureGuestBusybox()
      expect(sent().busybox).toBeTruthy()
      expect(sent({ ...a, env: { BIG: "x".repeat(3_200_000) } }).busybox).toBeUndefined()
      expect(errors.at(-1)).toContain("no room")
    })
  })
})

/**
 * The preamble for real, in a directory of its own. The busybox there is a script: `nc` answers as MMDS does, the other
 * applets are the machine's, but `fsync`: a real one took over 5 s on a busy CI disk. `cut`: everything killed at the nth applet it runs, before (or after) it did its work.
 */
describe("the boxes' busybox: in the box", () => {
  const NEW = `#!/bin/sh\n# the new one\nexec "$@"\n`
  const boxed = ({ served = NEW, want = sha(NEW), fsync = "true" } = {}) => {
    const d = mkdtempSync(join(tmpdir(), "bb-"))
    mkdirSync(join(d, "s"))
    mkdirSync(join(d, "run"))
    const old = `#!/bin/bash
# the old one
exec 9>> ${d}/lock; flock 9 # the parts of a pipeline count one after the other
n=$(( $(cat ${d}/n 2>/dev/null || echo 0) + 1 )); echo $n > ${d}/n
exec 9>&-
halt() { kill -KILL -- -$(cat ${d}/group); sleep 5; }
[ "$CUT" = "$n" ] && [ "$WHEN" = before ] && halt
case $1 in
  nc) r=$(cat); case $r in PUT*) printf 'HTTP/1.0 200 OK\\r\\n\\r\\ntok' ;; *'token: tok'*) printf 'HTTP/1.0 200 OK\\r\\nContent-Type: text/plain\\r\\n\\r\\n'; cat ${d}/mmds ;; esac ;;
  fsync) ${fsync} "$2" ;;
  *) "$@" ;;
esac
r=$?
[ "$CUT" = "$n" ] && halt
exit $r
`
    writeFileSync(join(d, "s/busybox"), old, { mode: 0o755 })
    writeFileSync(join(d, "mmds"), gzipSync(served).toString("base64").replace(/.{1,76}/g, "$&\n"))
    const src = busyboxPreamble(want, "9-s9").replaceAll("/.spunto", `${d}/s`).replaceAll("/run/spunto", `${d}/run`).replaceAll("/dev/console", `${d}/console`)
    const boot = (cut = 0, when = "before") => {
      rmSync(join(d, "run"), { recursive: true, force: true })
      rmSync(join(d, "n"), { force: true })
      return again(cut, when)
    }
    // Its own process group, what `halt` kills.
    const again = (cut = 0, when = "before") => spawnSync("setsid", ["-w", "sh", "-c", `echo $$ > ${d}/group\n${src}\necho bootstrap`], { encoding: "utf8", timeout: 20_000, env: { ...process.env, CUT: String(cut), WHEN: when } })
    const read = (f: string) => (existsSync(join(d, f)) ? readFileSync(join(d, f), "utf8") : null)
    return { d, old, boot, again, read, now: () => read("s/busybox"), files: () => readdirSync(join(d, "s")).sort() }
  }

  it("is a valid script for the shells an image may have", () => {
    for (const s of ["sh", "bash"]) expect(spawnSync(s, ["-n"], { input: busyboxPreamble() }).status).toBe(0)
  })

  it("takes the place of the old one, which stays beside; the bootstrap goes on", () => {
    const x = boxed()
    expect(x.boot().stdout).toBe("[spunto-busybox] now 9-s9\nbootstrap\n")
    expect(x.now()).toBe(NEW)
    expect(x.read("s/busybox.old")).toBe(x.old)
    expect(x.files()).toEqual(["busybox", "busybox.old"])
    expect(x.read("console")).toBe("[spunto-busybox] now 9-s9\n")
    expect(x.boot().stdout).toBe("bootstrap\n") // the next boot: nothing to do, nothing to say
    expect(x.read("s/busybox.old")).toBe(x.old)
  })

  it("keeps the old one when the new one is wrong, cut short, does not run or cannot be written", () => {
    const broken = "#!/nonexistent\n"
    const cases: [ReturnType<typeof boxed>, RegExp][] = [
      [boxed({ served: "something else" }), /did not arrive whole/],
      [boxed({ served: broken, want: sha(broken) }), /does not run here/],
      [boxed(), /did not arrive whole/],
      [boxed(), /did not arrive whole/],
      [boxed({ fsync: "false" }), /could not be put in place/],
    ]
    writeFileSync(join(cases[2]![0].d, "mmds"), "")
    mkdirSync(join(cases[3]![0].d, "s/busybox.new")) // as on a disk that takes nothing
    for (const [x, why] of cases) {
      const out = x.boot().stdout
      expect(out).toMatch(why)
      expect(out).toMatch(/kept the one there was[\s\S]*\nbootstrap\n$/)
      expect(x.now()).toBe(x.old)
      // Not again this boot: a bootstrap that keeps exiting would ask every second.
      expect(x.again().stdout).toBe("bootstrap\n")
    }
  })

  it("cut at any moment, leaves one that works, and the next boot finishes", () => {
    const whole = boxed()
    whole.boot()
    const steps = Number(whole.read("n"))
    expect(steps).toBeGreaterThan(12)
    const seen = new Set<string>()
    for (let n = 1; n <= steps; n++) {
      for (const when of ["before", "after"]) {
        const x = boxed()
        expect(x.boot(n, when).stdout, `cut ${when} ${n}`).not.toContain("bootstrap")
        expect([x.old, NEW], `cut ${when} ${n}`).toContain(x.now())
        seen.add(x.now() === NEW ? "new" : "old")
        expect(spawnSync(join(x.d, "s/busybox"), ["echo", "ok"], { encoding: "utf8" }).stdout).toBe("ok\n")
        expect(x.boot().stdout).toMatch(/bootstrap\n$/)
        expect(x.now()).toBe(NEW)
        expect(x.read("s/busybox.old")).toBe(x.old)
        expect(x.files()).toEqual(["busybox", "busybox.old"])
      }
    }
    expect(seen).toEqual(new Set(["old", "new"]))
  }, 60_000)
})
