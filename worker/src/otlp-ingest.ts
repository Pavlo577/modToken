// The OTLP/HTTP receiver: POST /v1/logs (JSON). A device authenticates with its own token, as for /api/ingest: header `x-device-token`,
// or `Authorization: Bearer <token>` (what most OTLP exporters are set up with). Calls become turn rows by ADDING to the row of the turn
// (unlike /api/ingest, where a resent turn keeps the maximum); a call that was counted before changes nothing.
import type { Env } from './env.ts'
import { hourOf, refreshHourlyBuckets } from './buckets.ts'
import type { BucketTarget } from './buckets.ts'
import { maybeAutoNameDevice } from './devices.ts'
import { MAX_RECORDS, codexCallMs, codexOwnSession, parseOtlpLogs } from './otlp.ts'
import type { EventRow, ModelCall } from './otlp.ts'
import { liveCall, pushLive } from './live.ts'
import type { LiveCall } from './live.ts'
import { sha256, text } from './util.ts'

const MAX_BODY_BYTES = 4_000_000
const CHUNK = 100 // calls per D1 batch (three statements each)
const EVENT_CHUNK = 50
const KEEP_EVENTS_DAYS = 90
const CODEX_CALL_WINDOW = 3 * 60_000 // how far back a Codex call's request is looked for: calls take seconds; a longer one gets no duration

/** The agents a token's optional prefix can name: `codex_<token>` is the device's token as sent by Codex. */
const TOKEN_PREFIX_RE = /^(claude|codex|antigravity)_/i

/** Splits a sent token into the device's secret and the agent its optional prefix names (the prefix is not part of the secret). */
export function splitToken(sent: string): { secret: string; agent: 'claude' | 'codex' | 'antigravity' | null } {
  const m = TOKEN_PREFIX_RE.exec(sent)
  return m ? { secret: sent.slice(m[0].length), agent: m[1].toLowerCase() as 'claude' | 'codex' | 'antigravity' } : { secret: sent, agent: null }
}

/**
 * The device behind the token in `x-device-token` or `Authorization: Bearer`, if it is not revoked. One token belongs to one device (a
 * computer) and all its agents; it may carry a prefix naming the agent (`codex_...`), returned as `agent` when the sender needs to be told
 * apart. A token of an older per-agent device that was merged into another still works (`device_tokens`).
 */
export async function authDevice(req: Request, env: Env) {
  const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.get('authorization') ?? '')?.[1]
  const sent = req.headers.get('x-device-token') ?? bearer ?? ''
  if (!sent) return null
  const { secret, agent } = splitToken(sent)
  const hash = await sha256(secret)
  const dev = await env.DB.prepare('SELECT id, user_email, name FROM devices WHERE token_hash = ? AND revoked = 0').bind(hash).first<{ id: string; user_email: string; name: string }>()
    ?? await env.DB.prepare('SELECT d.id, d.user_email, d.name FROM device_tokens t JOIN devices d ON d.id = t.device_id WHERE t.token_hash = ? AND d.revoked = 0')
      .bind(hash).first<{ id: string; user_email: string; name: string }>().catch(() => null)
  return dev ? { ...dev, agent } : null
}

/** The request body as text, at most MAX_BODY_BYTES after unzipping (exporters may send `Content-Encoding: gzip`); null if it is larger. */
async function readBody(req: Request): Promise<string | null> {
  const encoding = (req.headers.get('content-encoding') ?? '').toLowerCase()
  if (!req.body) return ''
  const stream = encoding === 'gzip' ? req.body.pipeThrough(new DecompressionStream('gzip')) : req.body
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_BODY_BYTES) { await reader.cancel(); return null }
    chunks.push(value)
  }
  const all = new Uint8Array(size)
  let at = 0
  for (const c of chunks) { all.set(c, at); at += c.byteLength }
  return new TextDecoder().decode(all)
}

const OK = () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })

/**
 * The statements that count one call. The first statement checks whether the call's turn row is already present (via the (device_id, turn_id)
 * unique index) so we know both whether it opens a new live turn and whether its hour changed for incremental `hourly_buckets` refresh.
 */
