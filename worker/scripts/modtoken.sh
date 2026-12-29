#!/bin/bash
# Token Tracker CLI (modtoken) for Linux / macOS:
# Interactive and command-line manager that auto-detects installed AI agents (Claude Code, Codex, Antigravity),
# reuses any existing device token already configured on the computer, installs or updates all plugins/hooks/OTLP
# settings in one step, and runs diagnostics (doctor).
#
# Usage:
#   modtoken                              # interactive console menu
#   modtoken status                       # show detected agents, versions, and OTLP/hook status
#   modtoken update                       # update modtoken + all configured agents on this computer
#   modtoken doctor                       # full diagnostics (server reachability, token, versions, hooks, last-error)
#   modtoken check                        # does the server answer and does its database take data (exit code 0 = everything works)
#   modtoken install [all|claude|codex|antigravity] [https://site] [token]
#   modtoken renew [token]                # apply a NEW device token (prompts when omitted) to every agent on this computer
#   modtoken token <https://site> <token> # same, for another site
set -u

RAW="${TT_RAW:-https://raw.githubusercontent.com/Pavlo577/modToken/main/worker}"
MT_DIR="${MODTOKEN_HOME:-$HOME/.modtoken}"
MT_CFG="$MT_DIR/config.json"
BIN_DIR="${MODTOKEN_BIN_DIR:-$HOME/.local/bin}"
BIN_PATH="$BIN_DIR/modtoken"

CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
CODEX_DIR="${CODEX_HOME:-$HOME/.codex}"
AGY_CLI_DIR="${ANTIGRAVITY_CLI_DIR:-$HOME/.gemini/antigravity-cli}"
AGY_CFG_DIR="${GEMINI_CONFIG_DIR:-$HOME/.gemini/config}"
AGY_DATA_DIR="${ANTIGRAVITY_TRACKER_DIR:-$AGY_CLI_DIR/token-tracker}"

SITE=""
TOKEN=""
TOKEN_SOURCE=""
FORCE_TOKEN=0   # set by `modtoken renew`: every agent starts from the new PC token, not from the (possibly dead) one in its own config
SYNC_CODE=""
PC_OK=""        # 1 when the PC token works: then every agent on this computer gets that one token (one token per computer)

mask_token() {
  local t="${1:-}"
  if [ "${#t}" -ge 12 ]; then
    printf '%s…%s' "${t:0:4}" "${t: -4}"
  elif [ -n "$t" ]; then
    printf '***'
  else
    printf 'не задано'
  fi
}

json_get() {
  local file="$1" expr="$2"
  [ -f "$file" ] || return 0
  if command -v python3 >/dev/null 2>&1; then
    python3 -c "
import json, sys
try:
    d = json.load(open(sys.argv[1], encoding='utf-8'))
    v = $expr
    if isinstance(v, str) and v.strip(): print(v.strip())
except Exception:
    pass
" "$file" 2>/dev/null
  elif command -v node >/dev/null 2>&1; then
    node -e "
const fs = require('fs');
try {
  const d = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
  const v = $expr;
  if (typeof v === 'string' && v.trim()) console.log(v.trim());
} catch {}
" "$file" 2>/dev/null
  fi
}

# Auto-discover site and device token from ~/.modtoken/config.json or any already-configured agent on this computer.
discover_credentials() {
  local s="" t=""
  if [ -f "$MT_CFG" ]; then
    s=$(json_get "$MT_CFG" "d.get('site', '')")
    t=$(json_get "$MT_CFG" "d.get('token', '')")
    if [ -n "$s" ] && [ -n "$t" ]; then
      SITE="${s%/}"; TOKEN="$t"; TOKEN_SOURCE="$MT_CFG"; return 0
    fi
  fi
  if [ -f "$CLAUDE_DIR/settings.json" ]; then
    local ep hdr
    ep=$(json_get "$CLAUDE_DIR/settings.json" "(d.get('env') or {}).get('OTEL_EXPORTER_OTLP_LOGS_ENDPOINT', '')")
    hdr=$(json_get "$CLAUDE_DIR/settings.json" "(d.get('env') or {}).get('OTEL_EXPORTER_OTLP_LOGS_HEADERS', '')")
    s="${ep%/v1/logs}"
    t=$(printf '%s' "$hdr" | sed -nE 's/.*x-device-token=([0-9a-fA-F_-]{6,128}).*/\1/p')
    if [ -n "$s" ] && [ -n "$t" ]; then
      SITE="${s%/}"; TOKEN="$t"; TOKEN_SOURCE="Claude ($CLAUDE_DIR/settings.json)"
      save_credentials "$SITE" "$TOKEN"
      return 0
    fi
  fi
  if [ -f "$CODEX_DIR/config.toml" ]; then
    s=$(sed -nE 's/.*endpoint = "(https?:\/\/[^"]+)\/v1\/logs".*/\1/p' "$CODEX_DIR/config.toml" | head -n 1)
    t=$(sed -nE 's/.*"x-device-token" = "([^"]+)".*/\1/p' "$CODEX_DIR/config.toml" | head -n 1)
    if [ -n "$s" ] && [ -n "$t" ]; then
      SITE="${s%/}"; TOKEN="$t"; TOKEN_SOURCE="Codex ($CODEX_DIR/config.toml)"
      save_credentials "$SITE" "$TOKEN"
      return 0
    fi
  fi
  if [ -f "$AGY_DATA_DIR/config.json" ]; then
    s=$(json_get "$AGY_DATA_DIR/config.json" "d.get('site', '')")
    t=$(json_get "$AGY_DATA_DIR/config.json" "d.get('token', '')")
    if [ -n "$s" ] && [ -n "$t" ]; then
      SITE="${s%/}"; TOKEN="$t"; TOKEN_SOURCE="Antigravity ($AGY_DATA_DIR/config.json)"
      save_credentials "$SITE" "$TOKEN"
      return 0
    fi
  fi
  return 1
}

