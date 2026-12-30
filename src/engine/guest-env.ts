import { q } from "./host-commands"

/**
 * The box's env as the init takes it. The init sources that file, then starts the bootstrap with variables of its own
 * (`start_bootstrap`, guest.ts): a caller's `B` or `SH` took their place, and the box ran with no bootstrap ever started
 * (2026-12-30). The init is on every image's own disk: a change of it unpacks them all again and leaves the boxes there
 * are as they were. So these names go to the bootstrap instead, which exports them before anything else runs.
 *
 * What the init still reads once the file is sourced; a test tries every name it has. `a`: the loop of `applets`.
 */
const READ_BY_INIT = new Set(["B", "SH", "AGENTPID", "AGENTSIG", "RESUMED", "a"])
/** Splits the init's own `$B sh`. No program ever got it from here: a shell does not take it from its environment. */
const LEFT_OUT = "IFS"

export const movesEnv = (env: Record<string, string>) => Object.keys(env).some((k) => READ_BY_INIT.has(k) || k === LEFT_OUT)

/**
 * `file`: what the init sources; `preamble`: what the bootstrap starts with. `asIs`: everything in the file, for the RAM
 * of a box started that way — its init compares the two, and one line less reads as a new identity.
 */
export function guestEnvOf(env: Record<string, string>, asIs = false): { file: string; preamble: string } {
  const all = Object.entries(env)
  const line = ([k, v]: [string, string]) => `${k}=${q(v)}`
  if (asIs || !movesEnv(env)) return { file: all.map(line).join("\n"), preamble: "" }
  const moved = all.filter(([k]) => READ_BY_INIT.has(k))
  return {
    file: all.filter(([k]) => !READ_BY_INIT.has(k) && k !== LEFT_OUT).map(line).join("\n"),
    preamble: moved.length ? ["# spunto env", ...moved.map((e) => `export ${line(e)}`), ""].join("\n") : "",
  }
}
