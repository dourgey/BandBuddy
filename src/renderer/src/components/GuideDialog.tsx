import { useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { Search, X } from 'lucide-react'
import guide from '../../../../resources/ai-assistant-guide.json'
import type { Room } from '../navigation.js'
import './guide.css'

const normalize = (text: string): string => text.normalize('NFKC').toLowerCase().replace(/[\s–—-]+/g, '')
const entries = guide.sections.flatMap(section => section.items.map(item => ({
  ...item, topic: section.id, title: section.title,
  search: normalize([section.title, item.question, item.keywords, item.answer].join(' '))
})))

export default function GuideDialog({ room, onClose }: { room: Room; onClose(): void }): React.JSX.Element {
  const [topic, setTopic] = useState<string>(room)
  const [search, setSearch] = useState('')
  const field = useRef<HTMLInputElement>(null)
  const terms = search.trim().split(/\s+/).map(normalize).filter(Boolean)
  const results = entries.filter(entry => terms.length ? terms.every(term => entry.search.includes(term)) : entry.topic === topic)

  return <Dialog.Root open onOpenChange={open => { if (!open) onClose() }}><Dialog.Portal>
    <Dialog.Overlay className="dialog-overlay" data-dialog-open="true" />
    <Dialog.Content className="dialog-content guide-dialog" aria-describedby={undefined} onOpenAutoFocus={event => { event.preventDefault(); field.current?.focus() }}>
      <Dialog.Title>使用指南</Dialog.Title>
      <Dialog.Close className="dialog-close" aria-label="关闭使用指南"><X size={18} /></Dialog.Close>
      <div className="guide-search">
        <Search size={17} />
        <input ref={field} aria-label="搜索使用指南" value={search} onChange={event => setSearch(event.target.value)} placeholder="搜索所有主题，如 去人声、循环、没声音" />
        {search && <button aria-label="清空搜索" onClick={() => { setSearch(''); field.current?.focus() }}><X size={15} /></button>}
      </div>
      <div className="guide-body">
        <nav aria-label="指南主题">{guide.sections.map(section =>
          <button key={section.id} aria-current={!terms.length && topic === section.id ? 'true' : undefined} onClick={() => { setSearch(''); setTopic(section.id) }}>{section.title}</button>
        )}</nav>
        <section key={topic + ':' + search} aria-label="使用说明" tabIndex={0}>
          {terms.length > 0 && <p role="status">{results.length ? `找到 ${results.length} 条说明` : '没有匹配的说明。试试换个词，或从左侧选择主题。'}</p>}
          {results.map(entry => <article key={entry.question}>
            {terms.length > 0 && <small>{entry.title}</small>}
            <h3>{entry.question}</h3><p>{entry.answer}</p>
          </article>)}
        </section>
      </div>
    </Dialog.Content>
  </Dialog.Portal></Dialog.Root>
}
