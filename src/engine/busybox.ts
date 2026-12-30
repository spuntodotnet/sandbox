import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { gzipSync } from "node:zlib"
import { FC_ARGS, OPT, STATE } from "./config"
import { ghcrBlob } from "./ghcr"
import { reg, type Vm } from "./registry"

/**
 * A box's own busybox (`/.spunto/busybox`), brought up to date at a cold boot (BAC-596). An image's disk holds the one
 * it was unpacked with, for good, and so does everything cloned from it: the one busybox.net publishes, whose TLS
 * client servers that no longer sign with SHA-1 refuse. Changing what the unpacker installs would unpack every image
 * again and still leave the boxes there are as they were; so the new one comes through MMDS, and a preamble of the
 * bootstrap swaps it in.
 *
 * Nobody gets it unless `GUEST_BUSYBOX_LIST` says so, and nothing here ever holds a boot back: whatever goes wrong, on
 * the host or in the box, the box boots with the busybox it has and a line says why.
 */
export const GUEST_BUSYBOX = {
  version: "1.35.0-s1",
  /** = busybox/busybox.sha256 (a test checks it), the blob's digest on ghcr.io. */
  sha256: "2d44d103e2ac938d95129deaf4ff3400c61d7ec765ba98a6b091a88564b6f756",
  repository: "spuntodotnet/spunto-fc-busybox",
}
/** Not `BIN("busybox")`: that one is the host's and the unpacker's, and stays what it is. */
export const GUEST_BUSYBOX_FILE = `${OPT}/guest-busybox/${GUEST_BUSYBOX.version}/busybox`
export const GUEST_BUSYBOX_LIST = `${STATE}/guest-busybox`

/** `SPUNTO_FC_GUEST_BUSYBOX=0`: nothing fetched, no box touched, whatever the list says. One that has it keeps it. */
export const guestBusyboxOn = () => process.env.SPUNTO_FC_GUEST_BUSYBOX !== "0"

type Known = Pick<Vm, "handle" | "sandboxId">
/**
 * Who gets it, from the list: a handle or a sandbox id per line, `*` for every box, `!<id>` for never (it wins over the
 * rest), `#` for a comment. Strict: a line that is none of these refuses the whole list. An id no box here answers to
 * is only said, `!<id>` too: refusing for one would take the new busybox from every new box the day a box left out is
 * destroyed. The price is that a typo in a `!<id>` leaves nobody out, so what is said names it apart.
 */
