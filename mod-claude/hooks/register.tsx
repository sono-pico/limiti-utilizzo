import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionRateLimit } from 'claude-code'

import type { Limit, Snapshot } from '../types'

const PANE = 'usage-limits'
const TITLE = 'Limiti di utilizzo'
const TIME_ZONE = 'Europe/Rome'
const TICK_MS = 60_000
const TAIL_BYTES = 512 * 1024

const claudeAtom = atom({ plugin: 'usage-limits', key: 'claude' } as const, null, {
  shape: 'snap-1',
})
const codexAtom = atom({ plugin: 'usage-limits', key: 'codex' } as const, null, {
  shape: 'snap-1',
})
const nowAtom = atom({ plugin: 'usage-limits', key: 'now' } as const, 0)

type $ = EngineInterface

// ---------- Claude ----------

const CLAUDE_LABELS: Record<string, string> = {
  five_hour: 'Limite di 5 ore',
  seven_day: 'Settimanale · tutti i modelli',
  seven_day_opus: 'Settimanale · Opus',
  seven_day_sonnet: 'Settimanale · Sonnet',
  spend_limit: 'Limite di spesa',
}

function claudeSnapshot(limits: readonly SessionRateLimit[], at: number): Snapshot {
  return {
    at,
    limits: limits.map(l => ({
      label: CLAUDE_LABELS[l.kind] ?? l.kind,
      percent: l.percentUsed,
      resetsAt: l.resetsAt ? Date.parse(l.resetsAt) : undefined,
    })),
  }
}

async function setClaude($: $, snap: Snapshot) {
  await update($, claudeAtom, () => snap)
  await $.store.set('claude', snap).catch(() => undefined)
  // The Antigravity side panel ("Limiti di utilizzo" extension) reads this file.
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
  if (home) {
    await $.fs
      .write(`${home}/.claude/usage-limits.json`, JSON.stringify({ claude: snap }, null, 2))
      .catch(e => $.ui.log(`usage-limits: file non scritto: ${String(e)}`))
  }
}

/** Another Claude session may have fresher figures: they share the store. */
async function pullClaudeFromStore($: $) {
  const stored = (await $.store.get('claude').catch(() => undefined)) as Snapshot | undefined
  if (!stored || !Array.isArray(stored.limits)) return
  await update($, claudeAtom, cur => (!cur || stored.at > cur.at ? stored : cur))
}

// ---------- Codex ----------

let codexSeen = { path: '', mtimeMs: 0 }

async function codexHome($: $): Promise<string | undefined> {
  const own = await $.env.get('CODEX_HOME')
  if (own) return own
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
  return home ? `${home}/.codex` : undefined
}

const byNameDesc = (a: { name: string }, b: { name: string }) => b.name.localeCompare(a.name)

/** The rollout file Codex wrote to last, among the latest day folders. */
async function newestRollout($: $, root: string) {
  const sessions = `${root}/sessions`
  if (!(await $.fs.exists(sessions))) return undefined
  const dayDirs: string[] = []
  for (const y of (await $.fs.list(sessions)).filter(d => d.kind === 'dir').sort(byNameDesc).slice(0, 2)) {
    for (const m of (await $.fs.list(`${sessions}/${y.name}`)).filter(d => d.kind === 'dir').sort(byNameDesc).slice(0, 3)) {
      for (const d of (await $.fs.list(`${sessions}/${y.name}/${m.name}`)).filter(x => x.kind === 'dir').sort(byNameDesc)) {
        dayDirs.push(`${sessions}/${y.name}/${m.name}/${d.name}`)
      }
    }
  }
  let best: { path: string; mtimeMs: number; size: number } | undefined
  for (const dir of dayDirs.sort().reverse().slice(0, 14)) {
    for (const f of await $.fs.list(dir)) {
      if (f.kind !== 'file' || !f.name.endsWith('.jsonl')) continue
      if (!best || f.mtimeMs > best.mtimeMs) best = { path: `${dir}/${f.name}`, mtimeMs: f.mtimeMs, size: f.size }
    }
  }
  return best
}

type CodexWindow = {
  used_percent?: number
  window_minutes?: number
  resets_at?: number
  resets_in_seconds?: number
}

function codexLabel(minutes?: number) {
  if (minutes === 300) return 'Limite di 5 ore'
  if (minutes === 10080) return 'Settimanale'
  if (!minutes) return 'Limite'
  return minutes % 1440 === 0 ? `${minutes / 1440} giorni` : `${Math.round(minutes / 60)} ore`
}

function codexLimit(w: CodexWindow, at: number): Limit {
  const resetsAt =
    typeof w.resets_at === 'number'
      ? w.resets_at * 1000
      : typeof w.resets_in_seconds === 'number'
        ? at + w.resets_in_seconds * 1000
        : undefined
  return { label: codexLabel(w.window_minutes), percent: w.used_percent ?? 0, resetsAt }
}

/** The last rate_limits Codex recorded for its own limit, read from the file's tail. */
function parseCodexTail(text: string): Snapshot | undefined {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? ''
    if (!line.includes('"rate_limits"') || !line.includes('"primary":{')) continue
    let row: any
    try {
      row = JSON.parse(line)
    } catch {
      continue // the first line of the tail is cut
    }
    const rl = row?.payload?.rate_limits
    if (!rl || (rl.limit_id && rl.limit_id !== 'codex') || !rl.primary) continue
    const at = Date.parse(row.timestamp) || Date.now()
    const limits = [rl.primary, rl.secondary].filter(Boolean).map((w: CodexWindow) => codexLimit(w, at))
    return { at, limits, note: rl.plan_type ? `piano ${rl.plan_type}` : undefined }
  }
  return undefined
}

