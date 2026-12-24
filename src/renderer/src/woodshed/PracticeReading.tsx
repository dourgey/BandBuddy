import { useMemo } from 'react'
import type { LearningLocation } from './Learning.js'
import { LESSON_BY_ID } from './knowledge.js'
import { loadLesson } from './lesson-library.js'
import type { LessonInstrument } from './lesson-document.js'
import { useLessonResource } from './use-lesson-resource.js'

/** Practice reads the same authored source as the textbook; no second copy of the guitar variants. */
export function PracticeReading({ knowledge, view, onKnowledge }: { knowledge: string[]; view: LessonInstrument; onKnowledge?: (location: LearningLocation) => void }): React.JSX.Element | null {
  const preferred = view.startsWith('guitar-') ? 'guitar' : view
  const nodes = useMemo(() => [...new Set(knowledge)].flatMap(id => {
    const entry = LESSON_BY_ID.get(id)
    return entry ? [{ ...entry.node, system: entry.system.id }] : []
  }).sort((a, b) => Number(b.system === preferred) - Number(a.system === preferred)), [knowledge, preferred])
  const first = nodes[0]
  const { value: lesson, failed, retry } = useLessonResource(loadLesson, first?.document, first?.id)
  if (!first) return null
  const context = lesson?.contexts?.[view]
  return <div className="ws-practice-reading">
    {failed && <div role="alert">教材暂时打不开，可以继续练习。<button className="ws-knowledge-practice" onClick={retry}>重新加载教材</button></div>}
    {context && <details className="ws-practice-explanation"><summary>{context.label}</summary><p>{lesson.summary}</p>{context.paragraphs.map((p, i) => <p key={i}>{p}</p>)}</details>}
    {onKnowledge && <div className="ensemble-related">{nodes.map(node => <button className="ws-knowledge-practice" key={node.id} onClick={() => onKnowledge({ system: node.system, node: node.id, view })}>知识：{node.title}</button>)}</div>}
  </div>
}
