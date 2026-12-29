const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bdxSetup', {
  // choice: { mode: 'local', autostart } to run the monitor inside this app, or
  //         { mode: 'remote', server, confirmedHttp } to connect to one on a server.
  // confirmedHttp: the plain-http address the user ticked "connect anyway" for, or null.
  save: (choice) => {
    const c = choice && typeof choice === 'object' ? choice : {};
    return ipcRenderer.invoke('bdx:setup-save', c.mode === 'local'
      ? { mode: 'local', autostart: c.autostart !== false }
      : { mode: 'remote', server: String(c.server || ''), confirmedHttp: typeof c.confirmedHttp === 'string' ? c.confirmedHttp : null });
  },
});
