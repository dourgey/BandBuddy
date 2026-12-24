/** The authored lesson format in resources/learning. Paths are relative to that directory. */
export type LessonInstrument = 'guitar-electric' | 'guitar-acoustic' | 'bass' | 'ukulele' | 'drums' | 'piano' | 'keyboard'
export interface LessonSection { title: string; paragraphs: string[] }
export interface LessonScore { src: string; caption: string; instruments?: LessonInstrument[] }
export interface LessonDiagram { src: string; alt: string; caption: string; instruments?: LessonInstrument[] }
export interface LessonContext { label: string; paragraphs: string[]; example?: string; steps?: string[] }
export interface LessonDocument {
  id: string
  title: string
  summary: string
  objectives: string[]
  sections: LessonSection[]
  contexts?: Partial<Record<LessonInstrument, LessonContext>>
  example: string
  steps: string[]
  mistakes: { problem: string; correction: string }[]
  checks: string[]
  scores?: LessonScore[]
  diagrams?: LessonDiagram[]
  references?: { title: string; url: string }[]
}

/** Some authored lessons also contain a prose recap of the structured example,
 * steps and checks. Omit only complete recaps, keeping any extra explanation. */
export function lessonSections(lesson: LessonDocument): LessonSection[] {
  const recap = `实际操作顺序：${lesson.steps.join('；')}。这一例的结果要同时核对：${lesson.checks.join('；')}。`
  return lesson.sections.filter(({ paragraphs }) =>
    !(paragraphs.length === 2 && paragraphs[0] === lesson.example && paragraphs[1] === recap))
}
