// GET /v1/health tells a database that takes data from one that only reads; `modtoken check` shows it and exits non-zero.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { errorState, health } from '../src/health.ts'

const LIMIT = 'D1_ERROR: Exceeded daily row write limit SECRET'
/** A fake D1: the device is found unless `noDevice`; `read` / `write` are the errors reads and writes end with. */
function db({ read, write, noDevice } = {}) {
  const prepare = sql => ({
    sql, args: [], bind(...a) { this.args = a; return this },
    async first() {
      if (sql.startsWith('SELECT')) { if (read) throw new Error(read); return noDevice ? null : { id: 'd1', user_email: 'u@example.com', name: 'PC' } }
      if (write) throw new Error(write)
      return { value: this.args[0] }
    },
  })
  const batches = []
  return { prepare, batches, async batch(stmts) { if (write) throw new Error(write); batches.push(stmts); return stmts.map(() => ({ results: [{ id: 1 }] })) } }
}
const ask = env => health(new Request('https://x.test/v1/health', { headers: { 'x-device-token': 'abc' } }), env)

test('health: everything works; the trial event is deleted in the same transaction', async () => {
  const EVENTS = db()
  assert.deepEqual(await (await ask({ DB: db(), EVENTS })).json(), { ok: true, worker: 'ok', token: 'ok', db: 'ok', events: 'ok' })
  const [add, del] = EVENTS.batches[0]
  assert.ok(add.sql.startsWith('INSERT') && del.sql.startsWith('DELETE'))
  assert.equal(add.args[2], del.args[1])
  assert.equal((await (await ask({ DB: db() })).json()).events, 'off')
})

test('health: reads work but writes do not (the daily limit): each database says so, the error message stays inside', async () => {
  const body = await (await ask({ DB: db({ write: LIMIT }), EVENTS: db() })).text()
  assert.deepEqual(JSON.parse(body), { ok: false, worker: 'ok', token: 'ok', db: 'limit', events: 'ok' })
  assert.equal(body.includes('SECRET'), false)
  assert.deepEqual(await (await ask({ DB: db(), EVENTS: db({ write: 'no such table: events' }) })).json(), { ok: false, worker: 'ok', token: 'ok', db: 'ok', events: 'schema' })
  assert.equal(errorState(new Error('network')), 'error')
})

test('health: a database that does not read is not a refused token; an unknown token is', async () => {
  assert.deepEqual(await (await ask({ DB: db({ read: 'internal error' }), EVENTS: db() })).json(), { ok: false, worker: 'ok', token: 'unknown', db: 'error', events: 'unknown' })
  assert.equal((await ask({ DB: db({ noDevice: true }), EVENTS: db() })).status, 401)
})

test('modtoken check (sh): says what works and exits 0 only when everything does', async () => {
  const token = 'deadbeef1234567890cafebabe'
  let reply = [200, '{}']
  const srv = createServer((req, res) => { assert.equal(req.headers['x-device-token'], token); res.writeHead(reply[0]); res.end(reply[1]) })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  const root = mkdtempSync(join(tmpdir(), 'tt-check-'))
  const site = `http://127.0.0.1:${srv.address().port}`
  const run = s => new Promise(done => {
    writeFileSync(join(root, 'config.json'), JSON.stringify({ site: s, token }))
    const p = spawn('bash', [new URL('../scripts/modtoken.sh', import.meta.url).pathname, 'check'], { env: { ...process.env, HOME: root, MODTOKEN_HOME: root } })
    let out = ''
    p.stdout.on('data', d => { out += d })
    p.on('close', code => { assert.equal(out.includes(token), false); done({ code, out }) })
  })
  const say = (db, events) => [200, JSON.stringify({ ok: false, worker: 'ok', token: 'ok', db, events })]
  try {
    reply = say('ok', 'ok')
    let r = await run(site)
    assert.equal(r.code, 0, r.out)
    assert.equal(r.out.match(/приймає дані/g).length, 2)
    reply = say('limit', 'ok')
    r = await run(site)
    assert.equal(r.code, 1)
    assert.ok(r.out.includes('Воркер відповідає') && r.out.includes('НЕ приймає дані, вичерпано добовий ліміт'))
    for (const [answer, words] of [[[401, ''], 'modtoken renew'], [[404, ''], 'HTTP 404'], [[500, ''], 'HTTP 500'], [[200, '<html>'], 'Неочікувана відповідь']]) {
      reply = answer
      r = await run(site)
      assert.equal(r.code, 1)
      assert.ok(r.out.includes(words), r.out)
    }
  } finally { srv.closeAllConnections?.(); srv.close() }
  const r = await run('http://127.0.0.1:1')
  assert.equal(r.code, 1)
  assert.ok(r.out.includes('Воркер не відповідає'))
})

test('modtoken check: the PowerShell program has it too', () => {
  const ps = readFileSync(new URL('../scripts/modtoken.ps1', import.meta.url), 'utf8')
  assert.ok(ps.includes("'check'   { if (-not (Invoke-Check)) { exit 1 } }") && ps.includes('/v1/health'))
  assert.equal(ps.match(/^ {4}Test-Server \| Out-Null$/gm)?.length, 2) // after an update and in doctor
})
