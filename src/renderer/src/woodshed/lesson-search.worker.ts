/// <reference types="vite/client" />
import { indexLesson, searchLessonBodies } from './lesson-body.js'
import type { LessonDocument, LessonInstrument } from './lesson-document.js'

// Dedicated search worker, only spawned after a pause in typing. Production
// bundles the text into the worker rather than requesting 295 modules per query.
const documents = import.meta.glob<LessonDocument>('../../../../resources/learning/documents/**/*.json', { import: 'default', eager: true })
const index = Object.values(documents).map(indexLesson)
self.onmessage = ({ data }: MessageEvent<{ query: string; terms: string[]; view?: LessonInstrument }>) => {
  self.postMessage({ query: data.query, hits: searchLessonBodies(index, data.terms, data.view) })
}
