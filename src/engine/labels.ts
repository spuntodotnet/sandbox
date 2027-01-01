import { SandboxError } from "./types"

/** `labels` added to a box's; true when that changed something. */
export function addLabels(vm: { labels?: Record<string, string> }, labels: unknown): boolean {
  if (labels === undefined || labels === null) return false
  const all = typeof labels === "object" && !Array.isArray(labels) ? Object.entries(labels as object) : undefined
  if (!all || all.some(([, v]) => typeof v !== "string")) throw new SandboxError("labels: an object of strings expected", "invalid")
  const moved = all.filter(([k, v]) => vm.labels?.[k] !== v)
  if (moved.length) vm.labels = { ...vm.labels, ...Object.fromEntries(moved) }
  return moved.length > 0
}
