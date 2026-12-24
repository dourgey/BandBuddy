import { useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { JobRecord } from '@shared/domain.js'

export const taskFinished = (job: JobRecord): boolean =>
  ['completed', 'failed', 'cancelled', 'interrupted'].includes(job.status)

function updateFeed(previous: JobRecord[], job: JobRecord): JobRecord[] {
  const index = previous.findIndex(item => item.id === job.id)
  if (index < 0) return [job, ...previous].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  const next = previous.slice()
  next[index] = job
  return next
}

// While a SQLite snapshot is in flight keep only the latest event for each job.
// Restarting the read on every progress tick can starve the initial task list.
export async function readTaskSnapshot(options: { activeOnly?: boolean; limit?: number }): Promise<JobRecord[]> {
  const pending = new Map<string, JobRecord>()
  const unsubscribe = window.bandbuddy.tasks.onChanged(job => { if (job && job.type !== 'transcribe') pending.set(job.id, job) })
  try {
    let jobs = (await window.bandbuddy.tasks.list(options)).filter(job => job.type !== 'transcribe')
    for (const job of pending.values()) jobs = updateFeed(jobs, job)
    return jobs
  } finally { unsubscribe() }
}

// Progress is displayed only in the drawer. Avoid repainting an entire room
// for every progress event, while keeping phase changes for vocal splitting.
const transportTasks = (jobs: JobRecord[]) => jobs.map(job => ({
  ...job, progress: 0, phase: job.type === 'vocalSplit' ? job.phase : ''
}))

export function useTaskFeed() {
  const client = useQueryClient()
  const query = useQuery({
    queryKey: ['tasks'], queryFn: () => readTaskSnapshot({ activeOnly: true }),
    networkMode: 'always', select: transportTasks
  })
  useEffect(() => window.bandbuddy.tasks.onChanged(job => {
    if (!job) {
      void client.invalidateQueries({ queryKey: ['tasks'] })
      return
    }
    if (job.type === 'transcribe') return
    for (const [key, data] of client.getQueriesData<JobRecord[]>({ queryKey: ['tasks'] })) {
      if (!data) {
        // A completion can also enqueue the next stage. Obtain that new set
        // immediately, even if the first read has stalled. Progress alone is
        // reconciled by readTaskSnapshot and never restarts a query.
        if (taskFinished(job)) {
          void client.cancelQueries({ queryKey: key, exact: true })
          void client.invalidateQueries({ queryKey: key, exact: true })
        }
        continue
      }
      const next = updateFeed(data, job)
      // Terminal events notify the transport of a finished split. Keep only
      // recent completions here, the drawer owns the paged history.
      const historyLimit = typeof key[2] === 'number' ? key[2] + 1 : 20
      let finished = 0
      client.setQueryData(key, taskFinished(job)
        ? next.filter(item => !taskFinished(item) || ++finished <= historyLimit || item.id === job.id)
        : next)
    }
  }), [client])
  return query
}
