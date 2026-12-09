// Watches which program is in front (and its window title) and which programs are running,
// using only what Windows / macOS already have (no extra installs, no native add-ons).
//   Windows: a tiny compiled helper (native/ttwatch.exe) asks for the foreground window every 3 s (PowerShell fallback).
//   macOS:   osascript (needs the one-time "Accessibility" permission for window titles).
// Only the program name and title are kept in memory; nothing is sent unless it matches a rule.
const { spawn, execFile } = require('child_process')

let front = { app: '', title: '', at: 0 }  // program in front right now
let running = new Set()                     // program names running (lower case, no .exe)
let child = null

const WIN_SCRIPT = `
Add-Type @"
using System; using System.Runtime.InteropServices; using System.Text;
public class TTWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
}
"@
$i = 0
while ($true) {
  try {
    $h = [TTWin]::GetForegroundWindow(); $sb = New-Object System.Text.StringBuilder 512
    [void][TTWin]::GetWindowText($h, $sb, 512); $p = 0; [void][TTWin]::GetWindowThreadProcessId($h, [ref]$p)
    $name = (Get-Process -Id $p -ErrorAction SilentlyContinue).ProcessName
    $o = @{ t = 'front'; app = "$name"; title = $sb.ToString() }
    [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress))
    if ($i % 10 -eq 0) {
      $names = (Get-Process | Select-Object -ExpandProperty ProcessName -Unique) -join '|'
      [Console]::Out.WriteLine((@{ t = 'procs'; names = $names } | ConvertTo-Json -Compress))
    }
  } catch {}
  $i++; Start-Sleep -Seconds 3
}
`

function onLine(line) {
  try {
    const m = JSON.parse(line)
    if (m.t === 'front') front = { app: String(m.app || '').toLowerCase(), title: String(m.title || ''), at: Date.now() }
    if (m.t === 'procs') running = new Set(String(m.names || '').toLowerCase().split('|').filter(Boolean))
  } catch { /* partial line */ }
}

// Small compiled helper (native/ttwatch.cs, shipped inside the installer) — far lighter than a PowerShell loop.
function helperPath() {
  const fs = require('fs'), path = require('path')
  const spots = [path.join(process.resourcesPath || '', 'native', 'ttwatch.exe'), path.join(__dirname, 'native', 'ttwatch.exe')]
  return spots.find(p => { try { return fs.statSync(p).isFile() } catch { return false } })
}

function hook(c) {
  let buf = ''
  c.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i).trim()); buf = buf.slice(i + 1) } })
  c.on('exit', () => { child = null; setTimeout(start, 10000) }) // comes back if it stops
}

function startWindows() {
  const exe = helperPath()
  if (exe && !startWindows.helperFailed) {
    const started = Date.now()
    child = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }) // exits by itself when we close stdin
    child.on('error', () => { startWindows.helperFailed = true })
    child.on('exit', () => { if (Date.now() - started < 5000) startWindows.helperFailed = true }) // blocked/crashing: PowerShell next time
    hook(child)
    return
  }
  const encoded = Buffer.from(WIN_SCRIPT, 'utf16le').toString('base64') // passed whole, so the multi-line block is read correctly
  child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
  hook(child)
}

function startMac() {
  const tick = () => {
    const script = 'tell application "System Events" to set p to first application process whose frontmost is true\n' +
      'set n to name of p\nset t to ""\ntry\nset t to name of front window of p\nend try\nreturn n & "\t" & t'
    execFile('osascript', ['-e', script], { timeout: 4000 }, (err, out) => {
      if (!err) { const [app, title] = String(out).trim().split('\t'); front = { app: (app || '').toLowerCase(), title: title || '', at: Date.now() } }
    })
  }
  const procs = () => execFile('ps', ['-axco', 'comm'], { timeout: 4000 }, (err, out) => {
    if (!err) running = new Set(String(out).toLowerCase().split('\n').map(s => s.trim()).filter(Boolean))
  })
  tick(); procs()
  setInterval(tick, 3000)
  setInterval(procs, 30000)
}

function start() {
  if (process.platform === 'win32') startWindows()
  else if (process.platform === 'darwin') { if (!start.mac) { start.mac = true; startMac() } }
}

function stop() { if (child) { child.removeAllListeners('exit'); try { child.stdin && child.stdin.end() } catch {} child.kill() } }

const BROWSERS = { chrome: 'chrome', msedge: 'edge', 'microsoft edge': 'edge', 'google chrome': 'chrome',
  firefox: 'other', brave: 'other', opera: 'other', safari: 'other', arc: 'other', vivaldi: 'other' }
// Which browser is in front: 'chrome' / 'edge' (have the tracker extension) / 'other' / null (not a browser).
const browserInFront = () => (Date.now() - front.at < 15000 ? BROWSERS[front.app] || null : null)

module.exports = { start, stop, front: () => front, running: () => running, browserInFront }
