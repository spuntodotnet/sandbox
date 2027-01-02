/**
 * What the engine takes and gives. Structurally the shapes of Spunto's `runtime` capability
 * (RFC 0035 of the Spunto platform), which this engine was written against first: a caller of
 * either side can hand one to the other as it is.
 */

/** Why an operation was refused. `capacity`: this machine cannot take it now — another one may; for its memory, the message starts with "not enough memory". */
export type SandboxErrorCode = "not_found" | "invalid" | "capacity" | "upstream"

/**
 * Of a `restart` or an `update` refused for what the box is doing, not for what was asked (its `code` is `invalid` all the
 * same). `busy`: being created, started, stopped, paused, restarted or archived, or it changed meanwhile: ask again. `paused`: its
 * memory would be lost, resume it or ask with `dropMemory`. `frozen`: held paused by the nearly full pool, until it resumes.
 * None for what asking again does not change: archived, being destroyed.
 */
export type RefusedWhy = "busy" | "paused" | "frozen"

export class SandboxError extends Error {
  constructor(
    message: string,
    readonly code: SandboxErrorCode = "upstream",
    readonly reason?: RefusedWhy,
  ) {
    super(message)
  }
}

/** A size a box can be made at. */
export type Size = { id: string; label: string; cpus?: number; memoryGb?: number; diskGb?: number; limits?: ResourceLimits }

/** What a box may be given by `CreateInput.resources`, per field: this machine's bounds (`limits` of `sizes`). */
export type ResourceLimits = { cpus: { min: number; max: number }; memoryMib: { min: number; max: number }; diskGb: { min: number; max: number } }

/** A data disk of a box, asked at its creation (`CreateInput.volumes`). */
export type VolumeInput = {
  /** Lowercase letters, digits, dashes. `workspace` is the historical one (`ws/<sandboxId>`, on /workspace); the others are `vol/<sandboxId>/<name>`. */
  name: string
  /** GiB, a whole number; the disk is sparse. */
  size: number
  /** An absolute path in the box, mounted by its bootstrap. */
  mount: string
  /** `box` (the default): goes with the box. `keep`: survives `destroy({ keepVolumes: true })` (a rebuild), found again by a create with the same `sandboxId`. */
  persist?: "box" | "keep"
}

/** Each field replaces the one of the box's `size` (a preset); an absent one keeps it. */
export type Resources = {
  /** vCPUs' worth of CPU: the share of cores the box may use (fractions allowed, as `nano`'s 0.25). The guest sees `ceil(cpus)` vCPUs. */
  cpus?: number
  /** The guest's RAM, in MiB. */
  memoryMib?: number
  /** The system disk (`/`), in GiB. Never shrinks a disk that is larger already. */
  diskGb?: number
}

/**
 * Credentials for the registry of one image, for one call: what `docker login <registry>` takes. Short
 * ones (Artifact Registry: `oauth2accesstoken` and an access token of an hour), given again at every
 * call that pulls: the engine writes them nowhere that lasts — not its registry, not a log, a span or
 * an error, not a command line (`ps` on the host, `/proc/cmdline` in the unpacker).
 */
export type RegistryAuth = {
  /** The image's registry, as its reference names it: `europe-west1-docker.pkg.dev`, `ghcr.io`, `docker.io`. */
  registry: string
  username: string
  /** A password or a token. */
  password: string
}

