// Time Tracker desktop agent.
// Notices system activity (start, sleep/wake, lock/unlock, idle, shutdown), keeps a local log,
// and sends every event to the tracker server. Events wait on disk while the server can't be reached.
const { app, BrowserWindow, Tray, Menu, nativeImage, powerMonitor, ipcMain, shell, screen } = require('electron')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const WebSocket = require('ws')

// One fixed data folder (sign-in, waiting events, log) for the test build and the installed app alike.
app.setPath('userData', path.join(app.getPath('appData'), 'time-tracker-agent'))
const sync = require('./sync') // reads its files from userData, so it is loaded after the line above
const claude = require('./claude')
const usage = require('./usage')
const location = require('./location')
let locHooks = null, locWin = null

// One-time "allow location?" window (shown only if the computer's location is off, and only once).
function askLocation() {
  if (locWin && !locWin.isDestroyed()) return locWin.focus()
  locWin = new BrowserWindow({
    width: 440, height: 330, resizable: false, minimizable: false, maximizable: false, title: 'Time Tracker – location',
    autoHideMenuBar: true, backgroundColor: '#07060B', alwaysOnTop: true,
    icon: path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  })
  locWin.loadFile('locask.html')
  locWin.on('closed', () => { locWin = null })
}

// Check-in greeting (design: Time-Tracker-web/design/agent-greeting-popup.html). A small card slides in at the
// bottom-right and closes itself after 10 s.
//   first start / wake / unlock of the day  → "Good morning, Hema · You're checked in at 09:02"
//   PC started again later the same day     → "Welcome back · Tracking resumed"
//   server not reachable                    → same greeting, "saved offline"
// TESTING: agent-config.json test.greetEveryTime = true shows it on every start / wake / unlock.
let greetWin = null
async function greet(trigger = 'start') {
  const device = sync.loadDevice()
  if (!device || (greetWin && !greetWin.isDestroyed())) return
  if (loadPending().length) return // the break question comes first; greet() runs again once it is answered
  const file = path.join(app.getPath('userData'), 'greeted.json')
  const day = new Date().toLocaleDateString('en-CA')
  let last = ''
  try { last = JSON.parse(fs.readFileSync(file, 'utf8')).day } catch { /* never greeted */ }
  const firstToday = last !== day
  // Later in the day: only a real PC start (agent started at sign-in) says "welcome back"; wake/unlock stays quiet.
  if (!firstToday && !TEST.greetEveryTime && !(trigger === 'start' && HIDDEN)) return
  try { fs.writeFileSync(file, JSON.stringify({ day })) } catch { /* shown again next time, harmless */ }

  const t = await sync.today() // null when the server can't be reached
  const mode = !t ? 'off' : firstToday ? 'first' : 'back'
  // The server may not have this PC's Wi-Fi yet (the first location read comes later), so check it here:
  // on an office Wi-Fi the place is the office, whatever the server guessed from the internet address.
  let place = t?.place || ''
  try {
    const wifi = (await location.wifiName() || '').toLowerCase()
    if (wifi && (await sync.officeWifi()).includes(wifi)) place = /office/i.test(place) ? place : 'Office'
  } catch { /* keep the server's place */ }
  const query = { mode, name: device.user?.name || '', at: t?.firstIn || new Date().toISOString(), place, worked: String(t?.workMinutes || 0) }

  // Start inside whatever screen this is (Windows or Mac, any size/scaling); greet-resize then fits it to the card.
  const area = screen.getPrimaryDisplay().workArea, W = Math.min(384, area.width - 20), H = Math.min(252, area.height - 20)
  greetWin = new BrowserWindow({
    width: W, height: H, x: area.x + area.width - W - 10, y: area.y + area.height - H - 10,
    frame: false, transparent: true, resizable: false, minimizable: false, maximizable: false, skipTaskbar: true,
    alwaysOnTop: true, focusable: true, show: false, title: 'Time Tracker',
    icon: path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  })
  greetWin.setIgnoreMouseEvents(true, { forward: true }) // transparent area must not block clicks to the desktop behind it
  greetWin.loadFile('greet.html', { query })
  greetWin.once('ready-to-show', () => greetWin.showInactive()) // don't steal the keyboard from what the person is doing
  greetWin.on('closed', () => { greetWin = null })
}

// Started by Windows at sign-in or by the restart task: stay in the tray, don't pop the window up.
const HIDDEN = process.argv.includes('--hidden')
// Run by the uninstaller (not on updates): report the removal to the server, then exit.
const UNINSTALLING = process.argv.includes('--uninstalling')

// Every setting (server, idle time-out, break question, project gate, office hours…) lives in
// agent-config.json, read through config.js: "use": "live" or "local" picks the block.
const CFG = require('./config')
const TEST = { greetEveryTime: CFG.greetEveryTime, gateAlways: CFG.projectGateAlways, updateEveryStart: CFG.updateEveryStart }

// Idle grace in seconds: no activity for this long = idle, counted from when activity stopped.
const IDLE_SECONDS = Number(process.env.IDLE_SECONDS) || CFG.idleMinutes * 60
const IDLE_CHECK_MS = 10 * 1000
const HEARTBEAT_MS = CFG.heartbeatSeconds * 1000
const SEND_MS = CFG.sendSeconds * 1000
// Breaks of at least this long (idle, locked, sleep or PC off) must be explained when the person is back:
// a full-screen question they cannot skip or close. Shorter breaks are only recorded.
const BREAK_ASK_SECONDS = Number(process.env.BREAK_ASK_SECONDS) || CFG.breakAskMinutes * 60
const REASONS = ['lunch', 'tea', 'personal', 'meeting', 'client_call', 'training', 'office_event', 'pc_issue', 'other']

// "Start your project" enforcement: no one works without a project/ticket timer running.
// Checked every ACTIVE_WORK_MS. The compulsory gate only appears after GATE_GRACE (a short grace, so moving
// between tasks doesn't nag), and only during office hours. The widget warns immediately, without the grace.
const ACTIVE_WORK_MS = CFG.projectCheckSeconds * 1000
const GATE_GRACE_MS = Number(process.env.GATE_GRACE_SECONDS) * 1000 || CFG.projectGateGraceMinutes * 60 * 1000
const OFFICE_START = CFG.officeStartHour, OFFICE_END = CFG.officeEndHour // projectGateAlways ignores the clock
// After this long on the SAME project/ticket, a small toast asks if they're still on it.
const PROJECT_NUDGE_SECS = CFG.projectReminderMinutes * 60
// Claude working with nobody touching the PC: after PRESENCE_ASK_MS ask "Are you there?"; unanswered after
// PRESENCE_ANSWER_MS → idle, back-dated to the last input / "I'm here" (Claude alone can't run up a whole day).
const PRESENCE_ASK_MS = CFG.presenceAskMinutes * 60 * 1000
const PRESENCE_ANSWER_MS = CFG.presenceAnswerMinutes * 60 * 1000

// Only one agent per computer. The restart task starts a copy every 5 minutes "just in case": that copy must
// stop IMMEDIATELY. app.quit() is not enough (it still runs the start-up code below and writes to the same files),
// so exit at once.
if (!app.requestSingleInstanceLock() && !UNINSTALLING) app.exit(0)

