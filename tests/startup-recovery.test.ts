import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { StartupRecovery } from '../src/main/startup-recovery.js'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'bb-startup-recovery-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

function journal() {
  return JSON.parse(readFileSync(join(root, 'startup-recovery.json'), 'utf8'))
}

describe('launch recovery journal', () => {
  it('does not enter safe mode after repeated voluntary exits during cold startup', () => {
    for (let i = 0; i < 3; i++) {
      const attempt = new StartupRecovery(root)
      expect(attempt.safeMode).toBe(false)
      attempt.begin()
      attempt.cancelLaunch()
      expect(journal().failures).toBe(0)
    }
  })

  it('rolls back only the active attempt and ignores late success or shutdown callbacks', () => {
    new StartupRecovery(root).begin() // An earlier process crashed.
    const attempt = new StartupRecovery(root)
    attempt.begin()
    attempt.begin()
    expect(journal().failures).toBe(2)
    attempt.cancelLaunch()
    attempt.success()
    attempt.fail()
    attempt.cancelLaunch()
    expect(journal()).toMatchObject({ failures: 1, rendered: false })
    expect(new StartupRecovery(root).safeMode).toBe(false)
  })

  it('keeps actual startup failures, renderer crashes and explicit recovery decisions', () => {
    for (let i = 1; i <= 2; i++) {
      const attempt = new StartupRecovery(root)
      attempt.begin()
      attempt.fail('startup')
      attempt.cancelLaunch()
      expect(journal().failures).toBe(i)
    }
    const recovery = new StartupRecovery(root)
    expect(recovery.safeMode).toBe(true)
    recovery.begin()
    recovery.cancelLaunch()
    expect(journal().failures).toBe(2)
    const retried = new StartupRecovery(root)
    retried.begin()
    retried.success()
    retried.cancelLaunch()
    expect(journal()).toMatchObject({ failures: 0, rendered: true })
    retried.fail()
    retried.cancelLaunch()
    expect(journal().failures).toBe(2)
    const reset = new StartupRecovery(root)
    reset.begin()
    reset.clear()
    reset.cancelLaunch()
    expect(journal().failures).toBe(0)
  })
})
