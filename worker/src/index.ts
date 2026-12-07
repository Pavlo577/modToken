// Token Tracker Worker: the OTLP receiver (/v1/*, device token in a header), the Access-protected admin API and the static dashboard.
import { admin } from './admin/index.ts'
import { signOutResponse } from './auth.ts'
import type { Env } from './env.ts'
import { otlpIgnored, otlpLogs } from './otlp-ingest.ts'
import { activityIngest, modConfig } from './activity.ts'
import { deviceImport } from './import.ts'
import { limitsIngest } from './limits.ts'
import { runMaintenance } from './maintenance.ts'
import { pluginLogIngest } from './pluginlog.ts'
import { dockFetch, isDockHost } from './dock.ts'
import { usageGet, usageOptions } from './usage.ts'
import { text } from './util.ts'

export type { Env }
export { Live } from './live-object.ts' // the Durable Object behind the dashboard's live updates
export { DockState } from './dock-object.ts' // the Durable Object behind the dock's live files

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url)
    if (isDockHost(req, env)) return dockFetch(req, env) // the dock's own host: only the dock, nothing of the tracker
    // OpenTelemetry (OTLP/HTTP, JSON): docs/OTLP.md
    if (url.pathname === '/v1/logs' && req.method === 'POST') return otlpLogs(req, env)
    if ((url.pathname === '/v1/metrics' || url.pathname === '/v1/traces') && req.method === 'POST') return otlpIgnored(req, env)
    if (url.pathname === '/v1/limits' && req.method === 'POST') return limitsIngest(req, env) // the mod's rate-limit readings
    if (url.pathname === '/v1/activity' && req.method === 'POST') return activityIngest(req, env) // the mod's sessions and turns
    if (url.pathname === '/v1/import' && req.method === 'POST') return deviceImport(req, env) // the mod's /tracker-import: history from local logs
    if (url.pathname === '/v1/config' && req.method === 'GET') return modConfig(req, env) // what the device lets the mod send
    if (url.pathname === '/v1/usage' && req.method === 'OPTIONS') return usageOptions(req, env)
    if (url.pathname === '/v1/usage' && req.method === 'GET') return usageGet(req, env) // the owner's own usage as numbers, read with a device token
    if (url.pathname === '/v1/plugin-log' && req.method === 'POST') return pluginLogIngest(req, env) // the plugins' own reports (works / failed)
    if (url.pathname.startsWith('/api/admin/')) return admin(req, env, url)
    if (url.pathname === '/auth/logout' && req.method === 'GET') return signOutResponse(env) // the dashboard's "Вийти"
    // the site's root has no page of its own: the dashboard, behind Access (signed in it opens, otherwise Access asks to sign in first)
    if (url.pathname === '/' && (req.method === 'GET' || req.method === 'HEAD')) return new Response(null, { status: 302, headers: { location: '/admin/' } })
    if (url.pathname.startsWith('/api/')) return text('not found', 404)
    return env.ASSETS.fetch(req)
  },
  async scheduled(_ctrl: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runMaintenance(env))
  },
} satisfies ExportedHandler<Env>