let tray, win, logFile, idle = false
let awaySince = null, locked = false // break-question state; open questions live in pending-asks.json
let aw = null // latest active-work { working, kind, name }; null = unknown (server unreachable → fail open)
let gateWin = null, noProjectSince = null
let gateDoneDay = null // the start-a-task card is shown once a day; after a timer has run, only the widget warns
let toastWin = null, projNudge = { name: null, nudged: 0 }
let presence = null, presenceWin = null, lastHere = 0, presenceIdle = false // "Are you there?" state
let askWins = []
let status = { ok: true, waiting: 0, error: '', lastSent: null }
const events = [] // shown in the window (heartbeats are not shown)

// Event names as the server knows them, and how they are shown.
const LABELS = {
  agent_start: 'Agent started', agent_quit: 'Agent closed', agent_installed: 'Agent installed / updated',
  suspend: 'Sleep', resume: 'Wake', lock: 'Screen locked', unlock: 'Screen unlocked',
  idle_start: 'Idle started', idle_end: 'Back to work', shutdown: 'Shutdown / sign-out',
  break_reason: 'Break reason given',
  presence_asked: 'Asked "Are you there?"', presence_confirmed: 'Confirmed present',
  presence_missed: 'No answer → idle', presence_dismissed: '"Are you there?" closed',
  agent_update_available: 'Update found', agent_update_ready: 'Update ready (installs on restart)',
}
const AWAY = ['suspend', 'lock', 'idle_start', 'shutdown']

function record(type, detail) {
  const e = { id: crypto.randomUUID(), type, at: new Date().toISOString(), ...(detail ? { detail } : {}) }
  sync.enqueue(e)
  if (type === 'heartbeat') return
  trackBreak(type, e)
  const shown = { ...e, label: LABELS[type] || type }
  events.push(shown)
  if (events.length > 500) events.shift()
  try { fs.appendFileSync(logFile, JSON.stringify(shown) + '\n') } catch { /* log is best effort */ }
  send('event', shown)
  updateTray()
  pushWidget()
  sendNow()
}

async function sendNow() {
  const r = await sync.flush()
  status = { ok: r.ok, waiting: r.waiting, error: r.error || '', lastSent: r.ok ? new Date().toISOString() : status.lastSent }
  if (r.signedOut) reflectSignedOut() // debounced: one unreadable sign-in file used to drop the widget for the rest of the day
  send('status', publicState())
  pushWidget()
  if (r.ok) refreshToday()
}

// Today's totals from the server, for the timer ring and day strip in the window.
let todayData = null, todayAt = 0
// Signed out / another person signed in: never show the previous person's day, not even for a few seconds.
const EMPTY_DAY = { workMinutes: 0, breakMinutes: 0, idleMinutes: 0, status: 'away', pieces: [], projects: [] }
function resetToday() {
  todayData = null; todayAt = 0
  send('today', EMPTY_DAY); pushWidget()
}
async function refreshToday(force) {
  if (!force && Date.now() - todayAt < 15 * 1000) return // at most every 15 s
  todayAt = Date.now()
  const t = await sync.today()
  reflectSignedOut()
  if (t) { todayData = t; send('today', t); pushWidget() }
}

// Remembers when the person went away; when they are back (and the screen is unlocked)
// after a long enough break, asks what it was.
function trackBreak(type, e) {
  if (type === 'lock') locked = true
  if (type === 'unlock') locked = false
  if (['lock', 'suspend', 'idle_start'].includes(type) && !awaySince) {
    awaySince = type === 'idle_start' && e.detail?.idleSince ? Date.parse(e.detail.idleSince) : Date.parse(e.at)
  }
  // Claude started working again while the person is away: that is work, but nobody is back to ask.
  if (type === 'idle_end' && e.detail?.by === 'claude') { awaySince = null; return }
  if ((type === 'unlock' || type === 'resume') && locHooks) locHooks.onResume() // check-in: note the place again
  if (['lock', 'suspend', 'shutdown'].includes(type) && locHooks) locHooks.onAway() // check-out: capture the place as they leave
  if (['unlock', 'resume', 'idle_end'].includes(type) && awaySince && !locked) {
    const from = awaySince, to = Date.parse(e.at)
    awaySince = null
    if (to - from >= BREAK_ASK_SECONDS * 1000) addQuestion(from, to)
  }
}

// A break is something to explain only within ONE day: away overnight / over a weekend (e.g. locked at 7 PM
// Friday, back 11 AM Monday) is off-hours, not a break — never ask about it.
const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString()
const isAskable = q => sameDay(Date.parse(q.from), Date.parse(q.to))

// ---- Long-break questions: saved on disk, so killing or restarting the agent doesn't skip them ----
const pendingFile = () => path.join(app.getPath('userData'), 'pending-asks.json')
function loadPending() { try { return JSON.parse(fs.readFileSync(pendingFile(), 'utf8')).filter(isAskable) } catch { return [] } }
function savePending(list) { try { fs.writeFileSync(pendingFile(), JSON.stringify(list)) } catch { /* retried on next change */ } }

function addQuestion(from, to) {
  if (!sync.loadDevice()) return // not signed in: nothing is tracked for anyone yet
  if (!sameDay(from, to)) return // spans a night: off-hours, not a break
  const list = loadPending()
  list.push({ id: crypto.randomUUID(), from: new Date(from).toISOString(), to: new Date(to).toISOString() })
  savePending(list)
  showQuestion()
}

// PC was off or the agent was not running: on start, a gap of the same office day counts as a break too.
const aliveFile = () => path.join(app.getPath('userData'), 'last-alive.json')
function markAlive() { try { fs.writeFileSync(aliveFile(), JSON.stringify({ at: Date.now() })) } catch { /* best effort */ } }
function checkGapOnStart() {
  try {
    const { at } = JSON.parse(fs.readFileSync(aliveFile(), 'utf8'))
    const now = Date.now()
    if (sameDay(at, now) && now - at >= BREAK_ASK_SECONDS * 1000) addQuestion(at, now)
  } catch { /* first start */ }
}

