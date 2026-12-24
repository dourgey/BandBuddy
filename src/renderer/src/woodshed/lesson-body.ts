import { lessonSections, type LessonDocument, type LessonInstrument } from './lesson-document.js'

export interface LessonHit {
  id: string
  snippet: string
  instrument?: LessonInstrument
}

// Preserve the original spelling for display. Only searchable text belongs
// here, never internal IDs, file names, reference URLs or diagram paths.
function paragraph(text: string, instrument?: LessonInstrument) {
  return { text, normalized: text.normalize('NFKC').toLowerCase(), instrument }
}

export function indexLesson(lesson: LessonDocument) {
  const lines = [
    lesson.summary, lesson.example, ...lesson.steps, ...lesson.checks,
    ...lesson.mistakes.flatMap(m => [m.problem, m.correction]), ...lesson.objectives,
    ...lessonSections(lesson).flatMap(section => [section.title, ...section.paragraphs]),
    ...[...lesson.scores ?? [], ...lesson.diagrams ?? []].map(item => item.caption)
  ].map(line => paragraph(line))
  for (const [instrument, context] of Object.entries(lesson.contexts ?? {})) {
    for (const text of [...context.paragraphs, context.example, ...context.steps ?? []]) {
      if (text) lines.push(paragraph(text, instrument as LessonInstrument))
    }
  }
  return { id: lesson.id, lines }
}

export function searchLessonBodies(index: ReturnType<typeof indexLesson>[], terms: string[], view?: LessonInstrument): LessonHit[] {
  if (!terms.length) return []
  const hits: LessonHit[] = []
  for (const { id, lines } of index) {
    const match = lines.find(line => (!view || !line.instrument || line.instrument === view) &&
      terms.every(term => line.normalized.includes(term)))
    if (!match) continue
    const start = Math.max(0, match.normalized.indexOf(terms[0]!) - 18)
    const end = start + 70
    hits.push({ id, snippet: (start ? '…' : '') + match.text.slice(start, end) + (end < match.text.length ? '…' : ''), instrument: match.instrument })
  }
  return hits
}
