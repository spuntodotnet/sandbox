import dns from "node:dns"
import http from "node:http"
import https from "node:https"
import type { LookupFunction } from "node:net"

/**
 * The addresses of a bucket: those in IPv4 alone when it has some, those in IPv6 otherwise. Large uploads over IPv6 were seen to stall
 * where IPv4 never did. No « IPv4 first »: Node turns to the next address when one has not answered within 250 ms.
 */
export const inIPv4: LookupFunction = (host, o, cb) =>
  dns.lookup(host, { ...o, all: true }, (err, found) => {
    if (err) return cb(err, [])
    const four = found.filter((a) => a.family === 4)
    const kept = four.length ? four : found
    if (!kept.length) cb(Object.assign(new Error("no address"), { code: "ENOTFOUND" }), [])
    else if (o.all) cb(null, kept)
    else cb(null, kept[0]!.address, kept[0]!.family)
  })
// Not Node's own, whose connections may be anyone's, in IPv6. As it does, they drop one nobody used for 5 s.
const KEPT = { keepAlive: true, timeout: 5_000, lookup: inIPv4 }
const agents = { "http:": new http.Agent(KEPT), "https:": new https.Agent(KEPT) }
/** What a request to this address is made with. `fresh`: a connection of its own, kept for nobody. */
export const way = (url: URL, fresh = false) => ({ lookup: inIPv4, agent: fresh ? (false as const) : agents[url.protocol as keyof typeof agents] })

/** A bucket that says nothing for that long has gone. */
export const SILENCE_MS = 5 * 60_000
