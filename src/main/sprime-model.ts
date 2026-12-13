import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'

export const sprimeFilename = 'sprime_v2_f16.gguf'
export const sprimeBytes = 58031904
export const sprimeSha256 = 'ab8ad67d615a227551bb202962c43492ee6d13bfdc5bd74a96668c53a79e4638'

// Validate the staged bytes, including when the user picks a removable drive.
// A cancelled or incorrect import must leave the installed model intact.
export async function installSprime(source: string, target: string): Promise<void> {
  const info = await stat(source)
  if (!info.isFile() || info.size !== sprimeBytes) throw new Error('请选择 58,031,904 字节的 S′ v2 FP16 GGUF 文件')
  await mkdir(path.dirname(target), { recursive: true })
  const staged = target + '.' + randomUUID() + '.tmp'
  try {
    await copyFile(source, staged)
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(staged)) hash.update(chunk as Buffer)
    if (hash.digest('hex') !== sprimeSha256) throw new Error('S′ v2 权重校验失败，已保留原有文件')
    await rename(staged, target)
  } finally {
    await rm(staged, { force: true })
  }
}
