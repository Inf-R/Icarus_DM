'use strict';

// Boost libuv I/O threadpool from 4 -> 16 BEFORE any fs/dns/crypto work runs
if (!process.env.UV_THREADPOOL_SIZE) {
  process.env.UV_THREADPOOL_SIZE = '16';
}

const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, Tray, Menu, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const { DownloadManager } = require('../engine/DownloadManager');
const { BridgeServer, DEFAULT_BRIDGE_PORT } = require('./bridgeServer');

let mainWindow = null;
let manager = null;
let bridge = null;
let tray = null;
let isQuitting = false;
let hasShownTrayBalloon = false;

const EXTENSION_DIR = app.isPackaged
  ? path.join(process.resourcesPath, 'extension')
  : path.resolve(__dirname, '..', '..', 'extension');
const APP_ICON_PATH = path.join(EXTENSION_DIR, 'icons', 'icon128.png');
const TRAY_ICON_PATH = path.join(EXTENSION_DIR, 'icons', 'icon48.png');
const START_HIDDEN = process.argv.includes('--hidden');

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    focusMainWindow();
  });
}

function formatTraySpeed(bps) {
  if (!bps || bps <= 0) return '0 B/s';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bps) / Math.log(1024)));
  const val = bps / Math.pow(1024, i);
  return `${val >= 100 || i === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[i]}/s`;
}

function applyAutoStartSetting(enabled) {
  if (!app.isPackaged) return; // Avoid registering dev electron.exe as Windows login item
  try {
    app.setLoginItemSettings({
      openAtLogin: Boolean(enabled),
      args: ['--hidden'],
    });
  } catch (err) {
    console.error('[AutoStart] Failed to update login item settings:', err.message);
  }
}

function rebuildTrayMenu() {
  if (!tray) return;
  const launchAtLogin = Boolean(manager && manager.settings.launchAtLogin);
  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Buka Icarus DM',
      click: () => focusMainWindow(),
    },
    { type: 'separator' },
    {
      label: 'Lanjutkan semua',
      click: () => {
        if (manager) manager.resumeAll().catch(() => {});
      },
    },
    {
      label: 'Jeda semua',
      click: () => {
        if (manager) manager.pauseAll().catch(() => {});
      },
    },
    { type: 'separator' },
    {
      label: 'Jalankan otomatis saat Windows nyala',
      type: 'checkbox',
      checked: launchAtLogin,
      click: async (menuItem) => {
        if (!manager) return;
        const next = Boolean(menuItem.checked);
        await manager.updateSettings({ launchAtLogin: next });
        applyAutoStartSetting(next);
        rebuildTrayMenu();
      },
    },
    { type: 'separator' },
    {
      label: 'Keluar sepenuhnya',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(contextMenu);
}

function createTray() {
  if (tray) return;
  const iconPath = fs.existsSync(TRAY_ICON_PATH) ? TRAY_ICON_PATH : APP_ICON_PATH;
  const icon = fs.existsSync(iconPath)
    ? nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 })
    : nativeImage.createEmpty();

  tray = new Tray(icon);
  tray.setToolTip('Icarus DM — Siap menangkap unduhan');
  rebuildTrayMenu();

  tray.on('click', () => {
    focusMainWindow();
  });

  tray.on('double-click', () => {
    focusMainWindow();
  });
}

async function createWindow(showInitially = true) {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 920,
    minHeight: 600,
    show: showInitially,
    backgroundColor: '#0e1116',
    title: 'Icarus DM',
    icon: fs.existsSync(APP_ICON_PATH) ? APP_ICON_PATH : undefined,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#131720',
      symbolColor: '#9aa4b2',
      height: 40,
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.setMenuBarVisibility(false);
  await mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  mainWindow.on('close', (event) => {
    const keepInTray = Boolean(manager && manager.settings.minimizeToTray !== false);
    if (!isQuitting && keepInTray) {
      event.preventDefault();
      mainWindow.hide();
      if (tray && !hasShownTrayBalloon && process.platform === 'win32') {
        hasShownTrayBalloon = true;
        tray.displayBalloon({
          iconType: 'info',
          title: 'Icarus DM berjalan di latar belakang',
          content: 'Tetap aktif menangkap unduhan dari Chrome. Klik ikon di System Tray untuk membuka kembali.',
        });
      }
    }
  });

  mainWindow.on('show', () => syncFullStateToRenderer());
  mainWindow.on('restore', () => syncFullStateToRenderer());

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function isWindowVisible() {
  return Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized());
}