export type CreateInput = {
  /** The caller's id for the box: its handle is `sbx-<sandboxId>`, its /workspace `ws/<sandboxId>`. */
  sandboxId: string
  /** A name for people (the guest's hostname is made from it). */
  name: string
  /** An OCI image reference, pulled anonymously unless `registryAuth`: `ubuntu:24.04`, `ghcr.io/org/image@sha256:…`. */
  image: string
  /**
   * A private image: credentials for its registry. The registry is asked whether they read the image
   * at every create, its disk cached here or not — a disk unpacked for one caller serves another only
   * once the registry said yes to that one too, and never a create without them.
   */
  registryAuth?: RegistryAuth
  /** One of `SIZES` (`small` when unknown). */
  size?: string
  /**
   * Overrides of the preset `size`, field by field, within the machine's bounds (`sizes` publishes them as
   * `limits`): `invalid` outside them. Absent: the size alone, as always. CPU and memory cannot change
   * for a box that loads a RAM (`from` a template with memory): its guest has its own.
   */
  resources?: Resources
  /**
   * The box's data disks. Absent: as before — one implicit `workspace` volume (`ws/<sandboxId>`, 20 GB, on
   * /workspace) next to the system disk. `[]`: no data disk, the system disk alone. Otherwise exactly these.
   * Not with `from` (a template's disks are its own).
   */
  volumes?: VolumeInput[]
  /**
   * The box's main process: a shell script the guest's init runs (with `sh -c`: the image's `sh`, or
   * busybox's when it has none) once its env is read, restarted if it exits, started over when the
   * box takes a new identity.
   */
  bootstrap: string
  /** Its environment. Must hold `SPUNTO_SANDBOX_TOKEN`: the init never starts a bootstrap without it. */
  env: Record<string, string>
  /**
   * Kept with the box for whoever runs the machine to read (`list`). Three are acted on:
   *  - `cloud.kind`: `job`, `build`, `test` and `sandbox` can wait. They are paused first when the pool panic has two
   *    tiers (`SPUNTO_FC_PANIC_FIRST_POOL_FREE_PCT`), and started only while a reserve of memory stays free
   *    (`SPUNTO_FC_ADMIT_RESERVE_MB`). When the memory runs out, `build` and `test` are killed first, `service` then
   *    `database` last (`oomScoreOf`);
   *  - `cloud.restartable: "1"`: its work can be started again (a CI runner), it is killed among the first;
   *  - `cloud.interactive: "1"`: someone waits in front of it. For the memory it goes with the services: the reserve is
   *    not asked of it, and it is killed after the other sandboxes. The pool panic still pauses it by its kind.
   */
  labels?: Record<string, string>
  /** A template (`snapshot`, `fork`, `snapshotDisks`) or a build (`build`) to start from. */
  from?: string
  /** A rebuild: the box this one replaces, destroyed just before with `keepVolumes`. */
  previousHandle?: string
  /**
   * It takes the place of a box just stopped, or about to be: `SPUNTO_FC_ADMIT_FLOOR_MB` is not asked of it, as
   * of a box that starts again. `SPUNTO_FC_ADMIT_RESERVE_MB` still is, for a box that can wait.
   */
  replaces?: boolean
  /** Ignored by the engine: accepted so that a caller may pass its own input as it is. */
  [extra: string]: unknown
}

export type HandleInput = { handle: string; sandboxId?: string; /** destroy: keep the /workspace volume (a rebuild). */ keepVolumes?: boolean }

/**
 * What a machine reads and writes a build as: a full `zfs send` of a microVM build, zstd-compressed.
 * `docker-image` is what a Docker backend would write — never this engine.
 */
export type BuildFormat = "firecracker-zfs" | "docker-image"

/** Reads ONE object, for a short while: a URL (presigned), never a key. */
export type ReadTarget = { url: string; headers?: Record<string, string> }

/** Writes ONE object: an S3 multipart upload (a presigned URL per part), or a GCS resumable session. */
export type WriteTarget = { kind: "multipart"; uploadId: string; partSize: number; parts: string[] } | { kind: "resumable"; url: string }

/** Reads one exported disk. `bytes` and `sha256` are the object's, as `templateExportStatus` said them: another object is refused. */
export type ImportSource = ReadTarget & { bytes: number; sha256: string }

/**
 * What a copy of disks is, beside its disks' bytes: kept by the caller with them, and given back to `importTemplate`. No
 * variable of the box nor secret in it: they are the caller's to give again at the `create`.
 */
