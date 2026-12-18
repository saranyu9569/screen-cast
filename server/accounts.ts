// Instructor accounts: { lowercased username: argon2 hash }, kept out of git.
import { join } from 'node:path'
import { createMutex, readJson, writeJsonAtomic } from './jsonfile'

// Where uploads and accounts live. On Railway, point this at a mounted volume so they survive redeploys.
export const DATA_DIR = process.env.DATA_DIR || new URL('..', import.meta.url).pathname
export const ACCOUNTS_FILE = join(DATA_DIR, 'accounts.json')

const locked = createMutex()
const isRecord = (v: unknown) => typeof v === 'object' && v !== null && !Array.isArray(v)

export const loadAccounts = () => readJson<Record<string, string>>(ACCOUNTS_FILE, {}, isRecord)

export async function saveAccount(username: string, password: string) {
  const hash = await Bun.password.hash(password)
  await locked(async () => writeJsonAtomic(ACCOUNTS_FILE, { ...(await loadAccounts()), [username.toLowerCase()]: hash }))
}
