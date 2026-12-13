import { useEffect, useRef, useState } from 'react'

const actions = ['播放暂停', '回到起点', '上一段', '下一段', '切换伴奏'] as const
type Action = typeof actions[number]
type Bindings = Partial<Record<Action, { key: string; label: string }>>
const storageKey = 'bandbuddy.practice.midi.v1'

export function pedalEvent(device: string, bytes: Uint8Array) {
  const [status, number, value] = bytes
  if (status === undefined || number === undefined || value === undefined) return null
  const type = status & 240
  if (![128, 144, 176].includes(type)) return null
  const name = (type === 176 ? 'CC ' : 'Note ') + number
  return { key: [device, status & 15, name].join('/'), label: name, down: type === 176 ? value >= 64 : type === 144 && value > 0 }
}

export function usePedal(locked: boolean, handlers: Record<Action, () => void>) {
  const [access, setAccess] = useState<MIDIAccess | null>(null)
  const [status, setStatus] = useState('')
  const [learning, learn] = useState<Action | null>(null)
  const [bindings, save] = useState<Bindings>(() => {
    try { return JSON.parse(localStorage.getItem(storageKey) ?? '{}') ?? {} } catch { return {} }
  })
  const latest = useRef({ locked, handlers, learning, bindings })
  latest.current = { locked, handlers, learning, bindings }
  const toggle = async () => {
    if (access) { setAccess(null); learn(null); setStatus(''); return }
    if (!navigator.requestMIDIAccess) { setStatus('此环境不支持 MIDI'); return }
    try { setAccess(await navigator.requestMIDIAccess({ sysex: false })) } catch { setStatus('未获得 MIDI 输入权限') }
  }
  useEffect(() => { try { localStorage.setItem(storageKey, JSON.stringify(bindings)) } catch { setStatus('仅在本次练习中保存') } }, [bindings])
  useEffect(() => {
    if (!access) return
    const held = new Set<string>()
    const receive = (e: MIDIMessageEvent) => {
      const input = e.currentTarget as MIDIInput
      const event = e.data && pedalEvent(input.id, e.data)
      if (!event) return
      if (!event.down) { held.delete(event.key); return }
      if (held.has(event.key)) return
      held.add(event.key)
      const { handlers, bindings, locked, learning } = latest.current
      if (locked || document.querySelector('[data-dialog-open="true"]')) return
      if (learning) {
        const next = { ...bindings }
        for (const action of actions) if (next[action]?.key === event.key) delete next[action]
        next[learning] = { key: event.key, label: (input.name ?? 'MIDI') + ' · ' + event.label }
        save(next); learn(null)
      } else {
        const action = actions.find(key => bindings[key]?.key === event.key)
        if (action) handlers[action]()
      }
    }
    const inputs = new Set<MIDIInput>()
    const update = () => {
      inputs.forEach(input => input.removeEventListener('midimessage', receive))
      inputs.clear(); held.clear()
      access.inputs.forEach(input => {
        inputs.add(input)
        input.addEventListener('midimessage', receive)
      })
      setStatus(inputs.size ? '已连接 ' + inputs.size + ' 个输入设备' : '正在等待 MIDI 设备')
    }
    update()
    access.addEventListener('statechange', update)
    return () => {
      access.removeEventListener('statechange', update)
      inputs.forEach(input => input.removeEventListener('midimessage', receive))
    }
  }, [access])
  return { enabled: !!access, status, toggle, actions, learning, learn, bindings,
    clear(key: Action) { const next = { ...bindings }; delete next[key]; save(next); learn(null) } }
}
