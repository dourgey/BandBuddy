/** Worker entries stay beside index.js even when their callers are split
 * into a shared or lazily loaded chunk. URL resolution preserves asar paths,
 * Windows drive letters, and escaped characters in the install directory. */
export function workerEntry(filename: 'database-boot-worker.js' | 'analysis-worker.js', moduleUrl: string): URL {
  const directory = new URL('.', moduleUrl)
  const inChunk = /\/(?:chunks|assets)\/$/.test(directory.pathname)
  return new URL(inChunk ? '../' + filename : filename, directory)
}
