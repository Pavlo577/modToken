// What a device needs to export its Claude Code telemetry to this site (OTLP/HTTP JSON): the settings.json block and the same as shell variables.
export function setupEnv(origin: string, token: string): Record<string, string> {
  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    OTEL_LOGS_EXPORTER: 'otlp',
    OTEL_METRICS_EXPORTER: 'none',
    OTEL_TRACES_EXPORTER: 'none',
    OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/json',
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `${origin.replace(/\/$/, '')}/v1/logs`,
    OTEL_EXPORTER_OTLP_LOGS_HEADERS: `x-device-token=${token}`,
  }
}

export const settingsJson = (origin: string, token: string): string => JSON.stringify({ env: setupEnv(origin, token) }, null, 2)

export const shellEnv = (origin: string, token: string): string =>
  Object.entries(setupEnv(origin, token)).map(([k, v]) => `export ${k}=${/^[\w./:=-]+$/.test(v) ? v : JSON.stringify(v)}`).join('\n')

// A cloud session (claude.ai/code) is a fresh container each time. Its "Setup script" cannot read the environment's saved variables, so it only
// installs the mod (scripts/cloud-setup.sh); the OTLP settings, the token and CLAUDE_CODE_PLUGIN_DIRS go into "Environment variables" as KEY=value lines.
// The minimum: metrics and traces are off unless an exporter is named, and the mod reads the site and the token from the OTLP variables.
export const CLOUD_SCRIPT_URL = 'https://raw.githubusercontent.com/Pavlo577/modToken/main/worker/scripts/cloud-setup.sh'
export const CLOUD_MOD_DIR = '~/.claude/mods/token-tracker'
export const cloudScript = (): string => `curl -fsSL ${CLOUD_SCRIPT_URL} | bash`
export function cloudEnv(origin: string, token: string): string {
  const { CLAUDE_CODE_ENABLE_TELEMETRY, OTEL_LOGS_EXPORTER, OTEL_EXPORTER_OTLP_LOGS_PROTOCOL, OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, OTEL_EXPORTER_OTLP_LOGS_HEADERS } = setupEnv(origin, token)
  return Object.entries({ CLAUDE_CODE_ENABLE_TELEMETRY, OTEL_LOGS_EXPORTER, OTEL_EXPORTER_OTLP_LOGS_PROTOCOL, OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, OTEL_EXPORTER_OTLP_LOGS_HEADERS, CLAUDE_CODE_PLUGIN_DIRS: CLOUD_MOD_DIR })
    .map(([k, v]) => `${k}=${v}`).join('\n')
}

// A computer: one command does all of it (scripts/install.sh, scripts/install.ps1): the OTLP settings with the token, and the mod as a plugin.
const RAW_SCRIPTS = 'https://raw.githubusercontent.com/Pavlo577/modToken/main/worker/scripts'
export const pcInstallSh = (origin: string, token: string): string => `curl -fsSL ${RAW_SCRIPTS}/install.sh | bash -s -- ${origin.replace(/\/$/, '')} ${token}`
export const pcInstallPs = (origin: string, token: string): string => `& ([scriptblock]::Create((irm ${RAW_SCRIPTS}/install.ps1))) ${origin.replace(/\/$/, '')} ${token}`

// Codex CLI: the [otel] table of ~/.codex/config.toml (the HTTP protocol has no default there and must be json for this site), written by
// scripts/install-codex.sh / install-codex.ps1, or added by hand.
export const codexToml = (origin: string, token: string): string =>
  `[otel]\nlog_user_prompt = false\nlog_agent_responses = false\nlog_guardian_assessments = false\nlog_sse_deltas = false\nexporter = { otlp-http = { endpoint = "${origin.replace(/\/$/, '')}/v1/logs", protocol = "json", headers = { "x-device-token" = "${token}" } } }`
export const codexInstallSh = (origin: string, token: string): string => `curl -fsSL ${RAW_SCRIPTS}/install-codex.sh | bash -s -- ${origin.replace(/\/$/, '')} ${token}`
export const codexInstallPs = (origin: string, token: string): string => `& ([scriptblock]::Create((irm ${RAW_SCRIPTS}/install-codex.ps1))) ${origin.replace(/\/$/, '')} ${token}`