function callStatements(env: Env, email: string, deviceId: string, c: ModelCall, now: string) {
  const turnId = `otlp:${c.provider}:${c.session_id}:${c.turn_key}`.slice(0, 200)
  return [
    env.DB.prepare('SELECT ts FROM token_events WHERE device_id = ? AND turn_id = ?').bind(deviceId, turnId),
    env.DB.prepare('INSERT OR IGNORE INTO otlp_calls (device_id, call_id, seen_at) VALUES (?, ?, ?)').bind(deviceId, c.call_id, now),
    // Only when the line above really added the call (changes() = 1): the row of the turn grows by this call's numbers.
    env.DB.prepare(
      `INSERT INTO token_events
         (user_email, device_id, session_id, turn_id, ts, model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, duration_ms, is_subagent, provider, cost_micros, kind)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15 WHERE changes() = 1
       ON CONFLICT (device_id, turn_id) DO UPDATE SET
         input_tokens = input_tokens + excluded.input_tokens,
         output_tokens = output_tokens + excluded.output_tokens,
         cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
         cache_creation_tokens = cache_creation_tokens + excluded.cache_creation_tokens,
         duration_ms = duration_ms + excluded.duration_ms,
         cost_micros = cost_micros + excluded.cost_micros,
         ts = MAX(ts, excluded.ts),
         model = CASE WHEN excluded.output_tokens > 0 THEN excluded.model ELSE model END,
         is_subagent = MAX(is_subagent, excluded.is_subagent)`,
    ).bind(
      email, deviceId, c.session_id, turnId, c.ts, c.model,
      c.input_tokens, c.output_tokens, c.cache_read_tokens, c.cache_creation_tokens, c.duration_ms, c.is_subagent ? 1 : 0, c.provider, c.cost_micros, c.kind,
    ),
  ]
}

/** Every record of the request into the events database (own database: it may fail or be absent without touching the counting). */
async function storeEvents(env: Env, dev: { id: string; user_email: string }, events: EventRow[]): Promise<void> {
  if (!env.EVENTS || !events.length) return
  const cutoff = new Date(Date.now() - KEEP_EVENTS_DAYS * 86_400_000).toISOString()
  const fresh = events.filter(e => e.ts >= cutoff)
  if (!fresh.length) return
  try {
    const sql = 'INSERT OR IGNORE INTO events (device_id, user_email, dedupe, ts, name, service, session_id, prompt_id, surface, attrs) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    for (let i = 0; i < fresh.length; i += EVENT_CHUNK) {
      await env.EVENTS.batch(fresh.slice(i, i + EVENT_CHUNK).map(e => env.EVENTS!.prepare(sql).bind(dev.id, dev.user_email, e.dedupe, e.ts, e.name, e.service, e.session_id, e.prompt_id, e.surface, e.attrs)))
    }
  } catch (e) {
    console.error('events database: ' + (e instanceof Error ? e.message : 'failed')) // never the data
  }
}

/**
 * Codex: what one record cannot tell, read from the session's other events in the events database (this request's events are stored
 * first, so they count too): whether the session is one Codex started by itself (its rows become background) and how long each call took.
 * Both reads are bounded, whatever the size of the session (rows read are the daily D1 limit): the session's start is one of its first
 * five events, and a call's request is looked for in the user's events of the last CODEX_CALL_WINDOW before it (the (user_email, ts)
 * index). By user, not by device: a merged device's events keep their old device id. Reading all of a session's events for every call cost thousands of rows per call. Without the events database the calls keep
 * their kind and a zero duration.
 */
async function codexContext(env: Env, email: string, calls: ModelCall[]): Promise<void> {
  if (!env.EVENTS) return
  const own = new Map<string, boolean>()
  for (const c of calls) {
    if (c.provider !== 'codex') continue
    try {
      if (!own.has(c.session_id)) {
        const row = await env.EVENTS.prepare(
          `SELECT attrs FROM (SELECT name, attrs FROM events WHERE session_id = ? AND user_email = ? ORDER BY id LIMIT 5) WHERE name = 'codex.conversation_starts'`,
        ).bind(c.session_id, email).first<{ attrs: string }>()
        own.set(c.session_id, codexOwnSession(row ? (JSON.parse(row.attrs) as Record<string, unknown>) : null))
      }
      if (own.get(c.session_id)) c.kind = 'bg'
      if (c.duration_ms > 0 || c.input_tokens + c.output_tokens + c.cache_read_tokens + c.cache_creation_tokens === 0) continue // a prompt row has no call to time
      const r = await env.EVENTS.prepare(
        `SELECT MAX(CASE WHEN name = 'codex.websocket_request' THEN ts END) AS request,
                MAX(CASE WHEN name = 'codex.sse_event' AND ts < ?3 AND json_extract(attrs, '$."event.kind"') = 'response.completed' THEN ts END) AS previous
         FROM events INDEXED BY events_user_ts_idx
         WHERE user_email = ?2 AND ts > ?4 AND ts <= ?3 AND session_id = ?1 AND name IN ('codex.websocket_request', 'codex.sse_event')`,
      ).bind(c.session_id, email, c.ts, new Date(Date.parse(c.ts) - CODEX_CALL_WINDOW).toISOString()).first<{ request: string | null; previous: string | null }>()
      c.duration_ms = codexCallMs(c.ts, r?.request ?? null, r?.previous ?? null)
    } catch (e) {
      console.error('codex context: ' + (e instanceof Error ? e.message : 'failed')) // never the data
    }
  }
}

