import type { LessonDocument } from './lesson-document.js'

export interface LessonTempo {
  beats: number
  denominator: number
  bpm: number
  silentBars?: number
  accent?: boolean
}

// Match the first demonstration, not a number found in the lesson prose.
// A quarter-note mark of 60 means 120 eighth-note pulses on the 7/8 dial.
export function lessonTempo(lesson: LessonDocument): LessonTempo | undefined {
  const four = (bpm: number) => ({ bpm, beats: 4, denominator: 4 })
  if (lesson.id === 'ensemble-C01-2') return { ...four(60), silentBars: 1 }
  if (lesson.id === 'ensemble-C01-1') return { ...four(80), accent: false }
  if (['shared-8', 'shared-9', 'bass-5', 'bass-6', 'blues-3'].includes(lesson.id)) return four(60)
  const score = lesson.scores?.[0]?.src
  if (!score) return
  if (score === 'scores/ensemble-syncopation.musicxml') return four(66)
  if (score === 'scores/piano-two-against-three.musicxml') return { ...four(50), beats: 2 }
  if (score === 'scores/drums-seven-eight.musicxml') return { bpm: 120, beats: 7, denominator: 8 }
  if (score.startsWith('scores/drums-')) return four(score.endsWith('basic-groove.musicxml') ? 65 : 60)
  if (score.startsWith('scores/guitar-')) return four(score.endsWith('twelve-bar-blues.musicxml') ? 80 : 72)
}
