const { contextBridge, ipcRenderer } = require('electron');

// Only a real context-menu gesture in the terminal can read the desktop clipboard.
window.addEventListener('contextmenu', (event) => {
  if (!event.isTrusted || !(event.target instanceof Element)) return;
  const pane = event.target.closest('.terminal-screen');
  if (!pane) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  const detail = ipcRenderer.sendSync('ssh-ai:terminal:paste');
  pane.dispatchEvent(new CustomEvent('terminal-paste', { detail }));
}, true);

contextBridge.exposeInMainWorld('ansibleLogs', {
  save: (id) => ipcRenderer.invoke('ssh-ai:ansible:save-log', id),
});

contextBridge.exposeInMainWorld('sshFiles', {
  request: (session, action, params) => ipcRenderer.invoke('ssh-ai:files', session, action, params),
});

contextBridge.exposeInMainWorld('sshAITheme', {
  get: () => ipcRenderer.sendSync('ssh-ai:theme:get'),
  set: (theme) => ipcRenderer.sendSync('ssh-ai:theme:set', theme),
});
