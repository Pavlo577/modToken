// Antigravity CLI (`agy`) integration: OTLP adapter, provider routing, statusLine bridge, activity plugin hooks, and install script.
// Synthetic payloads with planted secrets verify that emails, titles, prompts, answers, and file paths never leave the device or survive parsing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { activityProvider } from '../src/activity.ts'
import { sortDevices } from '../src/admin/devices.ts'
import { aggregateCallEvents } from '../src/admin/insights.ts'
import { importProvider } from '../src/import.ts'
import { limitsProvider } from '../src/limits.ts'
import { parseOtlpLogs } from '../src/otlp.ts'
import { parsePluginLog } from '../src/pluginlog.ts'

const PLUGIN = new URL('../mods/antigravity-tracker/', import.meta.url).pathname
const STATUSLINE = PLUGIN + 'hooks/statusline.py'
const ACTIVITY = PLUGIN + 'hooks/activity.py'
const INSTALLER = new URL('../scripts/install-antigravity.sh', import.meta.url).pathname
const TOKEN = 'cd'.repeat(32)

const s = (key, v) => ({ key, value: { stringValue: v } })
const i = (key, v) => ({ key, value: { intValue: String(v) } })

async function site(projectMode = 'name') {
  const got = [], logs = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', d => (body += d)).on('end', () => {
      if (req.url === '/v1/config') {
        res.end(JSON.stringify({ project: projectMode }))
        return
      }
      if (req.url === '/v1/plugin-log') logs.push(JSON.parse(body))
      else got.push({ url: req.url, token: req.headers['x-device-token'], body })
      res.end('{}')
    })
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  return { got, logs, origin: `http://127.0.0.1:${server.address().port}`, close: () => server.close() }
}

const runPy = (script, args, env, stdin = '') => new Promise(done => {
  const p = spawn('python3', [script, ...args], { env: { ...process.env, ...env } })
  p.stdin.end(stdin)
  let out = '', err = ''
  p.stdout.on('data', d => (out += d))
  p.stderr.on('data', d => (err += d))
  p.on('close', code => done({ code, out, err }))
})

function agyEnv(origin, extraCfg = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tt-agy-'))
  const data = join(root, 'token-tracker')
  mkdirSync(data, { recursive: true })
  writeFileSync(join(data, 'config.json'), JSON.stringify({ site: origin, token: TOKEN, ...extraCfg }))
  return { root, env: { ANTIGRAVITY_CLI_DIR: root, ANTIGRAVITY_TRACKER_DIR: data } }
}

test('antigravity otlp: parses antigravity.api_request, handles subagents, and drops planted secrets', () => {
  const payload = {
    resourceLogs: [{
      resource: { attributes: [s('service.name', 'antigravity-cli')] },
      scopeLogs: [{
        logRecords: [
          {
            timeUnixNano: '1761300000123456789',
            attributes: [
              s('event.name', 'antigravity.api_request'), s('session.id', 'conv-1'), s('prompt.id', 'turn-1'), s('request_id', 'conv-1:sl:1'),
              s('model', 'gemini-4-neon-high'), s('effort', 'high'), s('query_source', 'repl_main_thread'),
              i('input_tokens', 1200), i('output_tokens', 450), i('cache_read_tokens', 8000), i('cache_creation_tokens', 300),
              i('duration_ms', 4200), i('cost_usd_micros', 125000),
              s('user.email', 'me@SECRET.example'), s('prompt', 'SECRET PROMPT'), s('response', 'SECRET ANSWER'),
            ],
          },
          {
            timeUnixNano: '1761300005000000000',
            attributes: [
              s('event.name', 'antigravity.api_request'), s('session.id', 'conv-1'), s('prompt.id', 'turn-1'), s('request_id', 'conv-1:sl:2'),
              s('model', 'gemini-3.8-flash-medium'), s('query_source', 'subagent'),
              i('input_tokens', 500), i('output_tokens', 100), i('cache_read_tokens', 0), i('cache_creation_tokens', 0),
            ],
          },
        ],
      }],
    }],
  }
  const res = parseOtlpLogs(payload)
  assert.equal(res.ignored, 0)
  assert.equal(res.calls.length, 2)
  assert.deepEqual(res.calls[0], {
    provider: 'antigravity', call_id: 'conv-1:sl:1', session_id: 'conv-1', turn_key: 'turn-1', ts: '2025-10-24T10:00:00.123Z',
    model: 'gemini-4-neon-high', input_tokens: 1200, output_tokens: 450, cache_read_tokens: 8000, cache_creation_tokens: 300,
    duration_ms: 4200, cost_micros: 125000, is_subagent: false, kind: 'main',
  })
  assert.deepEqual([res.calls[1].provider, res.calls[1].kind, res.calls[1].is_subagent, res.calls[1].turn_key], [
    'antigravity', 'sub', true, 'turn-1:sub:gemini-3.8-flash-medium',
  ])
  assert.equal(JSON.stringify(res).includes('SECRET'), false)
})

