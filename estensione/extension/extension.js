// "Limiti di utilizzo": compact card with Claude's limits (top) and Codex's (bottom).
// Claude's figures come from ~/.claude/usage-limits.json, written by the Claude Code
// mod "usage-limits" at every Claude response. Codex's come from the rollout logs
// Codex writes under ~/.codex/sessions.
const vscode = require('vscode')
const fs = require('fs')
const path = require('path')
const os = require('os')

const REFRESH_MS = 30_000
const TAIL_BYTES = 512 * 1024

const home = os.homedir()
const CLAUDE_FILE = path.join(home, '.claude', 'usage-limits.json')
const CODEX_HOME = process.env.CODEX_HOME || path.join(home, '.codex')

// ---------- data ----------

function readClaude() {
  try {
    const data = JSON.parse(fs.readFileSync(CLAUDE_FILE, 'utf8'))
    return data && data.claude && Array.isArray(data.claude.limits) ? data.claude : null
  } catch {
    return null
  }
}

const dirsDesc = dir => {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => d.name)
      .sort()
      .reverse()
  } catch {
    return []
  }
}

// The most recently written sessions first.
function recentRollouts() {
  const sessions = path.join(CODEX_HOME, 'sessions')
  const days = []
  for (const y of dirsDesc(sessions).slice(0, 2))
    for (const m of dirsDesc(path.join(sessions, y)).slice(0, 3))
      for (const d of dirsDesc(path.join(sessions, y, m))) days.push(path.join(sessions, y, m, d))
  const found = []
  for (const dir of days.sort().reverse().slice(0, 14)) {
    let names = []
    try {
      names = fs.readdirSync(dir)
    } catch {
      continue
    }
    for (const n of names) {
      if (!n.endsWith('.jsonl')) continue
      const p = path.join(dir, n)
      try {
        const st = fs.statSync(p)
        found.push({ path: p, mtimeMs: st.mtimeMs, size: st.size })
      } catch {}
    }
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 8)
}

function readTail(file, size, span) {
  const start = Math.max(0, size - span)
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.alloc(size - start)
    fs.readSync(fd, buf, 0, buf.length, start)
    return { text: buf.toString('utf8'), isWhole: start === 0 }
  } finally {
    fs.closeSync(fd)
  }
}

function codexLabel(min) {
  if (min === 300) return 'Limite di 5 ore'
  if (min === 10080) return 'Settimanale'
  if (!min) return 'Limite'
  return min % 1440 === 0 ? `${min / 1440} giorni` : `${Math.round(min / 60)} ore`
}

function parseCodex(text) {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line.includes('"rate_limits"') || !line.includes('"primary":{')) continue
    let row
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    const rl = row && row.payload && row.payload.rate_limits
    if (!rl || (rl.limit_id && rl.limit_id !== 'codex') || !rl.primary) continue
    const at = Date.parse(row.timestamp) || Date.now()
    const limits = [rl.primary, rl.secondary].filter(Boolean).map(w => ({
      label: codexLabel(w.window_minutes),
      percent: w.used_percent || 0,
      resetsAt:
        typeof w.resets_at === 'number'
          ? w.resets_at * 1000
          : typeof w.resets_in_seconds === 'number'
            ? at + w.resets_in_seconds * 1000
            : undefined,
    }))
    return { at, limits, note: rl.plan_type ? rl.plan_type : undefined }
  }
  return null
}

const codexCache = new Map()

function readRollout(file) {
  const known = codexCache.get(file.path)
  if (known && known.mtimeMs === file.mtimeMs) return known.snap
  let snap = null
  for (const span of [TAIL_BYTES, 8 * 1024 * 1024]) {
    try {
      const { text, isWhole } = readTail(file.path, file.size, span)
      snap = parseCodex(text)
      if (snap || isWhole) break
    } catch {
      break
    }
  }
  codexCache.set(file.path, { mtimeMs: file.mtimeMs, snap })
  return snap
}