// Full-screen question on every monitor. It cannot be closed, minimised or skipped;
// it stays on top and takes focus back until the first open question is answered.
function showQuestion() {
  if (!loadPending().length) return closeQuestion()
  if (askWins.length) { askWins.forEach(w => !w.isDestroyed() && w.webContents.send('ask-refresh')); return }
  const primary = screen.getPrimaryDisplay()
  for (const d of screen.getAllDisplays()) {
    const main = d.id === primary.id
    const w = new BrowserWindow({
      ...d.bounds, frame: false, resizable: false, movable: false, minimizable: false, maximizable: false, closable: false,
      fullscreenable: true, skipTaskbar: true, alwaysOnTop: true, kiosk: main, backgroundColor: '#000000', show: false,
      icon: path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
      webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
    })
    w.setAlwaysOnTop(true, 'screen-saver')
    w.setVisibleOnAllWorkspaces(true)
    w.loadFile('ask.html', { query: { main: main ? '1' : '0' } })
    // Cover the WHOLE screen including the Windows taskbar (user found the taskbar still clickable → Task Manager).
    // Kiosk / full screen only take effect once the window is shown, so they are applied after show().
    w.once('ready-to-show', () => {
      w.show()
      w.setFullScreen(true)
      if (main) { w.setKiosk(true); w.focus() }
      w.setAlwaysOnTop(true, 'screen-saver')
      w.moveTop()
    })
    w.on('close', e => { if (!w.answered) e.preventDefault() }) // Alt+F4 and similar do nothing
    w.isMainAsk = main
    askWins.push(w)
  }
  // Something else took the front (Alt+Tab, Win key, another program): bring the question back.
  clearInterval(showQuestion.guard)
  showQuestion.guard = setInterval(() => {
    for (const w of askWins) {
      if (w.isDestroyed()) continue
      if (!w.isVisible()) w.show()
      if (!w.isFullScreen()) w.setFullScreen(true) // someone un-fullscreened it: cover the taskbar again
      if (w.isMainAsk && !w.isKiosk()) w.setKiosk(true)
      w.setAlwaysOnTop(true, 'screen-saver')
      w.moveTop()
      if (w.isMainAsk && !w.isFocused()) w.focus()
    }
  }, 1000)
}

function closeQuestion() {
  clearInterval(showQuestion.guard)
  for (const w of askWins) if (!w.isDestroyed()) { w.answered = true; w.setKiosk(false); w.destroy() }
  askWins = []
}

function publicState() {
  const d = sync.loadDevice()
  return { signedIn: !!d, user: d?.user || null, deviceName: d?.deviceName || null, api: sync.API, ...status }
}

function send(channel, data) { if (win && !win.isDestroyed()) win.webContents.send(channel, data) }

// Tray icon: the ImagiNET dome; a greyed copy while the person is away.
const ICONS = {}
function icon(away) {
  const k = away ? 'tray-away.png' : 'tray.png'
  return ICONS[k] ||= nativeImage.createFromPath(path.join(__dirname, 'assets', k)).resize({ width: 16, height: 16, quality: 'best' })
}

const isAway = () => {
  const last = [...events].reverse().find(e => e.type !== 'agent_start')
  return !!last && AWAY.includes(last.type)
}

function updateTray() {
  if (!tray) return
  const a = isAway()
  tray.setImage(icon(a))
  tray.setToolTip(`Time Tracker: ${a ? 'away' : 'working'}${updateReady ? ` · update ${updateReady} ready, installs on restart` : ''}`)
}

function openWindow() {
  if (win && !win.isDestroyed()) { win.show(); win.focus(); return }
  win = new BrowserWindow({
    width: 384, height: 648, minWidth: 360, minHeight: 560, title: 'Time Tracker', frame: false, autoHideMenuBar: true, backgroundColor: '#07060B',
    icon: path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  })
  win.loadFile('index.html')
  // Windows sends no powerMonitor 'shutdown'; a window's 'session-end' covers shutdown/restart/sign-out there.
  win.on('session-end', onSessionEnd)
  // Closing the window destroys it (frees its renderer's memory); the agent keeps running in the tray and the
  // widget stays. 'session-end' is also on the widget, so shutdown is still caught while this window is gone.
  win.on('close', e => { if (!app.isQuitting) { e.preventDefault(); win.destroy() } })
  win.on('closed', () => { win = null })
}

// Record the Windows shutdown/restart/sign-out once, from whichever window's 'session-end' fires first
// (the main window and the always-alive widget both listen; they can fire together).
let shutdownRecorded = false
function onSessionEnd() { if (shutdownRecorded) return; shutdownRecorded = true; record('shutdown'); sync.flush() }

// ---- Floating widget ----
// A small frameless, transparent, always-on-top pill that sits on top of every window so the person
// always sees whether they are being tracked and the day's running total. Draggable; click cycles
// dot → pill → expanded. It never lets anyone pause tracking — status is read from the agent only.
let widgetWin = null
const widgetPosFile = () => path.join(app.getPath('userData'), 'widget.json')
function loadWidgetState() { try { return JSON.parse(fs.readFileSync(widgetPosFile(), 'utf8')) } catch { return {} } }
function saveWidgetState(patch) {
  const s = { ...loadWidgetState(), ...patch }
  try { fs.writeFileSync(widgetPosFile(), JSON.stringify(s)) } catch { /* best effort */ }
}

// At-the-desk status, derived from the agent (not from anything the user can set).
function deskStatus() {
  if (!status.ok) return 'offline'
  if (locked) return 'break'
  if (idle) return 'idle'
  return 'working'
}

// The whole state the widget renders.
// EOD reminder on the widget, from 1 PM (half the day): nothing written yet → 'none'; written but only
// saved → 'saved'. Cleared once submitted. Overtime people keep seeing it until they submit.
const EOD_REMIND_HOUR = 13
function eodReminder() {
  const e = aw && aw.eod
  if (!e || new Date().getHours() < EOD_REMIND_HOUR || e.submitted > 0 && !e.saved) return null
  if (e.saved > 0) return 'saved'
  return e.submitted > 0 ? null : 'none'
}
function widgetState() {
  let s = deskStatus()
  const aiBusy = claude.isWorking()
  // Working at the desk but no project/ticket timer running → a clear "no project" warning.
  if (s === 'working' && aw && aw.working === false) s = aw.is_qa ? 'testing' : 'noproject' // testers aren't timed: show their queue
  const subs = {
    working: aiBusy ? 'Claude Code active · tracked' : 'You’re being tracked',
    noproject: 'Not working on anything yet',
    testing: aw && aw.testing_count ? `${aw.testing_count} to test` : 'Nothing waiting to test',
    idle: 'No activity · timer paused',
    break: 'Screen locked',
    offline: 'Saving locally · will sync when online',
  }
  return {
    status: s,
    seconds: Math.round((todayData?.workMinutes || 0) * 60),
    sub: subs[s],
    project: aw && aw.working ? aw.name : null,
    projectSeconds: aw && aw.working ? (aw.projectSeconds || 0) : 0,
    kind: aw && aw.working ? aw.kind : null,                 // 'task' / 'project' can be paused here; tickets in the portal
    paused: aw && !aw.working ? (aw.paused || null) : null,  // last paused task today → "Resume" on the widget
    breakdown: (aw && aw.today) || [],
    eod: eodReminder(),                                       // 'none' / 'saved' from 1 PM, else null
    mode: loadWidgetState().mode || 'dot',
    signedIn: !!sync.loadDevice(),
    isQa: !!(aw && aw.is_qa),
    testing: (aw && aw.testing_count) || 0,
  }
}
function pushWidget() { if (widgetWin && !widgetWin.isDestroyed()) widgetWin.webContents.send('widget', widgetState()) }

