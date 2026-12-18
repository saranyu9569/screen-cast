import { expect, test } from 'bun:test'
import { mkdtemp, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMutex, readJson, writeJsonAtomic } from './jsonfile'

const tempDir = () => mkdtemp(join(tmpdir(), 'jsonfile-'))

test('mutex serializes read-modify-write so no update is lost, even after a failure', async () => {
  const locked = createMutex()
  let value = 0
  const bump = () => locked(async () => { const v = value; await Bun.sleep(1); value = v + 1 })
  const failing = locked(async () => { throw new Error('boom') })
  await Promise.all([...Array.from({ length: 20 }, bump), failing.catch(() => {})])
  expect(value).toBe(20)
  await expect(failing).rejects.toThrow('boom')
})

test('atomic write leaves no temp files and round-trips', async () => {
  const dir = await tempDir()
  const path = join(dir, 'x.json')
  await Promise.all(Array.from({ length: 10 }, (_, i) => writeJsonAtomic(path, [i])))
  expect(await readdir(dir)).toEqual(['x.json'])
  expect(Array.isArray(await readJson(path, [], Array.isArray))).toBe(true)
})

test('missing file is empty; corrupt, empty or wrongly shaped files are moved aside', async () => {
  const dir = await tempDir()
  const path = join(dir, 'x.json')
  expect(await readJson(path, [], Array.isArray)).toEqual([])
  for (const bad of ['{"half":', '', '{}']) {
    await Bun.write(path, bad)
    expect(await readJson(path, [], Array.isArray)).toEqual([])
    expect(await Bun.file(`${path}.corrupt`).text()).toBe(bad)
    expect(await Bun.file(path).exists()).toBe(false)
  }
})
