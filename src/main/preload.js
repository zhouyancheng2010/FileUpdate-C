'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('fileupdate', {
  engine: {
    rpc: (command, payload, timeoutMs) => ipcRenderer.invoke('engine:rpc', command, payload, timeoutMs),
    restart: () => ipcRenderer.invoke('engine:restart'),
    onEvent: (callback) => subscribe('engine:event', callback),
    onStatus: (callback) => subscribe('engine:status', callback),
    onStderr: (callback) => subscribe('engine:stderr', callback),
  },
  dialog: {
    chooseFolder: (options) => ipcRenderer.invoke('dialog:choose-folder', options),
    chooseFiles: (options) => ipcRenderer.invoke('dialog:choose-files', options),
    saveText: (options) => ipcRenderer.invoke('dialog:save-text', options),
  },
  shell: {
    openPath: (target) => ipcRenderer.invoke('shell:open-path', target),
    revealPath: (target) => ipcRenderer.invoke('shell:reveal-path', target),
    openLogFolder: () => ipcRenderer.invoke('shell:open-log-folder'),
    openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
  },
  service: {
    status: () => ipcRenderer.invoke('service:status'),
    install: () => ipcRenderer.invoke('service:install'),
    uninstall: () => ipcRenderer.invoke('service:uninstall'),
    start: () => ipcRenderer.invoke('service:start'),
    stop: () => ipcRenderer.invoke('service:stop'),
  },
  web: {
    info: () => ipcRenderer.invoke('web:info'),
    restart: () => ipcRenderer.invoke('web:restart'),
    stop: () => ipcRenderer.invoke('web:stop'),
    open: () => ipcRenderer.invoke('web:open'),
    onStatus: (callback) => subscribe('web:status', callback),
  },
  app: {
    info: () => ipcRenderer.invoke('app:info'),
    checkUpdate: () => ipcRenderer.invoke('app:check-update'),
    updateStatus: () => ipcRenderer.invoke('app:update-status'),
    downloadUpdate: () => ipcRenderer.invoke('app:update-download'),
    installUpdate: () => ipcRenderer.invoke('app:update-install'),
    cancelUpdate: () => ipcRenderer.invoke('app:update-cancel'),
    retryUpdateInstall: () => ipcRenderer.invoke('app:update-retry-install'),
    openUpdateFolder: () => ipcRenderer.invoke('app:update-open-folder'),
    openUpdateLog: () => ipcRenderer.invoke('app:update-open-log'),
    onUpdateStatus: (callback) => subscribe('update:status', callback),
    setLogin: (enabled) => ipcRenderer.invoke('app:set-login', enabled),
    setDataDir: (target) => ipcRenderer.invoke('app:data-dir:set', target),
    setServiceDataDir: (target) => ipcRenderer.invoke('app:service-data-dir:set', target),
    restart: () => ipcRenderer.invoke('app:restart'),
    setContextMenu: (enabled) => ipcRenderer.invoke('app:set-context-menu', enabled),
    setCloseBehavior: (value) => ipcRenderer.invoke('app:set-close-behavior', value),
    notify: (payload) => ipcRenderer.invoke('app:notify', payload),
    quit: () => ipcRenderer.invoke('app:quit'),
  },
  window: {
    minimize: () => ipcRenderer.invoke('window:minimize'),
    toggleMaximize: () => ipcRenderer.invoke('window:toggle-maximize'),
    close: () => ipcRenderer.invoke('window:close'),
    show: () => ipcRenderer.invoke('window:show'),
    onMaximized: (callback) => subscribe('window:maximized', callback),
  },
  fs: {
    stat: (target) => ipcRenderer.invoke('fs:stat', target),
  },
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
  onNavigateInplace: (callback) => subscribe('navigate:inplace', callback),
  onToast: (callback) => subscribe('toast', callback),
});