export type TemplateManifest = {
  format: "firecracker-zfs"
  version: 1
  size: string
  resources?: Resources
  /** The data disks of a box made from it; those not in `volumeDisks` come out empty. Both absent: a box from before volumes, root and workspace. */
  volumes?: { name: string; sizeGb: number; mount: string; persist: "box" | "keep" }[]
  volumeDisks?: string[]
  /** The disks it holds, `root` first: one object each. `usedBytes`: what it takes in a pool. */
  disks: { name: string; sizeBytes: number; usedBytes: number }[]
}

export type TransferState = "queued" | "uploading" | "done" | "failed"
/** An export, whole and disk by disk. `bytes`, `sha256`, `parts`: of the compressed object, as it was sent. */
export type TemplateExportStatus = {
  /** `done`: every disk was sent to its end, and each `zfs send` ended well. `none`: never asked. */
  state: TransferState | "none"
  error?: string
  disks: Record<string, { state: TransferState; bytes: number; sha256?: string; parts?: { partNumber: number; etag: string }[] }>
}

/** A disk a copy holds. `maxBytes`: what its exported object can be at most; sign enough parts for that. */
export type TemplateDisk = { name: string; sizeGb: number; usedBytes: number; maxBytes: number }

export type BuildInput = {
  /** The caller's id for this build (an idempotency key): its ref is `buildRefOf(buildId)`. */
  buildId: string
  /** The base image. */
  image: string
  /** A private base image: as `CreateInput.registryAuth`. */
  registryAuth?: RegistryAuth
  /** Self-contained, run as root in a builder microVM of `image`. `::spunto:step:` markers are kept as they are. */
  script: string
  size?: string
  /** This build exists already somewhere (another machine sent it): fetched rather than cooked. */
  artifact?: { format: BuildFormat; target: ReadTarget; bytes?: number }
  [extra: string]: unknown
}

export type ExportStatus = {
  /** `none`: no export known for this ref (never asked, or the daemon restarted mid-way). */
  state: "uploading" | "done" | "failed" | "none"
  format?: BuildFormat
  bytes?: number
  /** S3: what completing the multipart upload needs. */
  parts?: { partNumber: number; etag: string }[]
  error?: string
}

/** The engine's view of a box, as `describe` gives it. */
export type BoxState = "creating" | "running" | "stopped" | "missing" | "error"

/** Where an archive goes and comes from: one presigned URL per object, never a key. */
export type Target = { url: string; headers?: Record<string, string> }
/** `ws` is absent for a box with no data disk (`volumes: []`): the system disk alone is archived. */
export type Targets = { root: Target; ws?: Target }

export type BuildSteps = {
  before?: { id: string; label: string; kind?: "image" | "runtime"; detail?: string }[]
  after?: { id: string; label: string; kind?: "image" | "runtime"; detail?: string }[]
}

export type BuildStatus = {
  state: "running" | "ready" | "failed"
  /** What the engine is doing right now, in a few words ("starting a builder microVM"). */
  phase: string
  /** The log from the requested cursor on, and where the next call should start. */
  log: string
  cursor: number
  error?: string
}

