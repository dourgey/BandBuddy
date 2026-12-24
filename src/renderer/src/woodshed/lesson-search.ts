import { LESSON_CATALOG } from './knowledge.js'
import type { LessonInstrument } from './lesson-document.js'
import type { LessonHit } from './lesson-body.js'

const normalize = (text: string) => text.normalize('NFKC').toLowerCase().trim()
const instruments: { names: string[]; view: LessonInstrument }[] = [
  { names: ['木吉他', '原声吉他', '民谣吉他'], view: 'guitar-acoustic' },
  { names: ['电吉他'], view: 'guitar-electric' },
  { names: ['贝斯', '贝司', 'bass'], view: 'bass' },
  { names: ['尤克里里', '尤克里厘', 'ukulele'], view: 'ukulele' },
  { names: ['架子鼓', '爵士鼓', '鼓组', '鼓 ', 'drums'], view: 'drums' },
  { names: ['现代键盘', '电子琴', 'keyboard'], view: 'keyboard' },
  { names: ['钢琴', 'piano'], view: 'piano' }
]
const index = LESSON_CATALOG.map(entry => ({
  entry,
  title: normalize(entry.node.title),
  keywords: normalize(entry.node.keywords ?? ''),
  group: normalize([entry.system.title, entry.system.id, entry.stage.title].join(' '))
}))

export function lessonTerms(query: string, previousView?: LessonInstrument) {
  const text = normalize(query)
  // An explicit instrument can also select the matching version of a shared lesson.
  const instrument = instruments.find(i => i.names.some(name => text.startsWith(name)))
  const genericGuitar = text.match(/^(吉他|guitar)/)?.[0]
  const prefix = instrument?.names.find(name => text.startsWith(name)) ?? genericGuitar ?? ''
  const systemId = genericGuitar || instrument?.view.startsWith('guitar-') ? 'guitar' : instrument?.view
  const view = instrument?.view ?? (genericGuitar && !previousView?.startsWith('guitar-') ? 'guitar-electric' : previousView)
  const terms = text.slice(prefix.length).trim().split(/\s+/).filter(Boolean)
  return { systemId, terms, view }
}

export function searchLessons(query: string, previousView?: LessonInstrument, hits: LessonHit[] = []) {
  const { systemId, terms, view } = lessonTerms(query, previousView)
  const body = new Map(hits.map(hit => [hit.id, hit]))
  if (!systemId && !terms.length) return []

  return index.flatMap(({ entry, title, keywords, group }) => {
    const direct = entry.system.id === systemId
    if (systemId && !direct && (!terms.length || !['shared', 'ensemble', 'blues'].includes(entry.system.id))) return []
    let rank = 0
    for (const term of terms) {
      if (title === term) rank += 4
      else if (title.includes(term)) rank += 3
      else if (keywords.includes(term)) rank += 2
      else if (group.includes(term)) rank += 1
      else {
        const match = body.get(entry.node.id)
        if (!match) return []
        return [{ ...entry, rank: 0, direct: false, view: match.instrument ?? view, snippet: match.snippet }]
      }
    }
    return [{ ...entry, rank, direct, view, snippet: '' }]
  }).sort((a, b) => Number(b.direct) - Number(a.direct) || b.rank - a.rank)
}
