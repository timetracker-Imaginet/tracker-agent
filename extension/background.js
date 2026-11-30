// Reports to the Time Tracker agent on THIS computer (127.0.0.1 only, nothing goes to the internet):
//   active: the site of the tab in front, visible: sites of the front tab of every window that is not minimised
//   (split screen / second monitor), playing: sites where a video is playing (muted or not) or sound is on.
// The agent compares these with the company list and keeps only matches.
const AGENT = 'http://127.0.0.1:47821/ext'
const playingTabs = new Map() // tabId -> last time its page said "a video is playing"
const BROWSER = navigator.userAgent.includes('Edg/') ? 'edge' : 'chrome'

const host = url => { try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? u.hostname.replace(/^www\./, '') : '' } catch { return '' } }

let sending = false
async function report() {
  if (sending) return
  sending = true
  try {
    const wins = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] })
    const focused = wins.find(w => w.focused)
    // Does this extension see the window in front at all? It does for every normal window (even on
    // chrome:// pages, which have no site), but not for a private window it is not allowed into.
    // The agent uses this, not "no site", to tell a private window apart from Chrome's own pages.
    const anyFocused = (await chrome.windows.getAll({ windowTypes: ['normal', 'popup', 'app', 'devtools'] })).some(w => w.focused)
    const visible = [], playing = []
    let active = null
    for (const w of wins) {
      for (const t of w.tabs || []) {
        const h = host(t.url || '')
        if (!h) continue
        const vid = Date.now() - (playingTabs.get(t.id) || 0) < 15000
        if (vid || t.audible) playing.push(h)
        if (t.active && w.state !== 'minimized') {
          visible.push(h)
          if (w === focused) active = { host: h, playing: vid || !!t.audible }
        }
      }
    }
    await fetch(AGENT, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ browser: BROWSER, active, seesFront: anyFocused, visible: [...new Set(visible)], playing: [...new Set(playing)] }) })
  } catch { /* agent not running: nothing to do */ } finally { sending = false }
}

// Report on every change, and at least every 30 seconds.
chrome.tabs.onActivated.addListener(report)
chrome.tabs.onUpdated.addListener((_id, info) => { if (info.url || info.audible !== undefined || info.status === 'complete') report() })
chrome.tabs.onRemoved.addListener(id => { playingTabs.delete(id); report() })
chrome.windows.onFocusChanged.addListener(report)
chrome.windows.onBoundsChanged?.addListener(report)
chrome.alarms.create('tt-report', { periodInMinutes: 0.5 })
chrome.alarms.onAlarm.addListener(a => { if (a.name === 'tt-report') report() })
chrome.runtime.onStartup.addListener(report)
chrome.runtime.onInstalled.addListener(report)

// Pages tell us while a video is playing (every few seconds); that also keeps reports flowing.
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.t === 'video' && sender.tab?.id !== undefined) {
    if (msg.playing) playingTabs.set(sender.tab.id, Date.now()); else playingTabs.delete(sender.tab.id)
    report()
  }
})