function sendToRenderer(channel, payload, onlyWhenVisible = false) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (onlyWhenVisible && !isWindowVisible()) return;
  mainWindow.webContents.send(channel, payload);
}

function syncFullStateToRenderer() {
  if (!manager || !mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('dm:full-sync', {
    tasks: manager.getAllSnapshots(),
    settings: { ...manager.settings },
    stats: manager.getGlobalStats(),
  });
}

async function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    await createWindow(true);
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  // Windows blocks plain focus() from background apps; briefly toggling alwaysOnTop pops cleanly over Chrome
  mainWindow.setAlwaysOnTop(true, 'screen-saver');
  mainWindow.show();
  mainWindow.moveTop();
  mainWindow.focus();
  mainWindow.flashFrame(true);
  setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setAlwaysOnTop(false);
    }
  }, 450);
}

function registerIpcHandlers() {
  ipcMain.handle('dm:get-state', () => {
    return {
      tasks: manager.getAllSnapshots(),
      settings: { ...manager.settings },
      stats: manager.getGlobalStats(),
      bridge: {
        listening: Boolean(bridge && bridge.listening),
        port: bridge ? bridge.port : DEFAULT_BRIDGE_PORT,
        extensionDir: EXTENSION_DIR,
      },
    };
  });

  ipcMain.handle('dm:probe', async (_event, { url, headers }) => {
    return manager.probe(url, headers || {});
  });

  ipcMain.handle('dm:get-disk-space', async (_event, targetDir) => {
    return manager.getDiskSpaceInfo(targetDir);
  });

  ipcMain.handle('dm:add', async (_event, opts) => {
    return manager.addDownload(opts);
  });

  ipcMain.handle('dm:add-batch', async (_event, opts) => {
    return manager.addBatchDownloads(opts);
  });

  ipcMain.handle('dm:update-address', async (_event, { id, url, customHeaders, resumeImmediately }) => {
    return manager.updateDownloadAddress(id, { url, customHeaders, resumeImmediately });
  });

  ipcMain.handle('dm:pause', async (_event, id) => {
    return manager.pause(id);
  });

  ipcMain.handle('dm:resume', async (_event, id) => {
    return manager.resume(id);
  });

  ipcMain.handle('dm:pause-all', async () => {
    return manager.pauseAll();
  });

  ipcMain.handle('dm:resume-all', async () => {
    return manager.resumeAll();
  });

  ipcMain.handle('dm:set-task-limit', async (_event, { id, bytesPerSec }) => {
    return manager.setTaskSpeedLimit(id, bytesPerSec);
  });

  ipcMain.handle('dm:remove', async (_event, { id, deleteFile }) => {
    return manager.remove(id, Boolean(deleteFile));
  });

  ipcMain.handle('dm:clear-completed', async () => {
    return manager.clearCompleted();
  });

  ipcMain.handle('dm:verify-sha256', async (_event, id) => {
    return manager.verifySha256(id, (percent) => {
      sendToRenderer('dm:checksum-progress', { id, percent });
    });
  });

  ipcMain.handle('dm:update-settings', async (_event, partial) => {
    const updated = await manager.updateSettings(partial);
    if (partial && Object.prototype.hasOwnProperty.call(partial, 'launchAtLogin')) {
      applyAutoStartSetting(updated.launchAtLogin);
    }
    rebuildTrayMenu();
    return updated;
  });

  ipcMain.handle('dm:choose-folder', async (_event, defaultPath) => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Pilih Folder Penyimpanan',
      defaultPath: defaultPath || manager.settings.downloadDir,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  ipcMain.handle('dm:choose-txt-file', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Impor Daftar URL dari File Teks',
      filters: [
        { name: 'Daftar URL (*.txt, *.lst)', extensions: ['txt', 'lst', 'urls'] },
        { name: 'Semua File', extensions: ['*'] },
      ],
      properties: ['openFile'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const filePath = result.filePaths[0];
    const content = fs.readFileSync(filePath, 'utf8');
    return { filePath, content };
  });

  ipcMain.handle('dm:open-file', async (_event, filePath) => {
    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error('File tidak ditemukan di disk');
    }
    const err = await shell.openPath(filePath);
    if (err) throw new Error(err);
    return true;
  });

  ipcMain.handle('dm:show-in-folder', (_event, filePath) => {
    if (!filePath) return false;
    if (fs.existsSync(filePath)) {
      shell.showItemInFolder(filePath);
      return true;
    }
    const dir = path.dirname(filePath);
    if (fs.existsSync(dir)) {
      shell.openPath(dir);
      return true;
    }
    return false;
  });

  ipcMain.handle('dm:open-extension-folder', () => {
    if (fs.existsSync(EXTENSION_DIR)) {
      shell.openPath(EXTENSION_DIR);
      return true;
    }
    return false;
  });

  ipcMain.handle('dm:read-clipboard-url', () => {
    const text = (clipboard.readText() || '').trim();
    if (/^https?:\/\/\S+/i.test(text)) {
      return text;
    }
    return '';
  });

  ipcMain.handle('dm:copy-text', (_event, text) => {
    clipboard.writeText(String(text || ''));
    return true;
  });
}

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return;
  manager = new DownloadManager({
    dataDir: path.join(app.getPath('userData'), 'data'),
    downloadDir: path.join(app.getPath('downloads'), 'Icarus DM'),
  });
  await manager.init();

  // Sync Windows auto-start state if packaged
  if (app.isPackaged) {
    const loginSettings = app.getLoginItemSettings();
    if (loginSettings.openAtLogin !== Boolean(manager.settings.launchAtLogin)) {
      applyAutoStartSetting(manager.settings.launchAtLogin);
    }
  }

  manager.on('taskAdded', (snapshot) => sendToRenderer('dm:task-added', snapshot, true));
  manager.on('taskUpdate', (snapshot) => sendToRenderer('dm:task-update', snapshot, true));
  manager.on('taskRemoved', (id) => sendToRenderer('dm:task-removed', id, true));
  manager.on('settingsUpdate', (settings) => {
    sendToRenderer('dm:settings-update', settings, true);
    rebuildTrayMenu();
  });

  let lastTrayTooltipAt = 0;
  manager.on('statsUpdate', (stats) => {
    // Zero-IPC Background Tray Mode: skip 150ms renderer IPC while hidden in System Tray
    sendToRenderer('dm:stats-update', stats, true);

    const now = Date.now();
    if (tray && (stats.activeCount === 0 || now - lastTrayTooltipAt >= 1000)) {
      lastTrayTooltipAt = now;
      if (stats.activeCount > 0) {
        tray.setToolTip(`Icarus DM — ${stats.activeCount} aktif (${formatTraySpeed(stats.totalSpeed)})`);
      } else {
        tray.setToolTip('Icarus DM — Siap menangkap unduhan');
      }
    }
    if (isWindowVisible()) {
      if (stats.activeCount > 0) {
        mainWindow.setProgressBar(stats.overallActiveProgress >= 0 ? stats.overallActiveProgress : 2);
      } else {
        mainWindow.setProgressBar(-1);
      }
    }
  });

  bridge = new BridgeServer({
    port: DEFAULT_BRIDGE_PORT,
    onPing: () => {
      const stats = manager.getGlobalStats();
      return {
        activeCount: stats.activeCount,
        queuedCount: stats.queuedCount,
        totalSpeed: stats.totalSpeed,
        defaultConnections: manager.settings.defaultConnections,
        downloadDir: manager.settings.downloadDir,
      };
    },
    onCapture: async (payload) => {
      if (payload.autoStart) {
        const created = await manager.addDownload({
          url: payload.url,
          fileName: payload.fileName,
          customHeaders: payload.customHeaders,
          startImmediately: true,
        });
        sendToRenderer('dm:browser-captured', {
          mode: 'auto',
          task: created,
          source: payload.source,
        });
        return { mode: 'auto', id: created.id, fileName: created.fileName };
      }

      // Confirmation mode: bring desktop window to front (even if hidden in tray) and open Add URL dialog
      await focusMainWindow();
      sendToRenderer('dm:browser-captured', {
        mode: 'prompt',
        payload,
      });
      return { mode: 'prompt', accepted: true };
    },
  });
  await bridge.start();

  registerIpcHandlers();
  createTray();
  await createWindow(!START_HIDDEN);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow(true);
    } else {
      focusMainWindow();
    }
  });
});

let hasCleanedUp = false;
app.on('before-quit', async (event) => {
  isQuitting = true;
  if (!hasCleanedUp) {
    event.preventDefault();
    hasCleanedUp = true;
    try {
      if (tray) {
        tray.destroy();
        tray = null;
      }
      if (bridge) await bridge.stop();
      if (manager) await manager.shutdown();
    } finally {
      app.quit();
    }
  }
});

app.on('window-all-closed', () => {
  // Keep running in System Tray when minimizeToTray is enabled
  const keepInTray = Boolean(manager && manager.settings.minimizeToTray !== false);
  if (!keepInTray && process.platform !== 'darwin') {
    app.quit();
  }
});
