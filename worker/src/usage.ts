// GET /v1/usage: the device owner's own token usage as numbers, for a script or a chart. Read-only, authenticated with a device token
// (the same one the device sends with), so no Cloudflare Access login is needed. Only counts, cost, model and agent names are returned:
// never ids, device names, prompts or paths.
//   ?day=YYYY-MM-DD            hourly points of one local day (24 of them), plus the day's total and its models
//   ?days=N                    daily points of the last N local days (1..31), today included
//   &tz=<minutes>              the viewer's offset from UTC in whole hours (default 0, e.g. 120 for UTC+2); buckets are hourly UTC
//   &provider=claude|codex|... keep one agent
// Three ways to sign in: a read-only token (`ttr_...`, made in the dashboard, belongs to no device so it is not in the statistics), a device token (both as `x-device-token` / `Authorization: Bearer`), or `Authorization: Bearer <Google ID token>` (a dashboard that
// signs its users in with Google, `GOOGLE_CLIENT_ID`). A Google login reads exactly the usage stored under its own verified email, nothing else.
// A browser on another origin needs that origin in `USAGE_ORIGINS` (CORS).
// With neither `day` nor `days` it answers like `?day=<today>`.
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose'
import { hourOf } from './buckets.ts'
import type { Env } from './env.ts'
import { authDevice } from './otlp-ingest.ts'
import { isReadToken, readTokenOwner } from './readtokens.ts'

const DAY_MS = 86_400_000
const MAX_DAYS = 31

export type UsageRow = {
  h: string // UTC hour, `YYYY-MM-DDTHH`
  model: string
  provider: string
  input: number
  output: number
  cache_read: number
  cache_creation: number
  cost_micros: number
  turns: number
}

export type Totals = { input: number; output: number; cache_read: number; cache_creation: number; total: number; cost_micros: number; turns: number }
export type Point = Totals & { t: string }

const zero = (): Totals => ({ input: 0, output: 0, cache_read: 0, cache_creation: 0, total: 0, cost_micros: 0, turns: 0 })
const add = (a: Totals, r: UsageRow) => {
  a.input += r.input; a.output += r.output; a.cache_read += r.cache_read; a.cache_creation += r.cache_creation
  a.total += r.input + r.output + r.cache_read + r.cache_creation
  a.cost_micros += r.cost_micros; a.turns += r.turns
}

export type UsageQuery = { mode: 'hours'; day: string; tz: number; provider?: string } | { mode: 'days'; days: number; tz: number; provider?: string }

/** The query of a request, or the reason it is refused. `now` is injected for tests. */
export function parseUsageQuery(params: URLSearchParams, now = Date.now()): UsageQuery | { error: string } {
  const tzRaw = params.get('tz')
  const tz = tzRaw === null || tzRaw === '' ? 0 : Number(tzRaw)
  if (!Number.isInteger(tz) || tz % 60 !== 0 || tz < -720 || tz > 840) return { error: 'tz must be a whole number of hours in minutes, from -720 to 840' }
  const provider = params.get('provider') ?? undefined
  if (provider !== undefined && !/^[a-z][a-z0-9_-]{0,19}$/.test(provider)) return { error: 'bad provider' }
  const days = params.get('days')
  if (days !== null) {
    const n = Number(days)
    if (!Number.isInteger(n) || n < 1 || n > MAX_DAYS) return { error: `days must be 1..${MAX_DAYS}` }
    return { mode: 'days', days: n, tz, provider }
  }
  const day = params.get('day') ?? new Date(now + tz * 60_000).toISOString().slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) return { error: 'day must be YYYY-MM-DD' }
  return { mode: 'hours', day, tz, provider }
}

/** The UTC instants [from, to) a query covers, as bucket hours. */
export function usageRange(q: UsageQuery, now = Date.now()): { from: string; to: string } {
  const iso = (ms: number) => new Date(ms).toISOString()
  if (q.mode === 'hours') {
    const start = Date.parse(`${q.day}T00:00:00Z`) - q.tz * 60_000 // the UTC instant of the local midnight
    return { from: hourOf(iso(start)), to: hourOf(iso(start + DAY_MS)) }
  }
  const todayStart = Math.floor((now + q.tz * 60_000) / DAY_MS) * DAY_MS - q.tz * 60_000
  return { from: hourOf(iso(todayStart - (q.days - 1) * DAY_MS)), to: hourOf(iso(todayStart + DAY_MS)) }
}

