// Realtime slide server: one shared session, state in memory.
// shortcut: single room, login sessions and slide state lost on restart — add rooms/persistence before real use.
import type { ServerWebSocket } from 'bun'
import { mkdir, rm, unlink } from 'node:fs/promises'
import { join, normalize } from 'node:path'
import { ACCOUNTS_FILE, DATA_DIR, loadAccounts, saveAccount } from './accounts'
import { type Deck, loadDecks, updateDecks } from './decks'
import { eraseStrokes, type Ink, parseStroke, upsertStroke } from './ink'
import { pageCount, renderPage } from './slides'

const PORT = Number(process.env.PORT ?? 3001)
const MAX_BYTES = 50 * 1024 * 1024
const UPLOAD_DIR = join(DATA_DIR, 'uploads') + '/'
await mkdir(UPLOAD_DIR, { recursive: true })
const pdfPath = (id: string) => `${UPLOAD_DIR}${id}.pdf`
// Rendered slide pictures live in a folder named after the deck.
const jpgPath = (id: string, page: number) => `${UPLOAD_DIR}${id}/${page}.jpg`
// Built frontend (`bun run build`). In dev, Vite serves it instead and this folder may not exist.
const DIST_DIR = new URL('../dist/', import.meta.url).pathname

// First deploy: create the first instructor from env vars, since there is no terminal to run add-account.
if (!Object.keys(await loadAccounts()).length) {
  const { INSTRUCTOR_USERNAME: user, INSTRUCTOR_PASSWORD: pass } = process.env
  if (user && pass && pass.length >= 8) {
    await saveAccount(user.trim(), pass)
    console.log(`Created instructor account "${user.trim()}" from environment variables.`)
  } else console.log(`No instructor accounts in ${ACCOUNTS_FILE}. Add one: bun run add-account <username>`)
}
const sessions = new Map<string, string>() // token -> username
// Verified when the username is unknown, so response time doesn't reveal which usernames exist.
const DUMMY_HASH = await Bun.password.hash(crypto.randomUUID())

async function credentialsOk(username: string, password: string) {
  const hash = (await loadAccounts())[username.toLowerCase()]
  return (await Bun.password.verify(password, hash ?? DUMMY_HASH)) && !!hash
}
const tokenOk = (token: string | null | undefined) => !!token && sessions.has(token)
const bearer = (req: Request) => req.headers.get('Authorization')?.replace(/^Bearer /, '')
const unauthorized = () => new Response('กรุณาเข้าสู่ระบบ', { status: 401 })

type Role = 'instructor' | 'viewer'
// screen: set while the instructor shares their screen; viewers then show the relayed video instead of the slide.
// pages: page count of the showing deck (0 when none), so viewers know it without opening the PDF.
// ended: the instructor pressed "end presentation"; cleared when a deck or screen share starts again.
type State = { pdfUrl: string | null; pdfName: string | null; pages: number; page: number; ink: Ink; screen: { codec: string } | null; ended: boolean }
const state: State = { pdfUrl: null, pdfName: null, pages: 0, page: 1, ink: {}, screen: null, ended: false }
let sharer: ServerWebSocket<{ role: Role }> | null = null
// A sharer whose socket drops gets this long to reconnect before viewers go back to the slides.
const SHARER_GRACE_MS = 10_000
let sharerGone: ReturnType<typeof setTimeout> | undefined
// Drawings of decks that aren't showing right now, so switching decks doesn't lose them (memory only).
const inkByDeck = new Map<string, Ink>()
const currentDeckId = () => state.pdfUrl?.split('/').pop() ?? null
const DECK_ID = /^[0-9a-f-]{36}$/
const MAX_CHUNK_BYTES = 2 * 1024 * 1024
// Every socket message is { type, ... }: 'state' carries the whole state, the others are ink edits.
const broadcast = (msg: object): void => { server.publish('room', JSON.stringify(msg)) }
const publishState = () => broadcast({ type: 'state', ...state })
const SCREEN_REPLACED = JSON.stringify({ type: 'screenReplaced' }) // to a sharer whose share another device took over

