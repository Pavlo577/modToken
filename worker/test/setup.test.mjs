// The settings a device pastes: they point Claude Code's logs at /v1/logs as JSON, keep metrics and traces off and never ask for prompt text.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { antigravityInstallPs, antigravityInstallSh, cloudEnv, cloudScript, codexInstallPs, codexInstallSh, codexToml, guessSetup, setupPlan, pcInstallPs, pcInstallSh, settingsJson, setupEnv, shellEnv } from '../web/lib/setup.ts'
import { autoConsolidateDevices, autoDeviceName, hostDeviceName, isAutoDeviceName, syncAgentDevice } from '../src/devices.ts'

test('setup: the logs endpoint, the JSON protocol and the token header', () => {
  const env = setupEnv('https://track.example.test/', 'tok123')
  assert.equal(env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, 'https://track.example.test/v1/logs')
  assert.equal(env.OTEL_EXPORTER_OTLP_LOGS_PROTOCOL, 'http/json')
  assert.equal(env.OTEL_EXPORTER_OTLP_LOGS_HEADERS, 'x-device-token=tok123')
  assert.equal(env.OTEL_METRICS_EXPORTER, 'none'); assert.equal(env.OTEL_TRACES_EXPORTER, 'none')
})

test('setup: prompt text and tool details are never switched on', () => {
  const keys = Object.keys(setupEnv('https://x.test', 't'))
  for (const k of keys) assert.equal(/LOG_USER_PROMPTS|LOG_TOOL|LOG_ASSISTANT|RAW_API/.test(k), false, k)
})

test('setup: settings.json and the shell variant carry the same values', () => {
  const json = JSON.parse(settingsJson('https://x.test', 'tok'))
  assert.deepEqual(Object.keys(json), ['env'])
  const shell = shellEnv('https://x.test', 'tok').split('\n')
  assert.equal(shell.length, Object.keys(json.env).length)
  assert.ok(shell.includes('export OTEL_EXPORTER_OTLP_LOGS_HEADERS=x-device-token=tok'))
  assert.ok(shell.every(l => l.startsWith('export ')))
})

test('setup: the cloud variant is the minimum OTLP set plus the mod folder; the setup script line holds no token', () => {
  const lines = cloudEnv('https://x.test/', 'tok').split('\n')
  assert.deepEqual(lines, [
    'CLAUDE_CODE_ENABLE_TELEMETRY=1', 'OTEL_LOGS_EXPORTER=otlp', 'OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json',
    'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=https://x.test/v1/logs', 'OTEL_EXPORTER_OTLP_LOGS_HEADERS=x-device-token=tok',
    'CLAUDE_CODE_PLUGIN_DIRS=~/.claude/mods/token-tracker',
  ])
  assert.equal(cloudScript().includes('tok'), false)
  assert.ok(cloudScript().endsWith('| bash'))
})

test('setup: the computer one-liners pass the site and the token to the install scripts', () => {
  assert.ok(pcInstallSh('https://x.test/', 'tok').endsWith('/install.sh | bash -s -- https://x.test tok'))
  assert.ok(pcInstallPs('https://x.test/', 'tok').endsWith('/install.ps1))) https://x.test tok'))
})

test('setup: the Codex one-liners and the [otel] table: logs endpoint, JSON, the token header, the prompt text off', () => {
  assert.ok(codexInstallSh('https://x.test/', 'tok').endsWith('/install-codex.sh | bash -s -- https://x.test tok'))
  assert.ok(codexInstallPs('https://x.test/', 'tok').endsWith('/install-codex.ps1))) https://x.test tok'))
  const toml = codexToml('https://x.test/', 'tok')
  for (const part of ['[otel]', 'log_user_prompt = false', 'log_agent_responses = false', 'log_guardian_assessments = false', 'log_sse_deltas = false', 'endpoint = "https://x.test/v1/logs"', 'protocol = "json"', '"x-device-token" = "tok"']) assert.ok(toml.includes(part), part)
})

