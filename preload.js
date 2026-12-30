'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('maRemote', {
  getInitInfo: () => ipcRenderer.invoke('get-init-info'),
  saveDeviceIdentity: (identity) => ipcRenderer.invoke('save-device-identity', identity),
  getLanUrls: () => ipcRenderer.invoke('get-lan-urls'),
  regeneratePassword: () => ipcRenderer.invoke('regenerate-password'),
  saveSettings: (settings) => ipcRenderer.invoke('save-settings', settings),
  copyText: (text) => ipcRenderer.invoke('copy-text', text),
  toggleFullscreen: () => ipcRenderer.invoke('toggle-fullscreen'),
  onFullscreenChanged: (callback) => {
    const listener = (_, isFullscreen) => callback(isFullscreen);
    ipcRenderer.on('fullscreen-changed', listener);
    return () => ipcRenderer.removeListener('fullscreen-changed', listener);
  },

  // Screen capture
  getScreenSources: () => ipcRenderer.invoke('get-screen-sources'),

  // Security & Remote Input Control (nut.js)
  setSessionAuthorized: (authorized, sessionToken) =>
    ipcRenderer.invoke('set-session-authorized', { authorized, sessionToken }),
  setControlLocked: (locked) => ipcRenderer.invoke('set-control-locked', locked),
  executeControlEvent: (sessionToken, event) =>
    ipcRenderer.invoke('execute-control-event', { sessionToken, event }),

  // File Transfer Disk Saving
  selectSaveFolder: () => ipcRenderer.invoke('select-save-folder'),
  openSaveFolder: (folderPath) => ipcRenderer.invoke('open-save-folder', folderPath),
  showItemInFolder: (filePath) => ipcRenderer.invoke('show-item-in-folder', filePath),
  fileSaveStart: (payload) => ipcRenderer.invoke('file-save-start', payload),
  fileSaveChunk: (payload) => ipcRenderer.invoke('file-save-chunk', payload),
  fileSaveFinish: (payload) => ipcRenderer.invoke('file-save-finish', payload),
  fileSaveCancel: (payload) => ipcRenderer.invoke('file-save-cancel', payload),

  // Optional Built-in Signaling Server
  startLocalServer: (port) => ipcRenderer.invoke('start-local-server', port),
  stopLocalServer: () => ipcRenderer.invoke('stop-local-server')
});
