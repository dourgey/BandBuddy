import { useEffect, useRef, useState } from 'react'
import type { AppSettings, SongDetail, SongSummary } from '@shared/domain.js'
import type { MultiTrackAudioEngine } from './audio-engine.js'
import { restorePractice, usePlayerStore } from './player-store.js'
import { allowAudioAction, isRecordingLocked } from './recording-session.js'
import { toUserErrorMessage } from './utils.js'

interface LoadOptions {
  engine: MultiTrackAudioEngine
  save(): Promise<void>
  settings(): Promise<AppSettings>
  pause(): void
  play(countIn: 0 | 4 | 8): Promise<boolean>
  onLoaded(openRoom: boolean): void
  onTasks(): void
  onError(message: string): void
}

/** Serialize UI commitments, not media reads. A later selection always wins. */
export function useSongLoading(options: LoadOptions) {
  const revision = useRef(0)
  const installing = useRef(false)
  const [loading, setLoading] = useState(false)
  const invalidate = (): void => { revision.current++; setLoading(false) }
  useEffect(() => () => { revision.current++ }, [])

  const prepare = async (target: SongSummary | string | SongDetail, autoPlay: boolean, replace: boolean, preserve = false) => {
    if (installing.current || !allowAudioAction()) return
    const id = typeof target === 'string' ? target : target.id
    const request = ++revision.current
    const current = (): boolean => request === revision.current
    if (!replace) {
      try { await options.save() } catch {
        if (current()) options.onError('练习设置保存失败，请重试后切换歌曲')
        return
      }
    }
    if (!current() || isRecordingLocked()) return
    let detail: SongDetail | null
    let audio: AppSettings
    try {
      detail = typeof target !== 'string' && 'practice' in target ? target : await window.bandbuddy.library.get(id)
      if (!current() || isRecordingLocked()) return
      if (!detail) { options.onError('歌曲不存在或已被删除'); return }
      if (detail.status !== 'ready') { options.onTasks(); return }
      audio = await options.settings()
    } catch (error) {
      if (current()) options.onError(toUserErrorMessage(error, '无法读取歌曲或播放设置，请重试'))
      return
    }
    if (!current() || isRecordingLocked()) return
    const previous = usePlayerStore.getState()
    if (replace && previous.song?.id !== id) return
    const resume = replace ? previous.playing : autoPlay
    options.pause()
    previous.setPlaying(false)
    const practice = preserve && previous.practice ? { ...previous.practice, positionMs: previous.currentMs } : detail.practice
    const next = { ...detail, practice: restorePractice({ ...detail, practice }) }
    const saved = next.practice
    if (!replace && saved.loopEnabled && saved.selectedSegmentId && saved.loopStartMs !== null && saved.loopEndMs !== null
      && (autoPlay || saved.positionMs < saved.loopStartMs || saved.positionMs >= saved.loopEndMs)) {
      saved.positionMs = saved.loopStartMs
    }
    // The engine swaps timelines asynchronously. Do not expose transport controls
    // for the new song until its actual timeline has been installed.
    installing.current = true
    setLoading(true)
    try {
      await options.engine.load(next, audio.audioOutputDeviceId, audio.latencyMode)
      if (!current()) return
      previous.loadSong(next)
      options.engine.applyPractice(next.practice, true)
      options.onLoaded(!replace)
    } catch (error) {
      if (!current()) return
      options.engine.unload()
      previous.unload()
      options.onError(toUserErrorMessage(error, '音频加载失败，请检查输出设备后从曲库重新打开'))
      return
    } finally {
      installing.current = false
      if (current()) setLoading(false)
    }
    if (!resume || isRecordingLocked()) return
    try {
      const started = await options.play(replace ? 0 : next.practice.countInBeats ?? 0)
      if (current() && started) previous.setPlaying(true)
    } catch (error) {
      if (current()) options.onError(toUserErrorMessage(error, '播放失败，请检查音频文件或输出设备'))
    }
  }

  return {
    loading, invalidate,
    openSong: (target: SongSummary | string, autoPlay = false) => prepare(target, autoPlay, false),
    replaceCurrentSong: (target: SongDetail, preserve = true) => prepare(target, false, true, preserve)
  }
}