/** Sums the bucket rows into the points of the chart (one per local hour or local day, empty ones included) and the models. */
export function buildUsage(rows: UsageRow[], q: UsageQuery, now = Date.now()) {
  const local = (h: string) => new Date(Date.parse(`${h}:00:00Z`) + q.tz * 60_000).toISOString() // the bucket's hour in the viewer's clock
  const points = new Map<string, Totals>()
  if (q.mode === 'hours') for (let i = 0; i < 24; i++) points.set(`${q.day}T${String(i).padStart(2, '0')}`, zero())
  else {
    const todayStart = Math.floor((now + q.tz * 60_000) / DAY_MS) * DAY_MS
    for (let i = q.days - 1; i >= 0; i--) points.set(new Date(todayStart - i * DAY_MS).toISOString().slice(0, 10), zero())
  }
  const total = zero()
  const models = new Map<string, Totals & { model: string; provider: string }>()
  for (const r of rows) {
    if (q.provider && r.provider !== q.provider) continue
    const key = q.mode === 'hours' ? local(r.h).slice(0, 13) : local(r.h).slice(0, 10)
    const p = points.get(key)
    if (!p) continue // outside the requested range
    add(p, r)
    add(total, r)
    const mk = `${r.provider}\u0000${r.model}`
    const m = models.get(mk) ?? { model: r.model, provider: r.provider, ...zero() }
    add(m, r)
    models.set(mk, m)
  }
  return {
    tz: q.tz,
    ...(q.mode === 'hours' ? { day: q.day } : { days: q.days }),
    total,
    points: [...points].map(([t, v]) => ({ t, ...v })) as Point[],
    models: [...models.values()].sort((a, b) => b.total - a.total),
  }
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com']
let googleKeys: JWTVerifyGetKey | undefined

/** The verified email of a Google ID token issued for one of `clientIds`, or null. `keys` is injected for tests. */
export async function googleEmail(token: string, clientIds: string, keys?: JWTVerifyGetKey): Promise<string | null> {
  const audience = clientIds.split(',').map(s => s.trim()).filter(Boolean)
  if (!audience.length) return null
  try {
    googleKeys ??= createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'))
    const { payload } = await jwtVerify(token, keys ?? googleKeys, { issuer: GOOGLE_ISSUERS, audience, clockTolerance: 60 })
    return typeof payload.email === 'string' && payload.email_verified === true ? payload.email.toLowerCase() : null
  } catch {
    return null
  }
}

/** The CORS headers for an origin the owner listed, else none. */
const corsFor = (req: Request, env: Env): Record<string, string> => {
  const origin = req.headers.get('origin') ?? ''
  const allowed = (env.USAGE_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean)
  return origin && allowed.includes(origin)
    ? { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'authorization, x-device-token', 'access-control-allow-methods': 'GET, OPTIONS', 'access-control-max-age': '600', vary: 'Origin' }
    : {}
}

/** OPTIONS /v1/usage: the browser's preflight. */
export const usageOptions = (req: Request, env: Env): Response => new Response(null, { status: 204, headers: corsFor(req, env) })

/** Whose usage this is: the owner of the device token, or the verified email of a Google ID token. */
async function ownerOf(req: Request, env: Env): Promise<string | null> {
  const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.get('authorization') ?? '')?.[1] ?? ''
  if (env.GOOGLE_CLIENT_ID && bearer.split('.').length === 3) return googleEmail(bearer, env.GOOGLE_CLIENT_ID) // a JWT; device tokens have no dots
  const token = req.headers.get('x-device-token') ?? bearer
  if (isReadToken(token)) return readTokenOwner(env, token) // a read-only token (ttr_...): belongs to no device
  return (await authDevice(req, env))?.user_email ?? null
}

/** GET /v1/usage */
export async function usageGet(req: Request, env: Env): Promise<Response> {
  const cors = corsFor(req, env)
  const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: cors })
  const fail = (msg: string, status: number) => new Response(msg, { status, headers: cors })
  const owner = await ownerOf(req, env)
  if (!owner) return fail('unauthorized', 401)
  const q = parseUsageQuery(new URL(req.url).searchParams)
  if ('error' in q) return fail(q.error, 400)
  const { from, to } = usageRange(q)
  const run = (sql: string, ...args: unknown[]) => env.DB.prepare(sql).bind(...args).all<Record<string, unknown>>().then(r => r.results)
  let raw: Record<string, unknown>[]
  try {
    // the index (user_email, h) of hourly_buckets
    raw = await run(
      `SELECT h, model, provider, SUM(input_tokens) AS input, SUM(output_tokens) AS output, SUM(cache_read_tokens) AS cache_read,
              SUM(cache_creation_tokens) AS cache_creation, SUM(cost_micros) AS cost_micros, SUM(turns) AS turns
       FROM hourly_buckets WHERE user_email = ? AND h >= ? AND h < ? GROUP BY h, model, provider LIMIT 20000`, owner, from, to)
  } catch {
    // before migration 0016 there are no hourly buckets: the same sums from the events
    raw = await run(
      `SELECT substr(ts, 1, 13) AS h, model, provider, SUM(input_tokens) AS input, SUM(output_tokens) AS output, SUM(cache_read_tokens) AS cache_read,
              SUM(cache_creation_tokens) AS cache_creation, CASE WHEN MIN(cost_micros) > 0 THEN SUM(cost_micros) ELSE 0 END AS cost_micros,
              SUM(CASE WHEN kind = 'main' THEN 1 ELSE 0 END) AS turns
       FROM token_events WHERE user_email = ? AND ts >= ? AND ts < ? GROUP BY h, model, provider LIMIT 20000`, owner, `${from}:00:00.000Z`, `${to}:00:00.000Z`)
  }
  const rows: UsageRow[] = raw.map(r => ({
    h: String(r.h), model: String(r.model ?? ''), provider: String(r.provider ?? 'claude'), input: num(r.input), output: num(r.output),
    cache_read: num(r.cache_read), cache_creation: num(r.cache_creation), cost_micros: num(r.cost_micros), turns: num(r.turns),
  }))
  return reply(buildUsage(rows, q))
}
