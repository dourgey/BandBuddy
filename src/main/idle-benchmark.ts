import { app } from 'electron'

// Only invoked by the opt-in, unpackaged startup benchmark in an isolated test root.
export function sampleIdleProcesses(seconds: number): void {
  const cpu: number[] = [], working: number[] = [], privateMemory: number[] = []
  const round = (n: number) => Math.round(n * 100) / 100
  const summarize = (values: number[]) => {
    if (!values.length) return null
    const sorted = values.slice().sort((a, b) => a - b)
    return {
      mean: round(values.reduce((a, b) => a + b, 0) / values.length),
      p95: round(sorted[Math.ceil(values.length * 0.95) - 1]!),
      first: round(values[0]!), last: round(values.at(-1)!), peak: round(sorted.at(-1)!)
    }
  }
  // Allow initial paint, app initialization and V8 startup work to settle.
  setTimeout(() => {
    app.getAppMetrics()
    const start = performance.now()
    const timer = setInterval(() => {
      const processes = app.getAppMetrics()
      cpu.push(processes.reduce((n, p) => n + p.cpu.percentCPUUsage, 0))
      working.push(processes.reduce((n, p) => n + p.memory.workingSetSize, 0) / 1024)
      if (processes.every(p => p.memory.privateBytes !== undefined))
        privateMemory.push(processes.reduce((n, p) => n + p.memory.privateBytes!, 0) / 1024)
      if (cpu.length < seconds) return
      clearInterval(timer)
      const result = {
        phase: 'idle', seconds: round((performance.now() - start) / 1000), samples: cpu.length,
        electronCpuPercent: summarize(cpu), sumWorkingSetMiB: summarize(working), sumPrivateMiB: summarize(privateMemory)
      }
      process.stdout.write(`BAND_BUDDY_METRIC ${JSON.stringify(result)}\n`)
      setTimeout(() => app.quit(), 50)
    }, 1000)
  }, 5000)
}
