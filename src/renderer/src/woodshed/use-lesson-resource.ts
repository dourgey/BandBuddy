import { useEffect, useState } from 'react'

/** A slow response for the previous page must never replace the current lesson or score. */
export function useLessonResource<T>(
  load: (path: string, id: string) => Promise<T>, path?: string, id = ''
) {
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<{ path: string; id: string; attempt: number; value: T | null }>()
  useEffect(() => {
    if (!path) return
    let current = true
    void load(path, id).then(
      value => { if (current) setResult({ path, id, attempt, value }) },
      () => { if (current) setResult({ path, id, attempt, value: null }) }
    )
    return () => { current = false }
  }, [load, path, id, attempt])
  const value = result && result.path === path && result.id === id && result.attempt === attempt ? result.value : undefined
  return { value, failed: value === null, retry: () => setAttempt(n => n + 1) }
}