/** What `describe` says of a box. `transition`: a stop, a pause or a restart still under way (`state` already says `stopped`). */
export type Description = {
  state: BoxState
  detail?: string
  /** `restarting`: a `restart`, or an `update` that restarts; `running` again is not enough to know it took, see `updateFailed`. */
  transition?: "pausing" | "stopping" | "restarting"
  /** `saved`: a start resumes the box (a pause); `none`: a start boots it. */
  ram?: "saved" | "none"
  /**
   * The engine holds the box paused, for now, whatever was asked of it; `state` still says `running`. `pool_full`: the
   * machine's disk pool is nearly full (the pool panic). It resumes on its own, nothing is to be done. Ignore the value,
   * not the hold, when you do not know it.
   */
  frozen?: "pool_full"
  /** Since when (ISO 8601), with `frozen`. */
  frozenAt?: string
  timings?: Record<string, number>
  /**
   * How many times the box's microVM was started: a boot, a resume, and the short one of a paused box being stopped
   * (its programs run then too). Never goes down while the box exists. For `setBootstrap({ original: true, starts })`.
   */
  starts?: number
  /** The box's volumes, when it was made with `volumes` (absent for a box from before: its implicit `workspace`). */
  volumes?: Required<VolumeInput>[]
  /** How its VMM ended when it died on its own (`oom-kill`, `signal`…). */
  exit?: string
  /** Why the VMM was killed, when the engine knows: `oom_killed` (the kernel's OOM killer took it). Absent otherwise: ignore what you do not know. */
  reason?: "oom_killed"
  /** When it ended (ISO 8601), with `reason`. */
  reasonAt?: string
  /** What the box runs with, or ran with last: names of its variables, never a value. */
  current?: { size: string; resources: { cpus: number; memoryMib: number }; env: string[] }
  /** What waits for its next cold boot (`update`). Absent: nothing does. */
  pending?: PendingUpdate
  /**
   * The last restart or update that did not take, and why. The box runs with the settings it had before, unless `state`
   * says otherwise. Gone once another one is asked for.
   */
  updateFailed?: { at: string; reason: string; update?: PendingUpdate }
}

/** A change of a box not in service yet: its size and resources as they will be, the names of the variables that change. */
export type PendingUpdate = {
  since: string
  size?: string
  resources?: { cpus: number; memoryMib: number }
  /** All those that change, those that go included. */
  env?: string[]
  envRemoved?: string[]
}

export type UpdateInput = HandleInput & {
  /** `restart`: now, when the box runs. `next-boot`: kept, nothing is stopped or started. */
  apply: "restart" | "next-boot"
  /** Only the variables named change; null takes one away, one of the create too. */
  env?: Record<string, string | null>
  /** Another size, more or less: what `resources` replaced in the old one goes with it. */
  size?: string
  /** Replaces the size's CPU and memory, field by field. */
  resources?: { cpus?: number; memoryMib?: number }
  /** New sizes in GiB, by name (`root`, or a volume's), as `grow`: at once, and never smaller. */
  disks?: Record<string, number>
  /** Added to the box's, as `start` does: at once. */
  labels?: Record<string, string>
  /** A paused box: restarted all the same, its memory and its programs lost. */
  dropMemory?: boolean
  dryRun?: DryRun
}
/**
 * True: everything is looked at as for the real call, by the same code, and refused the same; nothing is done nor written, and
 * the answer says what it would be. A yes keeps nothing: the memory may be taken by another box before the real call comes.
 */
export type DryRun = boolean
export type RestartResult = {
  /** It goes on after the answer: `describe` says `restarting` until it is over. */
  restarting: boolean
  /** Nothing was done (`dryRun`): `restarting`, and an update's `pending`, are what the real call would have answered. */
  dryRun?: true
} & AsyncTrace
export type UpdateResult = RestartResult & {
  /** What waits now, a restart under way included. */
  pending?: PendingUpdate
  /** With `disks`: every disk's size, GiB, and whether their filesystems are to be grown from inside now (`grow`). */
  disks?: Record<string, number>
  resizeInGuest?: boolean
}

/** What `setBootstrap` did, or why it did nothing. */
export type SetBootstrapResult = {
  /** False: the box had this one already, or it was refused. */
  changed: boolean
  /** The box's bootstrap is the one of its create. */
  original: boolean
  /** Of the bootstrap the box has now. */
  bytes: number
  starts: number
  /**
   * Nothing was changed; an answer rather than an error, for a caller to tell it from a failure. `started`: started since
   * `starts` was read. `not_stopped`: it runs, is on its way, or has its RAM saved. `busy`: being created, paused or
   * stopped (asked without `starts`): ask again after.
   */
  refused?: "started" | "not_stopped" | "busy"
  /** With `refused`, in words. */
  detail?: string
}

