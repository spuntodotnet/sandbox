import type { Vm } from "./registry"
import { run } from "./host-commands"

/**
 * Who the kernel kills when `vms.slice` (or the machine) is out of memory: by itself, the biggest box, a
 * database as well as a CI job (2026-12-31). `oom_score_adj` counts in thousandths of that memory, added
 * to what a box holds: at -500 a box goes after every other one, at 250 before nearly all.
 *  - `database`, then `service` and any box labelled `cloud.interactive: "1"` (a workshop, a desktop): last;
 *  - `build`, `test`, and any box labelled `cloud.restartable: "1"` (a CI runner): first, their work can be
 *    started again;
 *  - the others, a `sandbox`, a `job` (it may have written half of its work), a box without the label:
 *    between the two, nothing is set.
 * Never -1000: a box must still die at its own limit (`memoryLimits`), or it would hang there.
 */
export const RESTARTABLE_SCORE = 250
const SCORES: Record<string, number> = { database: -500, service: -250, build: RESTARTABLE_SCORE, test: RESTARTABLE_SCORE }
export function oomScoreOf(vm: Pick<Vm, "labels">): number {
  const kind = vm.labels?.["cloud.kind"] ?? ""
  const score = Object.hasOwn(SCORES, kind) ? SCORES[kind]! : 0
  // A database stays one, whatever else its labels say.
  if (score < 0) return score
  if (isInteractive(vm)) return SCORES.service!
  return vm.labels?.["cloud.restartable"] === "1" ? RESTARTABLE_SCORE : score
}
/** Someone waits in front of it (`cloud.interactive: "1"`): it goes with the services, for the memory. */
export const isInteractive = (vm: Pick<Vm, "labels">) => vm.labels?.["cloud.interactive"] === "1"

/** On a VMM already running (systemd only sets it at a start: `set-property` refuses `OOMScoreAdjust`). */
export async function setOomScore(unit: string, score: number) {
  const pid = (await run("systemctl", ["show", "-p", "MainPID", "--value", unit])).trim()
  // 0: no main process (it ended meanwhile).
  if (/^[1-9]\d*$/.test(pid)) await run("choom", ["-n", String(score), "-p", pid])
}
