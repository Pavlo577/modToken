// The "Токени читання" card of the Devices tab: read-only tokens for GET /v1/usage (another dashboard, a script). They are not devices, so they
// are not in the device list or the statistics. A token is shown once, when it is made.
import { api } from '../lib/api.ts'
import { $, el } from '../lib/dom.ts'

type ReadToken = { id: string; name: string; created_at: string; last_used_at: string | null; revoked: number }

const when = (iso: string | null): string => (iso ? new Date(iso).toLocaleString('uk-UA', { dateStyle: 'medium', timeStyle: 'short' }) : 'ще не використовувався')

export async function loadReadTokens(): Promise<void> {
  const list = await api<ReadToken[]>('/read-tokens').catch(() => [] as ReadToken[])
  const active = list.filter(t => !t.revoked)
  $('read-token-list').replaceChildren(...(active.length
    ? active.map(t => el('div', { class: 'dev' },
        el('div', { class: 'dev-main' }, el('b', {}, t.name), el('small', {}, `Створено ${when(t.created_at)} · ${when(t.last_used_at)}`)),
        el('div', { class: 'dev-actions' }, el('button', { type: 'button', class: 'icon-btn danger', 'data-tip': 'Відкликати токен читання', 'aria-label': 'Відкликати ' + t.name, onclick: async () => {
          if (!confirm(`Відкликати токен читання «${t.name}»? Усе, що його використовує, перестане отримувати дані.`)) return
          try {
            await api('/read-tokens/' + t.id, { method: 'DELETE' })
            void loadReadTokens()
          } catch (err) { alert('Не вдалося відкликати: ' + (err as Error).message) }
        } }, '×'))))
    : [el('div', { class: 'dev-group-empty' }, 'Токенів читання немає.')]))
}

export function initReadTokens(): void {
  $('read-token-form').addEventListener('submit', async e => {
    e.preventDefault()
    const input = $<HTMLInputElement>('read-token-name')
    const name = input.value.trim()
    const status = $('read-token-new')
    if (!name) { status.textContent = 'Вкажи назву токена.'; return }
    try {
      const made = await api<{ token: string }>('/read-tokens', { method: 'POST', body: JSON.stringify({ name }) })
      input.value = ''
      status.replaceChildren('Токен показано лише зараз, скопіюй його: ', el('code', {}, made.token))
      void loadReadTokens()
    } catch (err) {
      status.textContent = 'Не вдалося створити: ' + (err as Error).message
    }
  })
}