test('antigravity providers: limits, activity, import, and plugin-log recognize antigravity', () => {
  assert.equal(limitsProvider({ provider: 'antigravity', limits: [] }), 'antigravity')
  assert.equal(activityProvider({ provider: 'antigravity' }), 'antigravity')
  assert.equal(importProvider({ provider: 'antigravity', turns: [] }), 'antigravity')
  assert.equal(parsePluginLog({ provider: 'antigravity', version: '1.0.0', events: [{ kind: 'limits', n: 2 }] }).provider, 'antigravity')
})

test('antigravity statusline: sends OTLP token deltas and normalized quotas, deduplicates repeats, and never leaks secrets', async () => {
  const srv = await site()
  try {
    const { env } = agyEnv(srv.origin)
    const snap1 = {
      cwd: '/home/SECRET-USER/project',
      conversation_id: '12345678-abcd-ef01-2345-6789abcdef01',
      conversation_title: 'SECRET TITLE about passwords',
      transcript_path: '/home/SECRET-USER/.gemini/transcript.jsonl',
      email: 'secret.person@example.com',
      version: '1.5.7',
      model: { id: 'gemini-4-neon-high', display_name: 'Gemini 4 Neon (High)', effort: 'high' },
      context_window: {
        total_input_tokens: 30000,
        total_output_tokens: 500,
        context_window_size: 1048576,
        used_percentage: 2.9,
        current_usage: { input_tokens: 29500, output_tokens: 500, cache_creation_input_tokens: 1000, cache_read_input_tokens: 20000 },
      },
      cost: { total_usd: 0.125, subagent_usd: 0, estimated: false },
      quota: {
        'gemini-weekly': { remaining_fraction: 0.85, reset_time: '2026-11-28T00:00:00Z', reset_in_seconds: 560000 },
        'gemini-5h': { remaining_fraction: 0.6, reset_in_seconds: 12000 },
        'disabled-bucket': { remaining_fraction: 0.0, disabled: true },
      },
    }
    const r1 = await runPy(STATUSLINE, ['--sync'], env, JSON.stringify(snap1))
    assert.equal(r1.code, 0); assert.equal(r1.out, '')

    // Exact same snapshot repeated: nothing sent
    const rRepeat = await runPy(STATUSLINE, ['--sync'], env, JSON.stringify(snap1))
    assert.equal(rRepeat.code, 0)
    assert.equal(srv.got.length, 2, 'only one /v1/logs and one /v1/limits')

    const logReq = srv.got.find(x => x.url === '/v1/logs')
    const limReq = srv.got.find(x => x.url === '/v1/limits')
    assert.equal(logReq.token, TOKEN); assert.equal(limReq.token, TOKEN)

    // Worker OTLP parser accepts the emitted OTLP JSON cleanly
    const parsed = parseOtlpLogs(JSON.parse(logReq.body))
    assert.equal(parsed.calls.length, 1)
    assert.deepEqual([parsed.calls[0].provider, parsed.calls[0].model, parsed.calls[0].input_tokens, parsed.calls[0].output_tokens, parsed.calls[0].cache_read_tokens, parsed.calls[0].cache_creation_tokens, parsed.calls[0].cost_micros, parsed.calls[0].is_subagent], [
      'antigravity', 'gemini-4-neon-high', 9000, 500, 20000, 1000, 125000, false,
    ])

    // Quota buckets normalized to five_hour and seven_day
    const limBody = JSON.parse(limReq.body)
    assert.equal(limBody.provider, 'antigravity')
    assert.equal(limBody.limits.length, 2)
    assert.equal(limBody.limits[0].kind, 'five_hour'); assert.equal(limBody.limits[0].percentUsed, 40)
    assert.equal(limBody.limits[1].kind, 'seven_day'); assert.equal(limBody.limits[1].percentUsed, 15)
    assert.equal(limBody.limits[1].resetsAt, '2026-11-28T00:00:00Z')

    // Second call: subagent spend delta -> marked as subagent; unchanged quota not re-sent
    const snap2 = {
      ...snap1,
      model: { id: 'gemini-3.8-flash-medium', effort: 'medium' },
      context_window: {
        total_input_tokens: 34000,
        total_output_tokens: 700,
        context_window_size: 1048576,
        used_percentage: 3.3,
        current_usage: { input_tokens: 4000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 3000 },
      },
      cost: { total_usd: 0.145, subagent_usd: 0.02, estimated: false },
    }
    const r2 = await runPy(STATUSLINE, ['--sync'], env, JSON.stringify(snap2))
    assert.equal(r2.code, 0)
    assert.equal(srv.got.length, 3, 'one more /v1/logs, no duplicate /v1/limits')
    const p2 = parseOtlpLogs(JSON.parse(srv.got[2].body))
    assert.deepEqual([p2.calls[0].input_tokens, p2.calls[0].output_tokens, p2.calls[0].cache_read_tokens, p2.calls[0].cost_micros, p2.calls[0].is_subagent, p2.calls[0].kind], [
      1000, 200, 3000, 20000, true, 'sub',
    ])

    // No planted secrets anywhere in HTTP bodies or plugin logs
    const everything = JSON.stringify({ got: srv.got, logs: srv.logs })
    for (const bad of ['SECRET', 'secret.person', 'passwords', 'transcript.jsonl']) assert.equal(everything.includes(bad), false, bad)
    assert.equal(srv.logs.length, 1)
    assert.deepEqual(srv.logs[0], { provider: 'antigravity', version: JSON.parse(readFileSync(PLUGIN + 'plugin.json', 'utf8')).version, events: [{ kind: 'limits', n: 2 }] })
  } finally { srv.close() }
})

