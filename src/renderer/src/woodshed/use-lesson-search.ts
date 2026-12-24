import { useEffect, useRef, useState } from 'react'
import type { LessonHit } from './lesson-body.js'
import type { LessonInstrument } from './lesson-document.js'
import { lessonTerms, searchLessons } from './lesson-search.js'

export function useLessonSearch(query: string, previousView?: LessonInstrument) {
  const worker = useRef<Worker | null>(null)
  const [response, setResponse] = useState<{ query: string; hits: LessonHit[]; failed?: boolean }>()
  const { systemId, terms, view } = lessonTerms(query, previousView)
  const enabled = typeof Worker !== 'undefined' && terms.join('').length >= 2
  const key = JSON.stringify([query, previousView])
  useEffect(() => {
    if (!enabled) return
    const timer = window.setTimeout(() => {
      const failed = () => {
        worker.current?.terminate()
        worker.current = null
        setResponse({ query: key, hits: [], failed: true })
      }
      try {
        const reader = worker.current ??= new Worker(new URL('./lesson-search.worker.ts', import.meta.url), { type: 'module' })
        reader.onmessage = event => setResponse(event.data)
        reader.onerror = failed
        reader.postMessage({ query: key, terms, view: systemId ? view : undefined })
      } catch { failed() }
    }, 220)
    return () => window.clearTimeout(timer)
  }, [key, enabled])
  useEffect(() => {
    if (enabled) return
    worker.current?.terminate()
    worker.current = null
  }, [enabled])
  useEffect(() => () => worker.current?.terminate(), [])
  const current = response?.query === key ? response : undefined
  return {
    results: query.trim() ? searchLessons(query, previousView, current?.hits) : null,
    pending: enabled && !current, failed: current?.failed
  }
}
