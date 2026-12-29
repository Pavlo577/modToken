// GET /v1/health (device token): does the Worker answer and do its databases take data. `modtoken check` shows it. Reading is not enough: over
// the daily D1 limit reads still work while every write fails, and a failed write to the events database is only logged by the receiver. So a
// real write is made to each database (one replaced row in `app_meta`; an event inserted and deleted in one transaction, so nothing is left).
// Always HTTP 200 once the token is not refused: the fields say what works, so every client can read them.
import type { Env } from './env.ts'
import { authDevice } from './otlp-ingest.ts'
import { json, text } from './util.ts'

/** ok; limit: the daily D1 limit (until 00:00 UTC); schema: a table is missing; error: anything else; off: no such database here; unknown: not reached. */
export type HealthState = 'ok' | 'limit' | 'schema' | 'error' | 'off' | 'unknown'

/** One word for a D1 error; its message is never sent out. */
export function errorState(e: unknown): HealthState {
  const m = e instanceof Error ? e.message : ''
  if (/no such (table|column)/i.test(m)) return 'schema'
  return /\blimits?\b|quota|exceeded/i.test(m) ? 'limit' : 'error'
}

async function probe(name: string, write: () => Promise<boolean>): Promise<HealthState> {
  try {
    return (await write()) ? 'ok' : 'error'
  } catch (e) {
    console.error(`health ${name}: ` + (e instanceof Error ? e.message : 'failed')) // never the data
    return errorState(e)
  }
}

const answer = (token: HealthState, db: HealthState, events: HealthState): Response => {
  const res = json({ ok: token === 'ok' && db === 'ok' && (events === 'ok' || events === 'off'), worker: 'ok', token, db, events })
  res.headers.set('cache-control', 'no-store')
  return res
}

export async function health(req: Request, env: Env): Promise<Response> {
  let dev: Awaited<ReturnType<typeof authDevice>>
  try {
    dev = await authDevice(req, env)
  } catch (e) { // the database does not even read: the token cannot be checked
    console.error('health auth: ' + (e instanceof Error ? e.message : 'failed'))
    return answer('unknown', errorState(e), 'unknown')
  }
  if (!dev) return text('unauthorized', 401)
  const { id, user_email } = dev
  const now = new Date().toISOString(), mark = crypto.randomUUID()
  const [db, events] = await Promise.all([
    probe('db', async () => (await env.DB.prepare(`INSERT OR REPLACE INTO app_meta (key, value, updated_at) VALUES ('health', ?, ?) RETURNING value`)
      .bind(mark, now).first<{ value: string }>())?.value === mark),
    env.EVENTS ? probe('events', async () => {
      const ev = env.EVENTS!
      const [added] = await ev.batch<{ id: number }>([
        ev.prepare(`INSERT INTO events (device_id, user_email, dedupe, ts, name, service, session_id, prompt_id, surface, attrs)
                    VALUES (?, ?, ?, ?, 'health', 'modtoken', '', '', '', '{}') RETURNING id`).bind(id, user_email, 'health:' + mark, now),
        ev.prepare('DELETE FROM events WHERE device_id = ? AND dedupe = ?').bind(id, 'health:' + mark),
      ])
      return added.results.length === 1
    }) : 'off' as const,
  ])
  return answer('ok', db, events)
}