save_credentials() {
  local s="${1%/}" t="${2:-}"
  [ -z "$s" ] || [ -z "$t" ] && return 1
  mkdir -p "$MT_DIR"
  umask 077
  printf '{\n  "site": "%s",\n  "token": "%s"\n}\n' "$s" "$t" > "$MT_CFG"
  chmod 600 "$MT_CFG" 2>/dev/null || true
  SITE="$s"; TOKEN="$t"
}

ensure_cli_installed() {
  mkdir -p "$BIN_DIR" "$MT_DIR"
  if [ -f "$0" ] && [ "$0" != "$BIN_PATH" ] && [ "$(basename "$0")" = "modtoken.sh" -o "$(basename "$0")" = "modtoken" ]; then
    cp "$0" "$BIN_PATH" 2>/dev/null || true
    chmod +x "$BIN_PATH" 2>/dev/null || true
  elif [ ! -f "$BIN_PATH" ]; then
    curl -fsSL --max-time 30 "$RAW/scripts/modtoken.sh" -o "$BIN_PATH" 2>/dev/null && chmod +x "$BIN_PATH" 2>/dev/null || true
  fi
  if [ "$BIN_DIR" = "$HOME/.local/bin" ]; then
    for rc in "$HOME/.bashrc" "$HOME/.zshrc"; do
      if [ -f "$rc" ] && ! grep -q '\.local/bin' "$rc" 2>/dev/null; then
        printf '\nexport PATH="$HOME/.local/bin:$PATH"\n' >> "$rc" 2>/dev/null || true
      fi
    done
  fi
}

claude_detected() { [ -d "$CLAUDE_DIR" ] || command -v claude >/dev/null 2>&1; }
codex_detected()  { [ -d "$CODEX_DIR" ]  || command -v codex  >/dev/null 2>&1; }
agy_detected()    { [ -d "$AGY_CLI_DIR" ] || [ -d "$AGY_CFG_DIR" ] || command -v agy >/dev/null 2>&1; }

claude_configured() { [ -f "$CLAUDE_DIR/settings.json" ] && grep -q 'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT' "$CLAUDE_DIR/settings.json" 2>/dev/null; }
codex_configured()  { [ -f "$CODEX_DIR/config.toml" ] && grep -q 'x-device-token' "$CODEX_DIR/config.toml" 2>/dev/null; }
agy_configured()    { [ -f "$AGY_DATA_DIR/config.json" ] && [ -f "$AGY_CLI_DIR/settings.json" ] && grep -q 'statusline' "$AGY_CLI_DIR/settings.json" 2>/dev/null; }

claude_version() { json_get "$CLAUDE_DIR/mods/token-tracker/.claude-plugin/plugin.json" "d.get('version', '')"; }
codex_version()  { json_get "$CODEX_DIR/token-tracker/plugins/token-tracker/.codex-plugin/plugin.json" "d.get('version', '')"; }
agy_version()    { json_get "$AGY_CFG_DIR/plugins/token-tracker/plugin.json" "d.get('version', '')"; }

remote_version() {
  local rel="$1" tmp
  tmp=$(mktemp)
  if curl -fsSL --max-time 10 "$RAW/$rel" -o "$tmp" 2>/dev/null; then
    json_get "$tmp" "d.get('version', '')"
  fi
  rm -f "$tmp"
}

