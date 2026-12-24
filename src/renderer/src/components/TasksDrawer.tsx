import * as Dialog from '@radix-ui/react-dialog'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, RefreshCw, Trash2, X } from 'lucide-react'
import { useState } from 'react'
import type { JobRecord } from '@shared/domain.js'
import { readTaskSnapshot, taskFinished } from '../task-feed.js'
import { statusLabel, toUserErrorMessage } from '../utils.js'

const names: Partial<Record<JobRecord['type'], string>> = {
  separate: '基础分轨', guitarSplit: '吉他细分轨', vocalSplit: '主唱与和声', normalizeStems: '整理已分轨文件',
  export: '音频导出', runtimeInstall: '环境安装'
}

export default function TasksDrawer({ onOpenChange, onOpenSettings }: {
  onOpenChange(value: boolean): void
  onOpenSettings(): void
}): React.JSX.Element {
  const client = useQueryClient()
  const [limit, setLimit] = useState(50)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const tasks = useQuery({
    queryKey: ['tasks', 'history', limit],
    queryFn: () => readTaskSnapshot({ limit: limit + 1 }),
    networkMode: 'always', staleTime: 0, gcTime: 0,
    placeholderData: previous => previous
  })
  const jobs = tasks.data ?? []
  const active = jobs.filter(job => !taskFinished(job))
  const history = jobs.filter(taskFinished)
  const refresh = (): Promise<void> => client.invalidateQueries({ queryKey: ['tasks'] })
  const run = async (action: () => Promise<unknown>): Promise<void> => {
    setBusy(true)
    setError('')
    try { await action(); await refresh() }
    catch (reason) { setError(toUserErrorMessage(reason, '操作失败，请刷新任务后重试')) }
    finally { setBusy(false) }
  }
  return <Dialog.Root open onOpenChange={onOpenChange}><Dialog.Portal>
    <Dialog.Overlay className="dialog-overlay" data-dialog-open="true" />
    <Dialog.Content className="drawer tasks-drawer" data-dialog-open="true" aria-describedby={undefined}>
      <Dialog.Title>任务</Dialog.Title><Dialog.Close className="dialog-close" aria-label="关闭任务"><X /></Dialog.Close>
      {tasks.isPending ? <p role="status">正在读取任务…</p> : tasks.isError ?
        <p role="alert">无法读取任务，请刷新后重试。</p> :
        <div className="task-summary">{active.length ? `${active.length} 个进行中` : '暂无进行中任务'}</div>}
      <div className="task-list">
        {tasks.isSuccess && !jobs.length && <div className="drawer-empty"><Check /><b>暂无任务</b></div>}
        {[...active, ...history.slice(0, limit)].map(job => {
          const outdated = job.errorCode === 'STALE_REFINEMENT'
          const retry = !outdated && ['failed', 'cancelled', 'interrupted'].includes(job.status)
          const progress = Math.round(job.progress * 100)
          const failure = job.status === 'failed' && job.errorMessage
            ? toUserErrorMessage(`${job.errorCode ?? ''} ${job.errorMessage}`, '任务执行失败，请重试') : ''
          return <article key={job.id}>
            <div className="task-heading">
              <b title={job.songTitle}>{job.songTitle || names[job.type]}</b>
              <span className={`task-status ${job.status}`}>{statusLabel(job.status)}</span>
              {!taskFinished(job) && <span className="task-progress" role="progressbar" aria-label="任务进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}>{progress}%</span>}
            </div>
            {job.songTitle && <small>{names[job.type]}</small>}
            {!taskFinished(job) && <progress value={job.progress} max={1} aria-hidden />}
            {(failure || outdated || !taskFinished(job)) && <p className={failure ? 'form-error' : ''}>{outdated ? '原分轨已更新，已跳过旧任务。' : failure || job.phase}</p>}
            <footer>
              {job.status === 'blockedRuntime' && <button disabled={busy} onClick={onOpenSettings}>查看分轨环境</button>}
              {!taskFinished(job) && job.status !== 'cancelling' && <button disabled={busy} onClick={() => void run(() => window.bandbuddy.tasks.cancel(job.id))}>取消</button>}
              {retry && <button disabled={busy} onClick={() => void run(() => window.bandbuddy.tasks.retry(job.id))}>重试</button>}
              {retry && ['ACCELERATOR_OOM', 'CUDA_OOM'].includes(job.errorCode ?? '') && <button disabled={busy} aria-label="使用 CPU 重试" onClick={() => void run(() => window.bandbuddy.tasks.retry(job.id, true))}>CPU 重试</button>}
            </footer>
          </article>
        })}
        {history.length > limit && <button className="outline-button" disabled={tasks.isFetching} onClick={() => setLimit(value => value + 50)}>查看更多历史任务</button>}
      </div>
      {error && <p role="alert" className="form-error">{error}</p>}
      <footer className="drawer-footer">
        <button className="outline-button" disabled={busy || !history.length} onClick={() => void run(() => window.bandbuddy.tasks.clearFinished())}><Trash2 size={16} />清除已完成</button>
        <button className="outline-button" disabled={busy} onClick={() => { setError(''); void refresh() }}><RefreshCw size={16} />刷新</button>
      </footer>
    </Dialog.Content>
  </Dialog.Portal></Dialog.Root>
}