test('antigravity statusline: chains existing custom statusLine command and prints its output', async () => {
  const srv = await site()
  try {
    const { env } = agyEnv(srv.origin, { chain_command: 'echo "MY-CUSTOM-BAR"' })
    const r = await runPy(STATUSLINE, ['--sync'], env, JSON.stringify({ conversation_id: 'c-chain', context_window: { total_input_tokens: 0, total_output_tokens: 0 } }))
    assert.equal(r.code, 0)
    assert.equal(r.out.trim(), 'MY-CUSTOM-BAR')
  } finally { srv.close() }
})

test('antigravity activity: SessionStart, PreInvocation, Stop report session, repo, timing, and context fill without leaking secrets', async () => {
  const srv = await site('name')
  try {
    const { root, env } = agyEnv(srv.origin)
    const repo = join(root, 'SECRET-DIR-NAME')
    mkdirSync(join(repo, '.git'), { recursive: true })
    writeFileSync(join(repo, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:Pavlo577/modToken.git\n')
    const sid = 'sess-agy-1'

    const h1 = await runPy(ACTIVITY, ['SessionStart'], env, JSON.stringify({
      conversationId: sid, workspacePaths: [repo], lastUserInput: 'SECRET PROMPT', transcriptPath: '/home/SECRET/t.jsonl', modelName: 'gemini-4-neon-high',
    }))
    assert.equal(h1.code, 0); assert.equal(h1.out.trim(), '{}')

    const h2 = await runPy(ACTIVITY, ['PreInvocation'], env, JSON.stringify({ conversationId: sid, lastUserInput: 'SECRET PROMPT' }))
    assert.equal(h2.code, 0); assert.equal(h2.out.trim(), '{}')

    // statusLine writes context_window snapshot + emits OTLP using the active turn's prompt.id
    await runPy(STATUSLINE, ['--sync'], env, JSON.stringify({
      conversation_id: sid,
      model: { id: 'gemini-4-neon-high' },
      context_window: {
        total_input_tokens: 5000, total_output_tokens: 300, context_window_size: 1000000, used_percentage: 0.5,
        current_usage: { input_tokens: 5000, output_tokens: 300, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    }))

    const h3 = await runPy(ACTIVITY, ['Stop'], env, JSON.stringify({ conversationId: sid, lastUserInput: 'SECRET PROMPT' }))
    assert.equal(h3.code, 0); assert.equal(h3.out.trim(), '{}')

    const actReqs = srv.got.filter(x => x.url === '/v1/activity').map(x => JSON.parse(x.body))
    assert.equal(actReqs.length, 2)
    assert.equal(actReqs[0].provider, 'antigravity')
    assert.equal(actReqs[0].session.project, 'Pavlo577/modToken')
    assert.equal(actReqs[1].provider, 'antigravity')
    assert.equal(actReqs[1].turns.length, 1)
    assert.deepEqual([actReqs[1].turns[0].context_tokens, actReqs[1].turns[0].context_window, actReqs[1].turns[0].context_pct], [5000, 1000000, 0.5])

    // OTLP prompt.id matches the activity turn id
    const otlpReq = srv.got.find(x => x.url === '/v1/logs')
    const [call] = parseOtlpLogs(JSON.parse(otlpReq.body)).calls
    assert.equal(call.turn_key, actReqs[1].turns[0].id)

    assert.equal(JSON.stringify(srv.got).includes('SECRET'), false)
  } finally { srv.close() }
})

test('antigravity plugin & install-antigravity.sh: idempotent install, chains existing statusLine, chmod 600, never prints token', () => {
  const manifest = JSON.parse(readFileSync(PLUGIN + 'plugin.json', 'utf8'))
  assert.equal(manifest.name, 'token-tracker')
  const hooks = JSON.parse(readFileSync(PLUGIN + 'hooks.json', 'utf8'))
  assert.deepEqual(Object.keys(hooks['token-tracker']).sort(), ['PreInvocation', 'SessionStart', 'Stop'])
  for (const ev of ['SessionStart', 'PreInvocation', 'Stop']) {
    assert.equal(hooks['token-tracker'][ev][0].type, 'command', `${ev} must use flat handler object`)
  }

  const base = mkdtempSync(join(tmpdir(), 'tt-agy-inst-'))
  const cliDir = join(base, 'antigravity-cli')
  const cfgDir = join(base, 'config')
  mkdirSync(cliDir, { recursive: true })
  writeFileSync(join(cliDir, 'settings.json'), JSON.stringify({ theme: 'dark', statusLine: { type: 'command', command: '~/my-bar.sh' } }))

  const raw = 'file://' + new URL('..', import.meta.url).pathname.replace(/\/$/, '')
  const run = (...args) => spawnSync('bash', [INSTALLER, ...args], {
    env: { ...process.env, ANTIGRAVITY_CLI_DIR: cliDir, GEMINI_CONFIG_DIR: cfgDir, TT_RAW: raw },
    encoding: 'utf8',
  })

  const r1 = run('https://x.test/', 'tok-one')
  assert.equal(r1.status, 0, r1.stderr)
  assert.equal(r1.stdout.includes('tok-one'), false)

  const settings = JSON.parse(readFileSync(join(cliDir, 'settings.json'), 'utf8'))
  assert.equal(settings.theme, 'dark')
  assert.equal(settings.statusLine.stack_with_default, true)
  assert.ok(settings.statusLine.command.includes('token-tracker/hooks/statusline.py'))

  const cfgPath = join(cliDir, 'token-tracker', 'config.json')
  const cfg1 = JSON.parse(readFileSync(cfgPath, 'utf8'))
  assert.deepEqual(cfg1, { site: 'https://x.test', token: 'tok-one', chain_command: '~/my-bar.sh' })
  assert.equal(statSync(cfgPath).mode & 0o777, 0o600)

  // Second run updates token without losing chain_command or clobbering plugin
  const r2 = run('https://x.test', 'tok-two')
  assert.equal(r2.status, 0)
  assert.equal(r2.stdout.includes('tok-two'), false)
  assert.deepEqual(JSON.parse(readFileSync(cfgPath, 'utf8')), { site: 'https://x.test', token: 'tok-two', chain_command: '~/my-bar.sh' })
  assert.ok(existsSync(join(cfgDir, 'plugins', 'token-tracker', 'hooks.json')))
  assert.equal(run('https://x.test').status, 1) // missing token refused
})

test('devices: devices without interactions stay at the top (newest first), then sorted by last_seen descending', () => {
  const ordered = sortDevices([
    { name: 'older-used', created_at: '2026-11-20T10:00:00Z', last_seen: '2026-11-21T10:00:00Z' },
    { name: 'never-old', created_at: '2026-11-19T10:00:00Z', last_seen: null },
    { name: 'latest-used', created_at: '2026-11-18T10:00:00Z', last_seen: '2026-11-22T00:01:00Z' },
    { name: 'never-new', created_at: '2026-11-21T23:00:00Z', last_seen: null },
  ])
  assert.deepEqual(ordered.map(d => d.name), ['never-new', 'never-old', 'latest-used', 'older-used'])
})

test('antigravity statusline: buffers working calls on PC, normalizes display model names, and flushes in one batch', async () => {
  const srv = await site()
  try {
    const { root, env } = agyEnv(srv.origin, { flush_seconds: 60 })
    const qPath = join(root, 'token-tracker', 'queue.json')
    const base = { conversation_id: 'conv-buf-1', context_window: { context_window_size: 1000000, current_usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }

    await runPy(STATUSLINE, [], env, JSON.stringify({
      ...base, agent_state: 'working', model: { display_name: 'Gemini 4 Neon (High)' },
      context_window: { ...base.context_window, total_input_tokens: 100, total_output_tokens: 50 },
    }))
    await runPy(STATUSLINE, [], env, JSON.stringify({
      ...base, agent_state: 'working', model: { display_name: 'Claude Opus 5.5 (Low)' },
      context_window: { ...base.context_window, total_input_tokens: 300, total_output_tokens: 120 },
    }))
    assert.equal(srv.got.length, 0, 'working calls should stay buffered locally on PC')
    assert.equal(JSON.parse(readFileSync(qPath, 'utf8')).records.length, 2)

    // 3rd call with --flush --sync flushes all 3 records in a single /v1/logs batch
    await runPy(STATUSLINE, ['--sync'], env, JSON.stringify({
      ...base, agent_state: 'idle', model: { display_name: 'Gemini 3.8 Flash (Medium)' },
      context_window: { ...base.context_window, total_input_tokens: 500, total_output_tokens: 200 },
    }))
    assert.equal(srv.got.length, 1, 'all 3 calls delivered in one batched HTTP POST')
    const calls = parseOtlpLogs(JSON.parse(srv.got[0].body)).calls
    assert.deepEqual(calls.map(c => c.model), ['gemini-4-neon-high', 'claude-opus-5-5-low', 'gemini-3.8-flash-medium'])
    assert.deepEqual(JSON.parse(readFileSync(qPath, 'utf8')).records, [])
  } finally { srv.close() }
})

test('antigravity statusline: keeps buffered records offline and delivers them once reachable', async () => {
  const { root, env } = agyEnv('http://127.0.0.1:1')
  const qPath = join(root, 'token-tracker', 'queue.json')
  const cfgPath = join(root, 'token-tracker', 'config.json')
  await runPy(STATUSLINE, ['--sync'], env, JSON.stringify({
    conversation_id: 'conv-offline-1',
    model: { id: 'gemini-4-neon-high' },
    context_window: { total_input_tokens: 400, total_output_tokens: 80 },
  }))
  assert.equal(JSON.parse(readFileSync(qPath, 'utf8')).records.length, 1)
  assert.ok(readFileSync(join(root, 'token-tracker', 'last-error.txt'), 'utf8').includes('statusline:'))

  const srv = await site()
  try {
    writeFileSync(cfgPath, JSON.stringify({ site: srv.origin, token: TOKEN }))
    await runPy(STATUSLINE, ['--flush', '--sync'], env, '')
    assert.equal(srv.got.length, 1)
    assert.equal(parseOtlpLogs(JSON.parse(srv.got[0].body)).calls.length, 1)
    assert.deepEqual(JSON.parse(readFileSync(qPath, 'utf8')).records, [])
  } finally { srv.close() }
})

test('insights: aggregateCallEvents supports Claude, Codex, and Antigravity and prices missing cost_usd_micros', () => {
  const prices = {
    updated: '2026-11-22', source: 'test', note: '',
    models: [{ match: 'gemini-4-neon', input: 3, output: 15, cache_read: 0.15, cache_write: 3 }],
  }
  const agg = aggregateCallEvents([
    { ts: '2026-11-22T01:00:00Z', name: 'api_request', service: 'claude-code', session_id: 's1', surface: 'vscode', attrs: JSON.stringify({ query_source: 'repl_main_thread', model: 'claude-sonnet-5-5', input_tokens: 100, output_tokens: 50, cache_read_tokens: 0, cache_creation_tokens: 0, duration_ms: 1200, cost_usd_micros: 5000 }) },
    { ts: '2026-11-22T02:00:00Z', name: 'antigravity.api_request', service: 'antigravity-cli', session_id: 's2', surface: '', attrs: JSON.stringify({ query_source: 'repl_main_thread', model: 'gemini-4-neon-high', input_tokens: 1000, output_tokens: 100, cache_read_tokens: 10000, cache_creation_tokens: 0, duration_ms: 800, cost_usd_micros: 0 }) },
    { ts: '2026-11-22T03:00:00Z', name: 'codex.sse_event', service: 'codex-app-server', session_id: 's3', surface: 'Codex_Desktop', attrs: JSON.stringify({ 'event.kind': 'response.completed', originator: 'Codex_Desktop', model: 'gpt-5.6-sol', input_token_count: 500, cached_token_count: 400, output_token_count: 40 }) },
    { ts: '2026-11-22T03:01:00Z', name: 'codex.sse_event', service: 'codex-app-server', session_id: 's3', surface: 'Codex_Desktop', attrs: JSON.stringify({ 'event.kind': 'response.created', originator: 'Codex_Desktop', model: 'gpt-5.6-sol' }) },
  ], prices)

  assert.equal(agg.bySource.reduce((s, r) => s + r.calls, 0), 3, 'non-completed Codex SSE skipped')
  assert.deepEqual(agg.bySurface.map(s => s.surface).sort(), ['Codex_Desktop', 'antigravity-cli', 'vscode'])
  // Antigravity call cost: 1000*3 + 100*15 + 10000*0.15 = 3000 + 1500 + 1500 = 6000 micros
  assert.equal(agg.bySurface.find(s => s.surface === 'antigravity-cli')?.cost_micros, 6000)
  assert.equal(agg.latencyStats.duration.n, 2)
  assert.equal(agg.latency.find(l => l.model === 'gemini-4-neon-high')?.dur_p50, 800)
})

test('antigravity statusline: preserves individual model pools alongside five_hour and seven_day when multiple pools share a window', async () => {
  const srv = await site()
  try {
    const { env } = agyEnv(srv.origin)
    const snap = {
      conversation_id: 'conv-multipool',
      quota: {
        'Gemini Models 5h': { remaining_fraction: 0.78, reset_in_seconds: 14400 },
        'Gemini Models Weekly': { remaining_fraction: 0.86, reset_in_seconds: 560000 },
        'Claude and GPT models 5h': { remaining_fraction: 1.0, reset_in_seconds: 18000 },
        'Claude and GPT models Weekly': { remaining_fraction: 1.0, reset_in_seconds: 604800 },
        'Gemini 4 Argon Weekly': { remaining_fraction: 0.9, reset_in_seconds: 604800 },
      },
    }
    const r = await runPy(STATUSLINE, ['--sync'], env, JSON.stringify(snap))
    assert.equal(r.code, 0)
    const limReq = srv.got.find(x => x.url === '/v1/limits')
    assert.ok(limReq)
    const kinds = JSON.parse(limReq.body).limits
    assert.ok(kinds.length > 2 && kinds.length <= 8)
    assert.deepEqual(kinds.slice(0, 2).map(l => [l.kind, l.percentUsed]), [['five_hour', 22], ['seven_day', 14]])
    assert.equal(kinds.find(l => l.kind === 'gemini_4_argon_weekly')?.percentUsed, 10)
  } finally { srv.close() }
})

test('antigravity activity: headless Stop sends transcript token counts once and never its text', async () => {
  const srv = await site()
  try {
    const { root, env } = agyEnv(srv.origin)
    const id = 'headless-1'
    const transcriptPath = join(root, 'transcript.jsonl')
    writeFileSync(transcriptPath, [
      { step_index: 0, type: 'USER_INPUT', content: 'SECRET PROMPT "input_tokens": 999' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-20T12:54:41Z', model: 'gemini-4-neon-medium', input_tokens: 100, output_tokens: 20, content: 'SECRET ANSWER', thinking: 'SECRET THOUGHT' },
      { step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-12-20T12:54:51Z', model: 'gemini-4-hydrogen-medium', input_tokens: 30, cache_read_tokens: 110, output_tokens: 5 },
    ].map(r => JSON.stringify(r)).join('\n'))
    const hook = JSON.stringify({ conversationId: id, transcriptPath, lastUserInput: 'SECRET INPUT' })

    // No PreInvocation state: tokens are still sent
    assert.equal((await runPy(ACTIVITY, ['Stop'], env, hook)).out, '{}\n')
    await runPy(ACTIVITY, ['PreInvocation'], env, hook)
    await runPy(ACTIVITY, ['Stop'], env, hook)

    const logs = srv.got.filter(x => x.url === '/v1/logs')
    assert.equal(logs.length, 1, 'the same steps are not sent twice')
    const { calls } = parseOtlpLogs(JSON.parse(logs[0].body))
    assert.deepEqual(calls.map(c => [c.call_id, c.model, c.input_tokens, c.cache_read_tokens, c.output_tokens]), [
      [`${id}:t:1`, 'gemini-4-neon-medium', 100, 0, 20],
      [`${id}:t:3`, 'gemini-4-hydrogen-medium', 30, 110, 5],
    ])
    const turn = JSON.parse(srv.got.find(x => x.url === '/v1/activity').body).turns[0]
    assert.equal(turn.context_tokens, 140)
    assert.equal(JSON.stringify(srv.got).includes('SECRET'), false)
  } finally {
    srv.close()
  }
})