export function readBusyboxList(text: string, known: Known[]): { gets: (vm: Known) => boolean; error?: string; unknown: string[]; unknownOut: string[] } {
  const nobody = (error: string) => ({ gets: () => false, error, unknown: [], unknownOut: [] })
  const is = (id: string) => (vm: Known) => vm.handle === id || vm.sandboxId === id
  const yes: string[] = []
  const no: string[] = []
  let all = false
  for (const [i, raw] of text.split("\n").entries()) {
    const line = raw.replace(/#.*/, "").trim()
    if (!line) continue
    if (line === "*") all = true
    else if (/^!?[A-Za-z0-9][A-Za-z0-9_-]*$/.test(line)) (line[0] === "!" ? no : yes).push(line.replace("!", ""))
    else return nobody(`line ${i + 1} is not a box's id, "!" and an id, or "*": ${JSON.stringify(line.slice(0, 80))}`)
  }
  const strangers = (ids: string[]) => ids.filter((id) => !known.some(is(id)))
  return {
    gets: (vm) => !no.some((id) => is(id)(vm)) && (all || yes.some((id) => is(id)(vm))),
    unknown: strangers(yes),
    unknownOut: strangers(no),
  }
}

let said = ""
/** One line when what there is to say about the list changes, not one a boot. */
function sayOnce(line: string) {
  if (line && line !== said) console.error(`[firecracker] ${line}`)
  said = line
}
/**
 * Read at each cold boot: no restart of the daemon to change it. No file: nobody. To be written beside and renamed: half
 * a list, `*` without the `!<id>` after it, is a valid one.
 */
export function getsBusybox(vm: Known): boolean {
  if (!guestBusyboxOn() || !existsSync(GUEST_BUSYBOX_LIST)) return false
  let text: string
  try {
    text = readFileSync(GUEST_BUSYBOX_LIST, "utf8")
  } catch (err) {
    sayOnce(`${GUEST_BUSYBOX_LIST} cannot be read, no box gets a new busybox: ${err instanceof Error ? err.message : err}`)
    return false
  }
  const list = readBusyboxList(text, Object.values(reg().vms))
  const quoted = (ids: string[]) => ids.map((id) => `"${id}"`).join(", ")
  sayOnce(
    list.error
      ? `${GUEST_BUSYBOX_LIST} is refused, no box gets a new busybox: ${list.error}`
      : [
          list.unknownOut.length && `WARNING ${GUEST_BUSYBOX_LIST} leaves out ${quoted(list.unknownOut)}, no box here: ignored (a box destroyed since, or a typo that protects nobody)`,
          list.unknown.length && `${GUEST_BUSYBOX_LIST}: no box here is ${quoted(list.unknown)}`,
        ].filter(Boolean).join("; "),
  )
  return list.gets(vm)
}

let b64: string | undefined
let fetching: Promise<void> | undefined
let failedAt = 0
export const resetGuestBusybox = () => void ((b64 = undefined), (fetching = undefined), (failedAt = 0), (said = ""))

/**
 * The binary on the host, checked, and ready to hand out. Never waited for by the host's setup or by a boot: ghcr.io
 * being away is no reason to be late. After a failure, a boot that wanted it asks again, once in 10 minutes at most.
 */
export function ensureGuestBusybox(): Promise<void> {
  if (!guestBusyboxOn() || b64 || (failedAt && Date.now() - failedAt < 10 * 60_000)) return Promise.resolve()
  return (fetching ??= (async () => {
    const { sha256, version, repository } = GUEST_BUSYBOX
    const sum = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")
    let body: Buffer | null = existsSync(GUEST_BUSYBOX_FILE) ? readFileSync(GUEST_BUSYBOX_FILE) : null
    if (!body || sum(body) !== sha256) {
      body = await ghcrBlob([repository], sha256, 60_000)
      if (sum(body) !== sha256) throw new Error(`sha256 ${sum(body)}, expected ${sha256}`)
      mkdirSync(dirname(GUEST_BUSYBOX_FILE), { recursive: true })
      writeFileSync(`${GUEST_BUSYBOX_FILE}.new`, body, { mode: 0o755 })
      renameSync(`${GUEST_BUSYBOX_FILE}.new`, GUEST_BUSYBOX_FILE)
      console.log(`[firecracker] guest busybox ${version} fetched, sha256 checked`)
    }
    // In lines: the box's sed and base64 read it line by line.
    b64 = gzipSync(body, { level: 9 }).toString("base64").replace(/.{1,76}/g, "$&\n")
  })()
    .catch((err) => {
      failedAt = Date.now()
      console.error(`[firecracker] guest busybox ${GUEST_BUSYBOX.version} not here, boxes keep theirs: ${err instanceof Error ? err.message : err}`)
    })
    .finally(() => (fetching = undefined)))
}

/** `--mmds-size-limit`: a store over it is refused, and the boot with it. */
const MMDS_LIMIT = Number(FC_ARGS[FC_ARGS.indexOf("--mmds-size-limit") + 1])

/**
 * What a cold boot adds for a box that gets it: the preamble, before the rest of the bootstrap, and the binary, at
 * `/spunto/busybox`. `size`: what the rest of the store takes. undefined: nothing to add.
 */
export function busyboxFor(vm: Known, size: number): { preamble: string; data: string } | undefined {
  try {
    if (!getsBusybox(vm)) return undefined
    if (!b64) {
      void ensureGuestBusybox()
      console.error(`[firecracker] ${vm.handle}: boots with the busybox it has, ${GUEST_BUSYBOX.version} is not on this host yet`)
      return undefined
    }
    const preamble = busyboxPreamble()
    // 64 KiB for what JSON and base64 add.
    if (size + JSON.stringify(b64).length + preamble.length * 2 + 65_536 > MMDS_LIMIT) {
      console.error(`[firecracker] ${vm.handle}: boots with the busybox it has, no room for ${GUEST_BUSYBOX.version} in its MMDS`)
      return undefined
    }
    return { preamble, data: b64 }
  } catch (err) {
    console.error(`[firecracker] ${vm.handle}: boots with the busybox it has: ${err instanceof Error ? err.message : err}`)
    return undefined
  }
}

/**
 * In the box: written beside, checked, run, then renamed over the old one, which stays as `busybox.old` (a hard link,
 * made before). `/.spunto/busybox` is one or the other at every moment, whole: never written in place, and on the disk
 * (`fsync`) before it takes the name. What runs from the old one goes on with it, the init first. Once a boot
 * (`busybox.tried`, on a tmpfs): a bootstrap that keeps exiting is not a reason to try again every second. The binary
 * is only in the MMDS of a boot, not of a load, and neither is this.
 */
export function busyboxPreamble(sha256 = GUEST_BUSYBOX.sha256, version = GUEST_BUSYBOX.version): string {
  return [
    "# spunto busybox",
    "(",
    "S=/.spunto",
    "B=$S/busybox",
    "N=$S/busybox.new",
    `W=${sha256}`,
    'say() { echo "[spunto-busybox] $1"; echo "[spunto-busybox] $1" > /dev/console; }',
    "sum() { $B sha256sum $1 | $B cut -d' ' -f1; }",
    "body() { $B tr -d '\\r' | $B sed '1,/^$/d'; }",
    "$B mkdir -p /run/spunto",
    "[ -e /run/spunto/busybox.tried ] && exit 0",
    ": > /run/spunto/busybox.tried",
    "$B rm -f $N", // a boot cut half way
    '[ "$(sum $B)" = $W ] && exit 0',
    "t=$(printf 'PUT /latest/api/token HTTP/1.0\\r\\nX-metadata-token-ttl-seconds: 60\\r\\n\\r\\n' | $B timeout 2 $B nc 169.254.169.254 80 | body)",
    "printf 'GET /spunto/busybox HTTP/1.0\\r\\nX-metadata-token: %s\\r\\n\\r\\n' \"$t\" | $B timeout 10 $B nc 169.254.169.254 80 | body | $B base64 -d | $B gunzip > $N",
    "k=",
    'if [ "$(sum $N)" != $W ]; then k="it did not arrive whole (disk full or read-only?)"',
    'elif ! $B chmod 755 $N || [ "$($B timeout 5 $N sh -c \'echo ok\')" != ok ]; then k="it does not run here"',
    'elif ! $B fsync $N || ! $B ln -f $B $S/busybox.old || ! $B mv -f $N $B; then k="it could not be put in place"',
    "fi",
    `if [ -n "$k" ]; then $B rm -f $N; say "kept the one there was, not ${version}: $k"; else say "now ${version}"; fi`,
    ") < /dev/null 2> /dev/null",
    "",
  ].join("\n")
}