print_status() {
  discover_credentials >/dev/null 2>&1 || true
  local host c_tok="" x_tok="" a_tok=""
  host=$(hostname -s 2>/dev/null || hostname 2>/dev/null || echo "linux-pc")
  read -r _ c_tok <<EOF
$(agent_own_credentials claude)
EOF
  read -r _ x_tok <<EOF
$(agent_own_credentials codex)
EOF
  read -r _ a_tok <<EOF
$(agent_own_credentials antigravity)
EOF
  echo "╔════════════════════════════════════════════════════════════════╗"
  echo "║  Token Tracker CLI (modtoken) · Управління агентами та OTLP    ║"
  echo "╚════════════════════════════════════════════════════════════════╝"
  echo "  Комп'ютер: $host"
  echo "  Сервер:    ${SITE:-не налаштовано}"
  echo "  Токен ПК:  $(mask_token "$TOKEN")${TOKEN_SOURCE:+ (знайдено в: $TOKEN_SOURCE)}"
  echo ""
  echo "  Стан агентів на цьому ПК:"

  local cv xv av
  cv=$(claude_version); xv=$(codex_version); av=$(agy_version)
  if claude_configured; then
    echo "    [✓] Claude Code   OTLP: увімкнено · Мод: v${cv:-?} · токен: $(mask_token "$c_tok")"
  elif claude_detected; then
    echo "    [•] Claude Code   виявлено на ПК, ще не підключено до Token Tracker"
  else
    echo "    [ ] Claude Code   не виявлено"
  fi

  if codex_configured; then
    local h_state="немає hooks.json"
    [ -f "$CODEX_DIR/hooks.json" ] && grep -q 'token-tracker' "$CODEX_DIR/hooks.json" 2>/dev/null && h_state="hooks.json активний"
    echo "    [✓] Codex         OTLP: увімкнено · Хуки: v${xv:-?} ($h_state) · токен: $(mask_token "$x_tok")"
  elif codex_detected; then
    echo "    [•] Codex         виявлено на ПК, ще не підключено до Token Tracker"
  else
    echo "    [ ] Codex         не виявлено"
  fi

  if agy_configured; then
    echo "    [✓] Antigravity   statusLine: увімкнено · Плагін: v${av:-?} · токен: $(mask_token "$a_tok")"
  elif agy_detected; then
    echo "    [•] Antigravity   виявлено на ПК, ще не підключено до Token Tracker"
  else
    echo "    [ ] Antigravity   не виявлено"
  fi
  echo ""
}

read_tty() {
  local __var="$1" __val=""
  if [ -t 0 ]; then
    read -r __val || return 1
  elif case "${0##*/}" in bash|sh|dash|zsh|-*) true ;; *) false ;; esac && [ -r /dev/tty ]; then
    read -r __val </dev/tty || return 1
  else
    if ! read -r __val; then
      if [ -r /dev/tty ]; then
        read -r __val </dev/tty || return 1
      else
        return 1
      fi
    fi
  fi
  printf -v "$__var" '%s' "$__val"
}

agent_own_credentials() {
  local agent="$1" s="" t=""
  case "$agent" in
    claude)
      if [ -f "$CLAUDE_DIR/settings.json" ]; then
        local ep hdr
        ep=$(json_get "$CLAUDE_DIR/settings.json" "(d.get('env') or {}).get('OTEL_EXPORTER_OTLP_LOGS_ENDPOINT', '')")
        hdr=$(json_get "$CLAUDE_DIR/settings.json" "(d.get('env') or {}).get('OTEL_EXPORTER_OTLP_LOGS_HEADERS', '')")
        s="${ep%/v1/logs}"
        t=$(printf '%s' "$hdr" | sed -nE 's/.*x-device-token=([0-9a-fA-F_-]{6,128}).*/\1/p')
      fi
      ;;
    codex)
      if [ -f "$CODEX_DIR/config.toml" ]; then
        s=$(sed -nE 's/.*endpoint = "(https?:\/\/[^"]+)\/v1\/logs".*/\1/p' "$CODEX_DIR/config.toml" | head -n 1)
        t=$(sed -nE 's/.*"x-device-token" = "([^"]+)".*/\1/p' "$CODEX_DIR/config.toml" | head -n 1)
      fi
      ;;
    antigravity)
      if [ -f "$AGY_DATA_DIR/config.json" ]; then
        s=$(json_get "$AGY_DATA_DIR/config.json" "d.get('site', '')")
        t=$(json_get "$AGY_DATA_DIR/config.json" "d.get('token', '')")
      fi
      ;;
  esac
  if [ -n "$s" ] && [ -n "$t" ]; then
    printf '%s %s\n' "${s%/}" "$t"
  fi
}