/** POST /v1/logs */
export async function otlpLogs(req: Request, env: Env): Promise<Response> {
  const dev = await authDevice(req, env)
  if (!dev) return text('unauthorized', 401)
  if (!(req.headers.get('content-type') ?? '').toLowerCase().includes('json')) return text('send OTLP as JSON: OTEL_EXPORTER_OTLP_PROTOCOL=http/json', 415)
  const body = await readBody(req)
  if (body === null) return text('payload too large', 413)
  let payload: unknown
  try { payload = JSON.parse(body) } catch { return text('bad request', 400) }
  const parsed = parseOtlpLogs(payload, env.DEBUG_OTLP === 'raw' ? 'raw' : env.DEBUG_OTLP === '1')
  if (!parsed) return text(`bad request (not OTLP logs, or more than ${MAX_RECORDS} records)`, 400)

  await maybeAutoNameDevice(env, dev, parsed.calls[0]?.provider ?? null, req.headers.get('x-device-host'))
  const now = new Date().toISOString()
  await storeEvents(env, dev, parsed.events) // first: the Codex context below reads this request's events too
  await codexContext(env, dev.user_email, parsed.calls)
  const live: LiveCall[] = []
  const touched: BucketTarget[] = []
  for (let i = 0; i < parsed.calls.length; i += CHUNK) {
    const part = parsed.calls.slice(i, i + CHUNK)
    const results = await env.DB.batch(part.flatMap(c => callStatements(env, dev.user_email, dev.id, c, now)))
    // live & hourly_buckets: only calls counted now (a resent one changed nothing); a turn is new when its row was not there before
    part.forEach((c, k) => {
      const exists = results[k * 3] as { results: { ts: string }[] }
      const counted = results[k * 3 + 1]
      if (!counted.meta.changes) return
      const newH = hourOf(c.ts)
      touched.push({ deviceId: dev.id, provider: c.provider, h: newH })
      const prevTs = exists.results[0]?.ts
      if (prevTs && hourOf(prevTs) !== newH) touched.push({ deviceId: dev.id, provider: c.provider, h: hourOf(prevTs) })
      if (env.LIVE) live.push(liveCall(c, dev.name, c.kind === 'main' && !exists.results.length))
    })
  }
  await refreshHourlyBuckets(env, touched)
  await pushLive(env, dev.user_email, live)
  // the key names accumulate (a later request with fewer fields must not forget a field seen before): merged with what is stored, one small read per request
  const stored = parsed.seen.length
    ? await env.DB.prepare('SELECT service, event, keys FROM otlp_seen WHERE device_id = ?').bind(dev.id).all<{ service: string; event: string; keys: string }>().then(r => r.results)
    : []
  for (const x of parsed.seen) {
    const before = stored.find(r => r.service === x.service && r.event === x.event)?.keys ?? ''
    x.keys = [...new Set([...before.split(','), ...x.keys.split(',')])].filter(Boolean).sort().join(',').slice(0, 2000)
    await env.DB.prepare(
      `INSERT INTO otlp_seen (device_id, service, event, keys, lens, sample, n, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (device_id, service, event) DO UPDATE SET n = n + excluded.n, keys = excluded.keys, lens = excluded.lens, sample = excluded.sample, last_seen = excluded.last_seen`,
    ).bind(dev.id, x.service, x.event, x.keys, x.lens, env.DEBUG_OTLP === '1' || env.DEBUG_OTLP === 'raw' ? x.sample : '', x.n, now).run()
  }
  const since = parsed.calls.reduce<string | null>((m, c) => (m === null || c.ts < m ? c.ts : m), null) // earliest call of this request
  await env.DB.batch([
    env.DB.prepare('UPDATE devices SET otlp_since = MIN(COALESCE(otlp_since, ?1), ?1) WHERE id = ?2 AND ?1 IS NOT NULL').bind(since, dev.id),
    env.DB.prepare('UPDATE devices SET last_seen = MAX(COALESCE(last_seen, ?1), ?1) WHERE id = ?2').bind(now, dev.id),
  ])
  return OK()
}

/** Metrics and traces are accepted and dropped (the logs carry everything we keep), so an exporter that sends them does not retry or complain. */
export async function otlpIgnored(req: Request, env: Env): Promise<Response> {
  return (await authDevice(req, env)) ? OK() : text('unauthorized', 401)
}