test('setup: install-codex.sh writes its [otel] block once, disables legacy plugin duplicate, registers user hooks.json alone, leaves user config alone', () => {
  const home = mkdtempSync(join(tmpdir(), 'tt-codex-'))
  const binDir = mkdtempSync(join(tmpdir(), 'tt-codex-bin-'))
  const stubLog = join(home, 'codex-stub.log')
  const stub = join(binDir, 'codex')
  writeFileSync(stub, `#!/bin/sh\necho "$@" >> "${stubLog}"\nexit 0\n`)
  chmodSync(stub, 0o755)
  const raw = 'file://' + new URL('..', import.meta.url).pathname.replace(/\/$/, '') // the scripts from this checkout, not the network
  const run = (...args) => spawnSync('bash', [new URL('../scripts/install-codex.sh', import.meta.url).pathname, ...args], { env: { ...process.env, CODEX_HOME: home, TT_RAW: raw, PATH: `${binDir}:/usr/bin:/bin` }, encoding: 'utf8' })
  const config = join(home, 'config.toml')
  const user = 'model = "gpt-5.1-codex"\n\n[profiles.fast]\nmodel = "gpt-5-mini"\n\n[plugins."token-tracker@token-tracker-local"]\nenabled = true\n\n[plugins."other@local"]\nenabled = true\n'
  const userDisabled = user.replace('[plugins."token-tracker@token-tracker-local"]\nenabled = true', '[plugins."token-tracker@token-tracker-local"]\nenabled = false')
  writeFileSync(config, user)
  writeFileSync(join(home, 'hooks.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo my-custom-hook' }] }] } }))
  const r1 = run('https://x.test/', 'tok1')
  assert.equal(r1.status, 0)
  assert.ok(r1.stdout.includes('вимкнено'))
  const first = readFileSync(config, 'utf8')
  assert.equal(run('https://x.test', 'tok2').status, 0)
  assert.equal(run('https://x.test', 'tok2').status, 0)
  const text = readFileSync(config, 'utf8')
  assert.equal(text, first.replace('tok1', 'tok2')) // a second and a third run change nothing but the token
  assert.equal(text.split('[otel]').length, 2)
  assert.ok(!text.includes('notify'))
  assert.ok(text.startsWith(userDisabled + '\n# >>> token-tracker')) // legacy duplicate disabled, other plugins & config kept intact
  assert.ok(text.includes('[plugins."other@local"]\nenabled = true'))
  assert.ok(text.includes('"x-device-token" = "tok2"') && !text.includes('tok1'))
  assert.ok(text.includes('log_sse_deltas = false'))
  assert.ok(text.includes('endpoint = "https://x.test/v1/logs", protocol = "json"'))
  // user-level hooks.json preserves user hooks and avoids duplicating token-tracker groups
  const userHooks = JSON.parse(readFileSync(join(home, 'hooks.json'), 'utf8'))
  assert.equal(userHooks.hooks.Stop.length, 2)
  assert.equal(userHooks.hooks.Stop[0].hooks[0].command, 'echo my-custom-hook')
  assert.equal(userHooks.hooks.Interrupt[0].hooks[0].timeout, 3)
  assert.equal(userHooks.hooks.SessionEnd[0].hooks[0].timeout, 3)
  // scripts & plugin manifest for plugin_version() are downloaded, without marketplace.json or invoking codex plugin add
  assert.equal(existsSync(join(home, 'token-tracker', '.agents', 'plugins', 'marketplace.json')), false)
  assert.equal(existsSync(stubLog), false)
  for (const f of ['.codex-plugin/plugin.json', 'hooks/hooks.json', 'hooks/limits.py', 'hooks/limits.ps1', 'hooks/history.py', 'hooks/history.ps1', 'hooks/activity.py', 'hooks/activity.ps1']) {
    assert.equal(readFileSync(join(home, 'token-tracker', 'plugins', 'token-tracker', f), 'utf8'), readFileSync(new URL('../mods/codex-tracker/' + f, import.meta.url), 'utf8'), f)
  }
  const out = run('https://x.test', 'tok3')
  assert.equal(out.status, 0)
  assert.ok(!out.stdout.includes('tok3')) // the token is never printed
  assert.ok(!out.stdout.includes('codex plugin add'))
  assert.ok(out.stdout.includes('hooks.json'))

  // empty config.toml produces no stray leading blank line
  const emptyHome = mkdtempSync(join(tmpdir(), 'tt-codex-emptycfg-'))
  assert.equal(spawnSync('bash', [new URL('../scripts/install-codex.sh', import.meta.url).pathname, 'https://x.test', 'tok0'], { env: { ...process.env, CODEX_HOME: emptyHome, TT_RAW: raw, PATH: '/usr/bin:/bin' }, encoding: 'utf8' }).status, 0)
  assert.ok(readFileSync(join(emptyHome, 'config.toml'), 'utf8').startsWith('# >>> token-tracker'))

  writeFileSync(config, '[otel]\nenvironment = "prod"\n')
  const otel = run('https://x.test', 'tok4')
  assert.equal(otel.status, 1)
  assert.equal(readFileSync(config, 'utf8'), '[otel]\nenvironment = "prod"\n')
  assert.ok(!otel.stdout.includes('tok4'))
  assert.equal(run('https://x.test').status, 1) // no token: nothing written
})

test('setup: install.sh sets CLAUDE_CODE_PLUGIN_DIRS when claude CLI is missing', () => {
  const cdir = mkdtempSync(join(tmpdir(), 'tt-claude-inst-'))
  const raw = 'file://' + new URL('..', import.meta.url).pathname.replace(/\/$/, '')
  const res = spawnSync('bash', [new URL('../scripts/install.sh', import.meta.url).pathname, 'https://x.test', 'ctok'], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: cdir, TT_RAW: raw, PATH: '/usr/bin:/bin' }, encoding: 'utf8',
  })
  assert.equal(res.status, 0, res.stderr)
  const settings = JSON.parse(readFileSync(join(cdir, 'settings.json'), 'utf8'))
  assert.equal(settings.env.CLAUDE_CODE_PLUGIN_DIRS, join(cdir, 'mods', 'token-tracker'))
  assert.equal(settings.env.OTEL_EXPORTER_OTLP_LOGS_HEADERS, 'x-device-token=ctok')
})

