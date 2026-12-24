import { NotationBody } from './NotationBody.js'
import { useRef, useState } from 'react'
import { BookOpen, ChevronRight, Guitar, AudioLines, Music2, Drum, Piano, KeyboardMusic, SlidersHorizontal, Search, X } from 'lucide-react'
import { LEARNING_SYSTEMS, type KnowledgeReference, type ReadingSystem, type SystemId } from './knowledge.js'
import { PRACTICE_EXERCISES, type PracticeLocation } from './practice-curriculum.js'
import { ENSEMBLE_EXERCISES, ENSEMBLE_INSTRUMENTS, ENSEMBLE_PREREQUISITES } from './ensemble-curriculum.js'
import { lessonSections, type LessonContext, type LessonInstrument, type LessonScore } from './lesson-document.js'
import { loadLesson, loadLessonScore, lessonDiagramUrl } from './lesson-library.js'
import { useLessonSearch } from './use-lesson-search.js'
import { lessonTempo, type LessonTempo } from './lesson-tempo.js'
import { useLessonResource } from './use-lesson-resource.js'
import { LESSON_INSTRUMENTS, LessonTabs } from './LessonTabs.js'
import { MusicXmlScore } from './MusicXmlScore.js'
import './learning.css'
import './ensemble.css'

export interface LearningLocation { system: SystemId | null; node: string | null; view?: LessonInstrument; query?: string }
const icons = { shared: BookOpen, guitar: Guitar, bass: AudioLines, ukulele: Guitar, blues: Music2, drums: Drum, piano: Piano, keyboard: KeyboardMusic, synth: SlidersHorizontal, ensemble: BookOpen }
// Synthesis has its own reading route and uses pitched keyboard notation when needed.
const variants = (system: SystemId) => system === 'guitar' ? LESSON_INSTRUMENTS.slice(0, 2) : ['shared', 'ensemble', 'blues'].includes(system) ? LESSON_INSTRUMENTS : LESSON_INSTRUMENTS.filter(i => i.id === (system === 'synth' ? 'keyboard' : system))
export const practiceInstrumentForView = (view: LessonInstrument): NonNullable<PracticeLocation['instrument']> => view.startsWith('guitar-') ? 'guitar' : view as NonNullable<PracticeLocation['instrument']>

export function LearningBreadcrumb({ location, onNavigate }: { location: LearningLocation; onNavigate: (next: LearningLocation) => void }): React.JSX.Element {
  const system = LEARNING_SYSTEMS.find(s => s.id === location.system)
  const node = system?.stages.flatMap(s => s.nodes).find(n => n.id === location.node)
  return <>
    <button onClick={() => onNavigate({ system: null, node: null, view: location.view })}>系统学习</button>
    {location.query && node && <><ChevronRight size={13} /><button onClick={() => onNavigate({ ...location, system: null, node: null })}>返回搜索结果</button></>}
    {system && <><ChevronRight size={13} /><button onClick={() => onNavigate({ system: system.id, node: null, view: location.view })} aria-current={!node ? 'page' : undefined}>{system.title}</button></>}
    {node && <><ChevronRight size={13} /><span aria-current="page">{node.title}</span></>}
  </>
}

interface LearningProps {
  location: LearningLocation
  onNavigate: (next: LearningLocation) => void
  onPractice?: (next: PracticeLocation) => void
  onTempo?: (tempo: LessonTempo) => void
}
function LearningHome({ location, onNavigate }: LearningProps): React.JSX.Element {
  const [query, setQuery] = useState(location.query ?? '')
  const input = useRef<HTMLInputElement>(null)
  const { results, pending, failed } = useLessonSearch(query, location.view)
  const [page, setPage] = useState(1)
  return <div className="ws-learning-home">
    <header className="ws-lesson-search-header">
      <h2>系统学习</h2>
      <div className="ws-lesson-search" role="search">
        <Search size={17} aria-hidden="true" />
        <input ref={input} type="search" aria-label="搜索课程" placeholder="搜课程或问题，如木吉他调音、节拍不稳"
          value={query} onChange={event => { setPage(1); setQuery(event.currentTarget.value) }} />
        {query && <button type="button" aria-label="清除搜索" onClick={() => { setQuery(''); input.current?.focus() }}><X size={16} /></button>}
      </div>
    </header>
    {results ? <>
      <p role="status" className="ws-lesson-result-count">{results.length ? `找到 ${results.length} 课` : pending ? '' : '没有找到课程。试试缩短关键词，或把乐器放在前面，如“钢琴 踏板”。'}
        {pending && ' 正在搜索正文…'}{failed && ' 正文暂时无法搜索，仍可按课名和关键词查找。'}
      </p>
      <div className="ws-lesson-results">{results.slice(0, page * 30).map(({ node, system, stage, view, snippet }) =>
        <button key={node.id} onClick={() => onNavigate({ system: system.id, node: node.id, view, query })}>
          <span>{node.title}</span><small>{system.title} · {stage.title}</small><ChevronRight size={16} />
          {snippet && <small className="ws-lesson-snippet">{snippet}</small>}
        </button>
      )}</div>
      {results.length > page * 30 && <button className="ws-button" onClick={() => setPage(value => value + 1)}>显示更多课程</button>}
    </> : <div className="ws-system-cards">{LEARNING_SYSTEMS.map(s => {
      const Icon = icons[s.id]
      return <button className="ws-system-card" aria-label={s.title} key={s.id} onClick={() => onNavigate({ system: s.id, node: null, view: location.view })}>
        <Icon size={29} strokeWidth={1.4} /><span><strong>{s.title}</strong><small>{s.description}</small></span><ChevronRight size={17} />
      </button>
    })}</div>}
  </div>
}