async function refreshCodex($: $) {
  const root = await codexHome($)
  if (!root) return
  const file = await newestRollout($, root)
  if (!file) {
    await update($, codexAtom, cur => cur ?? { at: 0, limits: [], note: 'nessun log di Codex trovato' })
    return
  }
  if (file.path === codexSeen.path && file.mtimeMs === codexSeen.mtimeMs) return
  for (const span of [TAIL_BYTES, 4 * 1024 * 1024]) {
    const offset = Math.max(0, file.size - span)
    const text = await $.fs.read(file.path, { offset, length: file.size - offset })
    const snap = parseCodexTail(text)
    if (snap) {
      codexSeen = { path: file.path, mtimeMs: file.mtimeMs }
      await update($, codexAtom, () => snap)
      return
    }
    if (offset === 0) break
  }
  codexSeen = { path: file.path, mtimeMs: file.mtimeMs }
}

// ---------- formatting ----------

const DAYS = ['dom', 'lun', 'mar', 'mer', 'gio', 'ven', 'sab']

function parts(ms: number) {
  try {
    const f = new Intl.DateTimeFormat('it-IT', {
      timeZone: TIME_ZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      weekday: 'short',
    })
    const p: Record<string, string> = {}
    for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value
    return { day: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}`, wd: p.weekday?.replace('.', '') ?? '' }
  } catch {
    const d = new Date(ms)
    const pad = (n: number) => String(n).padStart(2, '0')
    return { day: d.toISOString().slice(0, 10), hm: `${pad(d.getHours())}:${pad(d.getMinutes())}`, wd: DAYS[d.getDay()] }
  }
}

function resetText(resetsAt: number | undefined, now: number) {
  if (!resetsAt) return ''
  if (resetsAt <= now) return 'azzerato'
  const r = parts(resetsAt)
  const when = r.day === parts(now).day ? r.hm : `${r.wd} ${r.hm}`
  const mins = Math.round((resetsAt - now) / 60_000)
  const left =
    mins >= 1440
      ? `${Math.floor(mins / 1440)}g ${Math.floor((mins % 1440) / 60)}h`
      : mins >= 60
        ? `${Math.floor(mins / 60)}h ${mins % 60}m`
        : `${mins}m`
  return `si azzera ${when} (tra ${left})`
}

function ago(at: number, now: number) {
  if (!at) return ''
  const mins = Math.round((now - at) / 60_000)
  if (mins < 1) return 'aggiornato ora'
  if (mins < 60) return `aggiornato ${mins} min fa`
  return `aggiornato alle ${parts(at).hm}`
}

function colorFor(p: number) {
  return p >= 90 ? '#ef4444' : p >= 70 ? '#f59e0b' : '#3b82f6'
}

// ---------- the mod ----------

async function refreshAll($: $) {
  await update($, nowAtom, () => Date.now())
  await pullClaudeFromStore($).catch(() => undefined)
  await refreshCodex($).catch(e => $.ui.log(`usage-limits: Codex non letto: ${String(e)}`))
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'limiti', description: 'Mostra il pannello dei limiti di utilizzo (Claude + Codex)' })
    const { rateLimits } = await $.session.usage()
    if (rateLimits.length > 0) await setClaude($, claudeSnapshot(rateLimits, Date.now()))
    await refreshAll($)
    $.clock.every(TICK_MS, () => refreshAll($))
    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    if (e.rateLimits.length > 0) await setClaude($, claudeSnapshot(e.rateLimits, Date.now()))
    await update($, nowAtom, () => Date.now())
    return next(e)
  })

  on('command.run', { command: 'limiti' }, async $ => {
    await refreshAll($)
    await $.ui.open({ id: PANE, title: TITLE, columns: 44 })
    return { text: 'Pannello dei limiti aperto.' }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Progress } = $.ui.resolve(e)
    const claude = await read($, claudeAtom)
    const codex = await read($, codexAtom)
    const now = (await read($, nowAtom)) || Date.now()

    const section = (name: string, snap: Snapshot | null, empty: string) => (
      <Box flexDirection="column" marginBottom={1}>
        <Text bold>
          {name}
          {snap?.note ? <Text dimColor> · {snap.note}</Text> : ''}
        </Text>
        {!snap || snap.limits.length === 0 ? (
          <Text dimColor>{snap?.note && snap.limits.length === 0 ? '' : empty}</Text>
        ) : (
          snap.limits.map(l => {
            const isReset = l.resetsAt !== undefined && l.resetsAt <= now
            const pct = isReset ? 0 : l.percent
            return (
              <Box flexDirection="column" marginTop={1}>
                <Text>
                  {l.label}  <Text bold color={colorFor(pct)}>{Math.round(pct)}%</Text>
                </Text>
                <Progress label={l.label} value={pct} max={100} valueText={`${Math.round(pct)}%`} color={colorFor(pct)} />
                <Text dimColor>{resetText(l.resetsAt, now)}</Text>
              </Box>
            )
          })
        )}
        {snap && snap.at ? <Text dimColor>{ago(snap.at, now)}</Text> : ''}
      </Box>
    )

    return (
      <Box flexDirection="column">
        {section('Claude', claude, 'In attesa della prima risposta di Claude…')}
        {section('Codex', codex, 'Nessun dato: usa Codex almeno una volta.')}
      </Box>
    )
  })
}
