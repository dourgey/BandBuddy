type Listener = (peak: number | null) => void
const listeners = new Map<string, Set<Listener>>()
export function trackLevelObserved(id: string): boolean { return listeners.has(id) }
export function subscribeTrackLevel(id: string, listener: Listener): () => void {
  const set = listeners.get(id) ?? new Set<Listener>(); set.add(listener); listeners.set(id, set)
  return () => { set.delete(listener); if (!set.size) listeners.delete(id) }
}
export function publishTrackLevel(id: string, peak: number | null): void { listeners.get(id)?.forEach(listener => listener(peak)) }
export function publishNativeTrackLevels(peaks?: Record<string, number>): void {
  for (const id of listeners.keys()) publishTrackLevel(id, peaks ? peaks[id] ?? 0 : null)
}
export function clearTrackLevels(): void { for (const id of listeners.keys()) publishTrackLevel(id, 0) }
