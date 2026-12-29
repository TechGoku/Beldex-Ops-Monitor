const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bdxSetup', {
  // opts.confirmedHttp: the plain-http address the user ticked "connect anyway" for, or null.
  save: (server, opts) => ipcRenderer.invoke('bdx:setup-save', String(server || ''), {
    confirmedHttp: opts && typeof opts.confirmedHttp === 'string' ? opts.confirmedHttp : null,
  }),
});