// A new Codex session has no limits until its first answer: fall back to the previous ones.
function readCodex() {
  for (const file of recentRollouts()) {
    const snap = readRollout(file)
    if (snap) return snap
  }
  return null
}

// ---------- Gemini (Antigravity's local language server) ----------
// Antigravity writes ~/.gemini/antigravity/daemon/hub_<port>.json with the local
// server's port and CSRF token; GetUserStatus answers each model's quota.

const http = require('http')
const GEMINI_DAEMON = path.join(home, '.gemini', 'antigravity', 'daemon')
const GEMINI_EVERY_MS = 60_000

function postJson(port, token, route, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: route,
        method: 'POST',
        timeout: 5000,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
          'Connect-Protocol-Version': '1',
          'X-Codeium-Csrf-Token': token,
        },
      },
      res => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', c => (text += c))
        res.on('end', () => (res.statusCode === 200 ? resolve(text) : reject(new Error(`HTTP ${res.statusCode}`))))
      },
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end(data)
  })
}

function geminiSnapshot(status) {
  const us = status && status.userStatus
  if (!us) return null
  const configs = (us.cascadeModelConfigData && us.cascadeModelConfigData.clientModelConfigs) || []
  const groups = new Map()
  for (const m of configs) {
    const q = m.quotaInfo
    // proto3 JSON leaves 0 out: a reset time with no fraction is an exhausted quota.
    if (!q || (q.remainingFraction === undefined && !q.resetTime)) continue
    const remaining = typeof q.remainingFraction === 'number' ? q.remainingFraction : 0
    const label = String(m.label || m.modelOrAlias || 'Modello').replace(/\s*\([^)]*\)\s*$/, '')
    const key = `${label}|${remaining}|${q.resetTime || ''}`
    if (!groups.has(key))
      groups.set(key, {
        label,
        percent: Math.round((1 - remaining) * 1000) / 10,
        resetsAt: q.resetTime ? Date.parse(q.resetTime) : undefined,
      })
  }
  const plan = us.planStatus && us.planStatus.planInfo && us.planStatus.planInfo.planName
  return { at: Date.now(), limits: [...groups.values()], note: plan || undefined }
}

let geminiSnap = null
let geminiBusy = false

async function pollGemini() {
  if (geminiBusy) return
  geminiBusy = true
  try {
    let hubs = []
    try {
      hubs = fs
        .readdirSync(GEMINI_DAEMON)
        .filter(n => /^hub_\d+\.json$/.test(n))
        .map(n => ({ p: path.join(GEMINI_DAEMON, n), t: fs.statSync(path.join(GEMINI_DAEMON, n)).mtimeMs }))
        .sort((a, b) => b.t - a.t)
        .slice(0, 5)
    } catch {}
    for (const h of hubs) {
      try {
        const hub = JSON.parse(fs.readFileSync(h.p, 'utf8'))
        if (!hub.httpPort || !hub.csrfToken) continue
        const text = await postJson(hub.httpPort, hub.csrfToken, '/exa.language_server_pb.LanguageServerService/GetUserStatus', {
          metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'it' },
        })
        const snap = geminiSnapshot(JSON.parse(text))
        if (snap) {
          geminiSnap = snap
          return
        }
      } catch {}
    }
  } finally {
    geminiBusy = false
  }
}

// ---------- formatting ----------