const server = Bun.serve<{ role: Role }>({
  port: PORT,
  async fetch(req, server) {
    const url = new URL(req.url)

    if (url.pathname === '/ws') {
      // Only a logged-in token gets instructor powers; anything else silently joins as a viewer.
      const role: Role = tokenOk(url.searchParams.get('token')) ? 'instructor' : 'viewer'
      return server.upgrade(req, { data: { role } }) ? undefined : new Response('Upgrade failed', { status: 400 })
    }

    if (url.pathname === '/api/login' && req.method === 'POST') {
      const body = await req.json().catch(() => null)
      const username = typeof body?.username === 'string' ? body.username.trim() : ''
      const password = typeof body?.password === 'string' ? body.password : ''
      if (!(await credentialsOk(username, password))) {
        await Bun.sleep(500) // slows down password guessing
        return new Response('ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง', { status: 401 })
      }
      const token = crypto.randomUUID()
      sessions.set(token, username)
      return Response.json({ token, username })
    }

    if (url.pathname === '/api/logout' && req.method === 'POST') {
      sessions.delete(bearer(req) ?? '')
      return new Response(null, { status: 204 })
    }

    if (url.pathname === '/api/me') {
      const username = sessions.get(bearer(req) ?? '')
      return username ? Response.json({ username }) : unauthorized()
    }

    if (url.pathname === '/api/end' && req.method === 'POST') {
      if (!tokenOk(bearer(req))) return unauthorized()
      endPresentation()
      return new Response(null, { status: 204 })
    }

    if (url.pathname === '/api/pdf' && req.method === 'DELETE') {
      if (!tokenOk(bearer(req))) return unauthorized()
      const id = currentDeckId()
      if (id) await deleteDeck(id)
      return new Response(null, { status: 204 })
    }

    if (url.pathname === '/api/decks' && req.method === 'GET') {
      if (!tokenOk(bearer(req))) return unauthorized()
      return Response.json(await loadDecks())
    }

    const deckAction = url.pathname.match(/^\/api\/decks\/([0-9a-f-]{36})(\/open)?$/)
    if (deckAction) {
      if (!tokenOk(bearer(req))) return unauthorized()
      const [, id, open] = deckAction
      const deck = (await loadDecks()).find((d) => d.id === id)
      if (!deck) return new Response('ไม่พบไฟล์นี้', { status: 404 })
      if (open && req.method === 'POST') {
        if (id !== currentDeckId()) {
          const pages = await pageCount(pdfPath(id)).catch(() => 0)
          if (!pages) return new Response('เปิดไฟล์ PDF นี้ไม่ได้', { status: 422 })
          showDeck(deck, pages)
        }
        return new Response(null, { status: 204 })
      }
      if (!open && req.method === 'DELETE') {
        await deleteDeck(id)
        return new Response(null, { status: 204 })
      }
      return new Response('Method not allowed', { status: 405 })
    }

    if (url.pathname === '/api/upload' && req.method === 'POST') {
      if (!tokenOk(bearer(req))) return unauthorized()
      const form = await req.formData().catch(() => null)
      const file = form?.get('file')
      if (!(file instanceof File)) return new Response('ไม่พบไฟล์', { status: 400 })
      if (file.size > MAX_BYTES) return new Response('ไฟล์ใหญ่เกิน 50 MB', { status: 413 })
      const bytes = new Uint8Array(await file.arrayBuffer())
      if (new TextDecoder().decode(bytes.slice(0, 5)) !== '%PDF-') return new Response('ไฟล์นี้ไม่ใช่ PDF', { status: 415 })

      const deck: Deck = { id: crypto.randomUUID(), name: file.name.slice(0, 200), uploadedAt: new Date().toISOString() }
      await Bun.write(pdfPath(deck.id), bytes)
      const pages = await pageCount(pdfPath(deck.id)).catch(() => 0)
      if (!pages) {
        await unlink(pdfPath(deck.id)).catch(() => {})
        return new Response('เปิดไฟล์ PDF นี้ไม่ได้ อาจเสียหรือมีรหัสผ่าน', { status: 422 })
      }
      try {
        await updateDecks((decks) => [deck, ...decks])
      } catch (e) {
        // Don't leave a PDF behind that no list points to.
        console.error('Saving the deck list failed:', e)
        await unlink(pdfPath(deck.id)).catch(() => {})
        return new Response('บันทึกไฟล์ไม่สำเร็จ', { status: 500 })
      }
      showDeck(deck, pages)
      return new Response(null, { status: 204 })
    }

    const slide = url.pathname.match(/^\/api\/pdf\/([0-9a-f-]{36})\/(\d{1,5})\.jpg$/)
    if (slide) {
      const [, id, page] = slide
      if (!(await Bun.file(pdfPath(id)).exists())) return new Response('Not found', { status: 404 })
      const ok = await renderPage(pdfPath(id), jpgPath(id, Number(page)), Number(page)).catch((e) => {
        console.error(`Rendering ${id} page ${page} failed:`, e)
        return null
      })
      if (ok === null) return new Response('Render failed', { status: 500 })
      if (!ok) return new Response('Not found', { status: 404 })
      // A deck's file never changes (a new upload gets a new id), so its pictures can be cached forever.
      return new Response(Bun.file(jpgPath(id, Number(page))), {
        headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable' },
      })
    }

    const pdf = url.pathname.match(/^\/api\/pdf\/([0-9a-f-]{36})$/)
    if (pdf) {
      const file = Bun.file(pdfPath(pdf[1]))
      return (await file.exists())
        ? new Response(file, { headers: { 'Content-Type': 'application/pdf' } })
        : new Response('Not found', { status: 404 })
    }

    if (url.pathname.startsWith('/api/')) return new Response('Not found', { status: 404 })
    return serveFrontend(url.pathname)
  },
  websocket: {
    maxPayloadLength: MAX_CHUNK_BYTES,
    // A viewer this far behind gets video chunks dropped (it recovers at the next keyframe) instead of lagging further.
    backpressureLimit: 1024 * 1024,
    open(ws) {
      ws.subscribe('room')
      ws.send(JSON.stringify({ type: 'state', ...state }))
    },
    message(ws, raw) {
      if (ws.data.role !== 'instructor') return
      // Binary frames are encoded screen video: relay as-is to everyone else, only from the current sharer.
      if (typeof raw !== 'string') {
        if (ws === sharer && raw.byteLength > 9) ws.publish('room', raw)
        return
      }
      let msg: { type?: unknown; page?: unknown; stroke?: unknown; ids?: unknown; codec?: unknown; resume?: unknown }
      try { msg = JSON.parse(raw) } catch { return }
      if (msg?.type === 'screenStart') {
        if (typeof msg.codec !== 'string' || !/^[a-z0-9.]{1,64}$/i.test(msg.codec)) return
        // Another device is sharing: a new share takes over and tells it to stop, but a share resuming after a
        // reconnect never takes the screen back from whoever started sharing since.
        if (sharer && sharer !== ws) {
          if (msg.resume === true) return void ws.send(SCREEN_REPLACED)
          sharer.send(SCREEN_REPLACED)
        }
        clearTimeout(sharerGone)
        sharer = ws
        state.screen = { codec: msg.codec }
        state.ended = false
        publishState()
        return
      }
      if (msg?.type === 'screenStop') {
        if (ws === sharer) stopScreen()
        return
      }
      if (msg?.type === 'clear') {
        state.ink = {}
        broadcast({ type: 'clear' })
        return
      }
      const page = msg?.page
      if (!Number.isInteger(page) || (page as number) < 1 || (page as number) > 10_000) return
      const p = page as number

      if (msg.type === 'page') {
        state.page = p
        publishState()
        prerender(p)
      } else if (msg.type === 'stroke') {
        const stroke = parseStroke(msg.stroke)
        if (stroke && upsertStroke(state.ink, p, stroke)) broadcast({ type: 'stroke', page: p, stroke })
      } else if (msg.type === 'erase') {
        const ids = eraseStrokes(state.ink, p, msg.ids)
        if (ids.length) broadcast({ type: 'erase', page: p, ids })
      } else if (msg.type === 'laser') {
        // Ephemeral: relayed to viewers, never stored. null hides the dot.
        const at = (msg as { at?: unknown }).at
        const ok = at === null || (Array.isArray(at) && at.length === 2 && at.every((n) => typeof n === 'number' && n >= 0 && n <= 1))
        if (ok) broadcast({ type: 'laser', page: p, at })
      } else if (msg.type === 'clearPage') {
        delete state.ink[p]
        broadcast({ type: 'clearPage', page: p })
      }
    },
    close(ws) {
      if (ws !== sharer) return
      sharer = null
      sharerGone = setTimeout(stopScreen, SHARER_GRACE_MS)
    },
  },
})

