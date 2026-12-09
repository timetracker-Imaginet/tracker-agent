// Talks to the tracker server: sign-in (pairing), the saved device token, and the outbox
// of events that waits on disk until the server confirms it has them.
const { app, safeStorage } = require('electron')
const fs = require('fs')
const path = require('path')
const os = require('os')

// Server address: TRACKER_API (for testing) or agent-config.json, which is built into the installer.
const cfg = require('./config') // agent-config.json, live/local block
const API = cfg.api
// The staff portal (web) address: the "start your project" gate and widget open its work-allotment page.
const PORTAL = cfg.portal
const VERSION = app.getVersion()
const file = name => path.join(app.getPath('userData'), name)

// ---- device token (encrypted with the OS key store when available) ----
function loadDevice() {
  try {
    const raw = fs.readFileSync(file('device.json'))
    const json = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(raw) : raw.toString('utf8')
    return JSON.parse(json)
  } catch { return null }
}
function saveDevice(d) {
  const json = JSON.stringify(d)
  fs.writeFileSync(file('device.json'), safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(json) : json)
}
function forgetDevice() { try { fs.unlinkSync(file('device.json')) } catch { /* already gone */ } }

const platform = () => ({ win32: 'windows', darwin: 'mac' }[process.platform] || 'linux')

async function call(method, url, body, token) {
  const res = await fetch(API + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const e = new Error(data.error || `Server error ${res.status}`); e.status = res.status
    if (token && res.status === 401) authFailed() // a token the server rejects → this computer was signed out
    throw e
  }
  if (token) rejected = 0 // an authenticated call succeeded, so the token still works
  return data
}

async function pair(pin) {
  const d = await call('POST', '/api/agent/pair', { pin, deviceName: os.hostname(), platform: platform(), version: VERSION })
  const device = { token: d.token, deviceId: d.device.id, deviceName: d.device.name, user: d.user, api: API }
  saveDevice(device)
  return device
}

// ---- outbox: events wait here (on disk) until the server confirms them ----
let outbox = []
try { outbox = JSON.parse(fs.readFileSync(file('outbox.json'), 'utf8')) } catch { outbox = [] }
const saveOutbox = () => { try { fs.writeFileSync(file('outbox.json'), JSON.stringify(outbox)) } catch { /* retried next save */ } }

function enqueue(e) {
  outbox.push(e)
  if (outbox.length > 20000) outbox.splice(0, outbox.length - 20000) // safety cap (~2 weeks offline)
  saveOutbox()
}

let sending = false
let rejected = 0 // consecutive "not signed in" (401) answers across ALL authenticated calls
// A revoked or unknown token comes back as 401 on an authenticated call. A couple in a row — counted across
// events, today and active-work together, so it is caught within a poll cycle, not only when events are sent —
// means an admin signed this computer out; forget it so the window drops back to the PIN screen instead of
// looking "offline". 401 is deterministic (a database problem is 503), so a small threshold is safe.
function authFailed() { if (++rejected >= 2) { rejected = 0; forgetDevice(); return true } return false }
// Sends waiting events in batches. Returns { ok, waiting, error, signedOut }.
async function flush() {
  const device = loadDevice()
  if (!device) return { ok: false, waiting: outbox.length, signedOut: true }
  if (sending) return { ok: true, waiting: outbox.length }
  sending = true
  try {
    while (outbox.length) {
      const batch = outbox.slice(0, 200)
      const r = await call('POST', '/api/agent/events', { version: VERSION, events: batch }, device.token)
      const done = new Set(r.accepted)
      outbox = outbox.filter(e => !done.has(e.id))
      saveOutbox()
    }
    return { ok: true, waiting: 0 }
  } catch (e) {
    // call() already counts 401s and forgets the device once they add up; if it did, we are signed out.
    if (e.status === 401 && !loadDevice()) return { ok: false, waiting: outbox.length, signedOut: true, error: e.message }
    return { ok: false, waiting: outbox.length, error: e.status ? e.message : 'Cannot reach the server. Events are kept and sent later.' }
  } finally { sending = false }
}

// Today's numbers for the window (timer, strip). null when signed out or the server can't be reached.
async function today() {
  const device = loadDevice()
  if (!device) return null
  try { return await call('GET', '/api/agent/today', null, device.token) } catch { return null }
}

// The admin's office Wi-Fi names (lowercased). The agent skips GPS when on one of these.
async function officeWifi() {
  const device = loadDevice()
  if (!device) return []
  try { const d = await call('GET', '/api/agent/office-wifi', null, device.token); return (d.ssids || []).map(s => String(s).toLowerCase()) } catch { return [] }
}

// Is the person working on a project/ticket right now? { working, kind, name }. null if unreachable (fail open).
async function activeWork() {
  const device = loadDevice()
  if (!device) return null
  try { return await call('GET', '/api/agent/active-work', null, device.token) } catch { return null }
}

// Today's allotted projects (with timer state), and starting one — for the gate's one-tap start buttons.
async function myProjects() {
  const device = loadDevice()
  if (!device) return { projects: [] }
  try { return await call('GET', '/api/agent/my-projects', null, device.token) } catch { return { projects: [] } }
}
async function startProject(aid, pid, wid) {
  const device = loadDevice()
  if (!device) throw new Error('Not signed in.')
  return call('POST', '/api/agent/start-project', { aid, pid, wid }, device.token)
}

// Check out / check in again / undo a check-out (same rules as the web and phone).
async function checkin(kind) {
  const device = loadDevice()
  if (!device) throw new Error('Not signed in.')
  return call('POST', '/api/agent/checkin', { kind }, device.token)
}

// Resume a paused ticket from the widget.
async function resumeTicket(id) {
  const device = loadDevice()
  if (!device) throw new Error('Not signed in.')
  return call('POST', '/api/agent/resume-ticket', { id }, device.token)
}

// Pause the running task from the widget (resume = startProject with the task).
async function pauseWork() {
  const device = loadDevice()
  if (!device) throw new Error('Not signed in.')
  return call('POST', '/api/agent/pause-work', {}, device.token)
}

// The admin's list of unproductive sites/apps for this person.
async function rules() {
  const device = loadDevice()
  if (!device) return null
  return call('GET', '/api/agent/rules', null, device.token)
}

// Instant sign-out: Pusher's public key + this PC's channel, and permission to listen on it.
async function realtime() {
  const device = loadDevice()
  if (!device) return null
  return call('GET', '/api/agent/realtime', null, device.token)
}
async function pusherAuth(socketId, channel) {
  const device = loadDevice()
  if (!device) throw new Error('signed out')
  return call('POST', '/api/agent/pusher-auth', { socket_id: socketId, channel_name: channel }, device.token)
}

module.exports = { API, PORTAL, loadDevice, pair, forgetDevice, enqueue, flush, today, activeWork, myProjects, startProject, pauseWork, checkin, resumeTicket, officeWifi, rules, realtime, pusherAuth, waiting: () => outbox.length }