// Antigravity CLI (`agy`): uses the documented statusLine JSON payload (tokens, cache, cost, subscription quota) and plugin hooks
// (SessionStart, PreInvocation, Stop for session/turn activity), installed by scripts/install-antigravity.sh / .ps1.
export const antigravityInstallSh = (origin: string, token: string): string => `curl -fsSL ${RAW_SCRIPTS}/install-antigravity.sh | bash -s -- ${origin.replace(/\/$/, '')} ${token}`
export const antigravityInstallPs = (origin: string, token: string): string => `& ([scriptblock]::Create((irm ${RAW_SCRIPTS}/install-antigravity.ps1))) ${origin.replace(/\/$/, '')} ${token}`
export const modtokenCliSh = (): string => `curl -fsSL ${RAW_SCRIPTS}/modtoken.sh | bash`
export const modtokenCliPs = (): string => `& ([scriptblock]::Create((irm ${RAW_SCRIPTS}/modtoken.ps1)))`
export const antigravityConfigJson = (origin: string, token: string): string => JSON.stringify({ site: origin.replace(/\/$/, ''), token }, null, 2)
export const antigravitySettingsJson = (win = false): string => JSON.stringify({
  statusLine: {
    type: 'command',
    command: win
      ? 'powershell -NoProfile -ExecutionPolicy Bypass -File "%USERPROFILE%\\.gemini\\config\\plugins\\token-tracker\\hooks\\statusline.ps1"'
      : 'python3 ~/.gemini/config/plugins/token-tracker/hooks/statusline.py',
    stack_with_default: true,
  },
}, null, 2)

// ---- The "Add device" box: the agent and the place it runs pick the one best way to set it up; the manual settings come last.
export type Agent = 'claude' | 'codex' | 'antigravity'
export type Place = 'windows' | 'linux' | 'cloud'
/** One step: text (`code` in backticks) and, when there is something to paste, the snippet. */
export interface Step { text: string; code?: string }
export interface Plan { steps: Step[]; manual: Step[] }

const keyLines = (env: Record<string, string>): string => Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n')

