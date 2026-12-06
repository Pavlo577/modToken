export interface Env {
  DB: D1Database
  /** The events database (every event with its harmless attributes, for the statistics); optional: without it only the counting works. */
  EVENTS?: D1Database
  ASSETS: Fetcher
  /** Live updates of the dashboard (src/live.ts): one Durable Object per user; optional, without it the page loads as before. */
  LIVE?: DurableObjectNamespace
  TEAM_DOMAIN: string
  POLICY_AUD: string
  /** Preview settings only, never production: '1' keeps one masked sample of every event kind (otlp_seen.sample); 'raw' keeps it unmasked (temporary, for looking at what an agent sends). */
  DEBUG_OTLP?: string
  /** `GET /v1/usage` may also be read with a Google ID token (a dashboard's "Sign in with Google"): the OAuth client id(s) it was issued for, separated by commas. Public values, not secrets; without it only device tokens work. */
  GOOGLE_CLIENT_ID?: string
  /** The dashboard origins (`https://host`, comma separated) allowed to call `GET /v1/usage` from a browser (CORS). Without it no origin is allowed. */
  USAGE_ORIGINS?: string
  /** Local development only (.dev.vars): skips Access and acts as this user. Never set in production. */
  DEV_EMAIL?: string
}
