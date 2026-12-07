// The dock served by the tracker's Worker on its own host: only the dock routes there, writes only with the token, the page from /dock/.
import test from 'node:test'
import assert from 'node:assert/strict'
import { dockFetch, isDockHost, safeEq } from '../src/dock.ts'

const TOKEN = 'dock-ingest-secret'
function env(extra = {}) {
  const store = {}
  const seen = []
  return {
    store, seen,
    DOCK_HOST: 'dock.bdev.pp.ua', DOCK_INGEST_TOKEN: TOKEN,
    ASSETS: { fetch: async (req) => { seen.push(new URL(req.url).pathname); return new Response('page', { status: 200 }) } },
    DOCK_STATE: { idFromName: () => 'id', get: () => ({ fetch: async (url, init) => {
      const key = new URL(url).pathname.slice(1)
      if (init?.method === 'PUT') { store[key] = init.body; return new Response('ok') }
      return key in store ? new Response(store[key]) : new Response('', { status: 404 })
    } }) },
    ...extra,
  }
}
const req = (path, init = {}, host = 'dock.bdev.pp.ua') => new Request(`https://${host}${path}`, init)
const put = (path, body, token = TOKEN) => req(path, { method: 'PUT', body, headers: token ? { authorization: 'Bearer ' + token } : {} })

test('dock: only its own host, and only when switched on', () => {
  assert.equal(isDockHost(req('/'), env()), true)
  assert.equal(isDockHost(req('/', {}, 'DOCK.bdev.pp.ua'), env()), true)
  assert.equal(isDockHost(req('/', {}, 'ait.bdev.pp.ua'), env()), false)
  assert.equal(isDockHost(req('/'), env({ DOCK_HOST: undefined })), false)
  assert.equal(safeEq('abc', 'abc'), true)
  assert.equal(safeEq('abc', 'abd'), false)
  assert.equal(safeEq('abc', 'abcd'), false)
})

test('dock: the page comes from /dock/, and no tracker route exists on the dock host', async () => {
  const e = env()
  assert.equal((await dockFetch(req('/'), e)).status, 200)
  await dockFetch(req('/index.html'), e)
  await dockFetch(req('/tokens.js'), e)
  assert.deepEqual(e.seen, ['/dock/', '/dock/', '/dock/tokens.js'])
  // a tracker path is looked up as a dock static file, never handled by the tracker
  await dockFetch(req('/api/admin/devices'), e)
  await dockFetch(req('/v1/usage'), e)
  assert.deepEqual(e.seen.slice(3), ['/dock/api/admin/devices', '/dock/v1/usage'])
})

test('dock: writes need the token, the right method, a sane size and body', async () => {
  const e = env()
  assert.equal((await dockFetch(put('/_/ecoflow', '{"a":1}', ''), e)).status, 401)
  assert.equal((await dockFetch(put('/_/ecoflow', '{"a":1}', 'wrong'), e)).status, 401)
  assert.equal((await dockFetch(put('/_/ecoflow', '{"a":1}', TOKEN), env({ DOCK_INGEST_TOKEN: undefined }))).status, 401) // no secret set: closed
  assert.equal((await dockFetch(req('/_/ecoflow', { method: 'POST', body: '{}', headers: { authorization: 'Bearer ' + TOKEN } }), e)).status, 405)
  assert.equal((await dockFetch(put('/_/other', '{"a":1}'), e)).status, 404)
  assert.equal((await dockFetch(put('/_/ecoflow', 'x'.repeat(20_001)), e)).status, 413)
  assert.equal((await dockFetch(put('/_/ecoflow', 'not json'), e)).status, 400)
  assert.equal((await dockFetch(put('/_/schedule', 'var nothing = 1'), e)).status, 400)
  assert.equal((await dockFetch(put('/_/ecoflow', '{"soc":87}'), e)).status, 200)
  assert.equal((await dockFetch(put('/_/schedule', 'window.SCHEDULE = []'), e)).status, 200)
})

test('dock: the live files are read without a token, never cached, 404 until the first write', async () => {
  const e = env()
  const empty = await dockFetch(req('/ecoflow.json'), e)
  assert.equal(empty.status, 404)
  assert.equal(empty.headers.get('cache-control'), 'no-store')
  await dockFetch(put('/_/ecoflow', '{"soc":87}'), e)
  const r = await dockFetch(req('/ecoflow.json'), e)
  assert.equal(r.status, 200)
  assert.equal(r.headers.get('content-type'), 'application/json; charset=utf-8')
  assert.equal(await r.text(), '{"soc":87}')
  assert.equal(r.headers.get('cache-control'), 'no-store')
  assert.equal((await dockFetch(req('/schedule.js', { method: 'POST' }), e)).status, 405)
  assert.equal((await dockFetch(req('/ecoflow.json'), env({ DOCK_STATE: undefined }))).status, 404) // no Durable Object: the dock is off
})