function createWidget() {
  if (widgetWin && !widgetWin.isDestroyed()) return
  if (!sync.loadDevice()) return // nothing to show until this PC is signed in
  const area = screen.getPrimaryDisplay().workArea
  const saved = loadWidgetState()
  // Initial size close to the remembered mode, so the first content-driven resize barely moves it.
  const SIZE = { dot: [66, 66], pill: [200, 68], exp: [262, 214] }
  const [W, H] = SIZE[saved.mode] || SIZE.dot
  // A position saved on a bigger screen / unplugged monitor would put it (partly) off this one: clamp it inside.
  let x = Number.isFinite(saved.x) ? saved.x : area.x + area.width - W - 16
  let y = Number.isFinite(saved.y) ? saved.y : area.y + 90
  const sa = screen.getDisplayMatching({ x, y, width: W, height: H }).workArea
  x = Math.max(sa.x, Math.min(x, sa.x + sa.width - W))
  y = Math.max(sa.y, Math.min(y, sa.y + sa.height - H))
  widgetWin = new BrowserWindow({
    width: W, height: H, x, y, frame: false, transparent: true, hasShadow: false, resizable: false,
    movable: false, minimizable: false, maximizable: false, skipTaskbar: true, alwaysOnTop: true,
    focusable: true, show: false, title: 'Time Tracker',
    icon: path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  })
  widgetWin.setAlwaysOnTop(true, 'pop-up-menu') // above the gate and toasts ('floating'), so it can always be dragged
  widgetWin.setVisibleOnAllWorkspaces(true)
  // The window is transparent but its whole rectangle would otherwise swallow every click meant for the
  // desktop behind it. Ignore the mouse by default (still forwarding moves so hover works), and let the
  // renderer grab clicks only while the pointer is over the visible pill/dot.
  widgetWin.setIgnoreMouseEvents(true, { forward: true })
  widgetWin.loadFile('widget.html')
  widgetWin.on('session-end', onSessionEnd) // catch shutdown even when the main window is closed (destroyed)
  widgetWin.once('ready-to-show', () => { if (!(gateWin && !gateWin.isDestroyed())) widgetWin.showInactive() }) // hidden while the start card is up
  widgetWin.webContents.on('did-finish-load', () => { pushWidget(); refreshToday() }) // show the current total at once
  widgetWin.webContents.on('render-process-gone', () => { if (widgetWin && !widgetWin.isDestroyed()) widgetWin.destroy() }) // crashed page = invisible widget: drop it, self-heal recreates it
  widgetWin.on('closed', () => { widgetWin = null })
}
// Role revoked or signed out: the widget is for tracked employees only, so take it away at once.
function closeWidget() { if (widgetWin && !widgetWin.isDestroyed()) widgetWin.destroy() }

// Test build only: forget this PC's sign-in so the PIN screen can be tried again.
function signOut() {
  sync.forgetDevice()
  resetToday()
  closeLive()
  closeWidget()
  closeGate()
  openWindow()
  send('status', publicState()) // the window drops back to the sign-in (PIN) view
}

// An admin signed this computer out: a 401 on any authenticated call makes sync forget the token (see
// sync.authFailed). Catch that from the window's polls — not only when events are sent — so the window
// drops to the PIN screen promptly instead of sitting on stale numbers or looking merely "offline".
let wasSignedIn = !!sync.loadDevice()
let signedOutMisses = 0
// Re-open the sign-in window only when this computer is REALLY signed out. A single loadDevice()
// miss can be a transient file lock (AV/indexer) or a momentary OS keystore hiccup, not a real
// sign-out — acting on one yanked a healthy signed-in agent back to the PIN screen at random. So a
// poll needs two misses in a row (matching sync's 401 debounce); genuine sign-outs pass force = true.
function reflectSignedOut(force = false) {
  if (sync.loadDevice()) { wasSignedIn = true; signedOutMisses = 0; return }
  if (!force && ++signedOutMisses < 2) return // one miss: wait for the next poll to confirm before acting
  signedOutMisses = 0
  if (!wasSignedIn) return // already on the PIN screen
  wasSignedIn = false
  closeLive(); resetToday()
  closeWidget(); closeGate(); openWindow(); send('status', publicState())
}

// ---- live sign-out push (WebSocket) ----
// A socket to the server, authenticated with this PC's device token. When an admin logs the computer out,
// the server pushes { type: 'signed_out' } and we sign out at once — no waiting for the next poll. The poll /
// 401 handling stays the fallback, so a blocked or dropped socket only means we fall back to ~15–30s.
// On the live site (Vercel) there is no socket on the server, so the message comes through Pusher instead:
// the server gives us Pusher's public key and this PC's private channel; we listen there for 'signed_out'.
let liveWs = null, liveTimer = null, livePusher = null
function closeLive() {
  clearTimeout(liveTimer); liveTimer = null
  if (liveWs) { try { liveWs.removeAllListeners(); liveWs.close() } catch { /* ignore */ } liveWs = null }
  if (livePusher) { try { livePusher.disconnect() } catch { /* ignore */ } livePusher = null }
}
function scheduleLive(ms = 5000) { clearTimeout(liveTimer); liveTimer = setTimeout(() => { if (sync.loadDevice()) connectLive() }, ms) }
const liveSignedOut = () => { closeLive(); sync.forgetDevice(); reflectSignedOut(true) } // admin logged this computer out: act at once
async function connectLive() {
  const device = sync.loadDevice()
  if (!device) return closeLive()
  closeLive()
  let rt = null
  try { rt = await sync.realtime() } catch { /* older server or offline: try the direct socket below */ }
  if (!sync.loadDevice()) return
  if (rt?.pusher?.key) {
    const Pusher = require('pusher-js')
    livePusher = new Pusher(rt.pusher.key, {
      cluster: rt.pusher.cluster,
      channelAuthorization: {
        customHandler: ({ socketId, channelName }, cb) =>
          sync.pusherAuth(socketId, channelName).then(a => cb(null, a)).catch(e => cb(e, null)),
      },
    })
    livePusher.subscribe(rt.channel).bind('signed_out', liveSignedOut) // pusher-js reconnects by itself
    return
  }
  const url = sync.API.replace(/^http/i, 'ws') + '/api/agent/ws'
  let ws
  try { ws = new WebSocket(url, { headers: { Authorization: `Bearer ${device.token}` } }) } catch { return scheduleLive(15000) }
  liveWs = ws
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw.toString()) } catch { return }
    if (m.type === 'signed_out') liveSignedOut()
  })
  ws.on('close', () => { if (liveWs === ws) { liveWs = null; if (sync.loadDevice()) scheduleLive() } }) // reconnect while still signed in
  ws.on('error', () => { try { ws.close() } catch { /* ignore */ } })
}

// ---- "Start your project" gate ----
const inOfficeHours = () => {
  if (TEST.gateAlways) return true
  const h = new Date().getHours() + new Date().getMinutes() / 60
  return h >= OFFICE_START && h < OFFICE_END
}

