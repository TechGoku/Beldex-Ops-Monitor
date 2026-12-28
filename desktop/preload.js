// Exposes a tiny, fixed API to the monitor's dashboard. No Node access in the page.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bdxDesktop', {
  isDesktop: true,
  notify: (payload) => ipcRenderer.send('bdx:notify', payload),
  status: (summary) => ipcRenderer.send('bdx:status', summary),
  onCommand: (cb) => ipcRenderer.on('bdx:command', (_e, cmd) => cb(cmd)),
  onNavigate: (cb) => ipcRenderer.on('bdx:navigate', (_e, hash) => cb(hash)),
});