agent_credentials() {
  local agent="$1" own=""
  if [ "$FORCE_TOKEN" = 1 ] || [ "$PC_OK" = 1 ]; then
    printf '%s %s\n' "$SITE" "$TOKEN"
    return
  fi
  own=$(agent_own_credentials "$agent")
  if [ -n "$own" ]; then
    printf '%s\n' "$own"
  else
    printf '%s %s\n' "$SITE" "$TOKEN"
  fi
}

sync_agent_with_server() {
  local agent="$1" use_site="$2" use_tok="$3" host resp code synced_tok="" synced_dev=""
  host=$(hostname -s 2>/dev/null || hostname 2>/dev/null || echo "")
  resp=$(mktemp)
  code=$(curl -s -o "$resp" -w '%{http_code}' --connect-timeout 3 --max-time 6 \
    -H "x-device-token: $use_tok" -H "user-agent: modToken-cli/1.0" \
    "$use_site/v1/config?sync=1&agent=$agent&host=$host&os=linux" 2>/dev/null || echo "000")
  local fell_back=0
  if [ "$code" = "401" ] && [ -n "$TOKEN" ] && [ "$TOKEN" != "$use_tok" ]; then
    fell_back=1
    code=$(curl -s -o "$resp" -w '%{http_code}' --connect-timeout 3 --max-time 6 \
      -H "x-device-token: $TOKEN" -H "user-agent: modToken-cli/1.0" \
      "$use_site/v1/config?sync=1&agent=$agent&host=$host&os=linux" 2>/dev/null || echo "000")
  fi
  SYNC_CODE="$code"
  if [ "$code" = "200" ]; then
    synced_tok=$(json_get "$resp" "d.get('token', '')")
    synced_dev=$(json_get "$resp" "d.get('device', '')")
    # the agent's own token was dead and the PC token works, and the server issued no other: the PC token is this agent's token
    [ "$fell_back" = 1 ] && [ -z "$synced_tok" ] && synced_tok="$TOKEN"
  fi
  rm -f "$resp"
  printf '%s|%s\n' "${synced_tok:-$use_tok}" "$synced_dev"
}

run_agent_installer() {
  local agent="$1" script_name="" use_site="" use_tok="" sync_out="" synced_dev="" prev_tok=""
  case "$agent" in
    claude)      script_name="install.sh" ;;
    codex)       script_name="install-codex.sh" ;;
    antigravity) script_name="install-antigravity.sh" ;;
    *) echo "Невідомий агент: $agent"; return 1 ;;
  esac
  read -r use_site use_tok <<EOF
$(agent_credentials "$agent")
EOF
  if [ -z "$use_site" ] || [ -z "$use_tok" ]; then
    echo "  Помилка: спочатку задайте сервер і токен (modtoken token <сайт> <токен>)"
    return 1
  fi
  prev_tok="$use_tok"
  sync_out=$(sync_agent_with_server "$agent" "$use_site" "$use_tok")
  use_tok="${sync_out%%|*}"
  synced_dev="${sync_out#*|}"
  if [ "$SYNC_CODE" = "401" ]; then
    echo "  [✗] Сервер відхилив токен для $agent (HTTP 401): токен відкликано або застарів. Візьміть новий у дашборді (Пристрої → іконка ключа) і виконайте: modtoken renew"
  fi
  if [ -n "$synced_dev" ]; then
    if [ "$use_tok" != "$prev_tok" ]; then
      echo "  [↻] Синхронізовано окремий токен для $agent → пристрій «$synced_dev» ($(mask_token "$use_tok"))"
    else
      echo "  [✓] Синхронізовано пристрій «$synced_dev» ($(mask_token "$use_tok"))"
    fi
  fi
  local tmp
  tmp=$(mktemp)
  if curl -fsSL --max-time 30 "$RAW/scripts/$script_name" -o "$tmp"; then
    TT_FROM_MODTOKEN=1 TT_RAW="$RAW" bash "$tmp" "$use_site" "$use_tok" </dev/null
    rm -f "$tmp"
  else
    rm -f "$tmp"
    echo "  Не вдалося завантажити $script_name з $RAW"
    return 1
  fi
}

prompt_credentials_if_missing() {
  discover_credentials >/dev/null 2>&1 || true
  if [ -n "$SITE" ] && [ -n "$TOKEN" ]; then return 0; fi
  echo "Токен пристрою на цьому ПК ще не знайдено."
  printf "Адреса сервера [https://ait.bdev.pp.ua]: "
  local in_site="" in_tok=""
  read_tty in_site || true
  in_site="${in_site:-https://ait.bdev.pp.ua}"
  printf "Вставте токен пристрою з дашборду (Пристрої → Створити токен): "
  read_tty in_tok || true
  in_tok=$(printf '%s' "$in_tok" | tr -d '[:space:]')
  if [ -z "$in_tok" ]; then
    echo "Токен не введено."
    return 1
  fi
  save_credentials "$in_site" "$in_tok"
  echo "  Токен збережено в $MT_CFG"
}

