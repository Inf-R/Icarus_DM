'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('icarus', {
  getState: () => ipcRenderer.invoke('dm:get-state'),
  probeUrl: (url, headers) => ipcRenderer.invoke('dm:probe', { url, headers }),
  getDiskSpace: (targetDir) => ipcRenderer.invoke('dm:get-disk-space', targetDir),
  addDownload: (opts) => ipcRenderer.invoke('dm:add', opts),
  addBatchDownloads: (opts) => ipcRenderer.invoke('dm:add-batch', opts),
  updateDownloadAddress: (opts) => ipcRenderer.invoke('dm:update-address', opts),
  pause: (id) => ipcRenderer.invoke('dm:pause', id),
  resume: (id) => ipcRenderer.invoke('dm:resume', id),
  pauseAll: () => ipcRenderer.invoke('dm:pause-all'),
  resumeAll: () => ipcRenderer.invoke('dm:resume-all'),
  setTaskLimit: (id, bytesPerSec) => ipcRenderer.invoke('dm:set-task-limit', { id, bytesPerSec }),
  remove: (id, deleteFile = false) => ipcRenderer.invoke('dm:remove', { id, deleteFile }),
  clearCompleted: () => ipcRenderer.invoke('dm:clear-completed'),
  verifySha256: (id) => ipcRenderer.invoke('dm:verify-sha256', id),
  updateSettings: (partial) => ipcRenderer.invoke('dm:update-settings', partial),
  chooseFolder: (defaultPath) => ipcRenderer.invoke('dm:choose-folder', defaultPath),
  chooseTxtFile: () => ipcRenderer.invoke('dm:choose-txt-file'),
  openFile: (filePath) => ipcRenderer.invoke('dm:open-file', filePath),
  showInFolder: (filePath) => ipcRenderer.invoke('dm:show-in-folder', filePath),
  openExtensionFolder: () => ipcRenderer.invoke('dm:open-extension-folder'),
  readClipboardUrl: () => ipcRenderer.invoke('dm:read-clipboard-url'),
  copyText: (text) => ipcRenderer.invoke('dm:copy-text', text),

  onTaskAdded: (cb) => ipcRenderer.on('dm:task-added', (_e, data) => cb(data)),
  onTaskUpdate: (cb) => ipcRenderer.on('dm:task-update', (_e, data) => cb(data)),
  onTaskRemoved: (cb) => ipcRenderer.on('dm:task-removed', (_e, id) => cb(id)),
  onStatsUpdate: (cb) => ipcRenderer.on('dm:stats-update', (_e, stats) => cb(stats)),
  onSettingsUpdate: (cb) => ipcRenderer.on('dm:settings-update', (_e, settings) => cb(settings)),
  onChecksumProgress: (cb) => ipcRenderer.on('dm:checksum-progress', (_e, info) => cb(info)),
  onBrowserCaptured: (cb) => ipcRenderer.on('dm:browser-captured', (_e, data) => cb(data)),
  onFullSync: (cb) => ipcRenderer.on('dm:full-sync', (_e, data) => cb(data)),
});
