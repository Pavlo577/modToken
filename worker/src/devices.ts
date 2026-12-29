// Devices: one device = one computer = one token that all its agents (Claude Code, Codex, Antigravity) send in the `x-device-token` header.
// The agent of a record comes from the record itself (`provider`), never from the token.
import type { Env } from './env.ts'
import { eventDeviceStatements, eventDevices, forgetEventDevices } from './event-devices.ts'
import { randomHex, sha256 } from './util.ts'

export const PROVIDERS = ['claude', 'codex', 'antigravity'] as const
export const PLACES = ['windows', 'linux', 'cloud'] as const

const AGENT_PREFIX_RE = /^(?:claude|codex|antigravity)-/i
// a device that has not told its computer's name yet: `windows` / `linux` / `cloud` (older ones: `<agent>-windows`), with a number when taken
const PLACEHOLDER_RE = /^(?:(?:claude|codex|antigravity)-)?(?:windows|linux|cloud)(?:-\d+)?$/i

/** True while `name` is an auto-generated placeholder (`windows`, `linux`, `cloud`, older `<agent>-<place>`), not yet the computer's name. */
export const isAutoDeviceName = (name: string): boolean => PLACEHOLDER_RE.test(name.trim())

function uniqueName(base: string, existingNames: string[]): string {
  const taken = new Set(existingNames.map(n => n.trim().toLowerCase()))
  const cleanBase = base.slice(0, 56)
  if (!taken.has(cleanBase.toLowerCase())) return cleanBase
  for (let i = 2; i < 1000; i++) {
    const candidate = `${cleanBase}-${i}`
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
  return `${cleanBase}-${Date.now() % 10000}`
}

/** A unique placeholder name (`linux`, `linux-2`, ...) for a device whose computer is not known yet. The agent does not matter: the token is the computer's. */
export function autoDeviceName(_agent: string, place: string, existingNames: string[] = []): string {
  const p = (PLACES as readonly string[]).includes(place) ? place : 'linux'
  return uniqueName(p, existingNames)
}

/** The computer's name a hostname leads to (`KOTUS`, from `kotus.local` etc.), or null when the host is missing or unusable. */
export function cleanHostName(rawHost: string | null | undefined): string | null {
  if (typeof rawHost !== 'string') return null
  const firstLabel = rawHost.trim().split('.')[0] ?? ''
  const host = firstLabel.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
  return host.length < 2 || /^localhost$/i.test(host) ? null : host
}

/** The computer a device name stands for: `claude-KOTUS` and `KOTUS` are both `KOTUS`; a placeholder stands for no known computer (null). */
export function machineOfName(name: string): string | null {
  const n = name.trim()
  if (!n || isAutoDeviceName(n)) return null
  return n.replace(AGENT_PREFIX_RE, '') || null
}

/**
 * The computer's name for a device that still has a placeholder name and whose install script or hook reports the machine's hostname
 * (`GET /v1/config?host=...` or `x-device-host`), without a number. Null for a device that has its own name (never overwritten).
 */
export function hostBaseName(currentName: string, _agent: string | null | undefined, rawHost: string | null | undefined): string | null {
  return isAutoDeviceName(currentName) ? cleanHostName(rawHost) : null
}

/** `hostBaseName` made unique among `existingNames`. */
export function hostDeviceName(
  currentName: string,
  agent: string | null | undefined,
  rawHost: string | null | undefined,
  existingNames: string[] = [],
): string | null {
  const base = hostBaseName(currentName, agent, rawHost)
  return base ? uniqueName(base, existingNames) : null
}

/**
 * A device with a placeholder name learns its computer from the hostname a request carries: if the user already has a device for that
 * computer (`KOTUS`, or an older `claude-KOTUS`), this one joins it (its history stays, the new token also works there), so a reinstalled
 * or extended computer never makes a duplicate; otherwise the device is named after the computer. A device with a name of its own is left alone.
 * `dev` is changed in place: after a join the request goes on as the device it joined.
 */
export async function maybeAutoNameDevice(
  env: Env,
  dev: { id: string; user_email: string; name: string },
  agent: string | null | undefined,
  rawHost: string | null | undefined,
): Promise<void> {
  const base = hostBaseName(dev.name, agent, rawHost)
  if (!base) return
  const { results } = await env.DB.prepare('SELECT id, name FROM devices WHERE user_email = ? ORDER BY (last_seen IS NULL), last_seen DESC')
    .bind(dev.user_email).all<{ id: string; name: string }>()
  const same = results.filter(r => r.id !== dev.id && machineOfName(r.name)?.toLowerCase() === base.toLowerCase())
  const twin = same.find(r => r.name.trim().toLowerCase() === base.toLowerCase()) ?? same[0]
  if (twin && await mergeDevices(env, dev.user_email, twin.id, dev.id)) {
    if (AGENT_PREFIX_RE.test(twin.name.trim())) { // an older `claude-KOTUS`: the computer's name, spelt as the device already had it
      const own = machineOfName(twin.name) ?? base
      await env.DB.prepare('UPDATE devices SET name = ? WHERE id = ?').bind(own, twin.id).run()
      twin.name = own
    }
    dev.id = twin.id
    dev.name = twin.name
    return
  }
  const next = uniqueName(base, results.filter(r => r.id !== dev.id).map(r => r.name))
  await env.DB.prepare('UPDATE devices SET name = ? WHERE id = ?').bind(next, dev.id).run()
  dev.name = next
}

/**
 * `GET /v1/config?sync=1&agent=...&host=...` (`modtoken`): names the device after the computer (or joins it to the computer's device). There
 * is one token per computer, so no other token is issued: every agent on the computer uses the one it already has.
 */
export async function syncAgentDevice(
  env: Env,
  dev: { id: string; user_email: string; name: string },
  targetAgent: string | null | undefined,
  rawHost: string | null | undefined,
  _rawOs?: string | null,
): Promise<{ device: string; project?: string }> {
  await maybeAutoNameDevice(env, dev, targetAgent, rawHost)
  return { device: dev.name }
}

/**
 * Merges `sourceId` into `targetId` for `email`: transfers all turns, calls, seen fields, limits and mod sessions/turns to `targetId`
 * (ignoring duplicates; the events stay as they are, see event-devices.ts), recomputes `hourly_buckets` and `last_seen`/`otlp_since`, and deletes `sourceId`.
 * The source's token (and any it had taken over) keeps working, as a token of the target (`device_tokens`), unless the source was revoked:
 * the computer behind it needs no new setup. Before migration 0019 is applied the merge is made without that table.
 */
export async function mergeDevices(env: Env, email: string, targetId: string, sourceId: string): Promise<boolean> {
  if (!targetId || !sourceId || targetId === sourceId) return false
  const { results } = await env.DB.prepare('SELECT id, last_seen, otlp_since, token_hash, revoked FROM devices WHERE user_email = ? AND id IN (?, ?)')
    .bind(email, targetId, sourceId).all<{ id: string; last_seen: string | null; otlp_since: string | null; token_hash?: string; revoked?: number }>()
  const target = results.find(r => r.id === targetId)
  const source = results.find(r => r.id === sourceId)
  if (!target || !source) return false

  const lastSeen = [target.last_seen, source.last_seen].filter((x): x is string => Boolean(x)).sort().pop() ?? null
  const otlpSince = [target.otlp_since, source.otlp_since].filter((x): x is string => Boolean(x)).sort()[0] ?? null

  // what a merge costs in D1 writes (every moved row is written again in each of its indexes): the hours it touches, and how many rows move
  const span = await env.DB.prepare('SELECT MIN(substr(ts, 1, 13)) AS lo, MAX(substr(ts, 1, 13)) AS hi, COUNT(*) AS n FROM token_events WHERE device_id = ?')
    .bind(sourceId).first<{ lo: string | null; hi: string | null; n: number }>().catch(() => null)
  console.log(`merge: moving ${span?.n ?? '?'} turns`) // numbers only

  const core = [
    env.DB.prepare('UPDATE OR IGNORE token_events SET device_id = ? WHERE device_id = ?').bind(targetId, sourceId),
    env.DB.prepare('DELETE FROM token_events WHERE device_id = ?').bind(sourceId),
    env.DB.prepare('UPDATE OR IGNORE otlp_calls SET device_id = ? WHERE device_id = ?').bind(targetId, sourceId),
    env.DB.prepare('DELETE FROM otlp_calls WHERE device_id = ?').bind(sourceId),
    env.DB.prepare('UPDATE OR IGNORE otlp_seen SET device_id = ? WHERE device_id = ?').bind(targetId, sourceId),
    env.DB.prepare('DELETE FROM otlp_seen WHERE device_id = ?').bind(sourceId),
    env.DB.prepare('UPDATE plan_limits SET device_id = ? WHERE user_email = ? AND device_id = ?').bind(targetId, email, sourceId),
    env.DB.prepare('UPDATE OR IGNORE mod_turns SET device_id = ? WHERE device_id = ?').bind(targetId, sourceId),
    env.DB.prepare('DELETE FROM mod_turns WHERE device_id = ?').bind(sourceId),
    env.DB.prepare('UPDATE OR IGNORE mod_sessions SET device_id = ? WHERE device_id = ?').bind(targetId, sourceId),
    env.DB.prepare('DELETE FROM mod_sessions WHERE device_id = ?').bind(sourceId),
    ...eventDeviceStatements(env, targetId, sourceId),
    env.DB.prepare('UPDATE devices SET last_seen = ?, otlp_since = ? WHERE id = ? AND user_email = ?').bind(lastSeen, otlpSince, targetId, email),
    env.DB.prepare('DELETE FROM devices WHERE id = ? AND user_email = ?').bind(sourceId, email),
  ]
  const aliases = source.revoked || !source.token_hash ? [] : [
    env.DB.prepare('UPDATE device_tokens SET device_id = ? WHERE device_id = ? AND user_email = ?').bind(targetId, sourceId, email),
    env.DB.prepare('INSERT OR REPLACE INTO device_tokens (token_hash, device_id, user_email, created_at) VALUES (?, ?, ?, ?)')
      .bind(source.token_hash, targetId, email, new Date().toISOString()),
  ]
  try {
    await env.DB.batch([...aliases, ...core]) // one transaction: all or nothing
  } catch (e) {
    if (!aliases.length) throw e
    await env.DB.batch(core) // no `device_tokens` yet
  }

  // only the hours the source had turns in are counted again (not the target's whole history); the source's own buckets just go
  const lo = span?.lo ?? '', hi = span?.hi ?? ''
  await env.DB.batch([
    env.DB.prepare('DELETE FROM hourly_buckets WHERE device_id = ?').bind(sourceId),
    ...(span?.n ? [
      env.DB.prepare('DELETE FROM hourly_buckets WHERE device_id = ? AND h >= ? AND h <= ?').bind(targetId, lo, hi),
      env.DB.prepare(
        `INSERT OR REPLACE INTO hourly_buckets
           (user_email, device_id, h, model, provider, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, duration_ms, turns, bg_output, cost_micros, sub)
         SELECT user_email, device_id, substr(ts, 1, 13), model, provider,
                SUM(input_tokens), SUM(output_tokens), SUM(cache_read_tokens), SUM(cache_creation_tokens), SUM(duration_ms),
                SUM(CASE WHEN kind = 'main' THEN 1 ELSE 0 END),
                SUM(CASE WHEN kind = 'bg' THEN output_tokens ELSE 0 END),
                CASE WHEN MIN(cost_micros) > 0 THEN SUM(cost_micros) ELSE 0 END,
                SUM(is_subagent)
         FROM token_events WHERE device_id = ? AND substr(ts, 1, 13) >= ? AND substr(ts, 1, 13) <= ?
         GROUP BY user_email, device_id, substr(ts, 1, 13), model, provider`,
      ).bind(targetId, lo, hi),
    ] : []),
  ]).catch(() => undefined)
  return true
}

const LEGACY_MERGES: readonly { target: string; fallbackTargets: readonly string[]; sources: readonly string[] }[] = [
  { target: 'linux-le-h', fallbackTargets: ['claude-linux'], sources: ['linux-lekh-h', 'home-le'] },
  { target: 'win-pk-h-codex', fallbackTargets: ['codex-windows'], sources: ['win-pk-h codex'] },
]

type ConsolidateRow = { id: string; name: string; revoked?: unknown; created_at?: unknown; last_seen?: unknown }

/**
 * One device per computer. Devices of one computer (`claude-KOTUS`, `codex-KOTUS`, `antigravity-KOTUS`, a numbered `claude-KOTUS-2`, a plain
 * `KOTUS`) are merged into one named after the computer (`KOTUS`); their tokens all keep working (`device_tokens`). A device that is alone
 * under an older `<agent>-<computer>` name is renamed to the computer's name. Placeholders, revoked devices and devices with a name of their
 * own stay as they are. Idempotent; returns true when something changed.
 */
export async function autoConsolidateDevices(env: Env, email: string, rows: ConsolidateRow[], maxMerges = 1): Promise<boolean> {
  const byName = new Map(rows.map(r => [r.name, r]))
  let changed = false
  // a merge rewrites a device's whole history (D1 counts every index write), so at most `maxMerges` (one) per call; the next call goes on (idempotent)
  let merges = 0
  const mergeOnce = async (target: string, source: string): Promise<boolean> => (merges >= maxMerges ? false : (await mergeDevices(env, email, target, source)) && ++merges > 0)

  for (const m of LEGACY_MERGES) {
    const target = byName.get(m.target) ?? m.fallbackTargets.map(t => byName.get(t)).find(Boolean)
    if (!target) continue
    for (const sName of m.sources) {
      const src = byName.get(sName)
      if (src && src.id !== target.id) {
        if (await mergeOnce(target.id, src.id)) {
          byName.delete(sName)
          changed = true
        }
      }
    }
  }

  // the computer of each live device: the name without its agent prefix; a trailing `-N` is a number only when the same name without it exists
  const live = [...byName.values()].filter(r => !r.revoked && machineOfName(r.name))
  const plain = new Map(live.map(r => [machineOfName(r.name)!.toLowerCase(), machineOfName(r.name)!]))
  const keyOf = (r: ConsolidateRow): string => {
    const own = machineOfName(r.name)!
    const m = /^(.+)-\d+$/.exec(own)
    return m && plain.has(m[1].toLowerCase()) ? m[1].toLowerCase() : own.toLowerCase()
  }
  const groups = new Map<string, ConsolidateRow[]>()
  for (const r of live) groups.set(keyOf(r), [...(groups.get(keyOf(r)) ?? []), r])
  const seen = (r: ConsolidateRow): string => (typeof r.last_seen === 'string' ? r.last_seen : '')
  const rank = (r: ConsolidateRow): number => (AGENT_PREFIX_RE.test(r.name.trim()) ? (/-\d+$/.test(r.name.trim()) ? 2 : 1) : 0) // a plain name first, then the unnumbered
  for (const [key, members] of groups) {
    const keeper = [...members].sort((a, b) => rank(a) - rank(b) || seen(b).localeCompare(seen(a)))[0]
    for (const r of members) {
      if (r.id === keeper.id) continue
      if (await mergeOnce(keeper.id, r.id)) changed = true
    }
    const display = plain.get(key) ?? key
    if (AGENT_PREFIX_RE.test(keeper.name.trim()) && keeper.name.trim() !== display) {
      const exact = members.find(m => m.name.trim().toLowerCase() === display.toLowerCase())
      const name = exact && exact.id !== keeper.id ? keeper.name : display
      if (name !== keeper.name) {
        await env.DB.prepare('UPDATE devices SET name = ? WHERE id = ? AND user_email = ?').bind(name, keeper.id, email).run()
        keeper.name = name
        changed = true
      }
    }
  }
  return changed
}

/** `autoConsolidateDevices` for everything `email` has: the way the dashboard and `modtoken` keep the list tidy. Never throws (a failure only leaves duplicates). */
export async function consolidateUserDevices(env: Env, email: string): Promise<boolean> {
  try {
    const { results } = await env.DB.prepare('SELECT id, name, revoked, created_at, last_seen FROM devices WHERE user_email = ?').bind(email).all<ConsolidateRow>()
    return await autoConsolidateDevices(env, email, results)
  } catch (e) {
    console.error('consolidate: ' + (e instanceof Error ? e.message : 'failed')) // never the data
    return false
  }
}

/** A new device for `email` with a fresh random token; the token is returned once and only its hash is stored. */
export async function createDevice(env: Env, email: string, name: string, projectMode = 'off'): Promise<string> {
  const token = randomHex(32)
  await env.DB.prepare('INSERT INTO devices (id, user_email, name, token_hash, created_at, project_mode) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), email, name, await sha256(token), new Date().toISOString(), projectMode)
    .run()
  return token
}

/**
 * A new token for an existing device of `email` (its name, settings and data stay): the old token stops working at once. The way to
 * set a device up again, since a token is shown only when it is made. Null when there is no such device or it is revoked.
 */
export async function newDeviceToken(env: Env, email: string, id: string): Promise<{ token: string; name: string } | null> {
  const token = randomHex(32)
  const row = await env.DB.prepare('UPDATE devices SET token_hash = ? WHERE id = ? AND user_email = ? AND revoked = 0 RETURNING name')
    .bind(await sha256(token), id, email).first<{ name: string }>()
  if (!row) return null
  // a new token ends every older one of the device, the computer's other agents' tokens too: they get this one (`modtoken renew`)
  await env.DB.prepare('DELETE FROM device_tokens WHERE device_id = ? AND user_email = ?').bind(id, email).run().catch(() => undefined)
  return { token, name: row.name }
}

/**
 * Deletes a device of `email` and everything it sent: its turns, limits, sessions, the counted-call and seen-field records, and its events
 * in the events database. Unlike revoking, its numbers leave the statistics. False when there is no such device.
 */
export async function deleteDevice(env: Env, email: string, id: string): Promise<boolean> {
  const dev = await env.DB.prepare('SELECT id FROM devices WHERE id = ? AND user_email = ?').bind(id, email).first<{ id: string }>()
  if (!dev) return false
  await env.DB.batch([
    env.DB.prepare('DELETE FROM token_events WHERE device_id = ?').bind(id),
    env.DB.prepare('DELETE FROM otlp_calls WHERE device_id = ?').bind(id),
    env.DB.prepare('DELETE FROM otlp_seen WHERE device_id = ?').bind(id),
    env.DB.prepare('DELETE FROM plan_limits WHERE user_email = ? AND device_id = ?').bind(email, id),
    env.DB.prepare('DELETE FROM mod_turns WHERE device_id = ?').bind(id),
    env.DB.prepare('DELETE FROM mod_sessions WHERE device_id = ?').bind(id),
    env.DB.prepare('DELETE FROM devices WHERE id = ? AND user_email = ?').bind(id, email),
  ])
  await env.DB.prepare('DELETE FROM hourly_buckets WHERE device_id = ?').bind(id).run().catch(() => undefined)
  await env.DB.prepare('DELETE FROM device_tokens WHERE device_id = ? AND user_email = ?').bind(id, email).run().catch(() => undefined)
  if (env.EVENTS) {
    try {
      const ids = [id, ...[...await eventDevices(env)].filter(([, now]) => now === id).map(([old]) => old)] // its own events and those of the devices merged into it
      for (const x of ids) await env.EVENTS.prepare('DELETE FROM events WHERE user_email = ? AND device_id = ?').bind(email, x).run()
      await forgetEventDevices(env, id)
    } catch (e) {
      console.error('delete events: ' + (e instanceof Error ? e.message : 'failed')) // never the data
    }
  }
  return true
}
