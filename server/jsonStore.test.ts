import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readJson, updateJson } from './jsonStore'

let dir = ''
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'jsonstore-')) })
afterAll(() => rm(dir, { recursive: true, force: true }))

const isList = (v: unknown): v is number[] => Array.isArray(v)
const empty = (): number[] => []

test('overlapping updates all land', async () => {
  const path = join(dir, 'list.json')
  await Promise.all(Array.from({ length: 50 }, (_, i) => updateJson(path, empty, isList, (list) => [...list, i])))
  const saved = await readJson(path, empty, isList)
  expect(saved.length).toBe(50)
  expect(new Set(saved).size).toBe(50)
})

test('a failing update does not block the ones after it', async () => {
  const path = join(dir, 'fail.json')
  await expect(updateJson(path, empty, isList, () => { throw new Error('boom') })).rejects.toThrow('boom')
  expect(await updateJson(path, empty, isList, (list) => [...list, 1])).toEqual([1])
})

test('writes leave no temp files behind', async () => {
  const path = join(dir, 'clean.json')
  await Promise.all([1, 2, 3].map((n) => updateJson(path, empty, isList, (list) => [...list, n])))
  expect((await readdir(dir)).filter((f) => f.startsWith('clean.json.') && f.endsWith('.tmp'))).toEqual([])
})

test('an unreadable file reads as empty without being touched', async () => {
  const path = join(dir, 'bad-read.json')
  await Bun.write(path, '[{"id":')
  expect(await readJson(path, empty, isList)).toEqual([])
  expect(await Bun.file(path).text()).toBe('[{"id":')
})

test('an unreadable file is kept aside, then replaced on the next update', async () => {
  const path = join(dir, 'bad-write.json')
  await Bun.write(path, '{"teacher":')
  expect(await updateJson(path, empty, isList, (list) => [...list, 7])).toEqual([7])
  expect(await readJson(path, empty, isList)).toEqual([7])
  const aside = (await readdir(dir)).filter((f) => f.startsWith('bad-write.json.corrupt-'))
  expect(aside.length).toBe(1)
  expect(await Bun.file(join(dir, aside[0])).text()).toBe('{"teacher":')
})

test('valid JSON of the wrong shape counts as unreadable', async () => {
  const path = join(dir, 'shape.json')
  await Bun.write(path, 'null')
  expect(await readJson(path, empty, isList)).toEqual([])
  expect(await updateJson(path, empty, isList, (list) => [...list, 1])).toEqual([1])
})
