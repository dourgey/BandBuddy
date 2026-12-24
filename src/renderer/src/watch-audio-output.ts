import { retainArsenalSink } from './arsenal/native-output.js'

/** Observe only while a Web Audio graph owns an output. Device enumeration
 * never requests microphone access. A failed enumeration proves nothing. */
export function watchAudioOutput(
  context: AudioContext,
  preferred: string,
  changed: (available: boolean) => void
): () => void {
  const devices = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices
  if (!devices?.addEventListener) return () => {}
  let ticket = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const inspect = async (check: number): Promise<void> => {
    let available = true
    if (preferred && preferred !== 'default') {
      if (!devices.enumerateDevices) return
      const list = await devices.enumerateDevices()
      available = list.some(item => item.kind === 'audiooutput' && item.deviceId === preferred)
    }
    if (check !== ticket || context.state === 'closed' || retainArsenalSink(context, preferred)) return
    changed(available)
  }
  const schedule = (): void => {
    clearTimeout(timer)
    const check = ++ticket
    timer = setTimeout(() => { void inspect(check).catch(() => {}) }, 120)
  }
  devices.addEventListener('devicechange', schedule)
  return () => {
    ticket++
    clearTimeout(timer)
    devices.removeEventListener('devicechange', schedule)
  }
}
