// Notices when Claude Code is working on this computer.
// Claude Code writes each session's log under ~/.claude/projects while it works (terminal, desktop app,
// VS Code alike). We only watch WHEN those files change; their content is never read.
const fs = require('fs')
const os = require('os')
const path = require('path')

const DIR = path.join(os.homedir(), '.claude', 'projects')
// Claude counts as working if a session file changed within this window.
// It writes after every step, so 2 minutes covers a long single answer too.
const WINDOW_MS = 2 * 60 * 1000

let lastChange = 0
let watcher = null
let lastScan = 0

function newestChange() {
  // Fallback scan (used at start and if watching is not possible): newest .jsonl modification time.
  let newest = 0
  try {
    for (const proj of fs.readdirSync(DIR, { withFileTypes: true })) {
      if (!proj.isDirectory()) continue
      const p = path.join(DIR, proj.name)
      for (const f of fs.readdirSync(p)) {
        if (!f.endsWith('.jsonl')) continue
        try { newest = Math.max(newest, fs.statSync(path.join(p, f)).mtimeMs) } catch { /* file vanished */ }
      }
    }
  } catch { /* no Claude Code on this computer */ }
  return newest
}

function start() {
  lastChange = newestChange()
  try {
    watcher = fs.watch(DIR, { recursive: true }, (_ev, name) => { if (name && name.endsWith('.jsonl')) lastChange = Date.now() })
    watcher.on('error', () => { watcher = null })
  } catch { watcher = null }
}

// Time Claude was last seen working (ms), or 0.
function lastActive() {
  // No live watch: scan instead, but at most once a minute (the full folder walk is the costly part).
  if (!watcher && Date.now() - lastScan > 60 * 1000) { lastScan = Date.now(); lastChange = Math.max(lastChange, newestChange()) }
  return lastChange
}

// Guard against a script that only touches the session files: Claude Code must really be running
// (Claude desktop app / CLI, or an editor that hosts it: VS Code, Cursor, Windsurf, JetBrains).
const HOSTS = /claude|^code$|^code - insiders$|cursor|windsurf|idea|pycharm|webstorm|rider|^node$/
function claudeRunning() {
  const names = require('./watch').running()
  if (!names.size) return true // list not read yet: don't hold it against the person
  for (const n of names) if (HOSTS.test(n)) return true
  return false
}

const isWorking = (now = Date.now()) => now - lastActive() < WINDOW_MS && claudeRunning()

module.exports = { start, lastActive, isWorking }