cmd_install() {
  local target="${1:-all}" arg_site="${2:-}" arg_token="${3:-}"
  if [ -n "$arg_site" ] && [ -n "$arg_token" ]; then
    save_credentials "$arg_site" "$arg_token"
  else
    prompt_credentials_if_missing || return 1
  fi
  ensure_cli_installed
  if [ -z "$PC_OK" ] && [ -n "$TOKEN" ]; then
    if [ "$(token_http_code "$SITE" "$TOKEN")" = "200" ]; then PC_OK=1; else PC_OK=0; fi
  fi

  case "$target" in
    claude|codex|antigravity)
      run_agent_installer "$target"
      ;;
    all)
      local any=0
      if claude_detected || claude_configured; then run_agent_installer claude; any=1; fi
      if codex_detected  || codex_configured;  then run_agent_installer codex;  any=1; fi
      if agy_detected    || agy_configured;    then run_agent_installer antigravity; any=1; fi
      if [ "$any" = 0 ]; then
        echo "  Жодного агента ще не виявлено у стандартних папках — налаштовую Claude Code та Codex:"
        run_agent_installer claude
        run_agent_installer codex
      fi
      ;;
    *)
      echo "Використання: modtoken install [all|claude|codex|antigravity] [https://сайт] [токен]"
      return 1
      ;;
  esac
}

agent_label() {
  case "$1" in claude) echo "Claude Code" ;; codex) echo "Codex" ;; antigravity) echo "Antigravity" ;; *) echo "$1" ;; esac
}
agent_is_configured() {
  case "$1" in claude) claude_configured ;; codex) codex_configured ;; antigravity) agy_configured ;; *) return 1 ;; esac
}
agent_is_detected() {
  case "$1" in claude) claude_detected ;; codex) codex_detected ;; antigravity) agy_detected ;; *) return 1 ;; esac
}

# HTTP status of a token against the server: 200 active, 401 revoked / replaced / wrong, 000 no connection.
token_http_code() {
  curl -s -o /dev/null -w '%{http_code}' --connect-timeout 3 --max-time 6 \
    -H "x-device-token: $2" -H "user-agent: modToken-cli/1.0" "$1/v1/config" 2>/dev/null || echo "000"
}

# One line about a database from its word in /v1/health; returns 1 when it does not take data.
health_line() {
  case "$2" in
    ok)     echo "    [✓] $1: приймає дані" ;;
    off)    echo "    [•] $1: не підключена на сервері" ;;
    limit)  echo "    [✗] $1: НЕ приймає дані, вичерпано добовий ліміт D1 (відновиться о 00:00 UTC)"; return 1 ;;
    schema) echo "    [✗] $1: НЕ приймає дані, бракує таблиці (не застосовано міграцію)"; return 1 ;;
    unknown) echo "    [!] $1: перевірити не вдалося"; return 1 ;;
    *)      echo "    [✗] $1: НЕ приймає дані (помилка бази)"; return 1 ;;
  esac
}

# Does the Worker answer and do its databases take data (GET /v1/health makes a trial write). Returns 0 only when everything works.
check_server() {
  local out code body bad=0
  echo "  Перевірка роботи сервера:"
  out=$(curl -s -w '\n%{http_code}' --connect-timeout 5 --max-time 15 -H "x-device-token: $TOKEN" -H "user-agent: modToken-cli/1.0" "$SITE/v1/health" 2>/dev/null)
  code="${out##*$'\n'}"; body="${out%$'\n'*}"
  case "$code" in
    200) ;;
    401) echo "    [✓] Воркер відповідає ($SITE)"; echo "    [✗] Токен неактивний (HTTP 401): modtoken renew"; return 1 ;;
    404) echo "    [!] Воркер відповідає, але його версія ще не вміє перевіряти базу (HTTP 404)"; return 1 ;;
    ""|000) echo "    [✗] Воркер не відповідає ($SITE): немає з'єднання"; return 1 ;;
    *)   echo "    [✗] Воркер відповідає з помилкою (HTTP $code)"; return 1 ;;
  esac
  local db events
  db=$(printf '%s' "$body" | sed -nE 's/.*"db":"([a-z]+)".*/\1/p')
  events=$(printf '%s' "$body" | sed -nE 's/.*"events":"([a-z]+)".*/\1/p')
  if [ -z "$db" ]; then echo "    [✗] Неочікувана відповідь від $SITE: це не сервер Token Tracker?"; return 1; fi
  echo "    [✓] Воркер відповідає ($SITE)"
  health_line "Основна база (токени, ліміти)" "$db" || bad=1
  health_line "База подій (інсайти)" "$events" || bad=1
  return "$bad"
}

