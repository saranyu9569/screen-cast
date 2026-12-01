// Viewers get each slide as a picture: smart TVs and old phones can't run pdf.js (too slow, or their browser is too
// old for it). The server renders each page once with pdf.js and keeps the JPEG next to the PDF.
// shortcut: rendering runs on the server's main thread (~100–200 ms a page), so live ink/video pauses that long while a
// new page renders; move it into a Bun Worker if instructors notice.
import { createCanvas } from '@napi-rs/canvas'
import { rename } from 'node:fs/promises'
import { dirname } from 'node:path'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'

const PDFJS = dirname(Bun.resolveSync('pdfjs-dist/package.json', import.meta.dir)) + '/'
const ASSETS = {
  standardFontDataUrl: `${PDFJS}standard_fonts/`,
  cMapUrl: `${PDFJS}cmaps/`,
  wasmUrl: `${PDFJS}wasm/`,
  iccUrl: `${PDFJS}iccs/`,
}
// Fills a 1080p screen, the usual classroom TV.
const MAX_W = 1920
const MAX_H = 1080

// Use with `await using`: the loading task is what frees the document when done.
const open = async (pdfPath: string) => {
  const task = getDocument({ data: new Uint8Array(await Bun.file(pdfPath).arrayBuffer()), ...ASSETS })
  try {
    return Object.assign(await task.promise, { [Symbol.asyncDispose]: () => task.destroy() })
  } catch (e) {
    await task.destroy()
    throw e
  }
}

/** Page count; throws if the file isn't a readable PDF. */
export async function pageCount(pdfPath: string) {
  await using doc = await open(pdfPath)
  return doc.numPages
}

const rendering = new Map<string, Promise<boolean>>()

/** Renders `page` to `jpgPath` unless it's already there. Resolves false when the PDF has no such page. */
export function renderPage(pdfPath: string, jpgPath: string, page: number) {
  // Everyone asks for the new page at the same moment: render it once.
  let job = rendering.get(jpgPath)
  if (!job) {
    job = render(pdfPath, jpgPath, page).finally(() => rendering.delete(jpgPath))
    rendering.set(jpgPath, job)
  }
  return job
}

async function render(pdfPath: string, jpgPath: string, page: number) {
  if (await Bun.file(jpgPath).exists()) return true
  await using doc = await open(pdfPath)
  if (page < 1 || page > doc.numPages) return false
  const p = await doc.getPage(page)
  const base = p.getViewport({ scale: 1 })
  const viewport = p.getViewport({ scale: Math.min(MAX_W / base.width, MAX_H / base.height) })
  const canvas = createCanvas(Math.round(viewport.width), Math.round(viewport.height))
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a Node canvas, which pdf.js accepts
  await p.render({ canvas: canvas as any, viewport }).promise
  // Written then renamed, so a crash mid-write never leaves a half image that gets served forever.
  const tmp = `${jpgPath}.${crypto.randomUUID()}.tmp`
  await Bun.write(tmp, await canvas.encode('jpeg', 85))
  await rename(tmp, jpgPath)
  return true
}
