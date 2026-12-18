// Small JSON files kept on disk (accounts, deck list). Three rules keep them from breaking:
//  - writes go to a temp file that is then renamed over the real one, so a crash never leaves half a file;
//  - changes run one at a time per file, so two overlapping uploads can't overwrite each other's edit;
//  - a file that can't be read is set aside as `<name>.corrupt-<time>` (never deleted) and treated as empty,
//    so one bad file can't stop the server from starting or lock instructors out.
import { rename } from 'node:fs/promises'

const warned = new Set<string>()

/** Reads a JSON file. Missing, unreadable or wrong-shaped files give `fallback()`. Never changes anything on disk. */
export async function readJson<T>(path: string, fallback: () => T, valid: (v: unknown) => v is T): Promise<T> {
  const file = Bun.file(path)
  if (!(await file.exists())) return fallback()
  try {
    const value: unknown = await file.json()
    if (valid(value)) return value
    throw new Error('unexpected contents')
  } catch (e) {
    if (!warned.has(path)) {
      warned.add(path)
      console.error(`${path} can't be read (${e instanceof Error ? e.message : e}); treating it as empty.`)
    }
    return fallback()
  }
}

// One queue per file: each change starts after the previous one has finished writing.
const queues = new Map<string, Promise<unknown>>()

/** Applies `change` to the file's current contents and saves the result. Changes to the same file never overlap. */
export function updateJson<T>(path: string, fallback: () => T, valid: (v: unknown) => v is T, change: (current: T) => T): Promise<T> {
  const run = (queues.get(path) ?? Promise.resolve()).then(async () => {
    await setAsideIfUnreadable(path, valid)
    const next = change(await readJson(path, fallback, valid))
    // Written then renamed, so readers see either the old file or the new one, never a partial one.
    const tmp = `${path}.${crypto.randomUUID()}.tmp`
    await Bun.write(tmp, JSON.stringify(next, null, 2) + '\n')
    await rename(tmp, path)
    return next
  })
  // A failed change must not block the ones queued behind it.
  const tail = run.catch(() => {})
  queues.set(path, tail)
  void tail.then(() => { if (queues.get(path) === tail) queues.delete(path) })
  return run
}

// Only done inside the queue: a plain read must never move a file that a write is about to replace.
async function setAsideIfUnreadable(path: string, valid: (v: unknown) => boolean) {
  const file = Bun.file(path)
  if (!(await file.exists())) return
  if (valid(await file.json().catch(() => undefined))) return
  const aside = `${path}.corrupt-${Date.now()}`
  await rename(path, aside)
  console.error(`${path} was unreadable; kept a copy at ${aside} and started a new one.`)
}
