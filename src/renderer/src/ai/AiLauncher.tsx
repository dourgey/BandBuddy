import { lazy, Suspense, useState } from 'react'
import { Sparkles } from 'lucide-react'
import './ai.css'

const AiChat = lazy(() => import('./AiChat.js'))

export function AiLauncher(): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [visited, setVisited] = useState(false)
  return <>
    <button className="quiet-button ai-launcher" aria-expanded={open} aria-label={open ? '收起邦邦' : '打开 AI 对话'} title="邦邦 · AI 对话" onClick={() => { setVisited(true); setOpen(!open) }}><Sparkles size={17} />AI</button>
    {visited && <Suspense fallback={null}><AiChat open={open} onOpenChange={setOpen} /></Suspense>}
  </>
}
