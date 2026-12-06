// Admin routes for the read-only tokens of GET /v1/usage: list, make (the token is shown once), revoke.
import { createReadToken, listReadTokens, revokeReadToken } from '../readtokens.ts'
import { json, str, text } from '../util.ts'
import type { Routes } from './context.ts'

export const readTokenRoutes: Routes = async ({ req, env, email, path }) => {
  if (path === '/read-tokens' && req.method === 'GET') return json(await listReadTokens(env, email).catch(() => [])) // an empty list before the migration
  if (path === '/read-tokens' && req.method === 'POST') {
    const body = (await req.json().catch(() => null)) as { name?: unknown } | null
    const name = str(body?.name, 60).trim()
    if (!name) return text('name required', 400)
    const made = await createReadToken(env, email, name).catch(() => 'missing' as const)
    if (made === 'missing') return text('read tokens are not set up yet: apply migration 0018_read_tokens.sql', 503)
    return made ? json({ id: made.id, token: made.token, name }) : text('too many tokens: revoke one first', 409)
  }
  const one = path.match(/^\/read-tokens\/([0-9a-f-]{36})$/)
  if (one && req.method === 'DELETE') return (await revokeReadToken(env, email, one[1])) ? new Response(null, { status: 204 }) : text('not found', 404)
  return null
}
