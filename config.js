// All agent settings in one place. Edit agent-config.json:
//   "use": "live" | "local"  → which block below it is read
//   each block holds the server address and every timing (minutes / seconds / hours as named).
// Environment variable TRACKER_PROFILE=local overrides "use" (handy when running from source).
// A missing value falls back to the live default here.
const DEFAULTS = {
  api: 'http://localhost:4000',
  portal: 'http://localhost:5180',
  idleMinutes: 10,            // no mouse/keyboard this long = idle (backdated to when activity stopped)
  breakAskMinutes: 10,        // = idleMinutes: every idle/break stretch must be explained (full-screen question)
  presenceAskMinutes: 60,     // Claude working with no mouse/keyboard this long → "Are you there?" popup
  presenceAnswerMinutes: 5,   // no answer this long → idle, back-dated to the last input / "I'm here"
  projectGateGraceMinutes: 5, // working without a project timer this long → "start your project" gate
  projectCheckSeconds: 20,    // how often the project-timer check runs
  projectReminderMinutes: 60, // "still on this project?" toast after this long on the same one
  officeStartHour: 9,         // project gate only between these hours
  officeEndHour: 19,
  updateCheckHours: 1,        // Windows auto-update check interval
  heartbeatSeconds: 60,       // "agent alive" ping
  sendSeconds: 30,            // upload queued events this often
  greetEveryTime: false,      // testing: greeting card on every start / wake / unlock
  projectGateAlways: false,   // testing: project gate ignores office hours
  updateEveryStart: false,    // testing: extra update check one minute after start
}

let file = {}
try { file = require('./agent-config.json') } catch { /* defaults only */ }
const profile = process.env.TRACKER_PROFILE || file.use || 'live'
const cfg = { ...DEFAULTS, ...(file[profile] || {}), profile }
if (process.env.TRACKER_API) cfg.api = process.env.TRACKER_API
if (process.env.TRACKER_PORTAL) cfg.portal = process.env.TRACKER_PORTAL
cfg.api = cfg.api.replace(/\/$/, '')
cfg.portal = cfg.portal.replace(/\/$/, '')

module.exports = cfg