export function setupPlan(agent: Agent, place: Place, origin: string, token: string): Plan {
  const host = origin.replace(/^https?:\/\//, '').replace(/[/:].*$/, '') // the network allow list takes the host name, no port
  if (agent === 'claude' && place === 'cloud') return {
    steps: [
      { text: 'claude.ai/code → середовище → «Оновити середовище». У «Скрипт налаштування» встав (він ставить мод; токена в ньому немає):', code: cloudScript() },
      { text: 'У «Змінні середовища» додай ці рядки (скрипт налаштування їх не бачить, тому токен лише тут):', code: cloudEnv(origin, token) },
      { text: `У «Доступі до мережі» дозволь \`${host}\` і \`raw.githubusercontent.com\`. Нові сесії почнуть надсилати дані.` },
    ],
    manual: [{ text: 'Без мода (лише токени, без лімітів і сесій): тільки ці змінні середовища, скрипт налаштування не потрібен:', code: keyLines(setupEnv(origin, token)) }],
  }
  if (agent === 'claude') {
    const win = place === 'windows'
    return {
      steps: [
        { text: win ? 'Відкрий PowerShell і виконай (налаштує OpenTelemetry і поставить мод: ліміти, сесії, `/tracker-import`):' : 'У терміналі виконай (налаштує OpenTelemetry і поставить мод: ліміти, сесії, `/tracker-import`):', code: win ? pcInstallPs(origin, token) : pcInstallSh(origin, token) },
        { text: 'Перезапусти Claude Code. Стару історію додасть команда `/tracker-import`.' },
      ],
      manual: [
        { text: `Додай у \`${win ? '%USERPROFILE%\\.claude\\settings.json' : '~/.claude/settings.json'}\`; якщо там уже є блок \`env\`, додай у нього ці ключі:`, code: settingsJson(origin, token) },
        ...(win ? [] : [{ text: 'Або як змінні середовища (shell):', code: shellEnv(origin, token) }]),
        { text: 'Так приходять лише токени. Ліміти й сесії надсилає мод `token-tracker`, його ставить команда вище.' },
      ],
    }
  }
  if (agent === 'antigravity') {
    const win = place === 'windows'
    const cfgPath = win ? '%USERPROFILE%\\.gemini\\antigravity-cli\\token-tracker\\config.json' : '~/.gemini/antigravity-cli/token-tracker/config.json'
    const setPath = win ? '%USERPROFILE%\\.gemini\\antigravity-cli\\settings.json' : '~/.gemini/antigravity-cli/settings.json'
    if (place === 'cloud') return {
      steps: [
        { text: 'Antigravity CLI у контейнері / віддаленому середовищі: виконай команду встановлення (поставить плагін у `~/.gemini/config/plugins/token-tracker` і підключить `statusLine`; потрібен `python3`):', code: antigravityInstallSh(origin, token) },
        { text: `Дозволь у мережі \`${host}\` і \`raw.githubusercontent.com\`. Дані з'являться після першої відповіді \`agy\`.` },
      ],
      manual: [
        { text: `Збережи \`${cfgPath}\` (права \`600\`):`, code: antigravityConfigJson(origin, token) },
        { text: `Додай блок \`statusLine\` у \`${setPath}\` (стандартний статус-бар залишиться завдяки \`stack_with_default\`):`, code: antigravitySettingsJson(false) },
      ],
    }
    return {
      steps: [
        { text: win ? 'Відкрий PowerShell і виконай (поставить плагін Antigravity і підключить `statusLine` для токенів, вартості, лімітів та активності):' : 'У терміналі виконай (поставить плагін Antigravity і підключить `statusLine` для токенів, вартості, лімітів та активності; потрібен `python3`):', code: win ? antigravityInstallPs(origin, token) : antigravityInstallSh(origin, token) },
        { text: "Перезапусти Antigravity CLI (`agy`). Дані з'являться на дашборді після першої відповіді." },
      ],
      manual: [
        { text: `Збережи \`${cfgPath}\`:`, code: antigravityConfigJson(origin, token) },
        { text: `Додай блок \`statusLine\` у \`${setPath}\` (якщо вже є свій \`statusLine\`, команда встановлення збереже його як ланцюжок):`, code: antigravitySettingsJson(win) },
        { text: 'Плагін `token-tracker` (`~/.gemini/config/plugins/token-tracker`) надсилає лише числа, модель, ID та дозволений проєкт; текст запитів і відповідей ніколи не читається.' },
      ],
    }
  }
  const toml = codexToml(origin, token)
  if (place === 'cloud') return {
    steps: [
      { text: 'Codex CLI у хмарному контейнері: встав у скрипт налаштування середовища (токен тоді буде в скрипті, бо Codex читає його лише з config.toml):', code: codexInstallSh(origin, token) },
      { text: `Дозволь у мережі \`${host}\` і \`raw.githubusercontent.com\`.` },
    ],
    manual: [{ text: 'Або допиши в кінець `~/.codex/config.toml` у контейнері:', code: toml }],
  }
  const win = place === 'windows'
  return {
    steps: [
      { text: win ? 'Відкрий PowerShell і виконай (допише в config.toml Codex експорт OpenTelemetry і додасть хуки в `hooks.json`: ліміти, активність й імпорт старої історії):' : 'У терміналі виконай (допише в config.toml Codex експорт OpenTelemetry і додасть хуки в `hooks.json`: ліміти, активність й імпорт старої історії; потрібен `python3`):', code: win ? codexInstallPs(origin, token) : codexInstallSh(origin, token) },
      { text: "Перезапусти Codex і схвали хуки (`/hooks` або `Settings → Hooks → Review hooks`): вони працюють у Codex CLI, Desktop та IDE і надсилають ліміти, активність та імпорт старої історії. Дані з'являться після першого запиту." },
    ],
    manual: [
      { text: `Допиши в кінець \`${win ? '%USERPROFILE%\\.codex\\config.toml' : '~/.codex/config.toml'}\`; якщо там уже є секція \`[otel]\`, додай ці ключі в неї:`, code: toml },
      { text: "`protocol = \"json\"` обов'язковий: іншого формату сайт не приймає. Текст запитів лишається вимкненим (`log_user_prompt = false`). Так приходять лише токени: ліміти й активність надсилають хуки Codex (`hooks.json`), їх додає команда вище." },
    ],
  }
}

/**
 * The agent and place to preselect when a device's commands are shown again (a new token): what was chosen for it last time, else what
 * the device's data and name say (the only agent it sent from; "win", "cloud", "linux" / "ubuntu" / "mac" in the name), else the given defaults.
 */
export function guessSetup(name: string, providers: string[], saved: { agent?: string; place?: string } | undefined, fallback: { agent: Agent; place: Place }): { agent: Agent; place: Place } {
  const agents: Agent[] = ['claude', 'codex', 'antigravity'], places: Place[] = ['windows', 'linux', 'cloud']
  const n = name.toLowerCase()
  const byName: Agent | undefined = n.includes('antigravity') || /(?:^|[^a-z])agy(?:$|[^a-z])/.test(n) ? 'antigravity' : n.includes('codex') ? 'codex' : n.includes('claude') ? 'claude' : undefined
  const agent = (providers.length === 1 && agents.includes(providers[0] as Agent) ? (providers[0] as Agent) : undefined)
    ?? (providers.length === 0 ? byName : undefined)
    ?? agents.find(a => a === saved?.agent)
    ?? byName
    ?? fallback.agent
  const hostName = name.replace(/^(?:claude|codex|antigravity)-/i, '') // a computer's name, with or without an older agent prefix
  const byHostCase: Place | undefined = /^[A-Za-z0-9_-]{2,32}$/.test(hostName) && !/^(?:windows|linux|cloud)(?:-\d+)?$/i.test(hostName)
    ? (/[A-Z]{2,}/.test(hostName) ? 'windows' : 'linux')
    : undefined
  const place = places.find(p => p === saved?.place)
    ?? (/win/.test(n) ? 'windows' : /cloud|хмар|remote|ccr|web/.test(n) ? 'cloud' : /linux|ubuntu|debian|fedora|mac|wsl/.test(n) ? 'linux' : byHostCase ?? fallback.place)
  return { agent, place }
}