/** How a RAM snapshot was written: only the dirtied pages over a base (`Diff`, `Template`, `Boot`), or all of it. */
export type RamKind = "Full" | "Diff" | "Boot" | "Template"

/**
 * What an operation that goes on after its answer gives back: the id of the trace (OpenTelemetry) of
 * what goes on — a boot, a RAM being written, a fork's memory, a build. Only when the host has an SDK
 * loaded and that trace is sampled: absent otherwise.
 */
export type AsyncTrace = { asyncTraceId?: string }

/**
 * The engine: one per machine, run as root. Every operation is idempotent where it can be, answers
 * within a few seconds (the slow part — writing RAM, unpacking an image — goes on in the background,
 * and `describe` / `templateStatus` / `buildStatus` follow it), and throws a `SandboxError`. Traced
 * (OpenTelemetry) when the host has an SDK: `engine.<op>` under the caller's span, the background in
 * a trace of its own (`AsyncTrace`) — the « Traces » page of the docs (Spunto CMS, « Doc Sandbox »).
 */
export type Engine = {
  /**
   * Make a box: answers at once, `describe` says `creating` (and the step) until it runs.
   *
   * Asked again for the same `sandboxId` and image, it answers the box already there, **as the first call
   * made it**: the `env` and the `bootstrap` of the second are not applied. A caller that puts a new token in
   * `env` at each call must keep the first one valid, or `destroy` the box before. Another image is refused (`invalid`).
   */
  create(input: CreateInput): Promise<{ handle: string; ignoredFrom?: string } & AsyncTrace>
  /**
   * What `create` would answer about room (the pool's, the memory's), without making anything: `{ ok: true }`
   * or the error `create` would throw (give it the same `labels` and `replaces`). For a caller that stops the old box before the new one exists.
   */
  checkRoom(input: { sandboxId: string; size?: string; resources?: Resources; volumes?: VolumeInput[]; from?: string; labels?: Record<string, string>; replaces?: boolean }): Promise<{ ok: true }>
  /**
   * Run a stopped box: its RAM loaded when it was paused (processes kept), its disk booted otherwise. `labels` are added
   * to the box's, one of the same name replaced (`"0"` takes back a `"1"`): kept even if the start is refused, and
   * applied to a box that runs already. A box whose pause still waits for its turn never stopped: it goes on at once, nothing
   * to boot or to load. One whose RAM is being written comes back once that is over, no longer held back by
   * `SPUNTO_FC_PAUSE_WRITE_MB_S`.
   */
  start(input: HandleInput & { labels?: Record<string, string> }): Promise<void>
  /** Stop a box, its disks kept and its RAM dropped (a clean shutdown first). Answers at once. */
  stop(input: HandleInput): Promise<AsyncTrace>
  /**
   * Stop a box **keeping its RAM**: the next `start` resumes it, processes and all. Answers at once. One box writes its RAM
   * at a time: the others run on until their turn, `describe` saying `pausing` all along, 10 minutes at most.
   */
  pause(input: HandleInput): Promise<AsyncTrace>
  /**
   * A clean shutdown, then a cold boot, with what an `update` left waiting. Everything is checked first: refused, the box
   * runs on. Answers at once, `describe` says `restarting`. A box that is stopped is started (answered once it is). One that is
   * paused is refused without `dropMemory`. Asked again while it restarts: one restart. With `dryRun`, `restarting: false`
   * is a stopped box, which would be started.
   */
  restart(input: HandleInput & { dropMemory?: boolean; dryRun?: DryRun }): Promise<RestartResult>
  /**
   * Change a box that exists: its env, its size or resources, its disks, its labels; never its image. Disks and labels at
   * once; the rest takes a cold boot: this call's, with `apply: "restart"` and a box that runs, else its next one,
   * whoever asks for it (a `stop` then a `start`). Until then the box and its pauses keep the settings they have, and
   * several calls add up. A copy of the box has the settings in service.
   *
   * Everything is checked before anything is done (bounds, memory, room in the pool, what the guest can be handed): a
   * refusal changes nothing. A boot that fails with the new settings is done again with the old ones, the reason in
   * `updateFailed`. Nothing to change: no restart. A box stopped stays stopped.
   */
  update(input: UpdateInput): Promise<UpdateResult>
  /**
   * Remove a box: VMM, network, disks (`keepVolumes`: /workspace stays, for a rebuild), memory files. With `sandboxId`
   * and without `keepVolumes`, the volumes an earlier destroy kept go too when the box itself is no longer there: a
   * caller that repairs something, and does not mean to delete the data, must say `keepVolumes`.
   */
  destroy(input: HandleInput): Promise<void>
  /**
   * A shell script this box runs at each cold boot **beside** its `bootstrap`, from its next one on (a start after a
   * `stop`; a resume runs neither). For a platform that takes over a box it did not make. As root, with the box's env,
   * in the background: the bootstrap never waits for it, whatever it does, and how long it may take is its own
   * business. 4096 bytes at most, no secret in it (it is kept in the registry). An empty `script` takes it away. It
   * goes with the box, and a copy of the box does not have it. Nothing is started or stopped here.
   */
  setBootExtra(input: HandleInput & { script: string }): Promise<{ /** Of the script kept, 0 when there is none. */ bytes: number }>
  /**
   * Another `bootstrap` for a box that exists, from its next cold boot on (a start after a `stop`). Nothing is started,
   * stopped or run here, and its env does not change. A paused box resumes the programs its RAM holds; the new one runs
   * there only if the old one had exited. `invalid` when it is empty or too long for the box. No secret in it (it is
   * kept in the registry), and never a text a user gave: it runs as root, in place of the agent.
   *
   * `original: true` instead of `bootstrap` brings back the one of the box's create, however many came after it. It needs
   * `starts`, as `describe` said it: refused unless the box is stopped, with no RAM saved, and has not been started
   * since. A caller that decides on what the box did (its agent never spoke) reads `describe` first, then decides, then
   * asks: no start can come between the check and the change, both are under the box's lock. Asked again once done, it
   * is a success. `starts` may be given with `bootstrap` too, for the same guarantee.
   *
   * A copy of the box has the bootstrap of its own create.
   */
  setBootstrap(input: HandleInput & ({ bootstrap: string; original?: undefined; starts?: number } | { original: true; bootstrap?: undefined; starts: number })): Promise<SetBootstrapResult>
  describe(input: HandleInput): Promise<Description>
  /** Run a recipe in a builder microVM: its disk becomes what `create({ from: ref })` boots. */
  build(input: BuildInput): Promise<{ ref: string; steps?: BuildSteps } & AsyncTrace>
  buildStatus(input: { ref: string; cursor?: number }): Promise<BuildStatus>
  deleteBuild(input: { ref: string }): Promise<void>
  /** A full `zfs send` of a ready build, zstd, straight into one object of a bucket. */
  exportBuild(input: { ref: string; target: WriteTarget }): Promise<{ format: BuildFormat } & AsyncTrace>
  exportStatus(input: { ref: string }): Promise<ExportStatus>
  /** Grow one disk — `root`, or a volume's name — to `gb`, the box running or not; never shrink. Without `disk`: only says the sizes. `resizeInGuest`: grow the filesystems from inside now. */
  grow(input: HandleInput & { disk?: string; gb?: number }): Promise<{ /** Every disk's size, by name: `root` and each volume. */ disks: Record<string, number>; changed: boolean; running: boolean; resizeInGuest: boolean }>
  /** A template of a running box (RAM and disks), kept for many copies: `create({ from: ref })`. */
  snapshot(input: HandleInput): Promise<{ ref: string } & AsyncTrace>
  /** A copy of a running box, for one `create({ from: ref })` (or many: `model`). Answers once the source runs again. */
  fork(input: HandleInput & { model?: boolean }): Promise<{ ref: string; pauseMs?: number; ram?: RamKind } & AsyncTrace>
  /** A running box's disks without its RAM: boxes made from it boot. A pause of milliseconds. */
  snapshotDisks(input: HandleInput & { /** Which volumes to keep (by name; `root` is always kept): all of them when absent. */ disks?: string[] }): Promise<{ ref: string; pauseMs?: number }>
  /** `disks`: of a copy of the disks alone, once ready. */
  templateStatus(input: { ref: string }): Promise<{ state: "pending" | "ready" | "error"; detail?: string; stale?: boolean; disks?: TemplateDisk[] }>
  /** An export or an import of it still going is stopped first. A create that is cloning its disks is waited for: the box keeps what it cloned. */
  deleteTemplate(input: { ref: string }): Promise<void>
  /**
   * Send a copy of the disks (`snapshotDisks`) to a bucket, each disk as one object: a full `zfs send`, zstd. Answers at once,
   * `templateExportStatus` follows it. `targets`: one per disk, by name (`root`, `workspace`, a volume's). One export at a
   * time on a machine, the others wait. Asked again while it goes or once it is done: the same answer, nothing is sent
   * twice. After a failure it starts over, with the new targets. The copy stays until `deleteTemplate`: completing each
   * multipart upload, and checking the object, is the caller's.
   */
  exportTemplate(input: { ref: string; targets: Record<string, WriteTarget> }): Promise<{ format: "firecracker-zfs"; manifest: TemplateManifest } & AsyncTrace>
  templateExportStatus(input: { ref: string }): Promise<TemplateExportStatus>
  /**
   * A template from what `exportTemplate` sent, on this machine or another, for `create({ from: ref })`. Answers at once:
   * `templateStatus` says `pending`, then `ready` once every disk is there and is what was sent, or `error` with nothing left
   * behind. `ref` is the caller's: `imp-`, then lowercase letters, digits and dashes. Asked again with the same
   * content: the same template; after an error, it starts over. Refused with `capacity` when its disks would not
   * fit. Only from a bucket one trusts: a guest's disk is code that will run in a box.
   */
  importTemplate(input: { ref: string; manifest: TemplateManifest; sources: Record<string, ImportSource> }): Promise<{ ref: string } & AsyncTrace>
  /** The sizes a box can be made at. */
  sizes(): Promise<Size[]>
  /** A stopped box's disks, as two full `zfs send` streams, to two presigned URLs; the machine lets go of them. */
  archive(input: { handle: string; targets: Targets }): Promise<{ bytes: number; ms: number }>
  /** An archived box's disks back from two URLs: stopped, a start boots it. */
  restore(input: { handle: string; targets: Targets }): Promise<{ ms: number }>
  /** What each running box uses, as the host measures it. */
  usage(): Promise<{ at: string; boxes: Record<string, unknown> }>
  /**
   * Everything the registry holds: boxes (env names only, never values), templates, images, builds.
   * `{ compact: true }`: `{ at, vms: CompactVm[] }` only — one short line per box, its state the real one.
   */
  list(input?: { compact?: boolean }): Promise<unknown>
}

/** One box in `list({ compact: true })`. `state` is the real one (the unit's), `registryState` what the registry holds. */
export type CompactVm = {
  handle: string
  sandboxId: string
  name: string
  state: "creating" | "running" | "stopped" | "destroying" | "error"
  registryState: string
  size: string
  memoryMib: number
  cpus: number
  image: string
  createdAt: string
  labels?: Record<string, string>
}
