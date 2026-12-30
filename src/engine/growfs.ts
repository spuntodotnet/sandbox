import { createHash } from "node:crypto"
import { gunzipSync } from "node:zlib"
import { FC_ARGS } from "./config"
import { GROWFS_GZ_B64 } from "./growfs.bin"

/**
 * A box's filesystems at the size of their disks, whatever its image has (BUG-112). An image's system disk is made at
 * 10 GB and its disk grown to the box's size; the ext4 on it follows from inside, which the init asks of the image's
 * perl, python3 or resize2fs. An image with none (Alpine, distroless) stayed at 10 GB, at a boot as under a `grow`.
 *
 * `growfs/growfs.c`, static, asks the kernel itself (EXT4_IOC_RESIZE_FS): once at the boot, then each time the kernel
 * says a disk was resized. In the bootstrap, not in the init: the init is on every image's own disk, a change of it
 * unpacks them all again and leaves the boxes there are as they were. The init's own try goes first and finds little to
 * say where there is a perl; where there is none its line (`could not grow…`) stays, and this one's comes after it.
 */
export const GROWFS = {
  /** = growfs/growfs.sha256 (a test checks it, and CI builds it again). */
  sha256: "936cbf597f3bc876df79062523f1741bac234002b5a6d32dd4f929390ccf6719",
}

/** `SPUNTO_FC_GUEST_GROWFS=0`: a box is left to what its image has. */
export const growfsOn = () => process.env.SPUNTO_FC_GUEST_GROWFS !== "0"

/** The bytes the engine carries are the pinned ones: checked once, before the first box gets them. */
export function checkGrowfs(b64 = GROWFS_GZ_B64, sha256 = GROWFS.sha256): string | undefined {
  try {
    const sum = createHash("sha256").update(gunzipSync(Buffer.from(b64, "base64"))).digest("hex")
    return sum === sha256 ? undefined : `sha256 ${sum}, expected ${sha256}`
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}
let checked: { why?: string } | undefined

/**
 * The init hands the whole bootstrap to `sh -c` as one argument, and Linux takes 131 071 bytes of one (MAX_ARG_STRLEN):
 * past it, no bootstrap at all. What is left under it is for the busybox's preamble, which comes on top.
 */
export const BOOTSTRAP_MAX = 120_000
/** `--mmds-size-limit`: a store over it is refused, and the boot with it. */
const MMDS_LIMIT = Number(FC_ARGS[FC_ARGS.indexOf("--mmds-size-limit") + 1])

/**
 * What a box gets of it: the preamble, before the caller's bootstrap, and the binary, at `/spunto/growfs` in MMDS (not
 * in the script, which has the limit above). `bootstrap`: the script it joins; `size`: what the store holds without it.
 * undefined: nothing to add. It never keeps a box from booting: no room in either, the box goes without, and it is said.
 */
export function growfsFor(handle: string, bootstrap: string, size: number): { preamble: string; data: string } | undefined {
  if (!growfsOn()) return undefined
  if (!checked) {
    checked = { why: checkGrowfs() }
    if (checked.why) console.error(`[firecracker] growfs is not what was built, boxes boot without it: ${checked.why}`)
  }
  if (checked.why) return undefined
  const preamble = growfsPreamble()
  const data = GROWFS_GZ_B64.trim()
  const full =
    Buffer.byteLength(preamble + bootstrap) > BOOTSTRAP_MAX ? "its bootstrap"
    : size + (data.length + preamble.length) * 1.4 + 65_536 > MMDS_LIMIT ? "its MMDS"
    : undefined
  if (!full) return { preamble, data }
  console.error(`[firecracker] ${handle}: boots without growfs, no room for it in ${full}`)
  return undefined
}

/**
 * In the background, whatever happens in it: no boot waits for it nor fails with it. The binary goes to /run/spunto (a
 * tmpfs: nothing on the box's disk), its sum checked again there, and logs to the bootstrap's log and the console: a
 * line when it grew something or could not, with both sizes. One a box (a lock of its own): a bootstrap started again
 * finds it running.
 */
export function growfsPreamble(sha256 = GROWFS.sha256): string {
  return [
    "# spunto growfs",
    "(",
    "B=/.spunto/busybox",
    "D=/run/spunto",
    "F=$D/growfs",
    "$B mkdir -p $D",
    `is() { [ "$($B sha256sum $1 2>/dev/null | $B cut -d' ' -f1)" = ${sha256} ]; }`,
    "body() { $B tr -d '\\r' | $B sed '1,/^$/d'; }",
    "for i in 1 2 3; do",
    "  is $F && break",
    "  t=$(printf 'PUT /latest/api/token HTTP/1.0\\r\\nX-metadata-token-ttl-seconds: 60\\r\\n\\r\\n' | $B timeout 2 $B nc 169.254.169.254 80 | body)",
    "  printf 'GET /spunto/growfs HTTP/1.0\\r\\nX-metadata-token: %s\\r\\n\\r\\n' \"$t\" | $B timeout 10 $B nc 169.254.169.254 80 | body | $B base64 -d | $B gunzip > $F.new",
    "  is $F.new && $B chmod 700 $F.new && $B mv -f $F.new $F && break",
    "  $B sleep 1",
    "done",
    'is $F || { echo "[spunto-growfs] not started: it did not arrive whole" | $B tee /dev/console; exit 0; }',
    "exec $F watch",
    ") < /dev/null >> /var/log/spunto-bootstrap.log 2>&1 &",
    "",
  ].join("\n")
}
