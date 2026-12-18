// Every uploaded PDF, newest first, so instructors can reopen an earlier deck.
import { join } from 'node:path'
import { DATA_DIR } from './accounts'
import { createMutex, readJson, writeJsonAtomic } from './jsonfile'

export type Deck = { id: string; name: string; uploadedAt: string }

const DECKS_FILE = join(DATA_DIR, 'decks.json')
const locked = createMutex()

export const loadDecks = () => readJson<Deck[]>(DECKS_FILE, [], Array.isArray)

// Read-modify-write under a lock, so concurrent uploads and deletes can't overwrite each other's change.
export const updateDecks = (change: (decks: Deck[]) => Deck[]) =>
  locked(async () => writeJsonAtomic(DECKS_FILE, change(await loadDecks())))
