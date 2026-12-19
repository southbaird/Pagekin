import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { lockSync } from 'proper-lockfile'

// Desktop and stdio MCP processes share models.json. Hold the lock from read through rename.
export function acquireModelConfigLock(file: string): () => void {
  mkdirSync(dirname(file), { recursive: true })
  const wait = new Int32Array(new SharedArrayBuffer(4))
  const deadline = Date.now() + 1500
  for (;;) {
    try {
      return lockSync(file, { realpath: false })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ELOCKED' || Date.now() >= deadline) throw error
      Atomics.wait(wait, 0, 0, 20)
    }
  }
}
