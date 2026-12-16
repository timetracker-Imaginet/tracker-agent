const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('agent', {
  init: () => ipcRenderer.invoke('init'),
  pair: pin => ipcRenderer.invoke('pair', { pin }),
  onEvent: fn => ipcRenderer.on('event', (_e, ev) => fn(ev)),
  onStatus: fn => ipcRenderer.on('status', (_e, s) => fn(s)),
  locationAnswer: allow => ipcRenderer.invoke('location-answer', !!allow),
  onToday:fn => ipcRenderer.on('today', (_e, t) => fn(t)),
  onClaude:fn => ipcRenderer.on('claude', (_e, busy) => fn(busy)),
  askInfo: () => ipcRenderer.invoke('ask-info'),
  answer: (id, reason, note) => ipcRenderer.invoke('answer', { id, reason, note }),
  onAskRefresh: fn => ipcRenderer.on('ask-refresh', () => fn()),
  openTracker: () => ipcRenderer.invoke('open-tracker'),
  openPortal: path => ipcRenderer.invoke('open-portal', path),
  closeToast: () => ipcRenderer.invoke('close-toast'),
  presenceHere: () => ipcRenderer.invoke('presence-here'),
  gateProjects: () => ipcRenderer.invoke('gate-projects'),
  gateStart: (aid, pid, wid) => ipcRenderer.invoke('gate-start', { aid, pid, wid }),
  // Shrink the gate window to exactly fit its card, so the transparent area never eats clicks meant for the portal behind it.
  gateResize: h => ipcRenderer.send('gate-resize', { h }),
  winMin: () => ipcRenderer.invoke('win-min'),
  winClose: () => ipcRenderer.invoke('win-close'),
  signOut: () => ipcRenderer.invoke('sign-out'),
  // Floating widget
  checkin: kind => ipcRenderer.invoke('checkin', kind),
  widgetPause: () => ipcRenderer.invoke('widget-pause'),
  widgetResume: () => ipcRenderer.invoke('widget-resume'),
  widgetInit: () => ipcRenderer.invoke('widget-init'),
  onWidget: fn => ipcRenderer.on('widget', (_e, s) => fn(s)),
  widgetDrag: (dx, dy) => ipcRenderer.send('widget-drag', { dx, dy }),
  widgetDragEnd: () => ipcRenderer.send('widget-drag-end'),
  widgetResize: (w, h) => ipcRenderer.send('widget-resize', { w, h }),
  widgetMode: m => ipcRenderer.send('widget-mode', m),
  widgetIgnoreMouse: ignore => ipcRenderer.send('widget-ignore-mouse', !!ignore),
  // Greeting card: let clicks pass through the transparent area to whatever is behind.
  greetResize: (w, h) => ipcRenderer.send('greet-resize', { w, h }),
  greetIgnoreMouse: ignore => ipcRenderer.send('greet-ignore-mouse', !!ignore),
})
