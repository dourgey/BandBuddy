import { describe, expect, it } from 'vitest'
import { STEM_ORDER } from '@shared/domain.js'
import { inferStemChoices, assignStemSlots } from '../src/renderer/src/import-stems.js'

const choices = (...titles: string[]) => inferStemChoices(titles.map(inferredTitle => ({ inferredTitle, path: inferredTitle + '.wav' })))

describe('direct stem import roles', () => {
  it('reserves specific roles before assigning unknown and repeated instruments', () => {
    const files = choices('Viola', 'Lead Vocals', 'Backing_Vocals', '主音吉他', '木吉他', 'guitar', 'guitar-2', '人声', 'otherworld')
    expect(files.map(x => x.preset)).toEqual([null, 'lead_vocals', 'backing_vocals', 'lead_guitar', 'acoustic_guitar', 'guitar', null, 'vocals', null])
    const assigned = assignStemSlots(files)
    expect(assigned.some(x => x.type === 'drums')).toBe(false)
    expect(new Set(assigned.map(x => x.type)).size).toBe(files.length)
    expect(assigned[6]?.name).toBe('guitar-2')
  })

  it('keeps an explicitly assigned drum role even when renamed or reordered', () => {
    const files = choices(...STEM_ORDER.map((_, i) => 'clip-' + i))
    expect(assignStemSlots(files).at(-1)?.type).toBe('drums')
    files[0] = { path: 'a.wav', preset: 'drums', name: '过门' }
    const assigned = assignStemSlots(files)
    expect(assigned[0]).toEqual({ path: 'a.wav', type: 'drums', name: '过门' })
    expect(new Set(assigned.map(x => x.type)).size).toBe(STEM_ORDER.length)
  })
})
