'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('progressApi', {
  onUpdate: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('progress:update', listener);
    return () => ipcRenderer.removeListener('progress:update', listener);
  },
  cancel: () => ipcRenderer.send('progress:cancel'),
  close: () => ipcRenderer.send('progress:close'),
  openMain: () => ipcRenderer.send('progress:open-main'),
});
