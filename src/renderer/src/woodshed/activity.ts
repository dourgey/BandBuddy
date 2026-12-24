import { createContext, useContext, useEffect, useRef } from 'react'

// The room stays mounted so that changing pages does not interrupt audio.
export const WoodshedActive = createContext(true)

/** Keep audio scheduling independent of UI work. On return paint from the live clock. */
export function usePracticeFrames(running: boolean) {
  const active = useContext(WoodshedActive)
  const draw = useRef<(() => void) | null>(null)
  useEffect(() => {
    if (!running || !active) return
    let frame = 0
    const update = (): void => {
      draw.current?.()
      frame = requestAnimationFrame(update)
    }
    update()
    return () => cancelAnimationFrame(frame)
  }, [active, running])
  return draw
}
