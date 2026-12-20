const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('sshAITheme', {
  get: () => ipcRenderer.sendSync('ssh-ai:theme:get'),
  set: (theme) => ipcRenderer.sendSync('ssh-ai:theme:set', theme),
});
