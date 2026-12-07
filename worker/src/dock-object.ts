// The Durable Object behind the dock's live files (src/dock.ts): the latest version of each, in memory, written to disk at most once a minute.
// Only the Worker's entry imports this file.
import { DurableObject } from 'cloudflare:workers'
import type { Env } from './env.ts'

export class DockState extends DurableObject<Env> {
  private mem: Record<string, string | null> = {}
  private saved: Record<string, number> = {}

  async fetch(req: Request): Promise<Response> {
    const key = new URL(req.url).pathname.slice(1)
    if (req.method === 'PUT') {
      const value = await req.text()
      this.mem[key] = value
      if (!this.saved[key] || Date.now() - this.saved[key] > 60_000) {
        await this.ctx.storage.put(key, value)
        this.saved[key] = Date.now()
      }
      return new Response('ok')
    }
    if (this.mem[key] === undefined) this.mem[key] = (await this.ctx.storage.get<string>(key)) ?? null
    return this.mem[key] === null ? new Response('', { status: 404 }) : new Response(this.mem[key])
  }
}
