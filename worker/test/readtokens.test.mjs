// Read-only tokens: made by the owner, shown once, stored as a hash, able to read /v1/usage and nothing else, outside the device statistics.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createReadToken, isReadToken, readTokenOwner, revokeReadToken, MAX_READ_TOKENS } from '../src/readtokens.ts'
import { usageGet } from '../src/usage.ts'
import { readTokenRoutes } from '../src/admin/readtokens.ts'

/** A tiny in-memory stand-in for the two tables the code touches. */
function fakeDb() {
  const tokens = [], devices = [], log = []
  const db = { prepare: (sql) => ({ bind: (...a) => ({
    first: async () => {
      log.push(sql)
      if (/COUNT\(\*\) AS n FROM read_tokens/.test(sql)) return { n: tokens.filter(t => t.user_email === a[0] && !t.revoked).length }
      if (/FROM read_tokens WHERE token_hash/.test(sql)) return tokens.find(t => t.token_hash === a[0] && !t.revoked) ?? null
      if (/FROM devices WHERE token_hash/.test(sql)) return devices.find(d => d.token_hash === a[0]) ?? null
      return null
    },
    all: async () => (/FROM read_tokens WHERE user_email/.test(sql)
      // only the columns the real query selects (never the hash)
      ? { results: tokens.filter(t => t.user_email === a[0]).map(({ id, name, created_at, last_used_at, revoked }) => ({ id, name, created_at, last_used_at, revoked })) }
      : { results: [] }),
    run: async () => {
      log.push(sql)
      if (/^INSERT INTO read_tokens/.test(sql)) tokens.push({ id: a[0], user_email: a[1], name: a[2], token_hash: a[3], created_at: a[4], last_used_at: null, revoked: 0 })
      if (/^UPDATE read_tokens SET revoked/.test(sql)) { const t = tokens.find(x => x.id === a[0] && x.user_email === a[1]); if (t) t.revoked = 1; return { meta: { changes: t ? 1 : 0 } } }
      if (/^UPDATE read_tokens SET last_used_at/.test(sql)) { const t = tokens.find(x => x.id === a[1]); if (t && (!t.last_used_at || t.last_used_at < a[2])) t.last_used_at = a[0] }
      return { meta: { changes: 1 } }
    },
  }) }) }
  return { db, tokens, devices, log }
}

test('read tokens: made once, only the hash is stored, the owner is found, a revoked one is not', async () => {
  const { db, tokens } = fakeDb()
  const env = { DB: db }
  const made = await createReadToken(env, 'me@example.com', 'dashboard')
  assert.ok(made.token.startsWith('ttr_') && isReadToken(made.token))
  assert.ok(!JSON.stringify(tokens).includes(made.token), 'the token itself is not stored')
  assert.equal(await readTokenOwner(env, made.token), 'me@example.com')
  assert.equal(await readTokenOwner(env, 'ttr_nope'), null)
  assert.equal(await readTokenOwner(env, 'a-device-token'), null) // not a read token: never looked up here
  assert.equal(await revokeReadToken(env, 'someone@else.com', made.id), false)
  assert.equal(await revokeReadToken(env, 'me@example.com', made.id), true)
  assert.equal(await readTokenOwner(env, made.token), null)
})

test('read tokens: last_used_at is written at most once an hour', async () => {
  const { db, tokens } = fakeDb()
  const env = { DB: db }
  const { token } = await createReadToken(env, 'me@example.com', 'd')
  const t0 = Date.parse('2026-12-07T10:00:00Z')
  await readTokenOwner(env, token, t0)
  assert.equal(tokens[0].last_used_at, '2026-12-07T10:00:00.000Z')
  await readTokenOwner(env, token, t0 + 600_000)
  assert.equal(tokens[0].last_used_at, '2026-12-07T10:00:00.000Z')
  await readTokenOwner(env, token, t0 + 7_200_000)
  assert.equal(tokens[0].last_used_at, '2026-12-07T12:00:00.000Z')
})

test('read tokens: at most ten active ones, and a missing table does not break anything', async () => {
  const { db } = fakeDb()
  const env = { DB: db }
  for (let i = 0; i < MAX_READ_TOKENS; i++) assert.ok(await createReadToken(env, 'me@example.com', 't' + i))
  assert.equal(await createReadToken(env, 'me@example.com', 'one too many'), null)
  const broken = { DB: { prepare: () => { throw new Error('no such table: read_tokens') } } }
  assert.equal(await readTokenOwner(broken, 'ttr_abc'), null)
})

test('read tokens: /v1/usage accepts one, as a Bearer or x-device-token, and the answer holds no identity', async () => {
  const { db, devices } = fakeDb()
  const env = { DB: db }
  const { token } = await createReadToken(env, 'secret.person@example.com', 'dashboard')
  const rows = [{ h: '2026-12-07T01', model: 'm', provider: 'claude', input: 1, output: 2, cache_read: 3, cache_creation: 4, cost_micros: 0, turns: 1 }]
  const withRows = { DB: { prepare(sql) {
    const inner = db.prepare(sql)
    return { bind(...a) {
      const bound = inner.bind(...a)
      return { first: bound.first, run: bound.run, all: async () => ({ results: /hourly_buckets/.test(sql) ? rows : [] }) }
    } }
  } } }
  for (const headers of [{ authorization: 'Bearer ' + token }, { 'x-device-token': token }]) {
    const res = await usageGet(new Request('https://x/v1/usage?day=2026-12-07', { headers }), withRows)
    assert.equal(res.status, 200)
    const body = await res.text()
    assert.equal(JSON.parse(body).total.total, 10)
    assert.ok(!body.includes('secret.person') && !body.includes('dashboard'))
  }
  assert.equal((await usageGet(new Request('https://x/v1/usage', { headers: { authorization: 'Bearer ttr_wrong' } }), withRows)).status, 401)
  assert.equal(devices.length, 0) // it made no device
})

test('read tokens: the admin routes list, make and revoke; the token is in the answer once and never in the list', async () => {
  const { db } = fakeDb()
  const ctx = (method, path, body) => ({ req: new Request('https://x/api/admin' + path, { method, body: body ? JSON.stringify(body) : undefined }), env: { DB: db }, email: 'me@example.com', path })
  assert.equal((await readTokenRoutes(ctx('POST', '/read-tokens', {}))).status, 400)
  const made = await (await readTokenRoutes(ctx('POST', '/read-tokens', { name: 'dock' }))).json()
  assert.ok(made.token.startsWith('ttr_') && made.name === 'dock')
  const list = await readTokenRoutes(ctx('GET', '/read-tokens')).then(r => r.text())
  assert.ok(!list.includes(made.token) && !list.includes('token_hash') && list.includes('dock'))
  assert.equal((await readTokenRoutes(ctx('DELETE', '/read-tokens/' + made.id))).status, 204)
  assert.equal((await readTokenRoutes(ctx('DELETE', '/read-tokens/00000000-0000-0000-0000-000000000000'))).status, 404)
})