test('setup: PowerShell installers have no UTF-8 BOM, are pure 7-bit ASCII (Windows PowerShell 5.1 safe), and write BOM-free UTF-8', () => {
  for (const name of ['install.ps1', 'install-codex.ps1', 'install-antigravity.ps1', 'modtoken.ps1']) {
    const buf = readFileSync(new URL('../scripts/' + name, import.meta.url))
    assert.equal(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, false, `${name} must not start with UTF-8 BOM`)
    assert.ok(buf.subarray(0, 2).toString('utf8') === '# ', `${name} starts with comment`)
    const nonAscii = buf.findIndex(b => b >= 0x80)
    assert.equal(nonAscii, -1, `${name} must be pure 7-bit ASCII so Windows PowerShell 5.1 never misparses UTF-8 bytes as Windows-1252 quotes`)
  }
  const claudePs = readFileSync(new URL('../scripts/install.ps1', import.meta.url), 'utf8')
  assert.equal(/Set-Content\s+-Encoding\s+utf8\b/i.test(claudePs), false)
})

test('setup: each agent and place gets one best way first and the manual settings last; the token is where it must be', () => {
  const O = 'https://x.test', T = 'tok-123'
  const codeOf = steps => steps.map(st => st.code ?? '').join('\n')
  for (const agent of ['claude', 'codex', 'antigravity']) for (const place of ['windows', 'linux', 'cloud']) {
    const plan = setupPlan(agent, place, O, T)
    assert.ok(plan.steps.length > 0 && plan.manual.length > 0, `${agent}/${place}`)
    assert.ok(codeOf(plan.steps).includes(T) && codeOf(plan.manual).includes(T), `${agent}/${place}: the token`)
    for (const st of [...plan.steps, ...plan.manual]) assert.equal((st.text.match(/`/g) ?? []).length % 2, 0, `${agent}/${place}: backticks pair up`)
  }
  assert.equal(setupPlan('claude', 'windows', O, T).steps[0].code, pcInstallPs(O, T))
  assert.equal(setupPlan('claude', 'linux', O, T).steps[0].code, pcInstallSh(O, T))
  assert.equal(setupPlan('codex', 'windows', O, T).steps[0].code, codexInstallPs(O, T))
  assert.equal(setupPlan('codex', 'linux', O, T).steps[0].code, codexInstallSh(O, T))
  assert.equal(setupPlan('antigravity', 'windows', O, T).steps[0].code, antigravityInstallPs(O, T))
  assert.equal(setupPlan('antigravity', 'linux', O, T).steps[0].code, antigravityInstallSh(O, T))
  assert.ok(codeOf(setupPlan('codex', 'linux', O, T).manual).includes('protocol = "json"'))
  // the claude.ai/code setup script cannot read the environment: the token goes into the variables only, never into the script line
  const cloud = setupPlan('claude', 'cloud', O, T)
  assert.equal(cloud.steps[0].code, cloudScript())
  assert.ok(!cloud.steps[0].code.includes(T) && cloud.steps[1].code.includes(T))
  assert.ok(cloud.steps[2].text.includes('`x.test`'))
  assert.ok(setupPlan('claude', 'cloud', 'http://127.0.0.1:8787', T).steps[2].text.includes('`127.0.0.1`')) // the host name, no port
  assert.ok(!JSON.stringify(setupPlan('claude', 'windows', O, T).manual).includes('export ')) // no shell lines for Windows
})

test('setup: a device shown again gets its last choice, else what its data and name say', () => {
  const def = { agent: 'claude', place: 'linux' }
  assert.deepEqual(guessSetup('win-pk-h-codex', ['codex'], undefined, def), { agent: 'codex', place: 'windows' })
  assert.deepEqual(guessSetup('cloud', [], undefined, def), { agent: 'claude', place: 'cloud' })
  assert.deepEqual(guessSetup('box', ['claude', 'codex'], { agent: 'codex', place: 'cloud' }, def), { agent: 'codex', place: 'cloud' })
  assert.deepEqual(guessSetup('codex-ubuntu', [], undefined, { agent: 'claude', place: 'windows' }), { agent: 'codex', place: 'linux' })
  assert.deepEqual(guessSetup('linux-agy', [], undefined, def), { agent: 'antigravity', place: 'linux' })
  assert.deepEqual(guessSetup('win-agy', [], { agent: 'codex', place: 'windows' }, def), { agent: 'antigravity', place: 'windows' })
  assert.deepEqual(guessSetup('claude-KOTUS', ['claude'], undefined, { agent: 'claude', place: 'linux' }), { agent: 'claude', place: 'windows' })
  assert.deepEqual(guessSetup('antigravity-brolafkodev', ['antigravity'], undefined, { agent: 'claude', place: 'windows' }), { agent: 'antigravity', place: 'linux' })
  assert.deepEqual(guessSetup('box', ['antigravity'], undefined, def), { agent: 'antigravity', place: 'linux' })
  assert.deepEqual(guessSetup('box', ['claude', 'codex'], { agent: 'nope' }, def), def) // unknown saved values and two agents: the defaults
})

test('setup: autoDeviceName and hostDeviceName build unique names and never overwrite custom names', () => {
  assert.equal(autoDeviceName('claude', 'windows', []), 'claude-windows')
  assert.equal(autoDeviceName('claude', 'windows', ['claude-windows']), 'claude-windows-2')
  assert.equal(autoDeviceName('codex', 'windows', ['CODEX-WINDOWS', 'codex-windows-2']), 'codex-windows-3')
  assert.equal(isAutoDeviceName('claude-windows'), true)
  assert.equal(isAutoDeviceName('antigravity-linux-2'), true)
  assert.equal(isAutoDeviceName('my-custom-pc'), false)
  assert.equal(hostDeviceName('claude-windows', 'claude', 'DESKTOP-IOOOI.local', []), 'claude-DESKTOP-IOOOI')
  assert.equal(hostDeviceName('claude-windows-2', 'claude', 'DESKTOP-IOOOI', ['claude-DESKTOP-IOOOI']), 'claude-DESKTOP-IOOOI-2')
  assert.equal(hostDeviceName('my-custom-pc', 'claude', 'DESKTOP-IOOOI', []), null)
  assert.equal(hostDeviceName('claude-linux', 'claude', 'localhost', []), null)
})

test('setup: autoConsolidateDevices merges legacy duplicates (linux-lekh-h + home-le -> linux-le-h, win-pk-h codex -> win-pk-h-codex) and resets names to auto-placeholders', async () => {
  const rows = [
    { id: 'd-linux-active', name: 'linux-le-h', last_seen: '2026-11-22T17:07:00.000Z', otlp_since: '2026-10-29T10:00:00.000Z' },
    { id: 'd-linux-dup1', name: 'linux-lekh-h', last_seen: null, otlp_since: null },
    { id: 'd-linux-dup2', name: 'home-le', last_seen: null, otlp_since: null },
    { id: 'd-codex-active', name: 'win-pk-h-codex', last_seen: '2026-11-22T15:16:00.000Z', otlp_since: '2026-10-30T10:00:00.000Z' },
    { id: 'd-codex-old', name: 'win-pk-h codex', last_seen: '2026-10-29T21:43:00.000Z', otlp_since: '2026-10-29T20:00:00.000Z' },
    { id: 'd-win-claude', name: 'win-pk-h', last_seen: '2026-11-22T14:34:00.000Z', otlp_since: null },
    { id: 'd-cloud', name: 'cloud-cc', last_seen: '2026-11-22T15:43:00.000Z', otlp_since: null },
    { id: 'd-win-agy', name: 'win-agy', last_seen: null, otlp_since: null },
    { id: 'd-lin-agy', name: 'agy-lekh', last_seen: '2026-11-22T18:08:00.000Z', otlp_since: null },
  ]
  const deleted = new Set()
  const renamed = new Map()
  const env = {
    DB: {
      prepare(sql) {
        return {
          sql,
          args: [],
          bind(...args) { this.args = args; return this },
          async all() {
            if (this.sql.includes('WHERE user_email = ? AND id IN (?, ?)')) {
              const [, a, b] = this.args
              return { results: rows.filter(r => !deleted.has(r.id) && (r.id === a || r.id === b)) }
            }
            return { results: [] }
          },
          async run() {
            if (this.sql.startsWith('UPDATE devices SET name = ?')) {
              const [nextName, id] = this.args
              renamed.set(id, nextName)
              const r = rows.find(x => x.id === id)
              if (r) r.name = nextName
            }
            return { meta: { changes: 1 } }
          },
        }
      },
      async batch(stmts) {
        for (const s of stmts) {
          if (s.sql.startsWith('DELETE FROM devices WHERE id = ?')) deleted.add(s.args[0])
        }
        return []
      },
    },
  }
  const changed = await autoConsolidateDevices(env, 'u@example.com', rows.map(r => ({ id: r.id, name: r.name })))
  assert.equal(changed, true)
  assert.deepEqual([...deleted].sort(), ['d-codex-old', 'd-linux-dup1', 'd-linux-dup2'])
  assert.equal(renamed.get('d-linux-active'), 'claude-linux')
  assert.equal(renamed.get('d-win-claude'), 'claude-windows')
  assert.equal(renamed.get('d-cloud'), 'claude-cloud')
  assert.equal(renamed.get('d-codex-active'), 'codex-windows')
  assert.equal(renamed.get('d-win-agy'), 'antigravity-windows')
  assert.equal(renamed.get('d-lin-agy'), 'antigravity-linux')
  // Second run is a 0-change no-op when no resolved hostname is present
  const activeRows = rows.filter(r => !deleted.has(r.id)).map(r => ({ id: r.id, name: r.name }))
  assert.equal(await autoConsolidateDevices(env, 'u@example.com', activeRows), false)

  // Once one Windows device has resolved its hostname (e.g. claude-KOTUS), autoConsolidateDevices propagates KOTUS to remaining *-windows placeholders
  const winRow = rows.find(r => r.id === 'd-win-claude')
  winRow.name = 'claude-KOTUS'
  const withHostRows = rows.filter(r => !deleted.has(r.id)).map(r => ({ id: r.id, name: r.name }))
  assert.equal(await autoConsolidateDevices(env, 'u@example.com', withHostRows), true)
  assert.equal(renamed.get('d-codex-active'), 'codex-KOTUS')
  assert.equal(renamed.get('d-win-agy'), 'antigravity-KOTUS')
})

test('setup: modtoken.sh auto-discovers existing token on PC, updates all detected agents, runs doctor, and never prints full token', () => {
  const root = mkdtempSync(join(tmpdir(), 'tt-modtoken-'))
  const mtHome = join(root, 'mt'), binDir = join(root, 'bin')
  const claudeDir = join(root, 'claude'), codexDir = join(root, 'codex'), agyCli = join(root, 'agy-cli'), agyCfg = join(root, 'agy-cfg')
  const raw = 'file://' + new URL('..', import.meta.url).pathname.replace(/\/$/, '')
  const secretToken = 'deadbeef1234567890cafebabe9876543210'
  // Pre-configure only Claude on this PC; Codex folder exists but is unconfigured
  spawnSync('bash', [new URL('../scripts/install.sh', import.meta.url).pathname, 'https://x.test', secretToken], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: claudeDir, TT_RAW: raw, PATH: '/usr/bin:/bin' }, encoding: 'utf8',
  })
  writeFileSync(join(root, 'dummy'), '')
  spawnSync('mkdir', ['-p', codexDir, agyCli, agyCfg])

  const runMt = (...args) => spawnSync('bash', [new URL('../scripts/modtoken.sh', import.meta.url).pathname, ...args], {
    env: {
      ...process.env, TT_RAW: raw, MODTOKEN_HOME: mtHome, MODTOKEN_BIN_DIR: binDir,
      CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: codexDir, ANTIGRAVITY_CLI_DIR: agyCli, GEMINI_CONFIG_DIR: agyCfg,
      PATH: '/usr/bin:/bin',
    },
    encoding: 'utf8',
  })

  // 1. status auto-discovers token from Claude settings.json, masks it, and saves ~/.modtoken/config.json
  const st = runMt('status')
  assert.equal(st.status, 0, st.stderr)
  assert.equal(st.stdout.includes(secretToken), false, 'full token must never be printed')
  assert.ok(st.stdout.includes('dead…3210'))
  assert.deepEqual(JSON.parse(readFileSync(join(mtHome, 'config.json'), 'utf8')), { site: 'https://x.test', token: secretToken })

  // 2. update installs/updates Codex and Antigravity too using the discovered token without passing it again
  const up = runMt('update')
  assert.equal(up.status, 0, up.stderr)
  assert.equal(up.stdout.includes(secretToken), false)
  assert.ok(existsSync(join(binDir, 'modtoken')))
  assert.ok(readFileSync(join(codexDir, 'config.toml'), 'utf8').includes(secretToken))
  assert.ok(existsSync(join(codexDir, 'hooks.json')))
  assert.ok(readFileSync(join(agyCli, 'token-tracker', 'config.json'), 'utf8').includes(secretToken))

  // 3. doctor checks versions and configs without leaking the token
  const doc = runMt('doctor')
  assert.equal(doc.status, 0, doc.stderr)
  assert.equal(doc.stdout.includes(secretToken), false)
  assert.ok(doc.stdout.includes('Діагностика (doctor):'))
})

test('setup: syncAgentDevice keeps matching agent token, syncs existing sibling device token, and creates missing agent device', async () => {
  const rows = [
    { id: 'd-claude-win', name: 'claude-KOTUS', project_mode: 'name', revoked: 0 },
    { id: 'd-agy-win', name: 'antigravity-windows', project_mode: 'name', revoked: 0 },
  ]
  const env = {
    DB: {
      prepare(sql) {
        return {
          bind(...args) {
            return {
              async all() {
                return { results: rows.map(r => ({ ...r })) }
              },
              async first() {
                if (sql.includes('UPDATE devices SET token_hash = ?')) {
                  const id = args[1]
                  const row = rows.find(r => r.id === id)
                  return row ? { name: row.name } : null
                }
                return null
              },
              async run() {
                if (sql.startsWith('UPDATE devices SET name = ?')) {
                  const [nextName, id] = args
                  const row = rows.find(r => r.id === id)
                  if (row) row.name = nextName
                } else if (sql.startsWith('INSERT INTO devices')) {
                  const [id, , name, , , project_mode] = args
                  rows.push({ id, name, project_mode, revoked: 0 })
                }
                return { meta: { changes: 1 } }
              },
            }
          },
        }
      },
    },
  }

  // 1. Same agent (claude-KOTUS syncing agent=claude): keeps existing token (no token rotation) and propagates KOTUS to antigravity-windows
  const r1 = await syncAgentDevice(env, { id: 'd-claude-win', user_email: 'u@example.com', name: 'claude-KOTUS' }, 'claude', 'KOTUS', 'windows')
  assert.equal(r1.device, 'claude-KOTUS')
  assert.equal(r1.token, undefined)
  assert.equal(rows.find(r => r.id === 'd-agy-win').name, 'antigravity-KOTUS')

  // 2. Sibling agent with existing device in D1 (claude-KOTUS syncing agent=antigravity): issues synced token for antigravity-KOTUS
  const r2 = await syncAgentDevice(env, { id: 'd-claude-win', user_email: 'u@example.com', name: 'claude-KOTUS' }, 'antigravity', 'KOTUS', 'windows')
  assert.equal(r2.device, 'antigravity-KOTUS')
  assert.equal(typeof r2.token, 'string')
  assert.equal(r2.token.length, 64)

  // 3. Sibling agent without existing device on that OS/host (claude-KOTUS syncing agent=codex on KOTUS): creates codex-KOTUS and returns token
  const r3 = await syncAgentDevice(env, { id: 'd-claude-win', user_email: 'u@example.com', name: 'claude-KOTUS' }, 'codex', 'KOTUS', 'windows')
  assert.equal(r3.device, 'codex-KOTUS')
  assert.equal(typeof r3.token, 'string')
  assert.equal(r3.token.length, 64)
  assert.ok(rows.some(r => r.name === 'codex-KOTUS'))
})

// A fake D1 that records every statement; `devices` answers the two SELECTs the device code makes.
function fakeDevicesDb(devices) {
  const log = []
  const stmt = sql => ({
    sql, args: [],
    bind(...a) { this.args = a; return this },
    async all() {
      if (sql.includes('token_hash FROM devices WHERE user_email = ? AND id IN')) {
        const [, a, b] = this.args
        return { results: devices.filter(d => d.id === a || d.id === b) }
      }
      if (sql.startsWith('SELECT id, name FROM devices WHERE user_email = ?')) return { results: devices.map(({ id, name }) => ({ id, name })) }
      return { results: [] }
    },
    async run() { log.push(this); return { meta: { changes: 1 } } },
  })
  return { log, env: { DB: { prepare: stmt, async batch(stmts) { log.push(...stmts); return [] } } } }
}

test('devices: a reinstalled machine joins its existing device and takes over the new token (no -2 duplicate)', async () => {
  const { maybeAutoNameDevice } = await import('../src/devices.ts')
  const { env, log } = fakeDevicesDb([
    { id: 'old', name: 'claude-KOTUS', last_seen: '2026-10-01T00:00:00Z', otlp_since: null, token_hash: 'old-hash' },
    { id: 'fresh', name: 'claude-windows', last_seen: null, otlp_since: null, token_hash: 'fresh-hash' },
  ])
  const dev = { id: 'fresh', user_email: 'u@example.com', name: 'claude-windows' }
  await maybeAutoNameDevice(env, dev, 'claude', 'kotus.local')
  assert.deepEqual({ id: dev.id, name: dev.name }, { id: 'old', name: 'claude-KOTUS' }, 'the request carries on as the old device')
  const sqls = log.map(s => s.sql)
  assert.ok(sqls.some(q => q.startsWith('DELETE FROM devices WHERE id = ?')))
  const take = log.find(s => s.sql.startsWith('UPDATE devices SET token_hash = ?'))
  assert.deepEqual(take.args, ['fresh-hash', 'old', 'u@example.com'])
  assert.ok(sqls.indexOf(take.sql) > sqls.findIndex(q => q.startsWith('DELETE FROM devices WHERE id = ?')), 'token moves after the source row is gone')
  assert.equal(sqls.some(q => q.startsWith('UPDATE devices SET name = ?')), false, 'no renaming to -2')
})

test('devices: another agent or a custom name is never merged', async () => {
  const { maybeAutoNameDevice } = await import('../src/devices.ts')
  const a = fakeDevicesDb([
    { id: 'old', name: 'codex-KOTUS', token_hash: 'h1' }, { id: 'fresh', name: 'claude-windows', token_hash: 'h2' },
  ])
  const dev = { id: 'fresh', user_email: 'u@example.com', name: 'claude-windows' }
  await maybeAutoNameDevice(a.env, dev, 'claude', 'KOTUS')
  assert.equal(dev.id, 'fresh')
  assert.ok(a.log.some(s => s.sql.startsWith('UPDATE devices SET name = ?') && s.args[0] === 'claude-KOTUS'))
  const b = fakeDevicesDb([
    { id: 'old', name: 'claude-KOTUS', token_hash: 'h1' }, { id: 'mine', name: 'my laptop', token_hash: 'h2' },
  ])
  const own = { id: 'mine', user_email: 'u@example.com', name: 'my laptop' }
  await maybeAutoNameDevice(b.env, own, 'claude', 'KOTUS')
  assert.equal(own.id, 'mine')
  assert.equal(b.log.some(s => s.sql.startsWith('DELETE FROM devices')), false)
})

test('devices: existing <agent>-<host>-N duplicates are merged into <agent>-<host> with the live token; revoked ones and placeholders stay', async () => {
  const { env, log } = fakeDevicesDb([
    { id: 'b1', name: 'claude-brolafkodev', token_hash: 'dead1' }, { id: 'b2', name: 'claude-brolafkodev-2', token_hash: 'live2' },
    { id: 'k1', name: 'claude-KOTUS', token_hash: 'dead3' }, { id: 'k2', name: 'claude-KOTUS-2', token_hash: 'live4' },
    { id: 'r1', name: 'codex-PC', token_hash: 'x' }, { id: 'r2', name: 'codex-PC-2', token_hash: 'y' },
    { id: 'p1', name: 'claude-linux', token_hash: 'p1' }, { id: 'p2', name: 'claude-linux-2', token_hash: 'p2' },
    { id: 'o1', name: 'claude-solo-2', token_hash: 'z' },
  ])
  const rows = [
    { id: 'b1', name: 'claude-brolafkodev' }, { id: 'b2', name: 'claude-brolafkodev-2', created_at: '2026-12-21' },
    { id: 'k1', name: 'claude-KOTUS' }, { id: 'k2', name: 'claude-KOTUS-2', created_at: '2026-12-21' },
    { id: 'r1', name: 'codex-PC' }, { id: 'r2', name: 'codex-PC-2', revoked: 1 },
    { id: 'p1', name: 'claude-linux' }, { id: 'p2', name: 'claude-linux-2' },
    { id: 'o1', name: 'claude-solo-2' },
  ]
  assert.equal(await autoConsolidateDevices(env, 'u@example.com', rows), true)
  const takes = log.filter(s => s.sql.startsWith('UPDATE devices SET token_hash = ?')).map(s => s.args.slice(0, 2))
  assert.deepEqual(takes, [['live2', 'b1'], ['live4', 'k1']])
  const deleted = log.filter(s => s.sql.startsWith('DELETE FROM devices WHERE id = ?')).map(s => s.args[0]).sort()
  assert.deepEqual(deleted, ['b2', 'k2'])
})

test('modtoken renew: both CLIs have it, new token wins over the agents\' own dead ones, ps1 stays ASCII', () => {
  const sh = readFileSync(new URL('../scripts/modtoken.sh', import.meta.url), 'utf8')
  const ps = readFileSync(new URL('../scripts/modtoken.ps1', import.meta.url))
  assert.ok(sh.includes('cmd_renew()') && sh.includes('FORCE_TOKEN=1') && /^\s*renew\)/m.test(sh))
  const psText = ps.toString('latin1')
  assert.ok(psText.includes('function Invoke-Renew') && psText.includes('$script:forceToken = $true') && psText.includes("'renew'"))
  assert.equal([...ps].some(b => b > 127), false, 'modtoken.ps1 must be pure 7-bit ASCII')
})

test('modtoken renew (sh): saves the new token and writes it to the agent configs instead of the dead one', () => {
  const root = mkdtempSync(join(tmpdir(), 'tt-renew-'))
  const mtHome = join(root, 'mt'), claudeDir = join(root, 'claude'), binDir = join(root, 'bin')
  const raw = 'file://' + new URL('..', import.meta.url).pathname.replace(/\/$/, '')
  const env = { ...process.env, CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: join(root, 'no-codex'), ANTIGRAVITY_CLI_DIR: join(root, 'no-agy'), GEMINI_CONFIG_DIR: join(root, 'no-agy2'), TT_RAW: raw, MODTOKEN_HOME: mtHome, MODTOKEN_BIN_DIR: binDir, PATH: '/usr/bin:/bin' }
  const deadTok = 'dead0000dead0000dead0000dead0000', newTok = 'beef1111beef1111beef1111beef1111'
  spawnSync('bash', [new URL('../scripts/install.sh', import.meta.url).pathname, 'https://x.test', deadTok], { env, encoding: 'utf8' })
  const r = spawnSync('bash', [new URL('../scripts/modtoken.sh', import.meta.url).pathname, 'renew', newTok, 'https://x.test'], { env, encoding: 'utf8' })
  assert.equal(r.stdout.includes(newTok), false, 'full token must never be printed')
  const settings = readFileSync(join(claudeDir, 'settings.json'), 'utf8')
  assert.ok(settings.includes(newTok) && !settings.includes(deadTok), r.stdout + r.stderr)
  assert.equal(JSON.parse(readFileSync(join(mtHome, 'config.json'), 'utf8')).token, newTok)
})

test('devices: a numbered duplicate that never sent does not take the token of a working device; a fresh one is left alone', async () => {
  const { env, log } = fakeDevicesDb([
    { id: 'k1', name: 'claude-KOTUS', token_hash: 'live' }, { id: 'k2', name: 'claude-KOTUS-2', token_hash: 'unused' },
    { id: 'n1', name: 'codex-NEW', token_hash: 'a' }, { id: 'n2', name: 'codex-NEW-2', token_hash: 'b' },
  ])
  const now = Date.parse('2026-12-27T12:00:00Z')
  const rows = [
    { id: 'k1', name: 'claude-KOTUS', last_seen: '2026-12-25T01:54:00Z' }, { id: 'k2', name: 'claude-KOTUS-2', created_at: '2026-12-21T10:00:00Z', last_seen: null },
    { id: 'n1', name: 'codex-NEW', last_seen: '2026-12-26T01:00:00Z' }, { id: 'n2', name: 'codex-NEW-2', created_at: '2026-12-27T08:00:00Z', last_seen: null },
  ]
  assert.equal(await autoConsolidateDevices(env, 'u@example.com', rows, now), true)
  assert.equal(log.some(s => s.sql.startsWith('UPDATE devices SET token_hash = ?')), false, 'the working token stays')
  assert.deepEqual(log.filter(s => s.sql.startsWith('DELETE FROM devices WHERE id = ?')).map(s => s.args[0]), ['k2'])
})

test('modtoken menu: update verifies tokens and offers the renewal, connect lists agents alphabetically with their state', () => {
  const sh = readFileSync(new URL('../scripts/modtoken.sh', import.meta.url), 'utf8')
  const ps = readFileSync(new URL('../scripts/modtoken.ps1', import.meta.url), 'latin1')
  assert.ok(sh.includes('verify_tokens') && sh.includes('Виконати оновлення токена зараз?') && sh.includes('menu_connect'))
  assert.ok(ps.includes('function Test-Tokens') && ps.includes('function Show-ConnectMenu'))
  assert.ok(sh.includes('for a in antigravity claude codex') && ps.includes("@('antigravity', 'claude', 'codex')"), 'agents in alphabetical order')
})

test('modtoken update (sh): a dead token is reported and the renewal is offered at once; a good one is confirmed', { timeout: 60_000 }, async () => {
  const { createServer } = await import('node:http')
  const { spawn } = await import('node:child_process')
  const GOOD = 'abcdef0123456789abcdef0123456789'
  const srv = createServer((q, r) => { r.statusCode = q.headers['x-device-token'] === GOOD ? 200 : 401; r.setHeader('content-type', 'application/json'); r.end('{"project":"off","device":"claude-x"}') })
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok))
  const site = `http://127.0.0.1:${srv.address().port}`
  try {
    const root = mkdtempSync(join(tmpdir(), 'tt-verify-'))
    const raw = 'file://' + new URL('..', import.meta.url).pathname.replace(/\/$/, '')
    const env = { ...process.env, CLAUDE_CONFIG_DIR: join(root, 'c'), CODEX_HOME: join(root, 'x1'), ANTIGRAVITY_CLI_DIR: join(root, 'x2'), GEMINI_CONFIG_DIR: join(root, 'x3'), TT_RAW: raw, MODTOKEN_HOME: join(root, 'mt'), MODTOKEN_BIN_DIR: join(root, 'bin'), PATH: process.env.PATH }
    const sync = (cmd, input) => new Promise(done => {
      const p = spawn('bash', [cmd, 'update'], { env })
      let out = ''; p.stdout.on('data', d => { out += d }); p.stderr.on('data', d => { out += d })
      p.on('close', () => done(out)); p.stdin.end(input)
    })
    const script = new URL('../scripts/modtoken.sh', import.meta.url).pathname
    spawnSync('bash', [new URL('../scripts/install.sh', import.meta.url).pathname, site, 'deadbeef0123456789deadbeef012345'], { env, encoding: 'utf8' })
    const dead = await sync(script, 'н\n')
    assert.ok(dead.includes('Токен неактивний') && dead.includes('Виконати оновлення токена зараз?') && dead.includes('modtoken renew'), dead)
    const renewed = await sync(script, `\n${GOOD}\n`)
    assert.ok(renewed.includes('Новий токен збережено') && renewed.includes('Токен ПК активний'), renewed)
    assert.ok(readFileSync(join(root, 'c', 'settings.json'), 'utf8').includes(GOOD))
    assert.equal(renewed.includes(GOOD), false, 'full token never printed')
  } finally { srv.close() }
})
