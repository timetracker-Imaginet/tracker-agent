// Tells the extension when a video on this page is playing (muted or not). Only "playing: yes/no" is sent;
// nothing about the page content is read.
let last = null
function check() {
  const playing = [...document.querySelectorAll('video')].some(v => !v.paused && !v.ended && v.readyState > 2)
  if (playing || playing !== last) {
    last = playing
    try { chrome.runtime.sendMessage({ t: 'video', playing }) } catch { /* extension reloaded */ }
  }
}
setInterval(check, 5000)
document.addEventListener('play', check, true)
document.addEventListener('pause', check, true)
