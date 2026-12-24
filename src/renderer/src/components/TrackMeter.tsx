import { useEffect, useRef } from 'react'
import { subscribeTrackLevel } from '../track-levels.js'
export function TrackMeter({ id, livePeak }: { id: string; livePeak?: number }): React.JSX.Element {
  const bar = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const paint = (peak: number | null): void => {
      const element = bar.current
      if (!element) return
      const meter = element.parentElement
      if (meter && meter.hasAttribute('data-unavailable') !== (peak === null)) {
        meter.toggleAttribute('data-unavailable', peak === null)
        meter.setAttribute('aria-label', peak === null ? '当前音频引擎未提供轨道电平' : '轨道实时电平')
        meter.title = peak === null ? '当前音频引擎未提供轨道电平' : ''
        meter.style.opacity = peak === null ? '.4' : ''
      }
      const value = peak ?? 0
      element.style.transform = `scaleX(${value <= 0 ? 0 : Math.max(0, Math.min(1, (20 * Math.log10(value) + 60) / 60))})`
      element.dataset.clip = String(value >= .99)
    }
    if (livePeak !== undefined) { paint(livePeak); return }
    paint(0); return subscribeTrackLevel(id, paint)
  }, [id, livePeak])
  return <span className="track-level-meter" aria-label="轨道实时电平"><span ref={bar} /></span>
}
