import { AudioLines, CircleHelp, ClipboardList, Copy as RestoreIcon, Minus, Settings, Square, X } from 'lucide-react'
import { lazy, Suspense, useEffect, useState } from 'react'
import { AiLauncher } from '../ai/AiLauncher.js'
import { rooms, type Room } from '../navigation.js'

const GuideDialog = lazy(() => import('./GuideDialog.js'))

export function Header({
  view,
  onView,
  taskCount,
  onTasks,
  onSettings,
  locked = false,
  recording = false,
  onClose
}: {
  view: Room
  onView(view: Room): void
  taskCount: number
  onTasks(): void
  onSettings(): void
  locked?: boolean
  recording?: boolean
  onClose?(): void
}): React.JSX.Element {
  const [maximized, setMaximized] = useState(false)
  const [helpOpen, setHelpOpen] = useState(false)

  useEffect(() => {
    const help = (event: KeyboardEvent): void => {
      if (event.key !== 'F1' || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
      event.preventDefault()
      if (!document.querySelector('[role="dialog"], [role="alertdialog"]')) setHelpOpen(true)
    }
    window.addEventListener('keydown', help)
    return () => window.removeEventListener('keydown', help)
  }, [])

  useEffect(() => {
    let active = true
    void window.bandbuddy.window.isMaximized().then((value) => { if (active) setMaximized(value) })
    const unsubscribe = window.bandbuddy.window.onMaximizedChange(setMaximized)
    return () => { active = false; unsubscribe() }
  }, [])

  return <header className="titlebar">
    <div className="brand no-drag" onClick={() => { if (!locked) onView('library') }} role="button" aria-disabled={locked} onKeyDown={(event) => { if (!locked && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); onView('library') } }} tabIndex={locked ? -1 : 0}>
      <span className="brand-mark"><AudioLines size={16} /></span>
      <span><b>BandBuddy</b><small>音乐练习伴侣</small></span>
    </div>
    <nav className="top-nav no-drag" aria-label="主导航" title={locked ? '正在载入音轨' : undefined}>
      {rooms.map(({ id, label, description, icon: Icon }) =>
        <button key={id} data-room={id} disabled={locked} aria-current={view === id ? 'page' : undefined} title={description} className={view === id ? 'active' : ''} onClick={() => onView(id)}><Icon size={18} />{label}</button>
      )}
    </nav>
    {recording && <span className="recording-navigation-note" role="status">录音中 · 可切页浏览</span>}
    <div className="title-actions no-drag">
      <button className="quiet-button guide-button" title="使用指南（F1）" aria-label="使用指南" aria-haspopup="dialog" onClick={() => setHelpOpen(true)}><CircleHelp size={18} /></button>
      {helpOpen && <Suspense fallback={null}><GuideDialog room={view} onClose={() => setHelpOpen(false)} /></Suspense>}
      <AiLauncher />
      <button className="quiet-button" title="任务" disabled={locked} onClick={onTasks}><ClipboardList size={18} />任务{taskCount > 0 && <i className="count-badge">{taskCount}</i>}</button>
      <span className="title-divider" />
      <button className="quiet-button" title={recording ? '外观设置 · 录音持续进行' : '设置'} onClick={onSettings}><Settings size={18} />设置</button>
      <div className="window-controls">
        <button aria-label="最小化" onClick={() => void window.bandbuddy.window.minimize()}><Minus size={15} /></button>
        <button aria-label={maximized ? '还原' : '最大化'} onClick={() => void window.bandbuddy.window.toggleMaximize()}>{maximized ? <RestoreIcon size={12} /> : <Square size={12} />}</button>
        <button className="close" aria-label="关闭" onClick={() => onClose ? onClose() : void window.bandbuddy.window.close()}><X size={16} /></button>
      </div>
    </div>
  </header>
}
