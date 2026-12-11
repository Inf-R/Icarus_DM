'use strict';

const EventEmitter = require('events');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { DownloadTask } = require('./DownloadTask');
const {
  probeUrl,
  getUniqueFilePath,
  sanitizeFilename,
  extractFilenameFromUrl,
  computeSha256,
  getDiskSpace,
  formatBytesHuman,
  extractUrlsFromText,
  cloneDefaultCategories,
  resolveCategoryForFile,
} = require('./utils');

class DownloadManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.dataDir = options.dataDir || path.join(os.homedir(), '.icarus-dm');
    this.stateFile = path.join(this.dataDir, 'downloads.json');
    this.settingsFile = path.join(this.dataDir, 'settings.json');
    this._getDiskSpace = typeof options.getDiskSpaceFn === 'function' ? options.getDiskSpaceFn : getDiskSpace;

    this.settings = {
      downloadDir: options.downloadDir || path.join(os.homedir(), 'Downloads', 'Icarus DM'),
      rememberSaveDir: false,
      rememberedSaveDir: '',
      autoCategorize: true,
      categories: cloneDefaultCategories(),
      defaultConnections: 8,
      maxConcurrentDownloads: 3,
      globalSpeedLimit: 0, // bytes/sec, 0 = unlimited
      autoDetectClipboard: true,
      minimizeToTray: true,
      launchAtLogin: false,
    };

    /** @type {Map<string, DownloadTask>} */
    this.tasks = new Map();
    this._saveTimer = null;
    this._persistInterval = null;
  }

  async init() {
    await fsp.mkdir(this.dataDir, { recursive: true });

    // Load settings
    if (fs.existsSync(this.settingsFile)) {
      try {
        const raw = await fsp.readFile(this.settingsFile, 'utf8');
        const parsed = JSON.parse(raw);
        this.settings = { ...this.settings, ...parsed };
      } catch {
        // use defaults
      }
    }

    await fsp.mkdir(this.settings.downloadDir, { recursive: true });

    // Load persisted tasks
    if (fs.existsSync(this.stateFile)) {
      try {
        const raw = await fsp.readFile(this.stateFile, 'utf8');
        const list = JSON.parse(raw);
        if (Array.isArray(list)) {
          for (const item of list) {
            // Never auto-resume interrupted tasks silently on boot; restore as paused
            if (item.status === 'downloading' || item.status === 'probing') {
              item.status = 'paused';
            }
            const task = new DownloadTask({
              ...item,
              getDiskSpaceFn: this._getDiskSpace,
              getCategoriesFn: () => this.settings.categories,
            });
            this._attachTaskListeners(task);
            this.tasks.set(task.id, task);
          }
        }
      } catch {
        // start fresh if corrupted
      }
    }

    // Periodic persistence every 2s while any download is active
    this._persistInterval = setInterval(() => {
      if (this.getActiveTasks().length > 0) {
        this._saveStateNow().catch(() => {});
      }
    }, 2000);
  }

  _attachTaskListeners(task) {
    task.on('progress', (snapshot) => {
      this.emit('taskUpdate', snapshot);
      this.emit('statsUpdate', this.getGlobalStats());
    });

    task.on('stateChange', (snapshot) => {
      this._applyGlobalSpeedLimit();
      this._scheduleSave();
      this.emit('taskUpdate', snapshot);
      this.emit('statsUpdate', this.getGlobalStats());
      if (snapshot.status === 'completed' || snapshot.status === 'paused' || snapshot.status === 'error' || snapshot.status === 'cancelled') {
        this._processQueue();
      }
    });
  }

  async probe(url, customHeaders = {}) {
    return probeUrl(url, customHeaders);
  }

  async getDiskSpaceInfo(targetDir) {
    const dir = targetDir || this.getEffectiveDownloadDir();
    const disk = await this._getDiskSpace(dir);
    if (!disk) return null;

    // Estimate unallocated bytes still required by active/queued tasks on the same drive root
    const targetRoot = (disk.root || '').toLowerCase();
    let pendingOnDriveBytes = 0;
    for (const task of this.tasks.values()) {
      if (task.status !== 'downloading' && task.status !== 'probing' && task.status !== 'queued') continue;
      if (!task.totalSize || task.totalSize <= 0) continue;
      const taskRoot = (path.parse(path.resolve(task.savePath)).root || '').toLowerCase();
      if (taskRoot !== targetRoot) continue;

      let allocated = 0;
      if (task.tempPath && fs.existsSync(task.tempPath)) {
        try {
          allocated = fs.statSync(task.tempPath).size || 0;
        } catch {
          allocated = 0;
        }
      }
      pendingOnDriveBytes += Math.max(0, task.totalSize - allocated);
    }

    return {
      ...disk,
      pendingOnDriveBytes,
      effectiveFreeBytes: Math.max(0, disk.freeBytes - pendingOnDriveBytes),
    };
  }

  getEffectiveDownloadDir() {
    return this.settings.rememberSaveDir && this.settings.rememberedSaveDir
      ? this.settings.rememberedSaveDir
      : this.settings.downloadDir;
  }

  resolveSaveDirectory(fileName, explicitDir = null, allowAutoCategory = true) {
    // 1. Explicit directory chosen by user always wins
    if (explicitDir) {
      const cat = resolveCategoryForFile(fileName, this.settings.categories);
      return { saveDir: explicitDir, categoryName: cat ? cat.name : null, categorized: false };
    }
    // 2. "Ingat path ini" overrides auto-categorization so multi-part files stay together
    if (this.settings.rememberSaveDir && this.settings.rememberedSaveDir) {
      return { saveDir: this.settings.rememberedSaveDir, categoryName: null, categorized: false };
    }
    // 3. Auto-category subfolder under default downloadDir (IDM-style)
    if (allowAutoCategory && this.settings.autoCategorize !== false) {
      const cat = resolveCategoryForFile(fileName, this.settings.categories);
      if (cat && cat.folder) {
        const safeFolder = sanitizeFilename(cat.folder);
        return {
          saveDir: path.join(this.settings.downloadDir, safeFolder),
          categoryName: cat.name,
          categorized: true,
        };
      }
    }
    return { saveDir: this.settings.downloadDir, categoryName: null, categorized: false };
  }

  async addDownload(opts) {
    const url = (opts.url || '').trim();
    if (!url) throw new Error('URL tidak boleh kosong');

    let probeInfo = null;
    if (!opts.skipProbe && (!opts.fileName || opts.totalSize === undefined)) {
      probeInfo = await probeUrl(url, opts.customHeaders || {});
    }

    const rawFileName = opts.fileName || (probeInfo && probeInfo.fileName) || extractFilenameFromUrl(url);
    const safeName = sanitizeFilename(rawFileName);
    const resolvedDir = this.resolveSaveDirectory(safeName, opts.saveDir || null, opts.autoCategorize !== false);
    const saveDir = resolvedDir.saveDir;
    const uniqueSavePath = await getUniqueFilePath(saveDir, safeName);
    const finalFileName = path.basename(uniqueSavePath);

    const totalSize = opts.totalSize !== undefined ? opts.totalSize : (probeInfo && probeInfo.totalSize) || 0;

    // Pre-check disk space when size is already known
    if (totalSize > 0 && !opts.skipDiskCheck) {
      const disk = await this._getDiskSpace(saveDir);
      if (disk && totalSize > disk.freeBytes) {
        throw new Error(
          `Ruang disk di ${disk.root} tidak cukup (butuh ${formatBytesHuman(totalSize)}, tersisa ${formatBytesHuman(disk.freeBytes)})`
        );
      }
    }

    const id = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;

    const task = new DownloadTask({
      id,
      url,
      finalUrl: opts.finalUrl || (probeInfo && probeInfo.finalUrl) || url,
      fileName: finalFileName,
      savePath: uniqueSavePath,
      tempPath: `${uniqueSavePath}.icarus`,
      totalSize,
      acceptRanges: opts.acceptRanges !== undefined ? opts.acceptRanges : Boolean(probeInfo && probeInfo.acceptRanges),
      mimeType: opts.mimeType || (probeInfo && probeInfo.mimeType) || 'application/octet-stream',
      etag: opts.etag || (probeInfo && probeInfo.etag) || null,
      isAutoName: Boolean(opts.isAutoName),
      categoryName: resolvedDir.categoryName,
      customHeaders: opts.customHeaders || {},
      connections: Math.max(1, Math.min(32, Number(opts.connections) || this.settings.defaultConnections)),
      speedLimit: Math.max(0, Number(opts.speedLimit) || 0),
      status: opts.startImmediately === false ? 'paused' : 'queued',
      getDiskSpaceFn: this._getDiskSpace,
      getCategoriesFn: () => this.settings.categories,
    });

    this._attachTaskListeners(task);
    this.tasks.set(task.id, task);
    await this._saveStateNow();
    this.emit('taskAdded', task.getSnapshot());
    this.emit('statsUpdate', this.getGlobalStats());

    if (opts.startImmediately !== false) {
      this._processQueue();
    }

    return task.getSnapshot();
  }

  /**
   * Adds multiple direct URLs in one batch without blocking on sequential probing.
   */
  async addBatchDownloads(opts) {
    const urls = Array.isArray(opts.urls) ? extractUrlsFromText(opts.urls.join('\n')) : extractUrlsFromText(opts.rawText || '');
    if (urls.length === 0) {
      throw new Error('Tidak ditemukan URL http:// atau https:// yang valid');
    }

    const baseDir = opts.saveDir || this.getEffectiveDownloadDir();
    const useAutoCategory =
      opts.useAutoCategory !== undefined
        ? Boolean(opts.useAutoCategory)
        : Boolean(!opts.saveDir && !this.settings.rememberSaveDir && this.settings.autoCategorize !== false);
    await fsp.mkdir(baseDir, { recursive: true });

    const connections = Math.max(1, Math.min(32, Number(opts.connections) || this.settings.defaultConnections));
    const speedLimit = Math.max(0, Number(opts.speedLimit) || 0);
    const startImmediately = opts.startImmediately !== false;
    const customHeaders = opts.customHeaders || {};

    const reservedPaths = new Set();
    const added = [];

    for (const url of urls) {
      const provisionalName = sanitizeFilename(extractFilenameFromUrl(url));
      const ext = path.extname(provisionalName);
      const base = path.basename(provisionalName, ext);

      let itemDir = baseDir;
      let categoryName = null;
      if (useAutoCategory) {
        const matched = resolveCategoryForFile(provisionalName, this.settings.categories);
        if (matched && matched.folder) {
          itemDir = path.join(baseDir, sanitizeFilename(matched.folder));
          categoryName = matched.name;
        }
      }

      let uniqueSavePath = await getUniqueFilePath(itemDir, provisionalName);
      let idx = 1;
      while (reservedPaths.has(uniqueSavePath.toLowerCase())) {
        uniqueSavePath = await getUniqueFilePath(itemDir, `${base} (${idx})${ext}`);
        idx += 1;
      }
      reservedPaths.add(uniqueSavePath.toLowerCase());

      const id = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const task = new DownloadTask({
        id,
        url,
        finalUrl: url,
        fileName: path.basename(uniqueSavePath),
        savePath: uniqueSavePath,
        tempPath: `${uniqueSavePath}.icarus`,
        totalSize: 0,
        acceptRanges: false,
        isAutoName: true,
        autoCategorizeBaseDir: useAutoCategory ? baseDir : null,
        categoryName,
        customHeaders: { ...customHeaders },
        connections,
        speedLimit,
        status: startImmediately ? 'queued' : 'paused',
        getDiskSpaceFn: this._getDiskSpace,
        getCategoriesFn: () => this.settings.categories,
      });

      this._attachTaskListeners(task);
      this.tasks.set(task.id, task);
      const snap = task.getSnapshot();
      added.push(snap);
      this.emit('taskAdded', snap);
    }

    await this._saveStateNow();
    this.emit('statsUpdate', this.getGlobalStats());

    if (startImmediately) {
      this._processQueue();
    }

    return { added, count: added.length };
  }

  /**
   * Refreshes an expired URL for an existing download and resumes from saved segment progress.
   */
  async updateDownloadAddress(id, { url, customHeaders, resumeImmediately = true } = {}) {
    const task = this.tasks.get(id);
    if (!task) throw new Error('Unduhan tidak ditemukan');
    if (task.status === 'completed') throw new Error('Unduhan sudah selesai');

    const newUrl = (url || '').trim();
    if (!/^https?:\/\/\S+/i.test(newUrl)) {
      throw new Error('Link baru harus diawali http:// atau https://');
    }

    if (task.status === 'downloading' || task.status === 'probing' || task.status === 'queued') {
      await task.pause();
    }

    const mergedHeaders =
      customHeaders && Object.keys(customHeaders).length > 0 ? { ...customHeaders } : { ...task.customHeaders };

    const info = await probeUrl(newUrl, mergedHeaders);

    // Protect existing partial bytes from corruption if user pasted a link to a different file
    if (task.totalSize > 0 && info.totalSize > 0 && info.totalSize !== task.totalSize) {
      throw new Error(
        `Ukuran file link baru (${formatBytesHuman(info.totalSize)}) tidak sama dengan file sebelumnya (${formatBytesHuman(task.totalSize)}). Pastikan link mengarah ke file yang sama.`
      );
    }

    const hasPartialProgress = task.downloadedBytes > 0 && task.segments.length > 0;
    if (hasPartialProgress && !info.acceptRanges) {
      throw new Error(
        'Link baru tidak mendukung HTTP Range (Resume), sehingga tidak dapat melanjutkan progres yang sudah tersimpan.'
      );
    }

    task.url = newUrl;
    task.finalUrl = info.finalUrl;
    task.etag = info.etag || task.etag;
    task.customHeaders = mergedHeaders;
    task.error = null;

    if (!task.totalSize && info.totalSize > 0) {
      task.totalSize = info.totalSize;
      task.acceptRanges = info.acceptRanges;
      task.mimeType = info.mimeType || task.mimeType;
    }

    await this._saveStateNow();
    this.emit('taskUpdate', task.getSnapshot());

    if (resumeImmediately) {
      return this.resume(id);
    }
    return task.getSnapshot();
  }

  async pause(id) {
    const task = this.tasks.get(id);
    if (!task) return null;
    await task.pause();
    return task.getSnapshot();
  }

  async resume(id) {
    const task = this.tasks.get(id);
    if (!task) return null;
    if (task.status === 'completed' || task.status === 'downloading') return task.getSnapshot();

    task.error = null;
    task.status = 'queued';
    this.emit('taskUpdate', task.getSnapshot());
    this._processQueue();
    return task.getSnapshot();
  }

  async pauseAll() {
    const ops = [];
    for (const task of this.tasks.values()) {
      if (task.status === 'downloading' || task.status === 'probing' || task.status === 'queued') {
        ops.push(task.pause());
      }
    }
    await Promise.all(ops);
    await this._saveStateNow();
    return this.getAllSnapshots();
  }

  async resumeAll() {
    for (const task of this.tasks.values()) {
      if (task.status === 'paused' || task.status === 'error') {
        task.error = null;
        task.status = 'queued';
        this.emit('taskUpdate', task.getSnapshot());
      }
    }
    this._processQueue();
    await this._saveStateNow();
    return this.getAllSnapshots();
  }

  async setTaskSpeedLimit(id, bytesPerSec) {
    const task = this.tasks.get(id);
    if (!task) return null;
    task.setSpeedLimit(bytesPerSec);
    this._scheduleSave();
    this.emit('taskUpdate', task.getSnapshot());
    return task.getSnapshot();
  }

  async remove(id, deleteFile = false) {
    const task = this.tasks.get(id);
    if (!task) return false;
    await task.cancel(true);

    if (deleteFile && task.savePath && fs.existsSync(task.savePath)) {
      try {
        await fsp.unlink(task.savePath);
      } catch {
        // ignore if locked
      }
    }

    this.tasks.delete(id);
    await this._saveStateNow();
    this.emit('taskRemoved', id);
    this.emit('statsUpdate', this.getGlobalStats());
    this._processQueue();
    return true;
  }

  async clearCompleted() {
    const removed = [];
    for (const [id, task] of this.tasks.entries()) {
      if (task.status === 'completed') {
        this.tasks.delete(id);
        removed.push(id);
      }
    }
    if (removed.length > 0) {
      await this._saveStateNow();
      for (const id of removed) {
        this.emit('taskRemoved', id);
      }
      this.emit('statsUpdate', this.getGlobalStats());
    }
    return removed;
  }

  async verifySha256(id, onProgress) {
    const task = this.tasks.get(id);
    if (!task) throw new Error('Unduhan tidak ditemukan');
    if (task.status !== 'completed') throw new Error('Unduhan belum selesai');
    if (!fs.existsSync(task.savePath)) throw new Error('File tidak ditemukan di disk');

    const hash = await computeSha256(task.savePath, onProgress);
    task.sha256 = hash;
    await this._saveStateNow();
    this.emit('taskUpdate', task.getSnapshot());
    return hash;
  }

  async updateSettings(partial) {
    let nextCategories = this.settings.categories;
    if (partial.resetCategories) {
      nextCategories = cloneDefaultCategories();
    } else if (Array.isArray(partial.categories)) {
      nextCategories = partial.categories
        .filter((c) => c && c.id && c.folder)
        .map((c) => ({
          id: String(c.id),
          name: String(c.name || c.folder).trim(),
          folder: sanitizeFilename(String(c.folder).trim()),
          extensions: Array.isArray(c.extensions)
            ? c.extensions.map((e) => String(e).replace(/^\./, '').trim().toLowerCase()).filter(Boolean)
            : [],
        }));
    }

    const cleanPartial = { ...partial };
    delete cleanPartial.resetCategories;

    this.settings = {
      ...this.settings,
      ...cleanPartial,
      categories: nextCategories,
      autoCategorize: cleanPartial.autoCategorize !== undefined ? Boolean(cleanPartial.autoCategorize) : this.settings.autoCategorize !== false,
      defaultConnections: Math.max(1, Math.min(32, Number(partial.defaultConnections ?? this.settings.defaultConnections) || 8)),
      maxConcurrentDownloads: Math.max(1, Math.min(10, Number(partial.maxConcurrentDownloads ?? this.settings.maxConcurrentDownloads) || 3)),
      globalSpeedLimit: Math.max(0, Number(partial.globalSpeedLimit ?? this.settings.globalSpeedLimit) || 0),
    };

    if (this.settings.downloadDir) {
      await fsp.mkdir(this.settings.downloadDir, { recursive: true });
    }
    if (this.settings.rememberSaveDir && this.settings.rememberedSaveDir) {
      await fsp.mkdir(this.settings.rememberedSaveDir, { recursive: true });
    }

    await fsp.writeFile(this.settingsFile, JSON.stringify(this.settings, null, 2), 'utf8');
    this._applyGlobalSpeedLimit();
    this._processQueue();
    this.emit('settingsUpdate', { ...this.settings });
    return { ...this.settings };
  }

  getActiveTasks() {
    const active = [];
    for (const task of this.tasks.values()) {
      if (task.status === 'downloading' || task.status === 'probing') {
        active.push(task);
      }
    }
    return active;
  }

  getAllSnapshots() {
    return Array.from(this.tasks.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((t) => t.getSnapshot());
  }

  getGlobalStats() {
    let totalSpeed = 0;
    let activeCount = 0;
    let queuedCount = 0;
    let pausedCount = 0;
    let completedCount = 0;
    let totalActiveBytes = 0;
    let downloadedActiveBytes = 0;

    for (const task of this.tasks.values()) {
      if (task.status === 'downloading' || task.status === 'probing') {
        activeCount += 1;
        totalSpeed += task._currentSpeed || 0;
        if (task.totalSize > 0) {
          totalActiveBytes += task.totalSize;
          downloadedActiveBytes += task.segments.length > 0 ? task._sumDownloaded() : task.downloadedBytes;
        }
      } else if (task.status === 'queued') {
        queuedCount += 1;
      } else if (task.status === 'paused' || task.status === 'error') {
        pausedCount += 1;
      } else if (task.status === 'completed') {
        completedCount += 1;
      }
    }

    return {
      totalSpeed,
      activeCount,
      queuedCount,
      pausedCount,
      completedCount,
      totalCount: this.tasks.size,
      overallActiveProgress: totalActiveBytes > 0 ? downloadedActiveBytes / totalActiveBytes : activeCount > 0 ? -1 : 0,
    };
  }

  _processQueue() {
    const active = this.getActiveTasks();
    let slots = this.settings.maxConcurrentDownloads - active.length;
    if (slots <= 0) return;

    const queued = Array.from(this.tasks.values())
      .filter((t) => t.status === 'queued')
      .sort((a, b) => a.createdAt - b.createdAt);

    for (const task of queued) {
      if (slots <= 0) break;
      slots -= 1;
      task.start().catch(() => {});
    }
    this._applyGlobalSpeedLimit();
  }

  _applyGlobalSpeedLimit() {
    const active = this.getActiveTasks();
    if (active.length === 0) return;

    const globalLimit = this.settings.globalSpeedLimit;
    for (const task of active) {
      if (globalLimit > 0) {
        const share = Math.max(16 * 1024, Math.floor(globalLimit / active.length));
        const effective = task.speedLimit > 0 ? Math.min(task.speedLimit, share) : share;
        task._limiter.setLimit(effective);
      } else {
        task._limiter.setLimit(task.speedLimit);
      }
    }
  }

  _scheduleSave() {
    if (this._saveTimer) clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      this._saveStateNow().catch(() => {});
    }, 300);
  }

  async _saveStateNow() {
    const list = Array.from(this.tasks.values()).map((t) => t.toJSON());
    const tmp = `${this.stateFile}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(list, null, 2), 'utf8');
    await fsp.rename(tmp, this.stateFile);
  }

  async shutdown() {
    if (this._persistInterval) clearInterval(this._persistInterval);
    if (this._saveTimer) clearTimeout(this._saveTimer);
    await this.pauseAll();
    await this._saveStateNow();
  }
}

module.exports = {
  DownloadManager,
};
