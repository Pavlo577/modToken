// Whose events are they, after a merge. A merge must not rewrite the events database: one computer has tens of thousands of events, each
// written again in every index, and D1 allows 100,000 written rows a day (free plan). So the events keep the id of the device that sent
// them, and one `app_meta` row per merged device (`events_device:<old id>` -> the device it is now) says where they belong.
import type { Env } from './env.ts'

const PREFIX = 'events_device:'
const RANGE = `key >= 'events_device:' AND key < 'events_device;'` // the prefix as a range of the primary key

/** The statements (main database) that make the events of `sourceId`, and of all merged into it before, those of `targetId`. */
export const eventDeviceStatements = (env: Env, targetId: string, sourceId: string): D1PreparedStatement[] => [
  env.DB.prepare(`UPDATE app_meta SET value = ? WHERE ${RANGE} AND value = ?`).bind(targetId, sourceId),
  env.DB.prepare('INSERT OR REPLACE INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)').bind(PREFIX + sourceId, targetId, new Date().toISOString()),
]

/** Old device id -> the device it is now, for every merged device. */
export async function eventDevices(env: Env): Promise<Map<string, string>> {
  const { results } = await env.DB.prepare(`SELECT key, value FROM app_meta WHERE ${RANGE}`).all<{ key: string; value: string }>()
  return new Map(results.map(r => [r.key.slice(PREFIX.length), r.value]))
}

/** Forgets the merged ids of a deleted device. */
export async function forgetEventDevices(env: Env, deviceId: string): Promise<void> {
  await env.DB.prepare(`DELETE FROM app_meta WHERE ${RANGE} AND value = ?`).bind(deviceId).run()
}