function showDeck(deck: Deck, pages: number) {
  const current = currentDeckId()
  if (current) inkByDeck.set(current, state.ink)
  state.pdfUrl = `/api/pdf/${deck.id}`
  state.pdfName = deck.name
  state.pages = pages
  state.page = 1
  state.ink = inkByDeck.get(deck.id) ?? {}
  state.ended = false
  publishState()
  prerender(1)
}

// Renders the page viewers are about to ask for, and the next one, so they don't wait on it.
function prerender(page: number) {
  const id = currentDeckId()
  if (!id) return
  for (const p of [page, page + 1]) {
    if (p <= state.pages) renderPage(pdfPath(id), jpgPath(id, p), p).catch(() => {})
  }
}

// Viewers go back to waiting. The deck stays in the history and keeps its drawings for next time.
function endPresentation() {
  const current = currentDeckId()
  if (current) inkByDeck.set(current, state.ink)
  sharer?.send(SCREEN_REPLACED) // a share running on another device stops too
  clearTimeout(sharerGone)
  sharer = null
  Object.assign(state, { pdfUrl: null, pdfName: null, pages: 0, page: 1, ink: {}, screen: null, ended: true })
  publishState()
}

async function deleteDeck(id: string) {
  if (!DECK_ID.test(id)) return
  await unlink(pdfPath(id)).catch(() => {})
  await rm(`${UPLOAD_DIR}${id}/`, { recursive: true, force: true })
  await updateDecks((decks) => decks.filter((d) => d.id !== id))
  inkByDeck.delete(id)
  if (id === currentDeckId()) {
    Object.assign(state, { pdfUrl: null, pdfName: null, pages: 0, page: 1, ink: {} })
    publishState()
  }
}

function stopScreen() {
  clearTimeout(sharerGone)
  sharer = null
  state.screen = null
  publishState()
}

async function serveFrontend(pathname: string) {
  let path = ''
  try { path = normalize(join(DIST_DIR, decodeURIComponent(pathname))) } catch { /* bad %-encoding: fall back to the app shell */ }
  if (path.startsWith(DIST_DIR) && path !== DIST_DIR && !path.endsWith('/index.html')) {
    const file = Bun.file(path)
    // Vite puts a content hash in every /assets/ file name, so those can be cached forever.
    const cache = path.startsWith(join(DIST_DIR, 'assets')) ? 'public, max-age=31536000, immutable' : 'no-cache'
    if (await file.exists()) return new Response(file, { headers: { 'Cache-Control': cache } })
  }
  // The app routes with #hash, so any other path just gets the app shell. It must never be cached, or browsers
  // (and the Android app's WebView) keep running an old build after a deploy.
  const index = Bun.file(join(DIST_DIR, 'index.html'))
  return (await index.exists())
    ? new Response(index, { headers: { 'Cache-Control': 'no-cache' } })
    : new Response('Not found', { status: 404 })
}

console.log(`VIEW server on http://localhost:${server.port}`)
