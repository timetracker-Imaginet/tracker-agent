// Unproductive sites/apps. Combines:
//   - the app in front (watch.js) and its window title,
//   - reports from the browser extension (active tab site, sites visible on screen, videos playing),
// matches them against the admin's rules, and every minute reports ONLY the matches (name + seconds).
// Nothing else (other sites, titles, content) ever leaves the computer.
const http = require('http')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const watch = require('./watch')

const PORT = 47821            // local only (127.0.0.1); the browser extension posts here
const SAMPLE_MS = 3000
let rules = []                 // [{ kind: 'site'|'app', pattern, label }]
let ext = { at: 0, data: null }
let minute = {}                // label -> { kind, secs, how }
let rulesFile = null

const hostMatch = (host, pattern) => host === pattern || host.endsWith('.' + pattern)
// The extension reports on every tab/window change and at least every 30 s (browsers pause extensions in between).
const extFresh = () => Date.now() - ext.at < 45000

// Local link for the extension. Only Chrome / Edge extension pages may call it (checked by Origin).
function startServer() {
  const srv = http.createServer((req, res) => {
    const origin = req.headers.origin || ''
    const okOrigin = /^chrome-extension:\/\/[a-p]{32}$/.test(origin) || /^extension:\/\//.test(origin)
    res.setHeader('Access-Control-Allow-Origin', okOrigin ? origin : 'null')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end() }
    if (req.method !== 'POST' || req.url !== '/ext' || !okOrigin) { res.writeHead(404); return res.end() }
    let body = ''
    req.on('data', d => { body += d; if (body.length > 20000) req.destroy() })
    req.on('end', () => {
      try {
        const d = JSON.parse(body)
        const clean = a => (Array.isArray(a) ? a : []).map(x => String(x).toLowerCase().slice(0, 190)).slice(0, 50)
        ext = { at: Date.now(), data: { browser: d.browser === 'edge' ? 'edge' : 'chrome', active: d.active ? { host: String(d.active.host || '').toLowerCase(), playing: !!d.active.playing } : null,
          // Older extensions (0.1.0) do not send this: undefined = unknown, never treated as a private window.
          seesFront: typeof d.seesFront === 'boolean' ? d.seesFront : undefined,
          visible: clean(d.visible), playing: clean(d.playing) } }
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}')
      } catch { res.writeHead(400); res.end() }
    })
  })
  srv.on('error', () => setTimeout(startServer, 30000)) // port busy: try again later
  srv.listen(PORT, '127.0.0.1')
}

// One sample every 3 s: what flagged things are in use right now, and how.
function sample() {
  const now = {}
  const put = (r, how) => {
    const rank = { active: 3, playing: 2, visible: 1 }
    if (!now[r.label] || rank[how] > rank[now[r.label].how]) now[r.label] = { kind: r.kind, how }
  }
  const f = watch.front()
  const frontFresh = Date.now() - f.at < 15000
  // Programs (games, players) only count while in front: a game sitting minimised is not being used.
  if (frontFresh) for (const r of rules) if (r.kind === 'app' && f.app.includes(r.pattern)) put(r, 'active')

  const browser = watch.browserInFront()
  const byTitle = () => {
    // Fall back to the window title ("Funny cats - YouTube - Google Chrome").
    // Whole words only, and never a 1–3 letter name on its own: "x" (x.com) used to match any title with an x in it.
    const title = ` ${f.title.toLowerCase().replace(/[^a-z0-9.]+/g, ' ')} `
    const word = w => w.length >= 4 && title.includes(` ${w} `)
    for (const r of rules) {
      if (r.kind !== 'site') continue
      const base = r.pattern.split('.')[0]
      const label = r.label.toLowerCase().replace(/[^a-z0-9.]+/g, ' ').trim()
      if (title.includes(` ${r.pattern} `) || word(base) || (label.length >= 4 && title.includes(` ${label} `))) put(r, 'active')
    }
  }
  if (extFresh()) {
    const d = ext.data
    for (const r of rules) {
      if (r.kind !== 'site') continue
      if (browser && d.active && hostMatch(d.active.host, r.pattern)) put(r, 'active')
      if (d.playing.some(h => hostMatch(h, r.pattern))) put(r, 'playing')         // video playing, muted or not
      if (d.visible.some(h => hostMatch(h, r.pattern))) put(r, 'visible')         // on screen (split screen / 2nd monitor)
    }
    // Chrome/Edge in front, but the extension cannot see ANY focused window: a private (incognito /
    // InPrivate) window, where extensions are blind. "No site" alone is not enough: Chrome's own pages
    // (extensions, settings, new tab) also have no site, and were wrongly counted as incognito.
    if ((browser === 'chrome' || browser === 'edge') && frontFresh && d.seesFront === false) {
      byTitle()
      put({ kind: 'site', label: 'Private browsing (incognito)' }, 'active')
    }
  } else if (browser && frontFresh) {
    byTitle()
  }
  // The title itself says so (works even without the extension).
  if (browser && frontFresh && /incognito|inprivate|private browsing/i.test(f.title)) put({ kind: 'site', label: 'Private browsing (incognito)' }, 'active')
  for (const [label, v] of Object.entries(now)) {
    const m = (minute[label] ||= { kind: v.kind, secs: 0, how: v.how })
    m.secs = Math.min(60, m.secs + SAMPLE_MS / 1000)
    if ({ active: 3, playing: 2, visible: 1 }[v.how] > { active: 3, playing: 2, visible: 1 }[m.how]) m.how = v.how
  }
}

// Every minute: one 'flagged_use' event per thing used for 30 s or more in that minute.
function flushMinute(enqueue) {
  const at = new Date().toISOString()
  for (const [label, m] of Object.entries(minute)) {
    if (m.secs >= 30) enqueue({ id: crypto.randomUUID(), type: 'flagged_use', at, detail: { label, kind: m.kind, how: m.how, secs: Math.round(m.secs) } })
  }
  minute = {}
}

// Small signals for the heartbeat: which browser is in front, and whether its extension is reporting.
function signals() {
  const b = watch.browserInFront()
  return { browser: b, ext: b === 'chrome' || b === 'edge' ? extFresh() : undefined }
}

async function loadRules(sync) {
  try {
    const r = await sync.rules()
    if (r?.rules) { rules = r.rules; fs.writeFileSync(rulesFile, JSON.stringify(rules)) }
  } catch { /* keep the last list */ }
}

function start({ sync, enqueue, dataDir }) {
  rulesFile = path.join(dataDir, 'rules.json')
  try { rules = JSON.parse(fs.readFileSync(rulesFile, 'utf8')) } catch { rules = [] }
  watch.start()
  startServer()
  loadRules(sync)
  setInterval(() => loadRules(sync), 60 * 60 * 1000) // new rules from the admin within an hour
  setInterval(sample, SAMPLE_MS)
  setInterval(() => flushMinute(enqueue), 60 * 1000)
}

module.exports = { start, signals, stop: watch.stop, reloadRules: loadRules, _test: { sample, flushMinute, setRules: r => { rules = r } } }
