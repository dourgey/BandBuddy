import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import WaveSurfer from 'wavesurfer.js'
import type { RecordingMeter, StemType } from '@shared/domain.js'
import { acquireWaveformPeaks } from '../waveform-peaks.js'
import { themeColor, useResolvedTheme } from '../appearance.js'
import { usePlayerStore } from '../player-store.js'
import { clamp } from '../utils.js'

export interface LiveWaveformInput {
  sessionId: string | null
  active: boolean
  meter: RecordingMeter
}

const placeholder = <div className="waveform-placeholder">{Array.from({ length: 72 }, (_, index) => <i key={index} style={{ height: `${12 + ((index * 19) % 35)}%` }} />)}</div>

function waveformSize(viewport: HTMLElement, durationMs: number, zoom: number) {
  return {
    height: Math.max(1, viewport.clientHeight),
    // Long tracks in narrow windows need less than one pixel per second.
    minPxPerSec: Math.max(1, viewport.clientWidth) * zoom / (durationMs / 1000)
  }
}

export function Waveform({
  peaksUrl,
  stemType,
  color: fallbackColor,
  durationMs,
  currentMs,
  loopStartMs,
  loopEndMs,
  zoom,
  scroll,
  disabled,
  live,
  recordingRange,
  onSeek,
  onRange,
  onViewChange
}: {
  stemType: StemType | 'recording'
  peaksUrl: string | null
  color: string
  durationMs: number
  currentMs?: number
  loopStartMs: number | null
  loopEndMs: number | null
  zoom: number
  scroll: number
  disabled?: boolean
  live?: LiveWaveformInput
  recordingRange?: { startMs: number; endMs: number }
  onSeek(milliseconds: number): void
  onRange(startMs: number, endMs: number): void
  onViewChange(zoom: number, scroll: number): void
}): React.JSX.Element {
  const theme = useResolvedTheme()
  const color = useMemo(() => themeColor(`--stem-${stemType}`, fallbackColor), [theme, stemType, fallbackColor])
  const faded = (value: string): string => /^#[a-f\d]{6}$/i.test(value) ? `${value}78` : value
  const container = useRef<HTMLDivElement>(null)
  const renderLayer = useRef<HTMLDivElement>(null)
  const cursor = useRef<HTMLDivElement>(null)
  const wave = useRef<WaveSurfer | null>(null)
  const latestColor = useRef(color)
  latestColor.current = color
  const dragStart = useRef<number | null>(null)
  const zoomRef = useRef(zoom)
  const scrollRef = useRef(scroll)
  const onViewChangeRef = useRef(onViewChange)
  const [loadFailed, setLoadFailed] = useState(false)
  const appliedSize = useRef<ReturnType<typeof waveformSize> | null>(null)
  const appliedStart = useRef<number | null>(null)

  zoomRef.current = zoom
  scrollRef.current = scroll
  onViewChangeRef.current = onViewChange

  useEffect(() => {
    const viewport = container.current
    if (!viewport || disabled) return
    const handleWheel = (event: WheelEvent): void => {
      event.preventDefault()
      // Shift + wheel scrolls the view; a bare wheel keeps zooming around the pointer.
      if (event.shiftKey) {
        onViewChangeRef.current(zoomRef.current, clamp(scrollRef.current + (event.deltaY + event.deltaX) * 0.0016, 0, 1))
        return
      }
      const currentZoom = zoomRef.current
      const visibleSpan = 1 / Math.max(1, currentZoom)
      const visibleStart = clamp(scrollRef.current, 0, 1) * (1 - visibleSpan)
      const bounds = viewport.getBoundingClientRect()
      const pointer = clamp((event.clientX - bounds.left) / bounds.width, 0, 1)
      const anchor = visibleStart + pointer * visibleSpan
      const nextZoom = clamp(currentZoom * Math.exp(-event.deltaY * 0.0025), 1, 100)
      if (Math.abs(nextZoom - currentZoom) < 0.001) return
      const nextSpan = 1 / nextZoom
      const nextStart = clamp(anchor - pointer * nextSpan, 0, 1 - nextSpan)
      const nextScroll = nextZoom <= 1 ? 0 : nextStart / (1 - nextSpan)
      onViewChangeRef.current(nextZoom, clamp(nextScroll, 0, 1))
    }
    viewport.addEventListener('wheel', handleWheel, { passive: false })
    return () => viewport.removeEventListener('wheel', handleWheel)
  }, [disabled])

  const syncScroll = useCallback((): void => {
    const instance = wave.current
    if (!instance || durationMs <= 0) return
    const start = clamp(scrollRef.current, 0, 1) * Math.max(0, 1 - 1 / zoomRef.current)
    if (start === appliedStart.current) return
    instance.setScrollTime(start * durationMs / 1000)
    appliedStart.current = start
  }, [durationMs])

  // Keeps the waveform's time axis equal to the container width. The playhead is placed as a
  // percentage of the container, so a pxPerSec left over from an older width misplaces it.
  const syncSize = useCallback((): void => {
    const instance = wave.current
    const viewport = container.current
    if (!instance || !viewport || durationMs <= 0) return
    const size = waveformSize(viewport, durationMs, zoomRef.current)
    if (size.height !== appliedSize.current?.height || size.minPxPerSec !== appliedSize.current.minPxPerSec) {
      // Apply width and height together to avoid a second WaveSurfer redraw.
      instance.setOptions(size)
      appliedSize.current = size
      appliedStart.current = null
    }
    syncScroll()
  }, [durationMs, syncScroll])

  useEffect(() => {
    if (!container.current || !peaksUrl || durationMs <= 0) return
    let cancelled = false
    setLoadFailed(false)
    const lease = acquireWaveformPeaks(peaksUrl)
    void lease.promise.then((points) => {
      if (cancelled || !container.current || !renderLayer.current) return
      appliedSize.current = waveformSize(container.current, durationMs, zoomRef.current)
      wave.current = WaveSurfer.create({
        container: renderLayer.current,
        ...appliedSize.current,
        waveColor: faded(latestColor.current),
        progressColor: faded(latestColor.current),
        cursorWidth: 0,
        normalize: false,
        interact: false,
        hideScrollbar: true,
        fillParent: false,
        peaks: [points],
        duration: durationMs / 1000
      })
      // Scrolling before WaveSurfer creates its canvas loses the stored view.
      wave.current.once('ready', () => {
        if (cancelled) return
        appliedStart.current = null
        syncSize()
      })
    }).catch(() => { if (!cancelled) setLoadFailed(true) })
    return () => {
      cancelled = true
      lease.release()
      wave.current?.destroy()
      wave.current = null
      appliedStart.current = null
    }
  }, [peaksUrl, durationMs, syncSize])

  useEffect(() => {
    wave.current?.setOptions({ waveColor: faded(color), progressColor: faded(color) })
  }, [color])

  useEffect(() => {
    const viewport = container.current
    if (!viewport || !peaksUrl || durationMs <= 0) return
    const observer = new ResizeObserver(syncSize)
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [durationMs, peaksUrl, syncSize])

  useEffect(syncSize, [syncSize, zoom])
  useEffect(syncScroll, [syncScroll, scroll])

  const visibleSpan = 1 / Math.max(1, zoom)
  const visibleStart = clamp(scroll, 0, 1) * (1 - visibleSpan)
  const toScreen = (fractionValue: number): number => ((fractionValue - visibleStart) / visibleSpan) * 100
  const rangeLeft = loopStartMs !== null && durationMs ? toScreen(clamp(loopStartMs / durationMs, 0, 1)) : null
  const rangeRight = loopEndMs !== null && durationMs ? toScreen(clamp(loopEndMs / durationMs, 0, 1)) : null
  const clipLeft = recordingRange && durationMs ? clamp(toScreen(recordingRange.startMs / durationMs), 0, 100) : 0
  const clipRight = recordingRange && durationMs ? clamp(toScreen(recordingRange.endMs / durationMs), 0, 100) : 0

  useLayoutEffect(() => {
    // PracticeRoom paints one shared playhead. Its per-track cursors are hidden.
    if (cursor.current?.closest('.track-list')) return
    const update = (milliseconds: number): void => {
      const element = cursor.current
      if (!element) return
      const next = durationMs ? ((milliseconds / durationMs - visibleStart) / visibleSpan) * 100 : 0
      element.style.left = `${next}%`
      element.style.display = next >= 0 && next <= 100 ? '' : 'none'
    }
    update(currentMs ?? usePlayerStore.getState().currentMs)
    if (currentMs !== undefined) return
    return usePlayerStore.subscribe((state, previous) => { if (state.currentMs !== previous.currentMs) update(state.currentMs) })
  }, [currentMs, durationMs, visibleStart, visibleSpan])

  const fraction = (clientX: number): number => {
    const bounds = container.current!.getBoundingClientRect()
    return clamp(visibleStart + ((clientX - bounds.left) / bounds.width) * visibleSpan, 0, 1)
  }

  return <div
    ref={container}
    className={`waveform ${disabled ? 'is-disabled' : ''}`}
    style={{ color }}
    onPointerDown={(event) => {
      if (disabled) return
      event.currentTarget.setPointerCapture(event.pointerId)
      dragStart.current = fraction(event.clientX)
    }}
    onPointerUp={(event) => {
      if (disabled || dragStart.current === null) return
      const end = fraction(event.clientX)
      const start = dragStart.current
      dragStart.current = null
      if (Math.abs(end - start) > 0.015) onRange(Math.min(start, end) * durationMs, Math.max(start, end) * durationMs)
      else onSeek(end * durationMs)
    }}
  >
    {/* A canvas in normal flow would resize the very viewport that determines its height. */}
    <div ref={renderLayer} aria-hidden="true" style={{ position: 'absolute', inset: 0, contain: 'strict', pointerEvents: 'none' }} />
    {clipRight > clipLeft && <div className="recording-clip" aria-hidden="true" style={{ left: `${clipLeft}%`, width: `${clipRight - clipLeft}%` }} />}
    {stemType !== 'recording' && (!peaksUrl || loadFailed) && placeholder}
    {recordingRange && peaksUrl && loadFailed && <small className="recording-wave-error">波形加载失败</small>}
    {live?.active && <LiveWaveform key={live.sessionId} meter={live.meter} durationMs={durationMs} color={color} zoom={zoom} scroll={scroll} />}
    {rangeLeft !== null && rangeRight !== null && rangeRight >= 0 && rangeLeft <= 100 && <div className="wave-range" style={{ left: `${clamp(rangeLeft, 0, 100)}%`, width: `${clamp(rangeRight, 0, 100) - clamp(rangeLeft, 0, 100)}%` }} />}
    <div ref={cursor} className="wave-cursor" />
  </div>
}

// Mounted only while capturing. Each session owns its peaks and canvas.
function LiveWaveform({ meter, durationMs, color, zoom, scroll }: {
  meter: RecordingMeter
  durationMs: number
  color: string
  zoom: number
  scroll: number
}): React.JSX.Element {
  const liveCanvas = useRef<HTMLCanvasElement>(null)
  const [peaks] = useState(() => new Float32Array(32768))
  const drawn = useRef<{ signature: string; columns: Float32Array } | null>(null)

  const drawLiveWaveform = useCallback((changedBucket?: number): void => {
    const canvas = liveCanvas.current
    const viewport = canvas?.parentElement
    if (!canvas || !viewport) return
    const width = Math.max(1, viewport.clientWidth)
    const height = Math.max(1, viewport.clientHeight)
    const scale = Math.max(1, window.devicePixelRatio || 1)
    if (canvas.width !== Math.round(width * scale) || canvas.height !== Math.round(height * scale)) {
      canvas.width = Math.round(width * scale)
      canvas.height = Math.round(height * scale)
    }
    if (durationMs <= 0) return
    const visibleSpan = 1 / Math.max(1, zoom)
    const visibleStart = clamp(scroll, 0, 1) * (1 - visibleSpan)
    const signature = `${width}|${height}|${scale}|${durationMs}|${zoom}|${scroll}|${color}`
    const incremental = drawn.current?.signature === signature
    if (incremental && changedBucket === undefined) return
    const context = canvas.getContext('2d')
    if (!context) return
    context.setTransform(scale, 0, 0, scale, 0, 0)
    const columns = drawn.current?.columns.length === width ? drawn.current.columns : new Float32Array(width)
    const project = (bucket: number): number => {
      const fraction = bucket / (peaks.length - 1)
      return fraction === 1 && visibleStart + visibleSpan >= 1 ? width - 1 : Math.floor((fraction - visibleStart) * width / visibleSpan)
    }
    let first = 0, last = columns.length - 1
    if (incremental && changedBucket !== undefined) {
      const column = project(changedBucket)
      if (column < 0 || column >= columns.length) return
      if (columns[column]! >= peaks[changedBucket]!) return
      columns[column] = peaks[changedBucket]!
      first = last = column
      context.clearRect(column, 0, 1, height)
    } else {
      context.clearRect(0, 0, width, height)
      columns.fill(0)
      const start = Math.floor(visibleStart * (peaks.length - 1))
      const end = Math.ceil((visibleStart + visibleSpan) * (peaks.length - 1))
      for (let bucket = start; bucket <= end && bucket < peaks.length; bucket++) {
        const column = project(bucket)
        if (column >= 0 && column < columns.length) columns[column] = Math.max(columns[column]!, peaks[bucket]!)
      }
      drawn.current = { signature, columns }
    }
    context.strokeStyle = color
    context.globalAlpha = 0.82
    context.lineWidth = 1
    context.beginPath()
    const middle = height / 2
    for (let column = first; column <= last; column += 1) {
      const amplitude = columns[column] ?? 0
      if (amplitude <= 0) continue
      const halfHeight = Math.max(1, Math.min(height * 0.48, amplitude * height * 0.48))
      context.moveTo(column + 0.5, middle - halfHeight)
      context.lineTo(column + 0.5, middle + halfHeight)
    }
    context.stroke()
    context.globalAlpha = 1
  }, [color, durationMs, peaks, scroll, zoom])

  useEffect(() => {
    if (!meter.recording || !Number.isFinite(meter.sourcePositionMs) || durationMs <= 0) {
      drawLiveWaveform()
      return
    }
    const amplitude = Math.max(...meter.peak, ...meter.rms, 0)
    const position = clamp(meter.sourcePositionMs / durationMs, 0, 1)
    const bucket = Math.round(position * (peaks.length - 1))
    peaks[bucket] = Math.max(peaks[bucket]!, amplitude)
    drawLiveWaveform(bucket)
  }, [drawLiveWaveform, durationMs, meter, peaks])

  useEffect(() => {
    const viewport = liveCanvas.current?.parentElement
    if (!viewport) return
    const observer = new ResizeObserver(() => drawLiveWaveform())
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [drawLiveWaveform])

  return <canvas ref={liveCanvas} className="live-waveform" aria-hidden="true" />
}
