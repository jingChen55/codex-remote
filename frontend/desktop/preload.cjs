const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('codexDesktop', {
  pickDirectory: () => ipcRenderer.invoke('dialog:pickDirectory'),
});
