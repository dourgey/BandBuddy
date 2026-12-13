import { readdir, stat, unlink } from 'node:fs/promises'
import path from 'node:path'

export const DEFAULT_PLAYBACK_CACHE_MIB = 2048

// Only completed, content-addressed renders belong to the cache. Never follow
// directory entries into another folder or remove a file currently in a graph.
export async function playbackCacheUsage(root: string): Promise<number> {
  return trimPlaybackCache(root, new Set(), Infinity)
}

export async function trimPlaybackCache(root: string, pinned: ReadonlySet<string>, budget: number): Promise<number> {
  const candidates: { file: string; bytes: number; lastUse: number }[] = []
  let total = 0
  for (const item of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!item.isFile() || !/^[a-f0-9]{64}\.wav$/.test(item.name)) continue
    const file = path.join(root, item.name)
    const info = await stat(file).catch(() => null)
    if (!info) continue
    total += info.size
    if (!pinned.has(file)) candidates.push({ file, bytes: info.size, lastUse: info.mtimeMs })
  }
  for (const entry of candidates.sort((a, b) => a.lastUse - b.lastUse)) {
    if (total <= budget) break
    if (!pinned.has(entry.file) && await unlink(entry.file).then(() => true, () => false)) total -= entry.bytes
  }
  return total
}
