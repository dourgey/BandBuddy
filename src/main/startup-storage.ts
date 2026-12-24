import { checkEnvironmentStorage } from './environment-storage.js'
import type { AppPaths } from './paths.js'

/** These three write probes reserve no space. Unlike the installer, startup
 * does not need a shared volume budget, so their flushes may overlap. */
export async function checkStartupStorage(paths: Pick<AppPaths, 'dataRoot' | 'cacheRoot' | 'jobsRoot'>): Promise<void> {
  const checks = await Promise.allSettled([
    checkEnvironmentStorage([{ directory: paths.dataRoot, bytes: 0, purpose: '曲库数据库与备份' }], 0),
    checkEnvironmentStorage([{ directory: paths.cacheRoot, bytes: 0, purpose: '临时文件与下载缓存' }], 0),
    checkEnvironmentStorage([{ directory: paths.jobsRoot, bytes: 0, purpose: '任务中间结果' }], 0)
  ])
  // Finish cleaning up every temporary probe before showing recovery actions.
  for (const check of checks) if (check.status === 'rejected') throw check.reason
}
