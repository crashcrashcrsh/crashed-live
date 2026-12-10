const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('api', {
  onState: (cb) => ipcRenderer.on('state', (_e, s) => cb(s)),
  getState: () => ipcRenderer.invoke('get-state'),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (p) => ipcRenderer.invoke('settings:set', p),
  onSettings: (cb) => ipcRenderer.on('settings', (_e, s) => cb(s)),
  minimize: () => ipcRenderer.send('win:minimize'),
  close: () => ipcRenderer.send('win:close'),
  quit: () => ipcRenderer.send('win:quit'),
  refresh: () => ipcRenderer.send('refresh'),
  getSite: () => ipcRenderer.invoke('site:get'),
  onSite: (cb) => ipcRenderer.on('site', (_e, s) => cb(s)),
  openProfile: (p) => ipcRenderer.send('open-profile', p),
  profileUrl: (p) => ipcRenderer.invoke('profile-url', p),
  trackerUrl: () => ipcRenderer.invoke('tracker-url'),
  openExternal: (u) => ipcRenderer.send('open-external', u),
});