cmd_check() {
  discover_credentials >/dev/null 2>&1 || true
  if [ -z "$SITE" ] || [ -z "$TOKEN" ]; then
    echo "  Сервер і токен ще не налаштовані: modtoken token <сайт> <токен>"
    return 1
  fi
  check_server
}

ask_yes() {
  local ans=""
  printf '%s [Т/н]: ' "$1"
  read_tty ans || return 1
  case "$ans" in ""|[ТтYy]*) return 0 ;; *) return 1 ;; esac
}

# Tests the PC token and the token of every connected agent. A token that does not work (HTTP 401) is reported and the user is asked
# at once whether to renew it. Returns 0 = go on, 10 = the renewal was made (it already updated the agents), 1 = stop.
verify_tokens() {
  local bad="" pc_code="" agent own own_site own_tok c label
  echo "  Перевірка токенів:"
  if [ -n "$TOKEN" ]; then
    pc_code=$(token_http_code "$SITE" "$TOKEN")
    case "$pc_code" in
      200) echo "    [✓] Токен ПК активний ($(mask_token "$TOKEN"))"; PC_OK=1 ;;
      401) echo "    [✗] Токен ПК неактивний (HTTP 401): відкликано або замінено" ;;
      *)   echo "    [!] Сервер $SITE недоступний (HTTP $pc_code): перевірити токен не вдалося" ;;
    esac
  fi
  if [ "$FORCE_TOKEN" = 1 ]; then
    if [ "$pc_code" = "401" ]; then echo "  Новий токен не активний: перевірте, що скопіювали його повністю."; return 1; fi
    return 0
  fi
  for agent in antigravity claude codex; do
    agent_is_configured "$agent" || continue
    label=$(agent_label "$agent")
    own=$(agent_own_credentials "$agent")
    [ -n "$own" ] || continue
    read -r own_site own_tok <<TOK
$own
TOK
    if [ "$own_tok" = "$TOKEN" ]; then c="$pc_code"; else c=$(token_http_code "$own_site" "$own_tok"); fi
    case "$c" in
      200)
        if [ "$own_tok" != "$TOKEN" ] && [ "$pc_code" = "200" ]; then
          echo "    [↻] $label: окремий токен ($(mask_token "$own_tok")) буде замінено єдиним токеном ПК"
        else
          echo "    [✓] $label: токен активний ($(mask_token "$own_tok"))"
        fi ;;
      401)
        if [ "$pc_code" = "200" ]; then
          echo "    [↻] $label: власний токен неактивний, буде замінено токеном ПК"
        else
          echo "    [✗] $label: токен неактивний (HTTP 401)"; bad="$bad $agent"
        fi ;;
      *) echo "    [!] $label: сервер недоступний (HTTP $c)" ;;
    esac
  done
  if [ -z "$bad" ] && [ "$pc_code" = "401" ]; then bad="pc"; fi
  if [ -n "$bad" ]; then
    echo ""
    echo "  Токен неактивний — його треба оновити (новий: дашборд → Пристрої → іконка ключа біля пристрою)."
    if ask_yes "  Виконати оновлення токена зараз?"; then
      cmd_renew && return 10
      return 1
    fi
    echo "  Пропущено. Пізніше: modtoken renew"
  fi
  return 0
}

cmd_update() {
  discover_credentials >/dev/null 2>&1 || true
  if [ -z "$SITE" ] || [ -z "$TOKEN" ]; then
    prompt_credentials_if_missing || return 1
  fi
  echo "Оновлення Token Tracker CLI та всіх підключених агентів..."
  local vrc=0
  verify_tokens || vrc=$?
  case "$vrc" in 10) return 0 ;; 0) ;; *) return 1 ;; esac
  mkdir -p "$BIN_DIR"
  if curl -fsSL --max-time 30 "$RAW/scripts/modtoken.sh" -o "$BIN_PATH.new" 2>/dev/null; then
    chmod +x "$BIN_PATH.new" 2>/dev/null || true
    mv "$BIN_PATH.new" "$BIN_PATH" 2>/dev/null || true
    echo "  [✓] Команду modtoken ($BIN_PATH) оновлено"
  fi
  local updated=0
  if claude_configured || claude_detected; then
    local old_v new_v
    old_v=$(claude_version)
    run_agent_installer claude
    new_v=$(claude_version)
    echo "  [✓] Claude Code: v${old_v:-—} → v${new_v:-?}"
    updated=1
  fi
  if codex_configured || codex_detected; then
    local old_v new_v
    old_v=$(codex_version)
    run_agent_installer codex
    new_v=$(codex_version)
    echo "  [✓] Codex: v${old_v:-—} → v${new_v:-?}"
    updated=1
  fi
  if agy_configured || agy_detected; then
    local old_v new_v
    old_v=$(agy_version)
    run_agent_installer antigravity
    new_v=$(agy_version)
    echo "  [✓] Antigravity: v${old_v:-—} → v${new_v:-?}"
    updated=1
  fi
  if [ "$updated" = 0 ]; then
    echo "  Підключених агентів не знайдено. Запустіть: modtoken install all"
  else
    local a o_site o_tok c
    echo "  Перевірка після оновлення:"
    for a in antigravity claude codex; do
      agent_is_configured "$a" || continue
      read -r o_site o_tok <<TOK