// The compulsory, non-dismissible card. Not full-screen (kiosk) on purpose: the person must be able to use
// the portal to pick a project. It stays on top and can't be closed until a timer is running.
function showGate() {
  if (gateWin && !gateWin.isDestroyed()) return
  // Docked to the bottom-right corner, not centred: it must never cover the portal the person needs to use
  // to start (or request) a project. Still always-on-top and non-dismissible until a timer is running.
  const W = 380, H = 360, area = screen.getPrimaryDisplay().workArea
  gateWin = new BrowserWindow({
    width: W, height: H, x: area.x + area.width - W - 20, y: area.y + area.height - H - 20,
    frame: false, transparent: true, resizable: false, movable: true, minimizable: false, maximizable: false,
    closable: false, skipTaskbar: true, alwaysOnTop: true, focusable: true, show: false, title: 'Start your project',
    icon: path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  })
  gateWin.setAlwaysOnTop(true, 'floating')
  gateWin.setVisibleOnAllWorkspaces(true)
  gateWin.loadFile('gate.html', { query: { at: todayData?.firstIn || '' } })
  // only one at a time: the start card replaces the widget while it is up
  gateWin.once('ready-to-show', () => { gateWin.show(); if (widgetWin && !widgetWin.isDestroyed()) widgetWin.hide() })
  gateWin.on('close', e => { if (!gateWin.allowClose) e.preventDefault() }) // can't be dismissed
  // It may be dragged out of the way, but never off-screen: snap it fully back inside the nearest display.
  gateWin.on('moved', clampGate)
  gateWin.on('will-move', (e, nb) => { // Windows: block the drag itself from leaving the screen
    const a = screen.getDisplayMatching(nb).workArea
    if (nb.x < a.x || nb.y < a.y || nb.x + nb.width > a.x + a.width || nb.y + nb.height > a.y + a.height) { e.preventDefault(); clampGate() }
  })
  gateWin.on('closed', () => { gateWin = null })
}
function clampGate() {
  if (!gateWin || gateWin.isDestroyed()) return
  const b = gateWin.getBounds(), a = screen.getDisplayMatching(b).workArea
  const x = Math.max(a.x, Math.min(b.x, a.x + a.width - b.width))
  const y = Math.max(a.y, Math.min(b.y, a.y + a.height - b.height))
  if (x !== b.x || y !== b.y) gateWin.setBounds({ x, y, width: b.width, height: b.height })
}
function closeGate() {
  if (gateWin && !gateWin.isDestroyed()) { gateWin.allowClose = true; gateWin.destroy() }
  if (widgetWin && !widgetWin.isDestroyed() && !widgetWin.isVisible()) widgetWin.showInactive() // widget back once the card goes
}

// Ask the server what the person is working on, update the widget, and show/hide the gate.
async function refreshActiveWork() {
  if (!sync.loadDevice()) { aw = null; return }
  aw = await sync.activeWork() // null when unreachable → fail open (no gate)
  reflectSignedOut()
  pushWidget()
  evaluateGate()
  checkProjectNudge()
}

// ---- "Are you there?" ----
const iso = ms => new Date(ms).toISOString()
function askPresence(since, now) {
  presence = { at: now, until: now + PRESENCE_ANSWER_MS, since }
  record('presence_asked', { lastInput: iso(since), quietMinutes: Math.round((now - since) / 60000) })
  if (presenceWin && !presenceWin.isDestroyed()) presenceWin.destroy()
  const W = 320, H = 196, area = screen.getPrimaryDisplay().workArea
  presenceWin = new BrowserWindow({
    width: W, height: H, x: Math.round(area.x + (area.width - W) / 2), y: Math.round(area.y + (area.height - H) / 2),
    frame: false, transparent: false, backgroundColor: '#0D0A12', roundedCorners: true, resizable: false, movable: false, minimizable: false, maximizable: false,
    closable: false, skipTaskbar: true, alwaysOnTop: true, focusable: true, show: false, title: 'Are you there?',
    icon: path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  })
  presenceWin.setAlwaysOnTop(true, 'screen-saver')
  presenceWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  presenceWin.loadFile('presence.html', { query: { until: String(presence.until) } })
  presenceWin.once('ready-to-show', () => { presenceWin.show(); presenceWin.focus() })
  const bail = () => { if (presenceWin && !presenceWin.isDestroyed()) presenceWin.destroy() } // never a blank blocking window
  presenceWin.webContents.on('did-fail-load', bail); presenceWin.webContents.on('render-process-gone', bail)
  presenceWin.on('closed', () => { presenceWin = null })
}
// Every way the question ends is logged: confirmed (button / input), missed, or dismissed (lock, sleep, Claude stopped, agent closed).
function endPresence(type, detail) {
  if (!presence) return
  const asked = presence.at
  presence = null
  if (presenceWin && !presenceWin.isDestroyed()) presenceWin.destroy()
  record(type, { asked: iso(asked), answerSeconds: Math.round((Date.now() - asked) / 1000), ...detail })
}

// "Still on this project?" — once per PROJECT_NUDGE_SECS of time on the same project/ticket today.
function checkProjectNudge() {
  if (!aw || !aw.working || !aw.name) return // only while actually on a project/ticket
  const n = Math.floor((aw.projectSeconds || 0) / PROJECT_NUDGE_SECS)
  if (aw.name !== projNudge.name) { projNudge = { name: aw.name, nudged: n }; return } // switched: set a baseline, don't nudge now
  if (n > projNudge.nudged) { projNudge.nudged = n; showProjectToast(aw.name, aw.projectSeconds || 0) }
}

function showProjectToast(name, secs) {
  if (toastWin && !toastWin.isDestroyed()) toastWin.destroy()
  const W = 320, H = 196, area = screen.getPrimaryDisplay().workArea
  toastWin = new BrowserWindow({
    width: W, height: H, x: Math.round(area.x + (area.width - W) / 2), y: Math.round(area.y + (area.height - H) / 2), // centred
    // SOLID, not transparent: a transparent window whose card failed to paint was invisible yet still blocked
    // every click in the middle of the screen. Solid means: if it's catching clicks, you can see it.
    frame: false, transparent: false, backgroundColor: '#0D0A12', roundedCorners: true, resizable: false, movable: false, minimizable: false, maximizable: false,
    closable: false, skipTaskbar: true, alwaysOnTop: true, focusable: true, show: false, title: 'Still on this project?',
    icon: path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  })
  toastWin.setAlwaysOnTop(true, 'screen-saver') // above every other window, incl. full-screen apps
  toastWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  toastWin.loadFile('toast.html', { query: { name: String(name), secs: String(secs) } })
  toastWin.once('ready-to-show', () => { toastWin.show(); toastWin.focus() }) // must be answered: take focus
  // Can't be skipped: if it loses focus or gets minimised/hidden, bring it straight back to the front.
  const refront = () => setTimeout(() => { if (toastWin && !toastWin.isDestroyed()) { toastWin.show(); toastWin.moveTop(); toastWin.setAlwaysOnTop(true, 'screen-saver') } }, 150)
  toastWin.on('blur', refront); toastWin.on('hide', refront); toastWin.on('minimize', refront)
  // Page failed to load or crashed: never leave a blocking window with nothing to answer.
  const bail = () => { if (toastWin && !toastWin.isDestroyed()) toastWin.destroy() }
  toastWin.webContents.on('did-fail-load', bail); toastWin.webContents.on('render-process-gone', bail)
  toastWin.on('closed', () => { toastWin = null })
  // No auto-dismiss: it stays until they answer (Yes / Switch). Only closed by those buttons (close-toast IPC).
}

