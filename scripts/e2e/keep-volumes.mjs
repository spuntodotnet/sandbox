// Real-engine test of volumes: create with a `keep` and a `box` volume, destroy keepVolumes (only the box one goes),
// create again with the same sandboxId, grow one volume, pause, destroy. Run ON the machine of scripts/up.sh, daemon stopped
// (one engine per machine), with dist/engine.mjs and `npm i @opentelemetry/api` in /opt/e2e.
import { engine } from "/opt/e2e/engine.mjs"
import { execSync } from "node:child_process"
const sh = (c) => { try { return execSync(c, { encoding: "utf8" }).trim() } catch (e) { return `ERR ${e.message.split("\n")[0]}` } }
const zv = () => sh("zfs list -H -o name,volsize -r default/spunto/vol default/spunto/ws 2>/dev/null | grep -E 'vol/kv1|ws/kv1' || true")
const wait = async (h, want) => { for (let i = 0; i < 120; i++) { const d = await engine.describe({ handle: h }); if (d.state === want) return d; await new Promise((r) => setTimeout(r, 1000)) } throw new Error(`${h} never ${want}`) }
const input = { sandboxId: "kv1", name: "kv1", image: "ubuntu:24.04", bootstrap: "sleep infinity", env: { SPUNTO_SANDBOX_TOKEN: "sbx_t" }, volumes: [{ name: "data", size: 1, mount: "/data", persist: "keep" }, { name: "tmp", size: 1, mount: "/tmp2" }] }
const h = "sbx-kv1"
console.log("1. create"); await engine.create(input); console.log((await wait(h, "running")).state); console.log(zv())
console.log("2. destroy keepVolumes:true"); await engine.destroy({ handle: h, keepVolumes: true }); for (let i = 0; i < 60 && (await engine.describe({ handle: h })).state !== "missing"; i++) await new Promise((r) => setTimeout(r, 1000)); console.log(zv(), "<- keep stays, tmp gone?")
console.log("3. create again, same sandboxId"); await engine.create(input); console.log((await wait(h, "running")).state); console.log(zv())
console.log("4. grow data to 2 GiB"); console.log(JSON.stringify(await engine.grow({ handle: h, disk: "data", gb: 2 }))); console.log(zv())
console.log("5. pause + start"); await engine.pause({ handle: h }).catch((e) => console.log("pause:", e.message))
console.log("6. destroy (all)"); await engine.destroy({ handle: h }); for (let i = 0; i < 60 && (await engine.describe({ handle: h })).state !== "missing"; i++) await new Promise((r) => setTimeout(r, 1000)); console.log("left:", zv() || "nothing")
process.exit(0)
