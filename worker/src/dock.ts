// The dock page (a home display: EcoFlow and the schedule next to the token usage) served by this Worker on its own host (DOCK_HOST).
// On that host only these routes exist, nothing of the tracker: the page (public/dock/), the live files /ecoflow.json and /schedule.js, and
// the writes PUT /_/ecoflow | /_/schedule with `Authorization: Bearer <DOCK_INGEST_TOKEN>` (the computer and the server push them). The live
// files are kept by the DockState Durable Object (src/dock-object.ts). Unrelated to the token numbers: nothing here reads the database.
import type { Env } from './env.ts'

const NOSTORE = { 'cache-control': 'no-store' }
const FILES: Record<string, { type: string; max: number; check: (body: string) => boolean }> = {
  ecoflow: { type: 'application/json; charset=utf-8', max: 20_000, check: t => Boolean(JSON.parse(t)) },
  schedule: { type: 'application/javascript; charset=utf-8', max: 50_000, check: t => t.includes('window.SCHEDULE') },
}

/** True when the request is for the dock's own host (and the dock is switched on by DOCK_HOST). */
export const isDockHost = (req: Request, env: Env): boolean => Boolean(env.DOCK_HOST) && new URL(req.url).hostname.toLowerCase() === env.DOCK_HOST!.trim().toLowerCase()

/** Comparison in constant time (the same length of work whatever the first difference). */
export function safeEq(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b)
  let d = x.length ^ y.length
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] || 0) ^ (y[i] || 0)
  return d === 0
}

export async function dockFetch(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url)
  let key: string | null = null
  let ingest = false
  if (url.pathname === '/ecoflow.json') key = 'ecoflow'
  else if (url.pathname === '/schedule.js') key = 'schedule'
  else if (url.pathname.startsWith('/_/')) { key = url.pathname.slice(3); ingest = true }
  else {
    // the page and its static files live under /dock/ in public/
    const target = new URL(req.url)
    target.pathname = url.pathname === '/' || url.pathname === '/index.html' ? '/dock/' : '/dock' + url.pathname
    return env.ASSETS.fetch(new Request(target, req))
  }

  if (!FILES[key]) return new Response('not found', { status: 404, headers: NOSTORE })
  if (!env.DOCK_STATE) return new Response('not found', { status: 404, headers: NOSTORE }) // no Durable Object bound: the dock is off
  const stub = env.DOCK_STATE.get(env.DOCK_STATE.idFromName('main'))

  if (ingest) {
    if (req.method !== 'PUT') return new Response('method not allowed', { status: 405 })
    const auth = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '')
    if (!env.DOCK_INGEST_TOKEN || !safeEq(auth, env.DOCK_INGEST_TOKEN)) return new Response('unauthorized', { status: 401 })
    const body = await req.text()
    if (body.length > FILES[key].max) return new Response('too large', { status: 413 })
    try { if (!FILES[key].check(body)) throw 0 } catch { return new Response('bad body', { status: 400 }) }
    return stub.fetch('https://do/' + key, { method: 'PUT', body })
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('method not allowed', { status: 405 })
  const r = await stub.fetch('https://do/' + key)
  if (r.status === 404) return new Response('', { status: 404, headers: NOSTORE })
  return new Response(r.body, { headers: { 'content-type': FILES[key].type, ...NOSTORE } })
}