const pad = n => String(n).padStart(2, '0')
const hm = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`
const DAYS = ['dom', 'lun', 'mar', 'mer', 'gio', 'ven', 'sab']

function resetText(resetsAt, now) {
  if (!resetsAt) return ''
  if (resetsAt <= now) return 'Azzerato'
  const d = new Date(resetsAt)
  const isToday = d.toDateString() === new Date(now).toDateString()
  return isToday ? `Si azzera alle ${hm(d)}` : `Si azzera ${DAYS[d.getDay()]} ${hm(d)}`
}

function leftText(resetsAt, now) {
  if (!resetsAt || resetsAt <= now) return ''
  const m = Math.round((resetsAt - now) / 60000)
  if (m >= 1440) return `tra ${Math.floor(m / 1440)}g ${Math.floor((m % 1440) / 60)}h`
  if (m >= 60) return `tra ${Math.floor(m / 60)}h ${m % 60}m`
  return `tra ${m}m`
}

function agoText(at, now) {
  if (!at) return ''
  const m = Math.round((now - at) / 60000)
  if (m < 1) return 'aggiornato ora'
  if (m < 60) return `aggiornato ${m} min fa`
  const d = new Date(at)
  const isToday = d.toDateString() === new Date(now).toDateString()
  return `aggiornato ${isToday ? 'alle' : DAYS[d.getDay()]} ${hm(d)}`
}

const effective = (l, now) => (l.resetsAt && l.resetsAt <= now ? 0 : l.percent)
const barColor = p => (p >= 90 ? '#e5534b' : p >= 70 ? '#d29922' : '#3b82f6')
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])

function section(title, snap, empty, now) {
  const rows =
    snap && snap.limits.length
      ? snap.limits
          .map(l => {
            const p = effective(l, now)
            return `<div class="row">
  <div class="line"><span class="lbl">${esc(l.label)}</span><span class="rt" title="${esc(leftText(l.resetsAt, now))}">${esc(resetText(l.resetsAt, now))}<b style="color:${p >= 70 ? barColor(p) : 'inherit'}">${Math.round(p)}%</b></span></div>
  <div class="track"><div class="fill" style="width:${Math.min(100, Math.max(0, p))}%;background:${barColor(p)}"></div></div>
</div>`
          })
          .join('')
      : `<div class="empty">${esc(empty)}</div>`
  const head = `<div class="head"><span>${esc(title)}${snap && snap.note ? ' · ' + esc(snap.note) : ''}</span><span class="ago">${snap ? esc(agoText(snap.at, now)) : ''}</span></div>`
  return `<div class="card">${head}${rows}</div>`
}

function html(claude, codex, gemini) {
  const now = Date.now()
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>
  html { height: 100%; }
  /* The cards sit at the bottom of the sidebar, as close to the lower-left corner as possible. */
  body { margin: 0; padding: 6px 8px 8px; box-sizing: border-box; min-height: 100%; display: flex; flex-direction: column; justify-content: flex-end;
         font-family: var(--vscode-font-family); font-size: 12px; color: var(--vscode-foreground); }
  .card { border: 1px solid var(--vscode-widget-border, rgba(128,128,128,.25)); border-radius: 8px; padding: 8px 10px 6px; margin-top: 8px;
          background: var(--vscode-editorWidget-background, rgba(128,128,128,.06)); }
  .head { display: flex; justify-content: space-between; color: var(--vscode-descriptionForeground); margin-bottom: 6px; font-size: 11.5px; }
  .head span:first-child { color: var(--vscode-foreground); font-weight: 600; }
  .ago { font-size: 10.5px; }
  .row { margin: 6px 0 8px; }
  .line { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; white-space: nowrap; }
  .lbl { overflow: hidden; text-overflow: ellipsis; }
  .rt { color: var(--vscode-descriptionForeground); }
  .rt b { font-weight: 500; margin-left: 10px; color: var(--vscode-descriptionForeground); }
  .track { height: 4px; border-radius: 2px; background: rgba(128,128,128,.28); margin-top: 5px; overflow: hidden; }
  .fill { height: 100%; border-radius: 2px; }
  .empty { color: var(--vscode-descriptionForeground); font-style: italic; margin: 4px 0 6px; }
</style></head><body>
${section('Claude', claude, 'In attesa della prima risposta di Claude…', now)}
${section('Codex', codex, 'Nessun dato: usa Codex almeno una volta.', now)}
${section('Gemini', gemini, 'Nessun dato: Antigravity non ha risposto.', now)}
</body></html>`
}