$(agent_own_credentials "$a")
TOK
      [ -n "$o_tok" ] || continue
      c=$(token_http_code "$o_site" "$o_tok")
      if [ "$c" = "200" ]; then echo "    [✓] $(agent_label "$a"): токен активний ($(mask_token "$o_tok"))"
      elif [ "$c" = "401" ]; then echo "    [✗] $(agent_label "$a"): токен неактивний (HTTP 401): modtoken renew"
      else echo "    [!] $(agent_label "$a"): сервер недоступний (HTTP $c)"; fi
    done
    check_server || true
  fi
}

# Menu 2: the agents found on this computer (all of them first, then alphabetically) with their state; connect or reconfigure the chosen one.
menu_connect() {
  local list="" a i=1 ch="" st
  for a in antigravity claude codex; do
    if agent_is_detected "$a" || agent_is_configured "$a"; then list="$list $a"; fi
  done
  if [ -z "$list" ]; then
    echo "  Жодного агента не виявлено у стандартних папках. Усі можна налаштувати наперед:"
    list=" antigravity claude codex"
  fi
  echo "  Виявлені агенти на цьому ПК:"
  echo "    $i) Усі"
  for a in $list; do
    i=$((i + 1))
    if agent_is_configured "$a"; then st="[✓] підключено (оновити налаштування)"; else st="[•] не підключено (підключити)"; fi
    printf '    %s) %-12s %s\n' "$i" "$(agent_label "$a")" "$st"
  done
  printf "\n  Що налаштувати? [1-%s, Enter = назад]: " "$i"
  read_tty ch || return 0
  [ -z "$ch" ] && return 0
  if [ "$ch" = "1" ]; then cmd_install all; return 0; fi
  i=1
  for a in $list; do
    i=$((i + 1))
    if [ "$ch" = "$i" ]; then cmd_install "$a"; return 0; fi
  done
  echo "  Невірний вибір."
}

# Applies a NEW device token (from the dashboard: Пристрої → ключ «Новий токен») to this computer: saves it, then reconfigures every agent
# with it (the other agents get their own tokens through sync). The way to recover after a reinstall or a revoked / replaced token.
cmd_renew() {
  local new_tok="${1:-}" new_site="${2:-}"
  discover_credentials >/dev/null 2>&1 || true
  [ -n "$new_site" ] && SITE="${new_site%/}"
  [ -z "$SITE" ] && SITE="https://ait.bdev.pp.ua"
  if [ -z "$new_tok" ]; then
    printf "Вставте НОВИЙ токен пристрою (дашборд → Пристрої → іконка ключа біля пристрою): "
    read_tty new_tok || true
  fi
  new_tok=$(printf '%s' "$new_tok" | tr -d '[:space:]')
  if [ -z "$new_tok" ]; then
    echo "Токен не введено."
    return 1
  fi
  save_credentials "$SITE" "$new_tok"
  ensure_cli_installed
  echo "  [✓] Новий токен збережено ($(mask_token "$new_tok")), застосовую до агентів..."
  FORCE_TOKEN=1
  cmd_update
  FORCE_TOKEN=0
  echo "  Перезапустіть Claude Code / Codex / Antigravity, щоб нові сесії почали надсилати дані."
}

