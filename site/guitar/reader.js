import { parseScore, buildSong } from './score.js'

// Only plain performance data crosses the worker boundary.
self.onmessage = ({ data: { bytes } }) => {
  try {
    self.postMessage(buildSong(parseScore(bytes)))
  } catch (error) {
    self.postMessage({ error: error.message || '未能读取此乐谱。' })
  }
}