export function Learning({ location, onNavigate, onPractice, onTempo }: LearningProps): React.JSX.Element {
  const system = LEARNING_SYSTEMS.find(s => s.id === location.system)
  if (!system) return <LearningHome key={location.query} location={location} onNavigate={onNavigate} />
  const node = system.stages.flatMap(s => s.nodes).find(n => n.id === location.node)
  const options = variants(system.id)
  const selected = options.find(i => i.id === location.view)?.id ?? options[0]!.id
  const select = (view: LessonInstrument): void => onNavigate({ ...location, view })
  const prefix = ENSEMBLE_INSTRUMENTS.find(i => i.id === system.id)?.prefix
  if (!node) return <div className="ws-learning-map">
    <h2>{system.title}</h2>
    {options.length > 1 && <LessonTabs value={selected} onChange={select} options={options}><p className="ws-version-intro">{system.context}</p></LessonTabs>}
    {options.length === 1 && <p className="ws-version-intro">{system.context}</p>}
    <ol className="ws-knowledge-roadmap" aria-label={`${system.title}知识路线图`}>{system.stages.map((stage, i) => <li key={stage.title}>
      <div className="ws-stage-label"><span>{String(i + 1).padStart(2, '0')}</span><h3>{stage.title}</h3></div>
      <div className="ws-knowledge-nodes">{stage.goal && <p className="ws-stage-goal">阶段成果：{stage.goal}</p>}{stage.nodes.map(n => <button key={n.id} onClick={() => onNavigate({ system: system.id, node: n.id, view: selected })}>{n.title}<ChevronRight size={14} /></button>)}</div>
    </li>)}</ol>
    {prefix && <details className="ensemble-log"><summary>先修关系与进入条件</summary><dl>{ENSEMBLE_PREREQUISITES.filter(p => p.prefix === prefix).map(p => <div key={p.title}><dt>{p.title}</dt><dd>{p.detail}</dd></div>)}</dl></details>}
  </div>
  return <LessonArticle key={node.id} node={node} system={system} view={selected} select={select} onTempo={onTempo} onPractice={onPractice} onNavigate={next => onNavigate({ ...next, query: location.query })} />
}

