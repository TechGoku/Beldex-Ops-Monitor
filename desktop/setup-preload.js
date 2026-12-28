const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bdxSetup', {
  save: (server) => ipcRenderer.invoke('bdx:setup-save', server),
});