function statusText(claude, codex, gemini, now) {
  const first = s => (s && s.limits.length ? `${Math.round(effective(s.limits[0], now))}%` : '–')
  const most = s => (s && s.limits.length ? `${Math.round(Math.max(...s.limits.map(l => effective(l, now))))}%` : '–')
  return `$(pulse) Claude ${first(claude)} · Codex ${first(codex)} · Gemini ${most(gemini)}`
}

function tooltip(claude, codex, gemini, now) {
  const md = new vscode.MarkdownString()
  const part = (name, s) => {
    md.appendMarkdown(`**${name}**${s && s.note ? ` · ${s.note}` : ''}\n\n`)
    if (!s || !s.limits.length) return md.appendMarkdown('_nessun dato_\n\n')
    for (const l of s.limits)
      md.appendMarkdown(`${l.label}: ${Math.round(effective(l, now))}% — ${resetText(l.resetsAt, now)}\n\n`)
  }
  part('Claude', claude)
  part('Codex', codex)
  part('Gemini', gemini)
  return md
}

// ---------- extension ----------

function activate(context) {
  let view = null
  const item = vscode.window.createStatusBarItem('limitiUtilizzo.status', vscode.StatusBarAlignment.Left, 1000)
  item.name = 'Limiti di utilizzo'
  item.command = 'limitiUtilizzo.show'
  item.show()
  context.subscriptions.push(item)

  const refresh = () => {
    const now = Date.now()
    const claude = readClaude()
    let codex = null
    try {
      codex = readCodex()
    } catch {}
    const gemini = geminiSnap
    item.text = statusText(claude, codex, gemini, now)
    item.tooltip = tooltip(claude, codex, gemini, now)
    const worst = Math.max(0, ...[claude, codex, gemini].flatMap(s => (s ? s.limits.map(l => effective(l, now)) : [])))
    item.backgroundColor =
      worst >= 90
        ? new vscode.ThemeColor('statusBarItem.errorBackground')
        : worst >= 70
          ? new vscode.ThemeColor('statusBarItem.warningBackground')
          : undefined
    if (view) view.webview.html = html(claude, codex, gemini)
  }
  const refreshGemini = () => pollGemini().then(refresh, () => undefined)

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('limitiUtilizzo.view', {
      resolveWebviewView(v) {
        view = v
        v.webview.options = { enableScripts: false }
        v.onDidDispose(() => (view = null))
        v.onDidChangeVisibility(() => v.visible && refresh())
        refresh()
      },
    }),
    vscode.commands.registerCommand('limitiUtilizzo.refresh', () => (refresh(), refreshGemini())),
    vscode.commands.registerCommand('limitiUtilizzo.show', () => vscode.commands.executeCommand('limitiUtilizzo.view.focus')),
  )

  const timer = setInterval(refresh, REFRESH_MS)
  const geminiTimer = setInterval(refreshGemini, GEMINI_EVERY_MS)
  context.subscriptions.push({ dispose: () => (clearInterval(timer), clearInterval(geminiTimer)) })
  refreshGemini()
  // At startup Antigravity's server may answer a few seconds after this extension.
  const early = [3_000, 8_000, 20_000].map(ms => setTimeout(() => geminiSnap || refreshGemini(), ms))
  context.subscriptions.push({ dispose: () => early.forEach(clearTimeout) })

  // Redraw as soon as Claude writes new figures.
  try {
    fs.mkdirSync(path.dirname(CLAUDE_FILE), { recursive: true })
    const watcher = fs.watch(path.dirname(CLAUDE_FILE), (_, name) => {
      if (name === path.basename(CLAUDE_FILE)) setTimeout(refresh, 200)
    })
    context.subscriptions.push({ dispose: () => watcher.close() })
  } catch {}

  refresh()
}

function deactivate() {}

module.exports = { activate, deactivate }
