import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { GUEST_INIT, _test } from "../src/engine"

/** Every variable the init sets, read in its text: assigned, looped over, read. */
const names = [
  ...new Set(
    GUEST_INIT.split("\n").filter((l) => !l.trim().startsWith("#")).flatMap((l) => [
      ...[...l.matchAll(/(?:^|[\s;(&|{])([A-Za-z_]\w*)=/g)].map((m) => m[1]!),
      ...[...l.matchAll(/\bfor (\w+) in/g)].map((m) => m[1]!),
      ...[...l.matchAll(/\bread (?:-\w+ )*([A-Za-z_][\w ]*?) *(?:<|;|$)/g)].flatMap((m) => m[1]!.split(" ")),
    ]),
  ),
].filter((n) => n !== "PATH" && n !== "_" && !n.startsWith("SPUNTO_AGENT_"))

const vmOf = (env: Record<string, string>, more: object = {}): any => ({ handle: "h", sandboxId: "s", name: "Box", size: "default", image: "i", net: 1, env: { SPUNTO_SANDBOX_TOKEN: "tok", ...env }, bootstrap: "true", state: "running", ...more })
const sent = (vm: any, opts?: object) => {
  const { env, bootstrap } = _test.mmdsData(vm, opts).spunto
  return { env: Buffer.from(env, "base64").toString(), bootstrap: Buffer.from(bootstrap, "base64").toString() }
}

/** The init's own `start_bootstrap`, as it is, on what the host sends: the env a program of the box gets, null when nothing started. */
function start(vm: any, shell: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "guest-env-"))
  try {
    for (const d of ["run", "bin"]) mkdirSync(join(dir, d))
    writeFileSync(join(dir, "bb"), `#!/bin/sh\nPATH=${process.env.PATH}\ncase $1 in --install) exit 1;; --list) echo cat; echo sh; exit;; sleep) exit 0;; esac\nexec "$@"\n`, { mode: 0o755 })
    if (shell) writeFileSync(join(dir, "bin/sh"), '#!/bin/sh\nexec /bin/sh "$@"\n', { mode: 0o755 })
    const here = (s: string) => s.replaceAll("/.spunto/busybox", `${dir}/bb`).replaceAll("/run/spunto", `${dir}/run`).replaceAll("/var/log/spunto-bootstrap.log", `${dir}/log`).replaceAll("/dev/console", "/dev/null")
    const from = GUEST_INIT.indexOf("\nGEN=\n")
    const init = `B=/.spunto/busybox\nexport PATH=${dir}/bin\nlog() { :; }\n${GUEST_INIT.slice(from, GUEST_INIT.indexOf("\nstop_bootstrap() {"))}\nstart_bootstrap; wait`
    expect(from).toBeGreaterThan(0)
    const { env, bootstrap } = sent({ ...vm, bootstrap: `/usr/bin/env -0 > ${dir}/out` })
    writeFileSync(join(dir, "run/env.new"), env)
    writeFileSync(join(dir, "run/bootstrap.new"), here(bootstrap))
    spawnSync("/bin/sh", ["-c", here(init)], { timeout: 10_000, env: {} })
    if (!existsSync(join(dir, "out"))) return null
    const got = Object.fromEntries(readFileSync(join(dir, "out"), "utf8").split("\0").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replaceAll(dir, "")]))
    return got as Record<string, string>
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("a box's env, whatever its names", () => {
  it("knows the init's variables", () => {
    expect(names).toEqual(expect.arrayContaining(["B", "SH", "AGENTPID", "AGENTSIG", "RESUMED", "PIDF", "GEN", "a", "g", "now", "up"]))
  })

  it.each([["an image with a shell", true], ["one without", false]])("starts the bootstrap with every name of the init, one at a time and all at once: %s", (_, shell) => {
    const value = "it's /client's own"
    const files = { SPUNTO_AGENT_PIDFILE: "/run/agent.pid", SPUNTO_AGENT_SIGNALS_FILE: "/run/agent.signals", SPUNTO_AGENT_RESUMED_FILE: "/run/resumed-at" }
    for (const set of [...names.map((n) => [n]), names]) {
      const env = Object.fromEntries(set.map((n) => [n, value]))
      expect(start(vmOf(env), shell), set.join(" ")).toMatchObject({ ...env, ...files })
    }
  }, 60_000)

  it("starts with an IFS that cuts the init's own commands", () => {
    for (const shell of [true, false]) expect(start(vmOf({ IFS: "/s" }), shell)).toMatchObject({ SPUNTO_SANDBOX_TOKEN: "tok" })
  })

  it("changes nothing for a box with none of these names", () => {
    expect(sent(vmOf({ S: "1", D: "2", b: "3" }))).toEqual({ env: "SPUNTO_SANDBOX_TOKEN='tok'\nS='1'\nD='2'\nb='3'\n", bootstrap: "true" })
  })

  it("gives a RAM its env the way it was started with: a line less reads as a new identity", () => {
    const env = { B: "x", a: "y" }
    const whole = "SPUNTO_SANDBOX_TOKEN='tok'\nB='x'\na='y'\n"
    // Started by an engine from before.
    expect(sent(vmOf(env), { resume: true }).env).toBe(whole)
    const cold = sent(vmOf(env)).env
    expect(cold).toBe("SPUNTO_SANDBOX_TOKEN='tok'\n")
    expect(sent(vmOf(env, { envMoved: true }), { resume: true }).env).toBe(cold)
    // Another box's RAM: its init starts the bootstrap again, or its agent reads the token there.
    for (const o of [{ reidentify: true }, { resume: false }]) expect(sent(vmOf(env), o)).toEqual({ env: cold, bootstrap: "# spunto env\nexport B='x'\nexport a='y'\ntrue" })
  })
})
