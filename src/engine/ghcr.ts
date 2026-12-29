/** A public blob of ghcr.io, from the first of `repositories` that gives it. The caller checks its sha256. */
export async function ghcrBlob(repositories: string[], sha256: string, timeoutMs: number): Promise<Buffer> {
  const failed: string[] = []
  for (const repository of repositories) {
    try {
      const auth = (await (await fetch(`https://ghcr.io/token?scope=repository:${repository}:pull`, { signal: AbortSignal.timeout(30_000) })).json()) as { token?: string }
      const res = await fetch(`https://ghcr.io/v2/${repository}/blobs/sha256:${sha256}`, { headers: auth.token ? { Authorization: `Bearer ${auth.token}` } : {}, signal: AbortSignal.timeout(timeoutMs) })
      if (!res.ok) throw new Error(`answered ${res.status}`)
      return Buffer.from(await res.arrayBuffer())
    } catch (err) {
      failed.push(`${repository}: ${err instanceof Error ? err.message : err}`)
    }
  }
  throw new Error(`ghcr.io could not give it (${failed.join("; ")})`)
}
