// Exposes a tiny, fixed API to the monitor's dashboard. No Node access in the page.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bdxDesktop', {
  isDesktop: true,
  notify: (payload) => ipcRenderer.send('bdx:notify', payload),
  status: (summary) => ipcRenderer.send('bdx:status', summary),
  onCommand: (cb) => ipcRenderer.on('bdx:command', (_e, cmd) => cb(cmd)),
  onNavigate: (cb) => ipcRenderer.on('bdx:navigate', (_e, hash) => cb(hash)),
  // The app's window lock ("Require Touch ID / fingerprint to open"). Both resolve to
  // { kind: 'fingerprint' | 'touchid' | null, enabled }; kind is null when this computer has
  // nothing to lock with. Changing it asks for the finger in the app itself, not in the page.
  lock: {
    get: () => ipcRenderer.invoke('bdx:lock-get'),
    set: (on) => ipcRenderer.invoke('bdx:lock-set', !!on),
  },
});
