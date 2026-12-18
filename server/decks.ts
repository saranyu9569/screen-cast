// Every uploaded PDF, newest first, so instructors can reopen an earlier deck.
import { join } from 'node:path'
import { DATA_DIR } from './accounts'
import { readJson, updateJson } from './jsonStore'

export type Deck = { id: string; name: string; uploadedAt: string }

const DECKS_FILE = join(DATA_DIR, 'decks.json')
const isDecks = (v: unknown): v is Deck[] => Array.isArray(v)
const empty = (): Deck[] => []

export const loadDecks = () => readJson(DECKS_FILE, empty, isDecks)

/** Edits the list one change at a time, so overlapping uploads and deletes all land. */
export const updateDecks = (change: (decks: Deck[]) => Deck[]) => updateJson(DECKS_FILE, empty, isDecks, change)
