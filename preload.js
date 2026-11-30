const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('agent', {
  init: () => ipcRenderer.invoke('init'),
  pair: (email, password) => ipcRenderer.invoke('pair', { email, password }),
  onEvent: fn => ipcRenderer.on('event', (_e, ev) => fn(ev)),
  onStatus: fn => ipcRenderer.on('status', (_e, s) => fn(s)),
  locationAnswer: allow => ipcRenderer.invoke('location-answer', !!allow),
  onToday:fn => ipcRenderer.on('today', (_e, t) => fn(t)),
  onClaude:fn => ipcRenderer.on('claude', (_e, busy) => fn(busy)),
  askInfo: () => ipcRenderer.invoke('ask-info'),
  answer: (id, reason, note) => ipcRenderer.invoke('answer', { id, reason, note }),
  onAskRefresh: fn => ipcRenderer.on('ask-refresh', () => fn()),
  openTracker: () => ipcRenderer.invoke('open-tracker'),
})