cmd_doctor() {
  print_status
  echo "  Діагностика (doctor):"
  if command -v python3 >/dev/null 2>&1; then
    echo "    [✓] python3: $(python3 --version 2>&1)"
  else
    echo "    [!] python3 не знайдено (потрібен для хуків Codex та Antigravity на Linux/macOS)"
  fi
  if command -v node >/dev/null 2>&1; then
    echo "    [✓] node: $(node --version 2>&1)"
  fi

  if [ -n "$SITE" ] && [ -n "$TOKEN" ]; then
    local host code body
    host=$(hostname -s 2>/dev/null || hostname 2>/dev/null || echo "")
    body=$(mktemp)
    code=$(curl -s -o "$body" -w '%{http_code}' --max-time 8 -H "x-device-token: $TOKEN" -H "user-agent: modToken-cli/1.0" "$SITE/v1/config?host=$host" 2>/dev/null || echo "000")
    if [ "$code" = "200" ]; then
      echo "    [✓] Зв'язок із сервером $SITE/v1/config: HTTP 200 OK ($(cat "$body" 2>/dev/null))"
    elif [ "$code" = "401" ]; then
      echo "    [✗] Сервер відхилив токен (HTTP 401): токен відкликано або невірний. Видайте «Новий токен» у дашборді."
    else
      echo "    [✗] Не вдалося з'єднатися з $SITE/v1/config (HTTP $code)"
    fi
    rm -f "$body"
    check_server || true
  else
    echo "    [!] Сервер і токен ще не налаштовані"
  fi

  local r_claude r_codex r_agy l_claude l_codex l_agy
  r_claude=$(remote_version "mods/token-tracker/.claude-plugin/plugin.json")
  r_codex=$(remote_version "mods/codex-tracker/.codex-plugin/plugin.json")
  r_agy=$(remote_version "mods/antigravity-tracker/plugin.json")
  l_claude=$(claude_version); l_codex=$(codex_version); l_agy=$(agy_version)

  [ -n "$l_claude" ] && echo "    [•] Версія мода Claude:      локальна v$l_claude / остання v${r_claude:-?}"
  [ -n "$l_codex" ]  && echo "    [•] Версія хуків Codex:      локальна v$l_codex / остання v${r_codex:-?}"
  [ -n "$l_agy" ]    && echo "    [•] Версія плагіна Antigravity: локальна v$l_agy / остання v${r_agy:-?}"

  if [ -f "$CODEX_DIR/config.toml" ] && grep -A2 'token-tracker@token-tracker-local' "$CODEX_DIR/config.toml" 2>/dev/null | grep -q 'enabled = true'; then
    echo "    [!] У $CODEX_DIR/config.toml досі активний старий плагін token-tracker@token-tracker-local (запустіть: modtoken update)"
  fi

  for err_file in "$CLAUDE_DIR/mods/token-tracker/last-error.txt" "$CODEX_DIR/token-tracker/last-error.txt" "$AGY_DATA_DIR/last-error.txt"; do
    if [ -f "$err_file" ]; then
      echo "    [!] Остання помилка в $err_file: $(tail -n 1 "$err_file" 2>/dev/null)"
    fi
  done
  echo ""
}

interactive_menu() {
  ensure_cli_installed
  while true; do
    print_status
    echo "  Оберіть дію:"
    echo "    1) Оновити все (перевірити токени, оновити плагіни, хуки, OTLP і modtoken)"
    echo "    2) Підключити / налаштувати агента (список знайдених на ПК)"
    echo "    3) Оновити токен (вставити новий з дашборду й застосувати до всіх агентів)"
    echo "    4) Діагностика (doctor: сервер, бази, версії, хуки й помилки)"
    echo "    5) Змінити сервер (скинути збережений сервер і токен)"
    echo "    0) Вихід"
    printf "\n  Ваш вибір [1-5, 0]: "
    local ch=""
    read_tty ch || break
    echo ""
    case "$ch" in
      1) cmd_update; echo "" ;;
      2) menu_connect; echo "" ;;
      3) cmd_renew; echo "" ;;
      4) cmd_doctor; echo "" ;;
      5)
        SITE=""; TOKEN=""
        rm -f "$MT_CFG"
        prompt_credentials_if_missing || true
        echo ""
        ;;
      0|q|exit) break ;;
      "") ;;
      *) echo "  Невірний вибір."; echo "" ;;
    esac
  done
}

CMD="${1:-menu}"
case "$CMD" in
  menu)    interactive_menu ;;
  status)  print_status ;;
  update)  cmd_update ;;
  doctor)  cmd_doctor ;;
  check)   cmd_check ;;
  install) shift; cmd_install "${1:-all}" "${2:-}" "${3:-}" ;;
  token)
    shift
    if [ -z "${1:-}" ] || [ -z "${2:-}" ]; then
      echo "Використання: modtoken token https://<сайт> <токен>"
      exit 1
    fi
    cmd_renew "$2" "$1"
    ;;
  renew)
    # modtoken renew [<new token> [https://site]]
    shift
    cmd_renew "${1:-}" "${2:-}"
    ;;
  https://*|http://*)
    # Shorthand: modtoken https://site <token> -> saves token & installs all detected agents
    if [ -n "${2:-}" ]; then
      cmd_install all "$1" "$2"
    else
      echo "Використання: modtoken https://<сайт> <токен>"
      exit 1
    fi
    ;;
  *)
    echo "Використання: modtoken [status|update|check|doctor|install [all|claude|codex|antigravity]|renew [токен]|token <сайт> <токен>]"
    exit 1
    ;;
esac
