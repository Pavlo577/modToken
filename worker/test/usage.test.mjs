// GET /v1/usage: the sums of the hourly buckets as chart points, in the viewer's own clock, numbers only.
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildUsage, parseUsageQuery, usageGet, usageRange } from '../src/usage.ts'

const NOW = Date.parse('2026-12-06T10:30:00Z')
const row = (h, extra = {}) => ({ h, model: 'claude-opus', provider: 'claude', input: 10, output: 20, cache_read: 100, cache_creation: 5, cost_micros: 1000, turns: 2, ...extra })
const q = (s) => parseUsageQuery(new URLSearchParams(s), NOW)

test('usage: the query is checked, the default is today in the viewer\'s clock', () => {
  assert.deepEqual(q(''), { mode: 'hours', day: '2026-12-06', tz: 0, provider: undefined })
  assert.equal(q('tz=120').day, '2026-12-06')
  assert.equal(parseUsageQuery(new URLSearchParams('tz=120'), Date.parse('2026-12-06T22:30:00Z')).day, '2026-12-07')
  assert.equal(q('days=7').mode, 'days')
  for (const bad of ['days=0', 'days=32', 'days=x', 'day=2026-13-40', 'day=yesterday', 'tz=90', 'tz=9999', 'provider=A;DROP'])
    assert.ok('error' in q(bad), bad)
})

test('usage: a local day maps to the UTC hours that cover it', () => {
  assert.deepEqual(usageRange(q('day=2026-12-06&tz=120')), { from: '2026-12-05T22', to: '2026-12-06T22' })
  assert.deepEqual(usageRange(q('days=2'), NOW), { from: '2026-12-05T00', to: '2026-12-07T00' })
})

test('usage: hourly points of one day, empty hours included, other days left out', () => {
  const out = buildUsage([row('2026-12-06T03'), row('2026-12-06T03', { model: 'm2', input: 1 }), row('2026-12-06T23'), row('2026-12-05T23')], q('day=2026-12-06'), NOW)
  assert.equal(out.points.length, 24)
  assert.equal(out.points[3].input, 11)
  assert.equal(out.points[3].total, 11 + 40 + 200 + 10)
  assert.equal(out.points[4].total, 0)
  assert.equal(out.total.turns, 6) // the previous day's bucket is not counted
  assert.equal(out.models.length, 2)
})

test('usage: the viewer\'s time zone moves the hours', () => {
  const out = buildUsage([row('2026-12-05T22')], q('day=2026-12-06&tz=120'), NOW) // 22:00 UTC is 00:00 of the 6th in UTC+2
  assert.equal(out.points[0].output, 20)
})

test('usage: daily points of the last days, one agent only', () => {
  const rows = [row('2026-12-06T01'), row('2026-12-05T20', { provider: 'codex', model: 'gpt' }), row('2026-11-01T00')]
  const all = buildUsage(rows, q('days=3'), NOW)
  assert.deepEqual(all.points.map(p => p.t), ['2026-12-04', '2026-12-05', '2026-12-06'])
  assert.equal(all.total.output, 40)
  assert.equal(buildUsage(rows, q('days=3&provider=codex'), NOW).total.output, 20)
})

test('usage: a request without a device token is refused, a good one gets numbers only', async () => {
  const bad = await usageGet(new Request('https://x/v1/usage'), { DB: { prepare: () => ({ bind: () => ({ first: async () => null }) }) } })
  assert.equal(bad.status, 401)
  const SECRET = 'secret.person@example.com'
  const db = { prepare: (sql) => ({ bind: () => ({
    first: async () => ({ id: 'd1', user_email: SECRET, name: 'SECRET-LAPTOP' }),
    all: async () => ({ results: [{ h: '2026-12-06T03', model: 'm', provider: 'claude', input: 1, output: 2, cache_read: 3, cache_creation: 4, cost_micros: 5, turns: 1 }] }),
  }) }) }
  const res = await usageGet(new Request('https://x/v1/usage?day=2026-12-06', { headers: { 'x-device-token': 't' } }), { DB: db })
  assert.equal(res.status, 200)
  const body = await res.text()
  assert.ok(!body.includes('SECRET') && !body.includes('example.com'), 'no identity in the answer')
  assert.equal(JSON.parse(body).total.total, 10)
  assert.equal((await usageGet(new Request('https://x/v1/usage?days=99', { headers: { 'x-device-token': 't' } }), { DB: db })).status, 400)
})
