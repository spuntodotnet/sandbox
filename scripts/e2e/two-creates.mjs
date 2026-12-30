// Real-engine test of two creates of one box at once, then a create of another box (2026-12-30: the first's VMM stayed,
// on a network given to that other box). `node two-creates.mjs <engine.mjs>`, ON the machine of scripts/up.sh, daemon
// stopped (one engine per machine), with `npm i @opentelemetry/api` beside it. Up to 0.6.16: every box in error.
const { engine } = await import(process.argv[2])
import { execSync } from "node:child_process"
const sh = (c) => { try { return execSync(c, { encoding: "utf8" }).trim() } catch { return "" } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const input = (id, image = "debian:12") => ({ sandboxId: id, name: id, image, bootstrap: "sleep infinity", env: { SPUNTO_SANDBOX_TOKEN: "sbx_t" }, volumes: [{ name: "workspace", size: 2, mount: "/workspace", persist: "keep" }] })
const settle = async (h) => { for (let i = 0; i < 120; i++) { const d = await engine.describe({ handle: h }); if (d.state !== "creating") return d; await sleep(250) } return { state: "creating" } }
const vmm = (h) => sh(`systemctl is-active spunto-fc-${h}`)
const say = (r) => r.status === "fulfilled" ? "ok" : `refused (${r.reason.code}) ${r.reason.message}`
console.error = console.warn = console.log.bind(console, "   "); const out = (...a) => process.stdout.write(a.join(" ") + "\n"); console.log = () => {}
await engine.create(input("warm")); await settle("sbx-warm"); await engine.create(input("warm2", "alpine:3.20")); await settle("sbx-warm2")
for (const [name, second] of [["same image", "debian:12"], ["another image", "alpine:3.20"]]) {
  let bad = 0, other = 0; const seen = new Set()
  for (let n = 0; n < 4; n++) {
    const id = `t${n}`, h = `sbx-${id}`
    const r = await Promise.allSettled([engine.create(input(id)), engine.create(input(id, second))])
    await sleep(400); const d0 = await settle(h); await sleep(200)
    // the next box, as the CI runner of that morning
    await engine.create(input("next")); const next = await settle("sbx-next"); const d = await settle(h)
    if (d.state !== "running") bad++; if (next.state !== "running") other++
    seen.add(`${r.map(say).join(" / ")} → ${d.state}${d.detail && d.state === "error" ? ` (${d.detail.slice(-22)})` : ""}, VMM ${vmm(h)} ; next box ${next.state}${next.state === "error" ? ` (${/Resource busy/.test(next.detail) ? "tap busy" : next.detail.slice(0, 60)})` : ""}`)
    await engine.destroy({ handle: "sbx-next" }); await engine.destroy({ handle: h }); await sleep(300)
  }
  out(`${name} : ${bad}/4 boxes in error, ${other}/4 next boxes in error`); for (const s of seen) out("  -", s)
}
for (const h of ["sbx-warm", "sbx-warm2"]) await engine.destroy({ handle: h }); await sleep(1500)
out("VMMs left:", sh("pgrep -c firecracker") || "0", "; disks:", sh("zfs list -H -o name -r default/spunto | grep -cE '/(vms|mem)/.'") || "0"); process.exit(0)
