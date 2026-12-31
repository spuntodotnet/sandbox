// Real-engine test of `cloud.interactive`: a full machine refuses the start of a sandbox, not once it has the label, and
// its rank follows the label while it runs. `node interactive.mjs <engine.mjs>`, ON the machine of scripts/up.sh, daemon
// stopped (one engine per machine), with `npm i @opentelemetry/api` beside it. It deletes its boxes.
process.env.SPUNTO_FC_ADMIT_RESERVE_MB = "1000000"; process.env.SPUNTO_FC_ADMIT_FLOOR_MB = "4096"
const { engine } = await import(process.argv[2])
import { execSync } from "node:child_process"
import { readFileSync } from "node:fs"
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const settle = async (h, want) => { for (let i = 0; i < 240; i++) { const d = await engine.describe({ handle: h }); if (d.state === want && !d.transition) return; if (d.state === "error") throw new Error(d.detail); await sleep(250) } throw new Error(`${h} is not ${want}`) }
const pid = (h) => execSync(`systemctl show -p MainPID --value spunto-fc-${h}`, { encoding: "utf8" }).trim()
const rank = (h) => readFileSync(`/proc/${pid(h)}/oom_score_adj`, "utf8").trim()
const input = (labels) => ({ sandboxId: "inter", name: "inter", image: "debian:12", size: "small", bootstrap: "sleep infinity", env: { SPUNTO_SANDBOX_TOKEN: "sbx_t" }, labels: { "cloud.kind": "sandbox", ...labels } })
const h = "sbx-inter"; let bad = 0
const check = (what, got, want) => { if (got !== want) bad = 1; console.log(`${got === want ? "ok  " : "FAIL"} ${what}: ${got}${got === want ? "" : `, expected ${want}`}`) }
const ask = (p) => p.then(() => "accepted", (e) => e.code)
check("a create without the label", await ask(engine.create(input({}))), "capacity")
check("a create with it", await ask(engine.create(input({ "cloud.interactive": "1" }))), "accepted")
await settle(h, "running"); check("its rank", rank(h), "-250")
const p = pid(h); await engine.start({ handle: h, labels: { "cloud.interactive": "0" } })
check("taken back while it runs", rank(h), "0"); check("same VMM", pid(h), p)
await engine.pause({ handle: h }); await settle(h, "stopped")
check("its start without the label", await ask(engine.start({ handle: h })), "capacity")
check("its start with it", await ask(engine.start({ handle: h, labels: { "cloud.interactive": "1" } })), "accepted")
await settle(h, "running"); check("its rank, from its RAM", rank(h), "-250")
await engine.destroy({ handle: h }); await sleep(3000); process.exit(bad)