function evaluateGate() {
  const working = deskStatus() === 'working'
  const noProject = !!aw && aw.working === false && !aw.is_qa // testers have no task to start; only when we positively know there's no timer
  const checkedOut = !!todayData?.checkin?.out // checked out on purpose: don't push them to start a task
  const today = new Date().toDateString()
  // A task has run today (now, or earlier per the server, so an agent restart remembers): no more blocking card.
  if (aw && (aw.working || (aw.today || []).some(t => t.seconds > 0))) gateDoneDay = today
  if (sync.loadDevice() && working && inOfficeHours() && noProject && !checkedOut && gateDoneDay !== today) {
    if (!noProjectSince) noProjectSince = Date.now()
    if (Date.now() - noProjectSince >= GATE_GRACE_MS) showGate()
  } else {
    noProjectSince = null
    closeGate()
  }
}

// Keep the widget's right edge and top fixed while it grows/shrinks with the chosen mode, and clamp on-screen.
function anchorWidget(w, h) {
  if (!widgetWin || widgetWin.isDestroyed()) return
  const b = widgetWin.getBounds()
  // same size: don't touch it — each setBounds rounds at 125%/150% scaling, so repeats made it creep ~1px per refresh
  if (w === b.width && h === b.height) return
  const area = screen.getDisplayMatching(b).workArea
  const right = b.x + b.width
  let x = right - w, y = b.y
  x = Math.max(area.x, Math.min(x, area.x + area.width - w))
  y = Math.max(area.y, Math.min(y, area.y + area.height - h))
  widgetWin.setBounds({ x, y, width: w, height: h })
}

// Uninstall: one 'agent_uninstall' event, sent at once if the server answers within a few seconds.
// If it can't be sent, it stays in the outbox on disk and goes out if the agent is ever installed again.
async function reportUninstall() {
  if (sync.loadDevice()) {
    sync.enqueue({ id: crypto.randomUUID(), type: 'agent_uninstall', at: new Date().toISOString(), detail: { version: app.getVersion() } })
    await Promise.race([sync.flush(), new Promise(r => setTimeout(r, 8000))])
  }
  app.exit(0)
}

// Make the "kill it and it comes back" rule reliable: the installer creates a per-minute restart task, but
// if it is missing (install step skipped/failed, or an older build) recreate it on startup. Windows + packaged
// only; idempotent (/F overwrites); runs off the main thread via child_process so startup isn't blocked.
function ensureRestartTask() {
  if (process.platform !== 'win32') return
  const { execFile } = require('child_process')
  const TN = 'Time Tracker agent restart'
  // Windows' defaults kill the agent when a laptop is unplugged and never restart it on battery, so the
  // settings are applied on EVERY start, not only when the task is new (the installer's own step never took).
  const ps = `Set-ScheduledTask -TaskName '${TN}' -Settings (New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit 0 -MultipleInstances IgnoreNew)`
  const fix = () => execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], () => { /* best effort */ })
  execFile('schtasks', ['/Query', '/TN', TN], err => {
    if (!err) return fix() // present: make sure the battery settings are right
    execFile('schtasks', ['/Create', '/F', '/SC', 'MINUTE', '/MO', '1', '/TN', TN, '/TR', `"${process.execPath}" --hidden`], e => { if (!e) fix() })
  })
}

// ---- Auto-update ----
// Installed builds quietly check GitHub Releases for a newer version, download it in the background,
// and apply it on the next quit/restart — so the tray never disappears mid-day. Dev runs (electron .)
// and unpackaged builds skip this entirely. The feed (owner/repo) comes from package.json "build.publish".
// TESTING: agent-config.json test.updateEveryStart = true checks once more a minute after start.
let updateReady = null // the version waiting to be installed, shown in the tray tooltip
function initAutoUpdate() {
  if (!app.isPackaged) return
  let autoUpdater
  try { ({ autoUpdater } = require('electron-updater')) } catch { return } // module not installed: skip, don't crash
  autoUpdater.autoDownload = true
  // installs at the next quit/shutdown; 0.4.20's forced mid-day quitAndInstall left agents closed all evening
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.on('update-available', info => record('agent_update_available', { version: info.version, from: app.getVersion() }))
  autoUpdater.on('update-downloaded', info => {
    updateReady = info.version
    updateTray()
    record('agent_update_ready', { version: info.version, from: app.getVersion() })
  })
  autoUpdater.on('error', () => { /* passing error: retried on the next check */ })
  const check = () => { try { autoUpdater.checkForUpdates() } catch { /* retried next interval */ } }
  check()
  setInterval(check, CFG.updateCheckHours * 60 * 60 * 1000)
  if (TEST.updateEveryStart) setTimeout(check, 60 * 1000)
  // PC left on: install a waiting update once a day at 12 am (local time), when nobody is working
  setInterval(() => {
    if (updateReady && new Date().getHours() === 0) { app.isQuitting = true; autoUpdater.quitAndInstall(true, true) }
  }, 5 * 60 * 1000)
}

// Installed, reinstalled or updated since the last run? (version + when the program file was written)
function checkInstall() {
  const f = path.join(app.getPath('userData'), 'install.json')
  let stamp = app.getVersion()
  try { stamp += '|' + Math.round(fs.statSync(process.execPath).birthtimeMs) } catch { /* version only */ }
  let prev = null
  try { prev = JSON.parse(fs.readFileSync(f, 'utf8')) } catch { /* first run */ }
  if (prev?.stamp === stamp) return
  const previous = prev?.version || null
  record('agent_installed', { version: app.getVersion(), previous, kind: !prev ? 'first' : previous === app.getVersion() ? 'reinstall' : 'update' })
  try { fs.writeFileSync(f, JSON.stringify({ stamp, version: app.getVersion() })) } catch { /* asked again next start */ }
}