function LessonArticle({ node, system, view, select, onPractice, onNavigate, onTempo }: {
  node: KnowledgeReference; system: ReadingSystem; view: LessonInstrument; select: (view: LessonInstrument) => void;
  onPractice?: (next: PracticeLocation) => void; onNavigate: (next: LearningLocation) => void
  onTempo?: LearningProps['onTempo']
}): React.JSX.Element {
  const { value: lesson, failed: error, retry } = useLessonResource(loadLesson, node.document, node.id)
  const context = lesson?.contexts?.[view]
  const tempo = lesson && lessonTempo(lesson)
  const instrument = practiceInstrumentForView(view)
  const related = [...PRACTICE_EXERCISES, ...ENSEMBLE_EXERCISES].filter(e => e.instrument === instrument && e.knowledge.includes(node.id) && !('kind' in e && e.kind === 'comprehensive'))
  const options = variants(system.id)
  const nodes = system.stages.flatMap(s => s.nodes), index = nodes.findIndex(n => n.id === node.id)
  const media = (lesson?.scores ?? []).filter(s => !s.instruments || s.instruments.includes(view))
  const diagrams = (lesson?.diagrams ?? []).filter(d => !d.instruments || d.instruments.includes(view))
  const showContextExample = options.length > 1 && context?.example
  return <NotationBody instrument={view} showStaffControl={media.length > 0} className="ws-knowledge-article" aria-busy={!lesson && !error}>
    <h2>{node.title}</h2>
    {error ? <div role="alert"><p>这节课暂时打不开。请重试，或从上方目录选择其他课程。</p><button onClick={retry}>重新加载教材</button></div> : !lesson ? <p role="status">正在加载教材…</p> : <>
      <p className="ws-lesson-summary">{lesson.summary}</p>
      {options.length > 1 && <LessonTabs value={view} onChange={select} options={options}><LessonContextContent context={context} label={options.find(o => o.id === view)!.label} /></LessonTabs>}
      {!showContextExample && <section><h3>把概念放进例子</h3><p>{context?.example ?? lesson.example}</p></section>}
      <details className="ws-lesson-explanation">
        <summary>查看学习目标和原理讲解</summary>
        <p className="ws-knowledge-context">{system.context}</p>
        {options.length === 1 && context && <LessonContextContent context={context} label={options[0]!.label} />}
        <section className="ws-lesson-objectives"><h3>读完这一课</h3><ul>{lesson.objectives.map(item => <li key={item}>{item}</li>)}</ul></section>
        {lessonSections(lesson).map((section, i) => <section key={i}><h3>{section.title}</h3>{section.paragraphs.map((p, j) => <p key={j}>{p}</p>)}</section>)}
      </details>
      {diagrams.map(d => <figure className={`ws-knowledge-figure${system.id === 'synth' ? ' ws-synth-figure' : ''}`} key={d.src}><div className="ws-lesson-diagram-scroll" role="region" aria-label={d.alt} tabIndex={0}><img src={lessonDiagramUrl(d.src)} alt={d.alt} /></div><figcaption>{d.caption}</figcaption></figure>)}
      {media.map(score => <LessonNotation key={score.src} score={score} />)}
      <section><h3>一步一步做</h3>
        {tempo && onTempo && <button className="ws-knowledge-practice" onClick={() => onTempo(tempo)}>
          打开节拍器 · {tempo.beats}/{tempo.denominator} · {tempo.bpm} BPM{tempo.silentBars ? ' · 响一小节，停一小节' : ''}
        </button>}
        <ol className="ws-lesson-steps">{(context?.steps ?? lesson.steps).map((step, i) => <li key={i}>{step}</li>)}</ol>
      </section>
      <section><h3>听到问题时怎样排查</h3><dl className="ws-lesson-mistakes">{lesson.mistakes.map((m, i) => <div key={i}><dt>{m.problem}</dt><dd>{m.correction}</dd></div>)}</dl></section>
      <section><h3>自检与复述</h3><ul>{lesson.checks.map((check, i) => <li key={i}>{check}</li>)}</ul></section>
      {lesson.references && <details className="ws-lesson-references"><summary>延伸阅读与资料来源</summary><ul>{lesson.references.map(ref => <li key={ref.url}><a href={ref.url} target="_blank" rel="noreferrer">{ref.title}</a></li>)}</ul></details>}
      {onPractice && system.id !== 'synth' && <section className="ws-lesson-practice-links"><h3>相关专项练习</h3>{related.length ? related.map(e => <button className="ws-knowledge-practice" key={e.id} onClick={() => onPractice({ instrument, exercise: e.id, view })}>{e.title}<ChevronRight size={14} /></button>) : <button className="ws-knowledge-practice" onClick={() => onPractice({ instrument, exercise: null, view })}>前往{LESSON_INSTRUMENTS.find(i => i.id === view)!.label}专项练习<ChevronRight size={14} /></button>}</section>}
      <nav className="ws-lesson-pagination" aria-label="教材章节">{index > 0 && <button onClick={() => onNavigate({ system: system.id, node: nodes[index - 1]!.id, view })}>上一课 · {nodes[index - 1]!.title}</button>}{index + 1 < nodes.length && <button onClick={() => onNavigate({ system: system.id, node: nodes[index + 1]!.id, view })}>下一课 · {nodes[index + 1]!.title}</button>}</nav>
    </>}
  </NotationBody>
}
function LessonContextContent({ context, label }: { context: LessonContext | undefined; label: string }): React.JSX.Element {
  if (!context) return <p>{label}也可以跟着下方的例子练习。</p>
  const notes = context.paragraphs.filter(p => p !== context.example)
  return <section className="ws-lesson-context">
    <h3>{context.label}</h3>
    {context.example && <p>{context.example}</p>}
    {context.example && notes.length > 0
      ? <details><summary>{label}演奏提示</summary>{notes.map((p, i) => <p key={i}>{p}</p>)}</details>
      : notes.map((p, i) => <p key={i}>{p}</p>)}
  </section>
}
function LessonNotation({ score }: { score: LessonScore }): React.JSX.Element {
  const { value: xml, failed, retry } = useLessonResource(loadLessonScore, score.src)
  return <figure className="ws-lesson-notation">{failed ? <div role="alert">谱例暂时打不开。<button onClick={retry}>重新加载谱例</button></div> : xml ? <MusicXmlScore xml={xml} label={score.caption} /> : <p role="status">正在加载谱例…</p>}<figcaption>{score.caption}</figcaption></figure>
}
