// Instructor accounts: { lowercased username: argon2 hash }, kept out of git.
import { join } from 'node:path'
import { readJson, updateJson } from './jsonStore'

// Where uploads and accounts live. On Railway, point this at a mounted volume so they survive redeploys.
export const DATA_DIR = process.env.DATA_DIR || new URL('..', import.meta.url).pathname
export const ACCOUNTS_FILE = join(DATA_DIR, 'accounts.json')

type Accounts = Record<string, string>
const isAccounts = (v: unknown): v is Accounts => typeof v === 'object' && v !== null && !Array.isArray(v)
const empty = (): Accounts => ({})

export const loadAccounts = () => readJson(ACCOUNTS_FILE, empty, isAccounts)

export async function saveAccount(username: string, password: string) {
  const hash = await Bun.password.hash(password) // slow, so done before taking the file's turn
  await updateJson(ACCOUNTS_FILE, empty, isAccounts, (accounts) => ({ ...accounts, [username.toLowerCase()]: hash }))
}
