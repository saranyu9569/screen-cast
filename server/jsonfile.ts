// Small JSON-file persistence helpers shared by accounts.json and decks.json.
import { rename, rm } from 'node:fs/promises'

// Written then renamed (same directory, so the rename is atomic), so a crash mid-write never leaves a half file.
export async function writeJsonAtomic(path: string, value: unknown) {
  const tmp = `${path}.${crypto.randomUUID()}.tmp`
  try {
    await Bun.write(tmp, JSON.stringify(value, null, 2) + '\n')
    await rename(tmp, path)
  } catch (e) {
    await rm(tmp, { force: true })
    throw e
  }
}

// A missing file is `empty`. An unreadable or wrongly shaped one is moved aside to `<path>.corrupt`
// (kept for inspection) and replaced by `empty`, so a bad file can't stop the server from starting.
export async function readJson<T>(path: string, empty: T, valid: (v: unknown) => boolean): Promise<T> {
  const file = Bun.file(path)
  if (!(await file.exists())) return empty
  try {
    const value = await file.json()
    if (valid(value)) return value as T
  } catch {
    // fall through to quarantine
  }
  console.error(`${path} is corrupt; moving it to ${path}.corrupt and starting empty.`)
  await rename(path, `${path}.corrupt`).catch(() => {}) // a concurrent reader may have moved it already
  return empty
}

// In-process promise-chain mutex: tasks run one at a time, in call order, and a failing task doesn't block the next.
export function createMutex() {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task)
    tail = run.catch(() => {})
    return run
  }
}
