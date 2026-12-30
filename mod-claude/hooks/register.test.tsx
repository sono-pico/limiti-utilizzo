import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'usage-limits',
  component: 'Pane',
  requestId: 'usage-limits',
  props: {
    title: 'Limiti di utilizzo',
    isFocused: false,
    bodyColumns: 44,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

const FUTURE = Math.floor(Date.now() / 1000) + 3600
const CODEX_LINE = JSON.stringify({
  timestamp: new Date().toISOString(),
  type: 'event_msg',
  payload: {
    type: 'token_count',
    rate_limits: {
      limit_id: 'codex',
      primary: { used_percent: 42, window_minutes: 300, resets_at: FUTURE },
      secondary: { used_percent: 15, window_minutes: 10080, resets_at: FUTURE + 86400 },
      plan_type: 'plus',
    },
  },
})
const TEXT = `cut line\n${CODEX_LINE}\n{"timestamp":"x","payload":{"rate_limits":{"limit_id":"premium","primary":null}}}\n`

test('Claude above, Codex below, on every surface', async ($, on) => {
  on('command.register', () => ({ value: { command: 'limiti' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      rateLimits: [
        { kind: 'five_hour', percentUsed: 23, resetsAt: new Date(Date.now() + 5_400_000).toISOString() },
        { kind: 'seven_day', percentUsed: 27 },
      ],
    } as never,
  }))
  on('store.get', () => ({ value: undefined }))
  on('store.set', () => ({ value: undefined }))
  on('clock.every', () => ({ value: undefined }))
  on('env.get', (_, e) => ({ value: e.name === 'USERPROFILE' ? 'C:/U' : undefined }))
  on('fs.exists', () => ({ value: true }))
  on('fs.list', (_, e) => {
    const p = String(e.path).replace(/\\/g, '/')
    if (p.endsWith('/sessions')) return { value: [{ name: '2026', kind: 'dir', size: 0, mtimeMs: 0, isLink: false }] }
    if (p.endsWith('/2026')) return { value: [{ name: '12', kind: 'dir', size: 0, mtimeMs: 0, isLink: false }] }
    if (p.endsWith('/12')) return { value: [{ name: '11', kind: 'dir', size: 0, mtimeMs: 0, isLink: false }] }
    return { value: [{ name: 'rollout-a.jsonl', kind: 'file', size: TEXT.length, mtimeMs: 5, isLink: false }] }
  })
  on('fs.read', () => ({ value: TEXT }))
  const written: string[] = []
  on('fs.write', (_, e) => (written.push(String(e.path)), { value: undefined }))

  await $.session.start({ cwd: '/', surface: 'vscode', isInteractive: true })
  expect(written.some(p => p.replace(/\\/g, '/').endsWith('/.claude/usage-limits.json'))).toBe(true)

  for (const surface of ['vscode', 'desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /^Claude/ }))?.text).toBeTruthy()
    expect((await ui.find({ type: 'Text', text: /23%/ }))?.text).toContain('Limite di 5 ore')
    expect((await ui.find({ type: 'Text', text: /^Codex/ }))?.text).toContain('piano plus')
    expect((await ui.find({ type: 'Text', text: /42%/ }))?.text).toContain('Limite di 5 ore')
    expect((await ui.find({ type: 'Text', text: /15%/ }))?.text).toContain('Settimanale')
    await ui.unmount()
  }
})
