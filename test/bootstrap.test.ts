/** The bootstrap `sandboxd` gives its boxes, run here: a busybox that is this machine's own tools, an MMDS that is a directory. */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import { afterEach, beforeEach, expect, it } from "vitest"
import { BOOTSTRAP } from "../src/daemon/guest"

const AGENT = '#!/bin/sh\necho "agent up: $*"\n'
const sum = createHash("sha256").update(AGENT).digest("hex")
let dir: string, disk: string, agent: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sbx-bootstrap-"))
  disk = join(dir, "disk")
  agent = join(disk, "agent-v1")
  for (const d of [disk, join(dir, "mmds")]) mkdirSync(d)
  const b64 = gzipSync(AGENT).toString("base64").replace(/.{1,76}/g, "$&\n")
  for (const [k, v] of Object.entries({ version: "v1", sha256: sum, agent: b64 })) writeFileSync(join(dir, "mmds", k), v)
  writeFileSync(join(dir, "busybox"), `#!/bin/sh
a=$1; shift; echo "$a $*" >> ${dir}/ran
case $a in
  nc) read -r verb path _; k=\${path##*/}
    if [ "$verb" = PUT ]; then printf 'HTTP/1.0 200 OK\\r\\n\\r\\ntoken'
    elif [ -f ${dir}/mmds/$k ]; then printf 'HTTP/1.0 200 OK\\r\\n\\r\\n'; cat ${dir}/mmds/$k
    else printf 'HTTP/1.0 404 Not Found\\r\\n\\r\\n'; fi;;
  timeout) shift; exec "$@";;
  fsync|sleep) exit 0;;
  *) exec "$a" "$@";;
esac
`)
  chmodSync(join(dir, "busybox"), 0o755)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const boot = (env: Record<string, string> = {}) => spawnSync("sh", ["-c", `exec 2>&1\n${BOOTSTRAP.replaceAll("/.spunto/busybox", join(dir, "busybox")).replace("/var/lib/spunto-sandbox", disk)}`], { encoding: "utf8", env: { ...process.env, ...env } }).stdout
const ran = () => readFileSync(join(dir, "ran"), "utf8").split("\n")
const noAgentInMmds = () => rmSync(join(dir, "mmds/agent"))

it("takes the agent from MMDS, writes it for good before it has its name, and runs it", () => {
  expect(boot()).toBe("agent up: serve agent.mjs\n")
  const at = (c: string) => ran().findIndex((l) => l.startsWith(c))
  expect(at("fsync")).toBeGreaterThan(0)
  expect(at("fsync")).toBeLessThan(at("mv"))
  expect(readdirSync(disk)).toEqual(["agent-v1"])
})

it("keeps the one there when it is whole: a load, whose MMDS has only its sum", () => {
  boot()
  noAgentInMmds()
  expect(boot()).toBe("agent up: serve agent.mjs\n")
})

it.each([["empty", ""], ["of zeros", "\0".repeat(AGENT.length)], ["cut short", AGENT.slice(0, 12)]])("takes it again when the one on the disk is %s", (_, left) => {
  writeFileSync(agent, left, { mode: 0o755 })
  expect(boot()).toBe("agent up: serve agent.mjs\n")
  expect(readFileSync(agent, "utf8")).toBe(AGENT)
})

it("runs the one there when MMDS has another it cannot give, and never keeps one that does not check out", () => {
  boot()
  writeFileSync(join(dir, "mmds/version"), "v2")
  writeFileSync(join(dir, "mmds/sha256"), "0".repeat(64))
  expect(boot()).toBe("sbx: the agent v2 from MMDS did not check out\nagent up: serve agent.mjs\n")
  expect(existsSync(join(disk, "agent-v2"))).toBe(false)
})

it("hands the agent the box's env as given, whatever the names it uses itself", () => {
  const shows = AGENT + 'env | grep "=box\'s own$" | sort\n'
  writeFileSync(join(dir, "mmds/sha256"), createHash("sha256").update(shows).digest("hex"))
  writeFileSync(join(dir, "mmds/agent"), gzipSync(shows).toString("base64").replace(/.{1,76}/g, "$&\n"))
  const names = [...new Set([...BOOTSTRAP.matchAll(/(?:^|[\s;(&|])([A-Za-z_]\w*)=/g)].map((m) => m[1]!))].sort()
  expect(names).toEqual(expect.arrayContaining(["B", "D", "a", "sum", "tok", "v"]))
  expect(boot(Object.fromEntries(names.map((n) => [n, "box's own"])))).toBe(`agent up: serve agent.mjs\n${names.map((n) => `${n}=box's own\n`).sort().join("")}`)
})
