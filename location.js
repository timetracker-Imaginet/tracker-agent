// Check-in / check-out location, using only what is available:
//   - Wi-Fi name (Windows: netsh, Mac: networksetup) — no permission needed,
//   - exact place from the computer's location service (Windows), only if it is on and allowed.
// If location is off, the person is asked ONCE (like a browser's "allow location?"). "No thanks" = never asked again.
// Location is read at every check-in (start, unlock/wake) and every check-out (lock, sleep, shutdown),
// plus every 30 minutes — never continuously. Rapid lock/unlock is debounced so GPS isn't sampled repeatedly.
const { execFile } = require('child_process')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

let prefsFile = null
const prefs = () => { try { return JSON.parse(fs.readFileSync(prefsFile, 'utf8')) } catch { return {} } }
const savePrefs = p => { try { fs.writeFileSync(prefsFile, JSON.stringify({ ...prefs(), ...p })) } catch { /* best effort */ } }

const run = (cmd, args, ms = 15000) => new Promise(res => execFile(cmd, args, { timeout: ms, windowsHide: true }, (err, out) => res(err ? '' : String(out))))

async function wifiName() {
  if (process.platform === 'win32') {
    const out = await run('netsh', ['wlan', 'show', 'interfaces'])
    const m = out.match(/^\s*SSID\s*:\s*(.+)$/m) // "SSID", not "BSSID"
    return m ? m[1].trim() : null
  }
  if (process.platform === 'darwin') {
    const out = await run('networksetup', ['-getairportnetwork', 'en0'])
    const m = out.match(/Current Wi-Fi Network:\s*(.+)/)
    return m ? m[1].trim() : null
  }
  return null
}

// Windows location service. Returns { state: 'ok'|'off'|'denied'|'nodata'|'unsupported', lat, lon, acc }.
const WIN_GEO = `
Add-Type -AssemblyName System.Device
$w = New-Object System.Device.Location.GeoCoordinateWatcher([System.Device.Location.GeoPositionAccuracy]::High)
[void]$w.TryStart($false, [TimeSpan]::FromSeconds(8))
$i = 0; while ($w.Status -ne 'Ready' -and $w.Permission -ne 'Denied' -and $w.Status -ne 'Disabled' -and $i -lt 20) { Start-Sleep -Milliseconds 500; $i++ }
$c = $w.Position.Location
$o = @{ perm = "$($w.Permission)"; status = "$($w.Status)" }
if (-not $c.IsUnknown) { $o.lat = $c.Latitude; $o.lon = $c.Longitude; $o.acc = $c.HorizontalAccuracy }
$w.Stop(); $o | ConvertTo-Json -Compress
`
async function exactPlace() {
  if (process.platform !== 'win32') return { state: 'unsupported' } // Mac: not available without extra setup
  const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand',
    Buffer.from(WIN_GEO, 'utf16le').toString('base64')], 20000)
  try {
    const o = JSON.parse(out.trim())
    if (o.lat !== undefined) return { state: 'ok', lat: +o.lat.toFixed(5), lon: +o.lon.toFixed(5), acc: Math.round(o.acc) }
    if (o.perm === 'Denied') return { state: 'denied' }
    if (o.status === 'Disabled') return { state: 'off' }
    return { state: 'nodata' }
  } catch { return { state: 'nodata' } }
}

let busy = false, lastAt = 0, officeList = [], getOffice = null
async function refreshOffice() { if (getOffice) try { officeList = await getOffice() } catch { /* keep the last list */ } }

async function sample(why, { enqueue, ask }) {
  if (busy) return
  // Debounce rapid check-in/out (lock↔unlock often fire together); start/periodic always run.
  if (why !== 'start' && why !== 'periodic' && Date.now() - lastAt < 60 * 1000) return
  busy = true
  try {
    const p = prefs()
    const detail = { why }
    const wifi = await wifiName()
    if (wifi) detail.wifi = wifi.slice(0, 120)
    const onOffice = !!wifi && officeList.includes(wifi.toLowerCase())
    if (onOffice) detail.office = true
    // On a known ImagiNET Wi-Fi the office is already known, so no GPS. Only track GPS off-office.
    if (!onOffice && !p.declined) {
      const g = await exactPlace()
      if (g.state === 'ok') { detail.lat = g.lat; detail.lon = g.lon; detail.acc = g.acc }
      else if ((g.state === 'off' || g.state === 'denied') && !p.asked) { savePrefs({ asked: true }); ask() }
    }
    enqueue({ id: crypto.randomUUID(), type: 'location', at: new Date().toISOString(), detail })
    lastAt = Date.now()
  } finally { busy = false }
}

function start({ enqueue, ask, dataDir, officeWifi }) {
  prefsFile = path.join(dataDir, 'location-prefs.json')
  getOffice = officeWifi || null
  refreshOffice()
  setInterval(refreshOffice, 30 * 60 * 1000) // keep the office Wi-Fi list fresh
  const go = why => sample(why, { enqueue, ask })
  setTimeout(() => go('start'), 15000)               // check-in (a little after start, once the network is up)
  setInterval(() => go('periodic'), 30 * 60 * 1000)  // keeps the latest place through the day
  return { onResume: () => go('resume'), onAway: () => go('away') } // resume = re-check-in; away = check-out
}

// The person's answer to the one-time question.
const answer = allow => savePrefs(allow ? { declined: false } : { declined: true })
const settingsUrl = () => (process.platform === 'darwin' ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_LocationServices' : 'ms-settings:privacy-location')

module.exports = { start, answer, settingsUrl, wifiName, _test: { wifiName, exactPlace } }
