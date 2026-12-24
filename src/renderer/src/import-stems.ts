import { STEM_META, STEM_ORDER, type ImportStemsOptions, type StemType } from '@shared/domain.js'

export interface StemChoice {
  path: string
  preset: StemType | null
  name: string
  renamed?: boolean
}

// A lead guitar is more specific than a guitar. Match whole English words
// so "brass" or "otherworld" do not reserve a track.
const specificFirst = [...STEM_ORDER].sort((a, b) => b.length - a.length)
const patterns = specificFirst.map(type => ({
  type, re: new RegExp('(?:^|[^a-z])' + type.replace('_', '[^a-z]*') + '(?:$|[^a-z])', 'i')
}))

export function inferStemChoices(files: { path: string; inferredTitle: string }[]): StemChoice[] {
  const reserved = new Set<StemType>()
  return files.map(({ path, inferredTitle }) => {
    const match = patterns.find(({ type, re }) => re.test(inferredTitle) || inferredTitle.includes(STEM_META[type].label))?.type
    const preset = match && !reserved.has(match) ? match : null
    if (preset) reserved.add(preset)
    return { path, preset, name: preset ? STEM_META[preset].label : inferredTitle.slice(0, 80) }
  })
}

// File names are editable. The preset determines routing even after renaming.
// Reserve explicit choices first. Drums bypass pitch shifting, so use that
// slot for an unclassified track only when all eleven slots are required.
export function assignStemSlots(files: StemChoice[]): ImportStemsOptions['files'] {
  const available = STEM_ORDER.filter(type => !files.some(file => file.preset === type))
    .sort((a, b) => Number(a === 'drums') - Number(b === 'drums'))
  return files.map(({ path, preset, name }) => {
    const type = preset ?? available.shift()
    if (!type) throw new Error(`每次最多导入 ${STEM_ORDER.length} 条音轨`)
    return { path, type, name }
  })
}