app.whenReady().then(() => {
  if (process.env.TRACKER_SHOW_GATE) setTimeout(showGate, 4000) // dev only: preview the start-a-task card
  if (UNINSTALLING) return reportUninstall()
  logFile = path.join(app.getPath('userData'), 'activity.log')
  // Installed app: start with the computer, quietly in the tray.
  if (app.isPackaged) { app.setLoginItemSettings({ openAtLogin: true, args: ['--hidden'] }); ensureRestartTask() }

  tray = new Tray(icon(false))
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Show activity', click: openWindow },
    // Staff get no log file and no way to quit the installed agent; the test build keeps both for developing.
    ...(app.isPackaged ? [] : [
      { label: 'Open log file (test build only)', click: () => shell.showItemInFolder(logFile) },
      // Forget this computer's sign-in so the PIN screen can be tested again. Dev build only;
      // staff have no sign-out on purpose (sign in once per PC).
      { label: 'Sign out (test build only)', click: signOut },
      { type: 'separator' },
      { label: 'Quit (test build only)', click: () => { app.isQuitting = true; app.quit() } },
    ]),
  ]))
  tray.on('click', openWindow)

  // The question window asks for the oldest open question; answering it removes it and shows the next.
  ipcMain.handle('ask-info', () => { const list = loadPending(); return list.length ? { ...list[0], left: list.length } : null })
  ipcMain.handle('answer', (_e, { id, reason, note } = {}) => {
    const list = loadPending()
    const q = list.find(x => x.id === id)
    const text = String(note || '').trim().slice(0, 200)
    if (!q || !REASONS.includes(reason)) return { ok: false, error: 'Pick one of the options.' }
    if (reason === 'other' && text.length < 5) return { ok: false, error: 'Type the reason (at least 5 letters).' }
    record('break_reason', { reason, ...(reason === 'other' ? { note: text } : {}), from: q.from, to: q.to })
    savePending(list.filter(x => x.id !== id))
    showQuestion() // next one, or close when none are left
    greet('answer') // after the last answer, the day's greeting (if not shown yet)
    return { ok: true }
  })
  ipcMain.handle('init', () => {
    refreshToday()
    return { events, logFile: app.isPackaged ? '' : logFile, idleSeconds: IDLE_SECONDS, version: app.getVersion(), state: publicState(), claude: claude.isWorking(), today: todayData }
  })
  // Frameless window chrome + test-build sign-out from the window's ⋯ menu.
  ipcMain.handle('win-min', () => win && win.minimize())
  ipcMain.handle('win-close', () => { if (win && !win.isDestroyed()) win.close() }) // destroys the window; agent stays in the tray
  ipcMain.handle('sign-out', () => { if (!app.isPackaged) signOut() }) // test build only
  ipcMain.handle('pair', async (_e, { pin }) => {
    try {
      await sync.pair(String(pin || ''))
      wasSignedIn = true
      resetToday()        // start from zero, then load THIS person's day straight away
      refreshToday(true)
      sendNow()
      createWidget() // this PC is now signed in: show the floating widget
      refreshActiveWork()
      connectLive() // open the live sign-out socket for this new sign-in
      return { ok: true, state: publicState() }
    } catch (e) {
      // 403 = the server allows the PIN but not here (reserved for someone else / role not tracked / not in the
      // Employee Master): a calm notice, not a "wrong PIN". 401 = wrong PIN. Pass the status so the screen can tell them apart.
      return { ok: false, status: e.status || 0, error: e.status ? e.message : 'Cannot reach the server. Check the internet connection.' }
    }
  })

  // Windows often reports the same lock/unlock twice in a row; a repeat within 3 s is ignored.
  const lastSeen = {}
  const map = { suspend: 'suspend', resume: 'resume', 'lock-screen': 'lock', 'unlock-screen': 'unlock', shutdown: 'shutdown' }
  for (const [from, to] of Object.entries(map)) powerMonitor.on(from, () => {
    const now = Date.now()
    if (now - (lastSeen[to] || 0) < 3000) return
    lastSeen[to] = now
    if (to === 'lock' || to === 'suspend') endPresence('presence_dismissed', { why: to === 'lock' ? 'lock' : 'sleep' })
    record(to)
    if (to === 'resume' || to === 'unlock') { setTimeout(() => greet(to), 1500); refreshActiveWork() } // first wake/unlock of the day
    if (to === 'lock' || to === 'suspend') closeGate() // on a break: never nag
  })

  // Idle = no mouse or keyboard input AND Claude not working, for IDLE_SECONDS.
  // Claude working counts as work however long it runs; a locked screen is a break either way.
  claude.start()
  let claudeShown = null
  setInterval(() => {
    const now = Date.now()
    const inputAt = now - powerMonitor.getSystemIdleTime() * 1000
    const aiAt = claude.lastActive()
    const aiBusy = claude.isWorking(now)
    const lastActivity = Math.max(inputAt, aiBusy ? now : aiAt)
    if (!idle && now - lastActivity >= IDLE_SECONDS * 1000) {
      idle = true
      record('idle_start', { idleSince: new Date(lastActivity).toISOString() })
    } else if (idle && now - inputAt < IDLE_SECONDS * 1000) {
      idle = false; presenceIdle = false
      record('idle_end')
    } else if (idle && aiBusy && !locked && !presenceIdle) { // after a missed "Are you there?", only real input ends it
      idle = false
      record('idle_end', { by: 'claude' })
    }
    if (presence) {
      if (inputAt > presence.at) endPresence('presence_confirmed', { by: 'input' })
      else if (!aiBusy) endPresence('presence_dismissed', { why: 'claude_stopped' }) // the normal idle rule takes over
      else if (now >= presence.until) {
        const since = iso(presence.since)
        endPresence('presence_missed', { idleSince: since })
        idle = true; presenceIdle = true
        record('idle_start', { idleSince: since, by: 'presence' })
      }
    } else if (aiBusy && !idle && !locked && now - Math.max(inputAt, lastHere) >= PRESENCE_ASK_MS) {
      askPresence(Math.max(inputAt, lastHere), now)
    }
    if (aiBusy !== claudeShown) { claudeShown = aiBusy; send('claude', aiBusy); pushWidget() }
    evaluateGate() // idle/lock/offline changes should hide the gate promptly; working again may bring it back
  }, IDLE_CHECK_MS)

  // "I'm still running": the server uses the last heartbeat as the logout time if no clean event arrives.
  // Each heartbeat carries small natural signals (seconds since input, Claude busy, PC up-time),
  // so the server can spot forged or scripted days that look "too perfect".
  setInterval(() => {
    record('heartbeat', { idle: powerMonitor.getSystemIdleTime(), ai: claude.isWorking(), up: Math.round(require('os').uptime()), ...usage.signals() })
    markAlive()
    refreshToday() // heartbeats return early from record(), so refresh the running total here (for the window + widget)
  }, HEARTBEAT_MS)
  // Keep today's totals fresh for the window and the floating widget even on a steady day with no new events.
  setInterval(() => { if (sync.waiting()) sendNow(); else refreshToday() }, SEND_MS)
  setInterval(() => { if (sync.loadDevice()) createWidget() }, SEND_MS) // self-heal: signed in but the widget is gone → bring it back
  // Are they on a project/ticket? Drives the widget's "no project" warning and the compulsory gate.
  setInterval(refreshActiveWork, ACTIVE_WORK_MS)

  record('agent_start', HIDDEN ? { startedBy: 'system' } : undefined)
  if (sync.loadDevice()) connectLive() // open the live sign-out socket when this PC is already signed in
  checkInstall()
  initAutoUpdate() // installed builds only: check GitHub Releases for a newer version
  // Check-in / check-out location (Wi-Fi name; exact place only if the location service is on).
  locHooks = location.start({ enqueue: e => { sync.enqueue(e) }, ask: askLocation, dataDir: app.getPath('userData'), officeWifi: () => sync.officeWifi() })
  ipcMain.handle('open-tracker', () => openWindow()) // "Open tracker" on the greeting / widget
  // Open the staff web portal. Default to the work-allotment page (gate / "start a project"); the widget's
  // "Open tracker" opens the person's attendance page instead.
  ipcMain.handle('open-portal', (_e, path) => {
    // Go through /portal-entry with the signed-in agent user's id: if a different person is logged into the
    // browser (e.g. this is a borrowed computer), the portal signs them out so the agent's user signs in instead.
    const to = typeof path === 'string' && path ? path : (aw && aw.is_qa ? '/testing-queue' : '/work-allotment')
    const uid = sync.loadDevice()?.user?.id
    const url = `${sync.PORTAL}/portal-entry?to=${encodeURIComponent(to)}${uid ? `&u=${encodeURIComponent(uid)}` : ''}`
    shell.openExternal(url)
  })
  ipcMain.handle('presence-here', () => { lastHere = Date.now(); endPresence('presence_confirmed', { by: 'button' }) })
  ipcMain.handle('close-toast', () => { if (toastWin && !toastWin.isDestroyed()) toastWin.destroy() })
  // Gate one-tap start: list today's allotted projects, and start one without leaving the agent.
  // Widget pause / resume of the current task.
  // Check out / check in again / undo from the agent window.
  ipcMain.handle('checkin', async (_e, kind) => {
    try { const r = await sync.checkin(kind); await refreshToday(true); await refreshActiveWork(); return { ok: true, ...r } }
    catch (e) { return { ok: false, error: e.status ? e.message : 'Could not reach the tracker. Try again.' } }
  })
  ipcMain.handle('widget-pause', async () => {
    try { await sync.pauseWork(); await refreshActiveWork(); return { ok: true } }
    catch (e) { return { ok: false, error: e.status ? e.message : 'Could not pause.' } }
  })
  ipcMain.handle('widget-resume', async () => {
    const p = aw && aw.paused
    if (!p) return { ok: false, error: 'Nothing to resume.' }
    try {
      if (p.kind === 'ticket') await sync.resumeTicket(p.ticketId)   // paused ticket: same resume as the portal
      else await sync.startProject(p.aid, p.pid, p.wid)
      await refreshActiveWork(); return { ok: true }
    } catch (e) { return { ok: false, error: e.status ? e.message : 'Could not resume.' } }
  })
  ipcMain.handle('gate-projects', () => sync.myProjects())
  ipcMain.handle('gate-start', async (_e, { aid, pid, wid } = {}) => {
    try { const state = await sync.startProject(aid, pid, wid); await refreshActiveWork(); return { ok: true, state } }
    catch (e) { return { ok: false, error: e.status ? e.message : 'Could not start the timer.' } }
  })

  // Floating widget: initial state, live drag of the OS window, content-driven sizing, remembered mode.
  ipcMain.handle('widget-init', () => { refreshToday(); return widgetState() })
  ipcMain.on('widget-resize', (_e, { w, h } = {}) => { if (w > 0 && h > 0) anchorWidget(Math.round(w), Math.round(h)) })
  // Fit the gate window to its card height, keeping its bottom-right corner fixed. The window is transparent,
  // so any part taller than the card would still capture clicks and block the portal's buttons behind it.
  ipcMain.on('gate-resize', (_e, { h } = {}) => {
    if (!gateWin || gateWin.isDestroyed() || !(h > 0)) return
    const b = gateWin.getBounds()
    const area = screen.getDisplayMatching(b).workArea
    const H = Math.min(Math.round(h), area.height - 20) // never taller than a small screen (card scrolls inside)
    const bottom = b.y + b.height
    let y = bottom - H
    y = Math.max(area.y, Math.min(y, area.y + area.height - H))
    gateWin.setBounds({ x: b.x, y, width: b.width, height: H })
  })
  // a monitor unplugged or resolution changed must not strand the card off-screen either
  const reclampAll = () => {
    clampGate()
    if (widgetWin && !widgetWin.isDestroyed()) { const b = widgetWin.getBounds(); anchorWidget(b.width, b.height) }
  }
  screen.on('display-removed', reclampAll)
  screen.on('display-metrics-changed', reclampAll)
  ipcMain.on('widget-drag', (_e, { dx, dy } = {}) => {
    if (!widgetWin || widgetWin.isDestroyed()) return
    const b = widgetWin.getBounds()
    const area = screen.getDisplayMatching(b).workArea
    const x = Math.max(area.x, Math.min(b.x + (dx | 0), area.x + area.width - b.width))
    const y = Math.max(area.y, Math.min(b.y + (dy | 0), area.y + area.height - b.height))
    widgetWin.setBounds({ x, y, width: b.width, height: b.height })
  })
  ipcMain.on('widget-drag-end', () => {
    if (!widgetWin || widgetWin.isDestroyed()) return
    const b = widgetWin.getBounds()
    const area = screen.getDisplayMatching(b).workArea
    const toLeft = b.x + b.width / 2 < area.x + area.width / 2
    const x = toLeft ? area.x + 16 : area.x + area.width - b.width - 16
    widgetWin.setBounds({ x, y: b.y, width: b.width, height: b.height })
    saveWidgetState({ x, y: b.y })
  })
  ipcMain.on('widget-mode', (_e, mode) => { if (['dot', 'pill', 'exp'].includes(mode)) saveWidgetState({ mode }) })
  ipcMain.on('widget-ignore-mouse', (_e, ignore) => {
    if (widgetWin && !widgetWin.isDestroyed()) widgetWin.setIgnoreMouseEvents(!!ignore, { forward: true })
  })
  // Size the greeting to its card and keep it fully on the screen it is on (bottom-right, 10px in).
  ipcMain.on('greet-resize', (_e, { w, h } = {}) => {
    if (!greetWin || greetWin.isDestroyed() || !(w > 0 && h > 0)) return
    const area = screen.getDisplayMatching(greetWin.getBounds()).workArea
    const W = Math.min(Math.round(w), area.width - 20), H = Math.min(Math.round(h), area.height - 20)
    greetWin.setBounds({ x: area.x + area.width - W - 10, y: area.y + area.height - H - 10, width: W, height: H })
  })
  ipcMain.on('greet-ignore-mouse', (_e, ignore) => {
    if (greetWin && !greetWin.isDestroyed()) greetWin.setIgnoreMouseEvents(!!ignore, { forward: true })
  })
  ipcMain.handle('location-answer', (_e, allow) => {
    location.answer(allow)
    if (allow) shell.openExternal(location.settingsUrl())
    if (locWin && !locWin.isDestroyed()) locWin.close()
  })
  // Unproductive sites/apps: app in front + browser extension; only matches of the admin's list are reported.
  // Unproductive sites: turned off for now (commented out, not deleted).
  // usage.start({ sync, enqueue: e => { sync.enqueue(e) }, dataDir: app.getPath('userData') })
  checkGapOnStart() // PC was off / agent not running for a while today: that break needs a reason too
  markAlive()
  showQuestion()    // questions left open before a restart come back
  setTimeout(() => greet('start'), 3000) // check-in greeting on start
  createWidget() // the always-on-top floating pill (only once this PC is signed in)
  refreshActiveWork() // learn whether a project/ticket is running, so the widget + gate are right from the start
  // Show the window when someone opened the app themselves, or when this computer still needs signing in.
  if (!HIDDEN || !sync.loadDevice()) openWindow()
})

// Already running: a second start by the restart task does nothing; a person opening the app sees the window.
app.on('second-instance', (_e, argv) => { if (!argv.includes('--hidden')) openWindow() })
app.on('before-quit', () => { app.isQuitting = true; endPresence('presence_dismissed', { why: 'agent_closed' }); record('agent_quit'); usage.stop() })
app.on('window-all-closed', e => e.preventDefault()) // stay in the tray
