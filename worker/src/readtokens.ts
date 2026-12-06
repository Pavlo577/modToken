// Read-only tokens: a secret that can only read the owner's usage (GET /v1/usage). Unlike a device token it belongs to no device, so it is not in
// the device list or the statistics, and it cannot send anything. Only its hash is stored; the token is shown once, when it is made.
import type { Env } from './env.ts'
import { randomHex, sha256 } from './util.ts'

export const READ_PREFIX = 'ttr_'
export const MAX_READ_TOKENS = 10

export type ReadTokenRow = { id: string; name: string; created_at: string; last_used_at: string | null; revoked: number }

export const isReadToken = (token: string): boolean => token.startsWith(READ_PREFIX)

/** A new token for `email`; null when the user already has the maximum of active ones. */
export async function createReadToken(env: Env, email: string, name: string): Promise<{ id: string; token: string } | null> {
  const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM read_tokens WHERE user_email = ? AND revoked = 0').bind(email).first<{ n: number }>()
  if ((n?.n ?? 0) >= MAX_READ_TOKENS) return null
  const token = READ_PREFIX + randomHex(32)
  const id = crypto.randomUUID()
  await env.DB.prepare('INSERT INTO read_tokens (id, user_email, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(id, email, name, await sha256(token), new Date().toISOString()).run()
  return { id, token }
}

export async function listReadTokens(env: Env, email: string): Promise<ReadTokenRow[]> {
  const { results } = await env.DB.prepare('SELECT id, name, created_at, last_used_at, revoked FROM read_tokens WHERE user_email = ? ORDER BY created_at DESC')
    .bind(email).all<ReadTokenRow>()
  return results
}

/** Revokes a token of `email`; false when there is none. */
export async function revokeReadToken(env: Env, email: string, id: string): Promise<boolean> {
  const r = await env.DB.prepare('UPDATE read_tokens SET revoked = 1 WHERE id = ? AND user_email = ?').bind(id, email).run()
  return r.meta.changes > 0
}

/** The owner's email of an active read token, or null (also before the table exists). `last_used_at` is written at most once an hour. */
export async function readTokenOwner(env: Env, token: string, nowMs = Date.now()): Promise<string | null> {
  if (!isReadToken(token)) return null
  try {
    const row = await env.DB.prepare('SELECT id, user_email FROM read_tokens WHERE token_hash = ? AND revoked = 0').bind(await sha256(token)).first<{ id: string; user_email: string }>()
    if (!row) return null
    const now = new Date(nowMs).toISOString()
    await env.DB.prepare('UPDATE read_tokens SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)')
      .bind(now, row.id, new Date(nowMs - 3_600_000).toISOString()).run()
    return row.user_email
  } catch {
    return null
  }
}
