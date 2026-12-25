'use strict';

(() => {
  const state = {
    tasks: new Map(),
    settings: {
      downloadDir: '',
      rememberSaveDir: false,
      rememberedSaveDir: '',
      autoCategorize: true,
      categories: [],
      defaultConnections: 8,
      maxConcurrentDownloads: 3,
      globalSpeedLimit: 0,
      minimizeToTray: true,
      launchAtLogin: false,
    },
    stats: {
      totalSpeed: 0,
      activeCount: 0,
      queuedCount: 0,
      pausedCount: 0,
      completedCount: 0,
      totalCount: 0,
    },
    filter: 'all',
    search: '',
    selectedId: null,
    deleteTargetId: null,
    refreshTargetId: null,
    refreshCapturedHeaders: null,
    lastProbe: null,
    lastAddDisk: null,
    addFolderManuallyPicked: false,
    capturedHeaders: null,
    bridge: {
      listening: false,
      port: 17420,
      extensionDir: '',
    },
    speedHistory: new Array(24).fill(0),
    hashingId: null,
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  // Formatters
  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '—';
    if (bytes === 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    const val = bytes / Math.pow(1024, i);
    return `${val >= 100 || i === 0 ? val.toFixed(0) : val.toFixed(2)} ${units[i]}`;
  }

  function formatSpeed(bps) {
    if (!bps || bps <= 0) return '0 B/s';
    return `${formatBytes(bps)}/s`;
  }

  function formatEta(seconds) {
    if (!Number.isFinite(seconds) || seconds === null || seconds < 0) return '—';
    const s = Math.ceil(seconds);
    if (s < 60) return `${s} dtk`;
    const m = Math.floor(s / 60);
    const remS = s % 60;
    if (m < 60) return `${m} mnt ${remS} dtk`;
    const h = Math.floor(m / 60);
    const remM = m % 60;
    return `${h} jam ${remM} mnt`;
  }

  function statusLabel(status) {
    switch (status) {
      case 'downloading': return 'Mengunduh';
      case 'probing': return 'Memeriksa';
      case 'queued': return 'Antrean';
      case 'paused': return 'Dijeda';
      case 'completed': return 'Selesai';
      case 'error': return 'Gagal';
      case 'cancelled': return 'Dibatalkan';
      default: return status;
    }
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function showToast(message, type = 'info') {
    const container = $('toast-container');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3400);
  }

  // Filtering
  function getFilteredTasks() {
    const q = state.search.trim().toLowerCase();
    return Array.from(state.tasks.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .filter((t) => {
        if (state.filter === 'active' && t.status !== 'downloading' && t.status !== 'probing') return false;
        if (state.filter === 'queued' && t.status !== 'queued') return false;
        if (state.filter === 'paused' && t.status !== 'paused' && t.status !== 'error') return false;
        if (state.filter === 'completed' && t.status !== 'completed') return false;
        if (q && !t.fileName.toLowerCase().includes(q) && !t.url.toLowerCase().includes(q)) return false;
        return true;
      });
  }

  // Rendering: Sidebar & Status Bar
  function renderStats() {
    const tasks = Array.from(state.tasks.values());
    let active = 0, queued = 0, paused = 0, completed = 0;
    for (const t of tasks) {
      if (t.status === 'downloading' || t.status === 'probing') active++;
      else if (t.status === 'queued') queued++;
      else if (t.status === 'paused' || t.status === 'error') paused++;
      else if (t.status === 'completed') completed++;
    }

    $('count-all').textContent = tasks.length;
    $('count-active').textContent = active;
    $('count-queued').textContent = queued;
    $('count-paused').textContent = paused;
    $('count-completed').textContent = completed;

    const totalSpeed = state.stats.totalSpeed || 0;
    $('global-speed-value').textContent = formatSpeed(totalSpeed);

    const limitTag = $('sidebar-limit-tag');
    if (state.settings.globalSpeedLimit > 0) {
      limitTag.textContent = `Maks ${formatSpeed(state.settings.globalSpeedLimit)}`;
      limitTag.classList.remove('hidden');
    } else {
      limitTag.classList.add('hidden');
    }

    const usingRemembered = Boolean(state.settings.rememberSaveDir && state.settings.rememberedSaveDir);
    $('status-folder-label').textContent = usingRemembered ? 'Path diingat:' : 'Folder default:';
    $('status-folder-link').textContent = usingRemembered
      ? state.settings.rememberedSaveDir
      : state.settings.downloadDir || '—';
    $('status-connections-info').textContent = `Default ${state.settings.defaultConnections} koneksi · Maks ${state.settings.maxConcurrentDownloads} bersamaan`;
    $('status-active-info').textContent = `${active} aktif · ${queued} antrean`;

    const bridgeDot = $('status-bridge-dot');
    const bridgeText = $('status-bridge-text');
    if (state.bridge.listening) {
      bridgeDot.classList.add('online');
      bridgeText.textContent = `Ekstensi Chrome: Siap (:${state.bridge.port})`;
    } else {
      bridgeDot.classList.remove('online');
      bridgeText.textContent = 'Ekstensi Chrome: Offline';
    }
  }

  function pushSpeedSample(bps) {
    state.speedHistory.push(bps || 0);
    if (state.speedHistory.length > 24) state.speedHistory.shift();
    const max = Math.max(1024 * 100, ...state.speedHistory);
    const container = $('speed-sparkline');
    container.innerHTML = state.speedHistory
      .map((val, idx) => {
        const pct = Math.max(8, Math.round((val / max) * 100));
        const isLast = idx === state.speedHistory.length - 1;
        return `<div class="spark-bar${isLast ? ' latest' : ''}" style="height:${val > 0 ? pct : 8}%"></div>`;
      })
      .join('');
  }

  // Rendering: Download List
  function renderSegmentMiniBar(task) {
    const segs = task.segments && task.segments.length > 0 ? task.segments : null;
    const fillClass =
      task.status === 'completed'
        ? 'completed'
        : task.status === 'paused'
          ? 'paused'
          : task.status === 'error'
            ? 'error'
            : '';

    if (!segs || !task.totalSize) {
      return `<div class="mini-seg-track"><div class="mini-seg-slot" style="flex:1"><div class="mini-seg-fill ${fillClass}" style="width:${task.percent}%"></div></div></div>`;
    }

    const total = task.totalSize || 1;
    const slots = segs
      .map((s) => {
        const weight = Math.max(1, (s.size / total) * 100);
        const cls = s.status === 'completed' ? 'completed' : fillClass;
        return `<div class="mini-seg-slot" style="flex:${weight}"><div class="mini-seg-fill ${cls}" style="width:${s.percent.toFixed(1)}%"></div></div>`;
      })
      .join('');

    return `<div class="mini-seg-track">${slots}</div>`;
  }

  function getPrimaryActionMeta(status) {
    if (status === 'downloading' || status === 'probing' || status === 'queued') {
      return { action: 'pause', title: 'Jeda', label: '⏸' };
    }
    if (status === 'paused' || status === 'error') {
      return { action: 'resume', title: 'Lanjutkan', label: '▶' };
    }
    if (status === 'completed') {
      return { action: 'open', title: 'Buka file', label: '↗' };
    }
    return null;
  }

  function createDownloadRowElement(t) {
    const row = document.createElement('div');
    row.className = 'download-row';
    row.dataset.id = t.id;
    row.innerHTML = `
      <div class="cell-name">
        <div class="file-title"></div>
        <div class="file-sub">
          <span class="status-pill"></span>
          <span class="conn-info"></span>
        </div>
      </div>
      <div class="cell-num cell-size"></div>
      <div class="progress-col">
        <div class="progress-meta">
          <span class="prog-pct"></span>
          <span class="prog-bytes"></span>
        </div>
        <div class="mini-seg-track"></div>
      </div>
      <div class="cell-speed"></div>
      <div class="cell-num cell-eta"></div>
      <div class="row-actions">
        <button type="button" class="icon-btn btn-primary-action" data-id="${t.id}"></button>
        <button type="button" class="icon-btn" data-action="folder" data-id="${t.id}" title="Tampilkan di folder">📁</button>
        <button type="button" class="icon-btn danger" data-action="delete" data-id="${t.id}" title="Hapus">✕</button>
      </div>
    `;
    return row;
  }

  function patchMiniSegTrack(trackEl, task) {
    const segs = task.segments && task.segments.length > 0 ? task.segments : null;
    const fillClass =
      task.status === 'completed'
        ? 'completed'
        : task.status === 'paused'
          ? 'paused'
          : task.status === 'error'
            ? 'error'
            : '';

    if (!segs || !task.totalSize) {
      if (trackEl.childElementCount !== 1) {
        trackEl.innerHTML = '<div class="mini-seg-slot" style="flex:1"><div class="mini-seg-fill"></div></div>';
      }
      const fill = trackEl.firstElementChild.firstElementChild;
      fill.className = `mini-seg-fill ${fillClass}`;
      fill.style.width = `${task.percent}%`;
      return;
    }

    const total = task.totalSize || 1;
    if (trackEl.childElementCount !== segs.length) {
      trackEl.innerHTML = segs
        .map(() => '<div class="mini-seg-slot"><div class="mini-seg-fill"></div></div>')
        .join('');
    }
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      const slot = trackEl.children[i];
      const fill = slot.firstElementChild;
      const weight = Math.max(1, (s.size / total) * 100);
      const cls = s.status === 'completed' ? 'completed' : fillClass;
      slot.style.flex = String(weight);
      fill.className = `mini-seg-fill ${cls}`;
      fill.style.width = `${s.percent.toFixed(1)}%`;
    }
  }

  function updateDownloadRowElement(row, t) {
    const isSelected = t.id === state.selectedId;
    row.classList.toggle('selected', isSelected);

    const sizeText = t.totalSize > 0 ? formatBytes(t.totalSize) : formatBytes(t.downloadedBytes);
    const downloadedText =
      t.totalSize > 0
        ? `${formatBytes(t.downloadedBytes)} / ${formatBytes(t.totalSize)}`
        : formatBytes(t.downloadedBytes);
    const speedText = t.status === 'downloading' ? formatSpeed(t.speed) : statusLabel(t.status);
    const etaText = t.status === 'downloading' ? formatEta(t.eta) : '—';

    const connInfo =
      t.status === 'downloading'
        ? `${t.activeConnections} koneksi aktif`
        : t.status === 'error'
          ? t.error || 'Terjadi kesalahan'
          : t.acceptRanges
            ? `${t.connections} segmen`
            : 'Koneksi tunggal';

    const titleEl = row.querySelector('.file-title');
    if (titleEl.textContent !== t.fileName) {
      titleEl.textContent = t.fileName;
      titleEl.title = t.fileName;
    }

    const pillEl = row.querySelector('.status-pill');
    const expectedPillClass = `status-pill pill-${t.status}`;
    if (pillEl.className !== expectedPillClass) {
      pillEl.className = expectedPillClass;
      pillEl.textContent = statusLabel(t.status);
    }

    const connEl = row.querySelector('.conn-info');
    if (connEl.textContent !== connInfo) {
      connEl.textContent = connInfo;
      connEl.title = connInfo;
    }

    const sizeEl = row.querySelector('.cell-size');
    if (sizeEl.textContent !== sizeText) sizeEl.textContent = sizeText;

    row.querySelector('.prog-pct').textContent = `${t.percent.toFixed(1)}%`;
    row.querySelector('.prog-bytes').textContent = downloadedText;
    patchMiniSegTrack(row.querySelector('.mini-seg-track'), t);

    const speedEl = row.querySelector('.cell-speed');
    speedEl.textContent = speedText;
    speedEl.classList.toggle('idle', t.status !== 'downloading');

    row.querySelector('.cell-eta').textContent = etaText;

    // Update primary action button IN PLACE so clicks are never lost mid-mousedown/mouseup
    const primaryBtn = row.querySelector('.btn-primary-action');
    const meta = getPrimaryActionMeta(t.status);
    if (meta) {
      primaryBtn.classList.remove('hidden');
      if (primaryBtn.dataset.action !== meta.action) {
        primaryBtn.dataset.action = meta.action;
        primaryBtn.title = meta.title;
        primaryBtn.textContent = meta.label;
      }
    } else {
      primaryBtn.classList.add('hidden');
      primaryBtn.removeAttribute('data-action');
    }
  }

  function renderDownloadList() {
    const listEl = $('download-list');
    const emptyEl = $('empty-state');
    const items = getFilteredTasks();

    if (items.length === 0) {
      listEl.innerHTML = '';
      emptyEl.classList.remove('hidden');
      if (state.tasks.size === 0) {
        $('empty-title').textContent = 'Belum ada unduhan';
        $('empty-desc').textContent =
          'Tempel direct link file besar (ISO, arsip, installer, dataset) untuk mengunduh dengan banyak koneksi paralel.';
        $('btn-empty-add').classList.remove('hidden');
      } else {
        $('empty-title').textContent = 'Tidak ada hasil yang cocok';
        $('empty-desc').textContent = 'Ubah filter kategori atau kata kunci pencarian untuk melihat unduhan lainnya.';
        $('btn-empty-add').classList.add('hidden');
      }
      return;
    }

    emptyEl.classList.add('hidden');

    // Index existing DOM rows by task id to preserve nodes across 150ms progress ticks
    const existingRows = new Map();
    for (const child of Array.from(listEl.children)) {
      if (child.dataset && child.dataset.id) {
        existingRows.set(child.dataset.id, child);
      }
    }

    const activeIds = new Set(items.map((t) => t.id));
    for (const [id, el] of existingRows.entries()) {
      if (!activeIds.has(id)) {
        el.remove();
        existingRows.delete(id);
      }
    }

    for (let i = 0; i < items.length; i++) {
      const task = items[i];
      let row = existingRows.get(task.id);
      if (!row) {
        row = createDownloadRowElement(task);
      }
      updateDownloadRowElement(row, task);

      // Only move DOM node if its position actually changed (never disturb element under cursor)
      const currentAtIndex = listEl.children[i];
      if (currentAtIndex !== row) {
        listEl.insertBefore(row, currentAtIndex || null);
      }
    }
  }

  // Rendering: Bottom Inspector
  function renderInspector() {
    const panel = $('inspector-panel');
    const task = state.selectedId ? state.tasks.get(state.selectedId) : null;

    if (!task) {
      panel.classList.add('hidden');
      return;
    }

    panel.classList.remove('hidden');
    $('insp-filename').textContent = task.fileName;

    const pill = $('insp-status-pill');
    pill.textContent = statusLabel(task.status);
    pill.className = `status-pill pill-${task.status}`;

    const toggleBtn = $('insp-btn-toggle');
    if (task.status === 'downloading' || task.status === 'probing' || task.status === 'queued') {
      toggleBtn.classList.remove('hidden');
      toggleBtn.textContent = 'Jeda';
      toggleBtn.dataset.mode = 'pause';
    } else if (task.status === 'paused' || task.status === 'error') {
      toggleBtn.classList.remove('hidden');
      toggleBtn.textContent = 'Lanjutkan';
      toggleBtn.dataset.mode = 'resume';
    } else {
      toggleBtn.classList.add('hidden');
    }

    const refreshBtn = $('insp-btn-refresh');
    const canRefresh = task.status === 'paused' || task.status === 'error' || task.status === 'queued';
    refreshBtn.classList.toggle('hidden', !canRefresh);
    refreshBtn.className = task.status === 'error' ? 'btn btn-sm btn-amber-outline' : 'btn btn-sm btn-ghost';
    if (!canRefresh) refreshBtn.classList.add('hidden');

    $('insp-btn-open').classList.toggle('hidden', task.status !== 'completed');
    $('insp-savepath').textContent = task.savePath;
    $('insp-savepath').title = task.savePath;
    $('insp-resume').textContent = task.acceptRanges
      ? `Didukung (HTTP Range · ${task.connections} koneksi)`
      : 'Tidak didukung oleh server (1 koneksi)';

    // Sync limit input only when not actively focused
    const limitInput = $('insp-limit-input');
    if (document.activeElement !== limitInput) {
      limitInput.value = task.speedLimit > 0 ? (task.speedLimit / (1024 * 1024)).toFixed(1) : '0';
    }

    // Error row
    const errRow = $('insp-error-row');
    if (task.error) {
      errRow.style.display = 'flex';
      $('insp-error-msg').textContent = task.error;
    } else {
      errRow.style.display = 'none';
    }

    // Segment Map & Cards
    const segs = task.segments || [];
    $('insp-seg-summary').textContent =
      segs.length > 0
        ? `${segs.length} segmen · ${task.activeConnections} aktif · ${task.percent.toFixed(1)}%`
        : 'Menunggu inisialisasi segmen';

    const total = task.totalSize || 1;
    const mapBar = $('insp-segment-bar');
    if (segs.length === 0) {
      mapBar.innerHTML = `<div class="seg-map-cell" style="flex:1"><div class="seg-map-fill" style="width:${task.percent}%"></div></div>`;
    } else {
      mapBar.innerHTML = segs
        .map((s) => {
          const weight = Math.max(1, (s.size / total) * 100);
          const cls =
            s.status === 'completed' || task.status === 'completed'
              ? 'completed'
              : task.status === 'paused'
                ? 'paused'
                : s.status === 'error'
                  ? 'error'
                  : '';
          return `<div class="seg-map-cell" style="flex:${weight}" title="Segmen #${s.id + 1}: ${s.percent.toFixed(1)}%"><div class="seg-map-fill ${cls}" style="width:${s.percent.toFixed(1)}%"></div></div>`;
        })
        .join('');
    }

    const segGrid = $('insp-segment-grid');
    segGrid.innerHTML = segs
      .map((s) => {
        const cls =
          s.status === 'completed' || task.status === 'completed'
            ? 'completed'
            : task.status === 'paused'
              ? 'paused'
              : s.status === 'error'
                ? 'error'
                : '';
        return `
          <div class="seg-card">
            <div class="seg-card-top">
              <span>Segmen #${s.id + 1}</span>
              <span>${s.percent.toFixed(0)}%</span>
            </div>
            <div class="seg-card-bar">
              <div class="seg-map-fill ${cls}" style="width:${s.percent.toFixed(1)}%"></div>
            </div>
            <div class="seg-card-bytes">${formatBytes(s.downloaded)} / ${formatBytes(s.size)}</div>
          </div>
        `;
      })
      .join('');

    // Checksum Box
    const checksumBox = $('insp-checksum-box');
    if (task.status === 'completed') {
      checksumBox.classList.remove('hidden');
      const hashRes = $('insp-hash-result');
      const compareWrap = $('insp-hash-compare-wrap');
      const hashBtn = $('insp-btn-hash');

      if (state.hashingId === task.id) {
        hashBtn.disabled = true;
      } else {
        hashBtn.disabled = false;
        hashBtn.textContent = task.sha256 ? 'Hitung ulang' : 'Hitung SHA-256';
      }

      if (task.sha256) {
        hashRes.textContent = task.sha256;
        hashRes.classList.remove('hidden');
        compareWrap.classList.remove('hidden');
        evaluateHashComparison(task.sha256);
      } else {
        hashRes.classList.add('hidden');
        compareWrap.classList.add('hidden');
      }
    } else {
      checksumBox.classList.add('hidden');
    }
  }

  function evaluateHashComparison(actualHash) {
    const expected = ($('insp-hash-expected').value || '').trim().toLowerCase();
    const verdict = $('insp-hash-verdict');
    if (!expected) {
      verdict.textContent = '';
      verdict.className = 'hash-verdict';
      return;
    }
    if (expected === actualHash.toLowerCase()) {
      verdict.textContent = 'Cocok ✓';
      verdict.className = 'hash-verdict match';
    } else {
      verdict.textContent = 'Tidak cocok ✕';
      verdict.className = 'hash-verdict mismatch';
    }
  }

  function renderAll() {
    renderStats();
    renderDownloadList();
    renderInspector();
  }

  // Modal helpers
  function openModal(id) {
    $(id).classList.remove('hidden');
  }

  function closeModal(id) {
    $(id).classList.add('hidden');
  }

  function matchCategoryClient(fileName) {
    if (!fileName || !Array.isArray(state.settings.categories)) return null;
    const clean = fileName.split('?')[0].split('#')[0];
    const dot = clean.lastIndexOf('.');
    if (dot < 0) return null;
    const ext = clean.slice(dot + 1).toLowerCase().trim();
    if (!ext) return null;
    return state.settings.categories.find((c) => Array.isArray(c.extensions) && c.extensions.includes(ext)) || null;
  }

  function joinPathClient(base, sub) {
    if (!base) return sub || '';
    const sep = base.includes('\\') ? '\\' : '/';
    return base.replace(/[\\/]+$/, '') + sep + sub;
  }

  function applyAutoCategoryPreview() {
    const badge = $('add-category-badge');
    const usingRemembered = Boolean(state.settings.rememberSaveDir && state.settings.rememberedSaveDir);

    if (state.addFolderManuallyPicked) {
      badge.classList.add('hidden');
      updateResetFolderVisibility('add-folder', 'btn-add-reset-folder');
      return;
    }

    if (usingRemembered) {
      $('add-folder').value = state.settings.rememberedSaveDir;
      badge.textContent = 'Path diingat';
      badge.className = 'cat-badge remembered';
      updateResetFolderVisibility('add-folder', 'btn-add-reset-folder');
      return;
    }

    const fileName =
      $('add-filename').value.trim() ||
      (state.lastProbe && state.lastProbe.fileName) ||
      ($('add-url').value.trim().split('/').pop() || '').split('?')[0];

    if (state.settings.autoCategorize !== false) {
      const cat = matchCategoryClient(fileName);
      if (cat && cat.folder) {
        $('add-folder').value = joinPathClient(state.settings.downloadDir, cat.folder);
        badge.textContent = `Kategori otomatis: ${cat.name}`;
        badge.className = 'cat-badge';
        updateResetFolderVisibility('add-folder', 'btn-add-reset-folder');
        return;
      }
    }

    $('add-folder').value = state.settings.downloadDir;
    badge.classList.add('hidden');
    updateResetFolderVisibility('add-folder', 'btn-add-reset-folder');
  }

  function updateResetFolderVisibility(inputId = 'add-folder', btnId = 'btn-add-reset-folder') {
    const current = ($(inputId).value || '').trim();
    const isDifferent = Boolean(current && state.settings.downloadDir && current !== state.settings.downloadDir);
    $(btnId).classList.toggle('hidden', !isDifferent);
  }

  function renderDiskGuard(barEl, diskInfo, requiredBytes = 0) {
    if (!diskInfo) {
      barEl.classList.add('hidden');
      return true;
    }
    barEl.classList.remove('hidden');
    const effFree = diskInfo.effectiveFreeBytes ?? diskInfo.freeBytes;
    const pendingNote =
      diskInfo.pendingOnDriveBytes > 0
        ? ` (${formatBytes(effFree)} tersedia setelah antrean aktif)`
        : '';

    if (requiredBytes > 0 && requiredBytes > effFree) {
      barEl.className = 'disk-guard-bar danger';
      barEl.textContent = `Ruang disk di ${diskInfo.root} tidak cukup! File butuh ${formatBytes(requiredBytes)}, tersisa ${formatBytes(effFree)}. Pilih drive lain.`;
      return false;
    }

    if (requiredBytes > 0 && effFree - requiredBytes < 500 * 1024 * 1024) {
      barEl.className = 'disk-guard-bar warn';
      barEl.textContent = `Ruang disk di ${diskInfo.root} hampir penuh setelah unduhan ini (sisa ~${formatBytes(effFree - requiredBytes)}).`;
      return true;
    }

    barEl.className = 'disk-guard-bar';
    barEl.textContent = `Ruang tersedia di ${diskInfo.root}: ${formatBytes(diskInfo.freeBytes)}${pendingNote}`;
    return true;
  }

  async function refreshAddDiskInfo() {
    const dir = ($('add-folder').value || '').trim() || state.settings.downloadDir;
    try {
      const disk = await window.icarus.getDiskSpace(dir);
      state.lastAddDisk = disk;
      const required = state.lastProbe && state.lastProbe.totalSize > 0 ? state.lastProbe.totalSize : 0;
      const enough = renderDiskGuard($('add-disk-info'), disk, required);
      $('btn-submit-add').disabled = !enough;
    } catch {
      $('add-disk-info').classList.add('hidden');
      $('btn-submit-add').disabled = false;
    }
  }

  async function refreshBatchDiskInfo() {
    const dir = ($('batch-folder').value || '').trim() || state.settings.downloadDir;
    try {
      const disk = await window.icarus.getDiskSpace(dir);
      renderDiskGuard($('batch-disk-info'), disk, 0);
    } catch {
      $('batch-disk-info').classList.add('hidden');
    }
  }

  function extractUrlsClient(rawText) {
    if (!rawText) return [];
    const matches = rawText.match(/https?:\/\/[^\s"'<>`]+/gi) || [];
    const seen = new Set();
    const list = [];
    for (let raw of matches) {
      raw = raw.replace(/[),.;\]]+$/, '');
      try {
        const parsed = new URL(raw);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
        const norm = parsed.toString();
        if (!seen.has(norm)) {
          seen.add(norm);
          list.push(norm);
        }
      } catch {}
    }
    return list;
  }

  function updateBatchUrlCount() {
    const urls = extractUrlsClient($('batch-urls').value);
    $('batch-url-count').textContent = `${urls.length} URL`;
    const btn = $('btn-submit-batch');
    btn.disabled = urls.length === 0;
    btn.textContent = urls.length > 0 ? `Tambahkan ${urls.length} unduhan` : 'Tambahkan ke antrean';
  }

  async function openBatchModal() {
    $('batch-urls').value = '';
    $('batch-status').textContent =
      'Teks bebas juga bisa ditempel—URL http/https otomatis diekstrak dan duplikat dibuang.';
    $('batch-status').className = 'field-hint';
    const usingRemembered = Boolean(state.settings.rememberSaveDir && state.settings.rememberedSaveDir);
    $('batch-folder').value = usingRemembered ? state.settings.rememberedSaveDir : state.settings.downloadDir;
    $('batch-remember-path').checked = usingRemembered;
    $('batch-auto-category').checked = !usingRemembered && state.settings.autoCategorize !== false;
    updateResetFolderVisibility('batch-folder', 'btn-batch-reset-folder');
    $('batch-connections').value = state.settings.defaultConnections;
    $('batch-conn-val').textContent = state.settings.defaultConnections;
    $('batch-limit').value = '0';
    $('batch-start-now').checked = true;
    updateBatchUrlCount();
    openModal('modal-batch');
    $('batch-urls').focus();
    refreshBatchDiskInfo();
  }

  async function openRefreshModal(id) {
    const task = state.tasks.get(id);
    if (!task) return;
    state.refreshTargetId = id;
    state.refreshCapturedHeaders = null;
    $('refresh-filename').textContent = task.fileName;
    const progressMeta =
      task.totalSize > 0
        ? `Progres tersimpan: ${formatBytes(task.downloadedBytes)} / ${formatBytes(task.totalSize)} (${task.percent.toFixed(1)}%)`
        : `Progres tersimpan: ${formatBytes(task.downloadedBytes)}`;
    $('refresh-progress-meta').textContent = progressMeta;
    $('refresh-status').textContent = '';
    $('refresh-status').className = 'field-hint';
    $('refresh-referer').value = '';
    $('refresh-auth').value = '';
    $('refresh-resume-now').checked = true;

    let clipUrl = '';
    try {
      const candidate = await window.icarus.readClipboardUrl();
      if (candidate && candidate !== task.url) clipUrl = candidate;
    } catch {}
    $('refresh-url').value = clipUrl;

    openModal('modal-refresh');
    $('refresh-url').focus();
  }

  async function openAddModal(prefillUrl = '', capturedMeta = null) {
    state.lastProbe = null;
    state.lastAddDisk = null;
    state.addFolderManuallyPicked = false;
    state.capturedHeaders = capturedMeta && capturedMeta.customHeaders ? { ...capturedMeta.customHeaders } : null;
    $('probe-summary').classList.add('hidden');
    $('probe-status').textContent = '';
    $('probe-status').className = 'field-hint';
    $('btn-submit-add').disabled = false;
    $('add-filename').value = (capturedMeta && capturedMeta.fileName) || '';
    const usingRemembered = Boolean(state.settings.rememberSaveDir && state.settings.rememberedSaveDir);
    $('add-remember-path').checked = usingRemembered;
    $('add-connections').value = state.settings.defaultConnections;
    $('add-conn-val').textContent = state.settings.defaultConnections;
    $('add-limit').value = '0';
    $('add-start-now').checked = true;
    $('add-referer').value = (state.capturedHeaders && state.capturedHeaders.Referer) || '';
    $('add-auth').value =
      state.capturedHeaders && state.capturedHeaders.Cookie
        ? `Cookie: ${state.capturedHeaders.Cookie}`
        : (state.capturedHeaders && state.capturedHeaders.Authorization) || '';

    let initialUrl = prefillUrl;
    if (!initialUrl) {
      try {
        initialUrl = await window.icarus.readClipboardUrl();
      } catch {
        initialUrl = '';
      }
    }
    $('add-url').value = initialUrl;
    applyAutoCategoryPreview();

    openModal('modal-add');
    $('add-url').focus();
    refreshAddDiskInfo();
    if (initialUrl) {
      runProbe(initialUrl);
    }
  }

  function buildCustomHeadersFromForm() {
    const headers = state.capturedHeaders ? { ...state.capturedHeaders } : {};
    const ref = $('add-referer').value.trim();
    const auth = $('add-auth').value.trim();
    if (ref) headers.Referer = ref;
    else delete headers.Referer;
    if (auth) {
      if (auth.toLowerCase().startsWith('cookie:')) {
        headers.Cookie = auth.slice(7).trim();
      } else {
        headers.Authorization = auth;
      }
    } else {
      delete headers.Cookie;
      delete headers.Authorization;
    }
    return headers;
  }

  async function runProbe(urlOverride) {
    const url = (urlOverride || $('add-url').value || '').trim();
    if (!url) return;

    const statusEl = $('probe-status');
    statusEl.textContent = 'Memeriksa ukuran file dan dukungan multi-koneksi...';
    statusEl.className = 'field-hint';
    $('btn-probe-url').disabled = true;

    try {
      const info = await window.icarus.probeUrl(url, buildCustomHeadersFromForm());
      state.lastProbe = info;
      $('probe-size').textContent = info.totalSize > 0 ? formatBytes(info.totalSize) : 'Tidak diketahui';
      $('probe-ranges').textContent = info.acceptRanges ? 'Didukung (Cepat)' : '1 koneksi saja';
      $('probe-mime').textContent = (info.mimeType || 'octet-stream').split(';')[0];
      $('probe-summary').classList.remove('hidden');

      if (!$('add-filename').value.trim() && info.fileName) {
        $('add-filename').value = info.fileName;
      }
      applyAutoCategoryPreview();
      const isHtml = (info.mimeType || '').toLowerCase().includes('text/html');
      if (isHtml) {
        statusEl.textContent =
          'Peringatan: URL ini adalah halaman web (HTML), bukan direct link file. Klik tombol Download di browser agar ekstensi menangkap file aslinya.';
        statusEl.className = 'field-hint warn';
      } else {
        statusEl.textContent = info.acceptRanges
          ? 'Link valid. Server mendukung multi-koneksi paralel & resume.'
          : 'Link valid. Server hanya mendukung koneksi tunggal.';
        statusEl.className = 'field-hint ok';
      }
      refreshAddDiskInfo();
    } catch (err) {
      state.lastProbe = null;
      $('probe-summary').classList.add('hidden');
      statusEl.textContent = err.message || 'Gagal memeriksa link';
      statusEl.className = 'field-hint error';
      refreshAddDiskInfo();
    } finally {
      $('btn-probe-url').disabled = false;
    }
  }

  function renderCategoryEditor(categories) {
    const list = $('set-categories-list');
    list.innerHTML = (categories || [])
      .map(
        (cat) => `
        <div class="cat-editor-row" data-cat-id="${escapeHtml(cat.id)}" data-cat-name="${escapeHtml(cat.name)}">
          <input type="text" class="cat-folder-input" value="${escapeHtml(cat.folder)}" placeholder="Subfolder" title="Nama subfolder untuk ${escapeHtml(cat.name)}" />
          <input type="text" class="cat-ext-input" value="${escapeHtml((cat.extensions || []).join(', '))}" placeholder="zip, rar, 7z" title="Daftar ekstensi (pisahkan koma)" />
        </div>
      `
      )
      .join('');
  }

  function readCategoriesFromEditor() {
    const rows = document.querySelectorAll('#set-categories-list .cat-editor-row');
    return Array.from(rows).map((row) => ({
      id: row.dataset.catId,
      name: row.dataset.catName,
      folder: row.querySelector('.cat-folder-input').value.trim() || row.dataset.catName,
      extensions: row
        .querySelector('.cat-ext-input')
        .value.split(',')
        .map((s) => s.replace(/^\./, '').trim().toLowerCase())
        .filter(Boolean),
    }));
  }

  function openSettingsModal() {
    $('set-folder').value = state.settings.downloadDir;
    $('set-connections').value = state.settings.defaultConnections;
    $('set-concurrent').value = state.settings.maxConcurrentDownloads;
    $('set-global-limit').value =
      state.settings.globalSpeedLimit > 0
        ? (state.settings.globalSpeedLimit / (1024 * 1024)).toFixed(1)
        : '0';
    $('set-auto-categorize').checked = state.settings.autoCategorize !== false;
    $('set-minimize-tray').checked = state.settings.minimizeToTray !== false;
    $('set-launch-login').checked = Boolean(state.settings.launchAtLogin);
    renderCategoryEditor(state.settings.categories || []);
    $('set-ext-dir').value = state.bridge.extensionDir || '';
    const st = $('set-bridge-status');
    if (state.bridge.listening) {
      st.textContent = `Aktif · Port ${state.bridge.port}`;
      st.className = 'status-pill pill-completed';
    } else {
      st.textContent = 'Offline';
      st.className = 'status-pill pill-error';
    }
    openModal('modal-settings');
  }

  function openDeleteModal(id) {
    const task = state.tasks.get(id);
    if (!task) return;
    state.deleteTargetId = id;
    $('delete-target-text').textContent = `Hapus "${task.fileName}" dari daftar unduhan?`;
    $('delete-from-disk').checked = false;
    openModal('modal-delete');
  }

  // Event Wiring
  function bindEvents() {
    // Titlebar buttons
    $('btn-add-url').addEventListener('click', () => openAddModal());
    $('btn-batch-url').addEventListener('click', () => openBatchModal());
    $('btn-empty-add').addEventListener('click', () => openAddModal());
    $('btn-open-settings').addEventListener('click', openSettingsModal);
    $('status-folder-link').addEventListener('click', openSettingsModal);
    $('status-bridge-btn').addEventListener('click', openSettingsModal);
    $('btn-open-ext-folder').addEventListener('click', () => {
      window.icarus.openExtensionFolder();
    });

    $('btn-pause-all').addEventListener('click', async () => {
      await window.icarus.pauseAll();
      showToast('Semua unduhan aktif dijeda');
    });

    $('btn-resume-all').addEventListener('click', async () => {
      await window.icarus.resumeAll();
      showToast('Melanjutkan unduhan yang dijeda');
    });

    $('btn-clear-completed').addEventListener('click', async () => {
      const removed = await window.icarus.clearCompleted();
      if (removed.length > 0) {
        showToast(`${removed.length} unduhan selesai dibersihkan`);
      } else {
        showToast('Tidak ada unduhan selesai untuk dibersihkan');
      }
    });

    // Sidebar filter
    document.querySelectorAll('.nav-item[data-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.nav-item[data-filter]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        state.filter = btn.dataset.filter;
        renderDownloadList();
      });
    });

    // Search
    $('search-input').addEventListener('input', (e) => {
      state.search = e.target.value;
      renderDownloadList();
    });

    // Download list delegation
    $('download-list').addEventListener('click', async (e) => {
      const actionBtn = e.target.closest('button[data-action]');
      if (actionBtn) {
        e.stopPropagation();
        const { action, id } = actionBtn.dataset;
        const task = state.tasks.get(id);
        if (!task) return;

        try {
          if (action === 'pause') await window.icarus.pause(id);
          else if (action === 'resume') await window.icarus.resume(id);
          else if (action === 'open') await window.icarus.openFile(task.savePath);
          else if (action === 'folder') await window.icarus.showInFolder(task.savePath);
          else if (action === 'delete') openDeleteModal(id);
        } catch (err) {
          showToast(err.message || 'Gagal menjalankan aksi', 'error');
        }
        return;
      }

      const row = e.target.closest('.download-row');
      if (row) {
        state.selectedId = row.dataset.id;
        $('insp-hash-expected').value = '';
        renderDownloadList();
        renderInspector();
      }
    });

    // Inspector actions
    $('insp-btn-toggle').addEventListener('click', async () => {
      const task = state.tasks.get(state.selectedId);
      if (!task) return;
      if ($('insp-btn-toggle').dataset.mode === 'pause') {
        await window.icarus.pause(task.id);
      } else {
        await window.icarus.resume(task.id);
      }
    });

    $('insp-btn-refresh').addEventListener('click', () => {
      if (state.selectedId) openRefreshModal(state.selectedId);
    });

    $('insp-btn-close').addEventListener('click', () => {
      state.selectedId = null;
      renderDownloadList();
      renderInspector();
    });

    $('insp-btn-open').addEventListener('click', async () => {
      const task = state.tasks.get(state.selectedId);
      if (!task) return;
      try {
        await window.icarus.openFile(task.savePath);
      } catch (err) {
        showToast(err.message || 'File tidak dapat dibuka', 'error');
      }
    });

    $('insp-btn-folder').addEventListener('click', () => {
      const task = state.tasks.get(state.selectedId);
      if (task) window.icarus.showInFolder(task.savePath);
    });

    $('insp-btn-copy-url').addEventListener('click', async () => {
      const task = state.tasks.get(state.selectedId);
      if (!task) return;
      await window.icarus.copyText(task.url);
      showToast('URL disalin ke clipboard');
    });

    $('insp-limit-apply').addEventListener('click', async () => {
      if (!state.selectedId) return;
      const mbps = Math.max(0, parseFloat($('insp-limit-input').value) || 0);
      const bytesPerSec = Math.round(mbps * 1024 * 1024);
      await window.icarus.setTaskLimit(state.selectedId, bytesPerSec);
      showToast(bytesPerSec > 0 ? `Batas kecepatan diatur ke ${mbps} MB/s` : 'Batas kecepatan dilepas');
    });

    $('insp-btn-hash').addEventListener('click', async () => {
      const id = state.selectedId;
      if (!id) return;
      state.hashingId = id;
      $('insp-btn-hash').disabled = true;
      $('insp-btn-hash').textContent = 'Menghitung 0%...';
      try {
        await window.icarus.verifySha256(id);
        showToast('SHA-256 selesai dihitung', 'success');
      } catch (err) {
        showToast(err.message || 'Gagal menghitung SHA-256', 'error');
      } finally {
        state.hashingId = null;
        renderInspector();
      }
    });

    $('insp-hash-expected').addEventListener('input', () => {
      const task = state.tasks.get(state.selectedId);
      if (task && task.sha256) evaluateHashComparison(task.sha256);
    });

    // Modal close buttons & backdrop click
    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.close));
    });
    document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) backdrop.classList.add('hidden');
      });
    });

    // Add Download form
    $('add-connections').addEventListener('input', (e) => {
      $('add-conn-val').textContent = e.target.value;
    });

    $('btn-probe-url').addEventListener('click', () => runProbe());

    $('add-url').addEventListener('paste', () => {
      setTimeout(() => {
        const val = $('add-url').value.trim();
        if (/^https?:\/\/\S+/i.test(val)) runProbe(val);
      }, 30);
    });

    $('add-filename').addEventListener('input', () => {
      applyAutoCategoryPreview();
      refreshAddDiskInfo();
    });

    $('btn-add-browse').addEventListener('click', async () => {
      const folder = await window.icarus.chooseFolder($('add-folder').value);
      if (folder) {
        state.addFolderManuallyPicked = true;
        $('add-folder').value = folder;
        $('add-category-badge').classList.add('hidden');
        updateResetFolderVisibility('add-folder', 'btn-add-reset-folder');
        refreshAddDiskInfo();
      }
    });

    $('btn-add-reset-folder').addEventListener('click', () => {
      state.addFolderManuallyPicked = false;
      $('add-folder').value = state.settings.downloadDir;
      $('add-remember-path').checked = false;
      $('add-category-badge').classList.add('hidden');
      updateResetFolderVisibility('add-folder', 'btn-add-reset-folder');
      refreshAddDiskInfo();
    });

    // Batch Download form
    $('batch-urls').addEventListener('input', updateBatchUrlCount);
    $('batch-connections').addEventListener('input', (e) => {
      $('batch-conn-val').textContent = e.target.value;
    });

    $('btn-batch-import-txt').addEventListener('click', async () => {
      const res = await window.icarus.chooseTxtFile();
      if (!res || !res.content) return;
      const existing = $('batch-urls').value.trim();
      $('batch-urls').value = existing ? `${existing}\n${res.content}` : res.content;
      updateBatchUrlCount();
      showToast('Daftar URL diimpor dari file teks', 'success');
    });

    $('btn-batch-clear').addEventListener('click', () => {
      $('batch-urls').value = '';
      updateBatchUrlCount();
    });

    $('btn-batch-browse').addEventListener('click', async () => {
      const folder = await window.icarus.chooseFolder($('batch-folder').value);
      if (folder) {
        $('batch-folder').value = folder;
        $('batch-auto-category').checked = false;
        updateResetFolderVisibility('batch-folder', 'btn-batch-reset-folder');
        refreshBatchDiskInfo();
      }
    });

    $('btn-batch-reset-folder').addEventListener('click', () => {
      $('batch-folder').value = state.settings.downloadDir;
      $('batch-remember-path').checked = false;
      $('batch-auto-category').checked = state.settings.autoCategorize !== false;
      updateResetFolderVisibility('batch-folder', 'btn-batch-reset-folder');
      refreshBatchDiskInfo();
    });

    $('form-batch-download').addEventListener('submit', async (e) => {
      e.preventDefault();
      const urls = extractUrlsClient($('batch-urls').value);
      if (urls.length === 0) return;

      const submitBtn = $('btn-submit-batch');
      submitBtn.disabled = true;
      submitBtn.textContent = 'Menambahkan...';

      try {
        const chosenDir = $('batch-folder').value.trim() || state.settings.downloadDir;
        const rememberPath = $('batch-remember-path').checked;
        if (
          rememberPath !== Boolean(state.settings.rememberSaveDir) ||
          (rememberPath && chosenDir !== state.settings.rememberedSaveDir)
        ) {
          const updatedSettings = await window.icarus.updateSettings({
            rememberSaveDir: rememberPath,
            rememberedSaveDir: rememberPath ? chosenDir : '',
          });
          state.settings = updatedSettings;
          renderStats();
        }

        const limitMb = Math.max(0, parseFloat($('batch-limit').value) || 0);
        const result = await window.icarus.addBatchDownloads({
          urls,
          saveDir: chosenDir,
          useAutoCategory: $('batch-auto-category').checked,
          connections: parseInt($('batch-connections').value, 10) || state.settings.defaultConnections,
          speedLimit: Math.round(limitMb * 1024 * 1024),
          startImmediately: $('batch-start-now').checked,
        });

        if (result.added && result.added.length > 0) {
          state.selectedId = result.added[0].id;
        }
        closeModal('modal-batch');
        showToast(`${result.count} unduhan ditambahkan ke antrean`, 'success');
      } catch (err) {
        $('batch-status').textContent = err.message || 'Gagal menambahkan batch unduhan';
        $('batch-status').className = 'field-hint error';
      } finally {
        updateBatchUrlCount();
      }
    });

    // Refresh Link form
    $('form-refresh-link').addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = state.refreshTargetId;
      const url = $('refresh-url').value.trim();
      if (!id || !url) return;

      const submitBtn = $('btn-submit-refresh');
      const statusEl = $('refresh-status');
      submitBtn.disabled = true;
      submitBtn.textContent = 'Memeriksa link baru...';
      statusEl.textContent = 'Memvalidasi kecocokan ukuran file dan dukungan resume...';
      statusEl.className = 'field-hint';

      try {
        const customHeaders = state.refreshCapturedHeaders ? { ...state.refreshCapturedHeaders } : {};
        const ref = $('refresh-referer').value.trim();
        const auth = $('refresh-auth').value.trim();
        if (ref) customHeaders.Referer = ref;
        if (auth) {
          if (auth.toLowerCase().startsWith('cookie:')) {
            customHeaders.Cookie = auth.slice(7).trim();
          } else {
            customHeaders.Authorization = auth;
          }
        }

        await window.icarus.updateDownloadAddress({
          id,
          url,
          customHeaders: Object.keys(customHeaders).length > 0 ? customHeaders : undefined,
          resumeImmediately: $('refresh-resume-now').checked,
        });

        state.refreshTargetId = null;
        state.refreshCapturedHeaders = null;
        closeModal('modal-refresh');
        showToast('Link diperbarui! Melanjutkan dari progres tersimpan.', 'success');
      } catch (err) {
        statusEl.textContent = err.message || 'Gagal memperbarui link';
        statusEl.className = 'field-hint error';
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Perbarui & Lanjutkan';
      }
    });

    $('form-add-download').addEventListener('submit', async (e) => {
      e.preventDefault();
      const url = $('add-url').value.trim();
      if (!url) return;

      const submitBtn = $('btn-submit-add');
      submitBtn.disabled = true;
      submitBtn.textContent = 'Menyiapkan...';

      try {
        const limitMb = Math.max(0, parseFloat($('add-limit').value) || 0);
        const probeMatches = state.lastProbe && state.lastProbe.originalUrl === url;
        const chosenDir = $('add-folder').value.trim() || state.settings.downloadDir;
        const rememberPath = $('add-remember-path').checked;

        // Persist "Ingat path ini" preference so subsequent downloads (and Chrome auto-capture) reuse it
        if (
          rememberPath !== Boolean(state.settings.rememberSaveDir) ||
          (rememberPath && chosenDir !== state.settings.rememberedSaveDir)
        ) {
          const updatedSettings = await window.icarus.updateSettings({
            rememberSaveDir: rememberPath,
            rememberedSaveDir: rememberPath ? chosenDir : '',
          });
          state.settings = updatedSettings;
          renderStats();
        }

        const opts = {
          url,
          fileName: $('add-filename').value.trim() || (probeMatches ? state.lastProbe.fileName : undefined),
          saveDir: chosenDir,
          connections: parseInt($('add-connections').value, 10) || state.settings.defaultConnections,
          speedLimit: Math.round(limitMb * 1024 * 1024),
          startImmediately: $('add-start-now').checked,
          customHeaders: buildCustomHeadersFromForm(),
        };

        if (probeMatches) {
          opts.skipProbe = true;
          opts.finalUrl = state.lastProbe.finalUrl;
          opts.totalSize = state.lastProbe.totalSize;
          opts.acceptRanges = state.lastProbe.acceptRanges;
          opts.mimeType = state.lastProbe.mimeType;
          opts.etag = state.lastProbe.etag;
        }

        const created = await window.icarus.addDownload(opts);
        state.selectedId = created.id;
        closeModal('modal-add');
        showToast(`Ditambahkan: ${created.fileName}`, 'success');
      } catch (err) {
        $('probe-status').textContent = err.message || 'Gagal menambahkan unduhan';
        $('probe-status').className = 'field-hint error';
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Mulai unduh';
      }
    });

    // Settings form
    $('btn-set-browse').addEventListener('click', async () => {
      const folder = await window.icarus.chooseFolder($('set-folder').value);
      if (folder) $('set-folder').value = folder;
    });

    $('btn-reset-categories').addEventListener('click', async () => {
      const updated = await window.icarus.updateSettings({ resetCategories: true });
      state.settings = updated;
      renderCategoryEditor(updated.categories || []);
      showToast('Kategori dikembalikan ke bawaan', 'success');
    });

    $('form-settings').addEventListener('submit', async (e) => {
      e.preventDefault();
      const limitMb = Math.max(0, parseFloat($('set-global-limit').value) || 0);
      const updated = await window.icarus.updateSettings({
        downloadDir: $('set-folder').value.trim(),
        defaultConnections: parseInt($('set-connections').value, 10) || 8,
        maxConcurrentDownloads: parseInt($('set-concurrent').value, 10) || 3,
        globalSpeedLimit: Math.round(limitMb * 1024 * 1024),
        autoCategorize: $('set-auto-categorize').checked,
        categories: readCategoriesFromEditor(),
        minimizeToTray: $('set-minimize-tray').checked,
        launchAtLogin: $('set-launch-login').checked,
      });
      state.settings = updated;
      renderStats();
      closeModal('modal-settings');
      showToast('Pengaturan disimpan', 'success');
    });

    // Confirm delete
    $('btn-confirm-delete').addEventListener('click', async () => {
      const id = state.deleteTargetId;
      if (!id) return;
      const deleteFile = $('delete-from-disk').checked;
      await window.icarus.remove(id, deleteFile);
      if (state.selectedId === id) state.selectedId = null;
      state.deleteTargetId = null;
      closeModal('modal-delete');
      renderAll();
      showToast('Unduhan dihapus');
    });

    // Global Keyboard Shortcuts
    window.addEventListener('keydown', async (e) => {
      const tag = document.activeElement && document.activeElement.tagName;
      const inInput = tag === 'INPUT' || tag === 'TEXTAREA';

      if (e.key === 'Escape') {
        closeModal('modal-add');
        closeModal('modal-batch');
        closeModal('modal-refresh');
        closeModal('modal-settings');
        closeModal('modal-delete');
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        openBatchModal();
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        openAddModal();
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v' && !inInput) {
        const modalOpen = !$('modal-add').classList.contains('hidden');
        if (!modalOpen) {
          const clipUrl = await window.icarus.readClipboardUrl();
          if (clipUrl) {
            e.preventDefault();
            openAddModal(clipUrl);
          }
        }
        return;
      }

      if (!inInput && state.selectedId) {
        if (e.key === 'Delete') {
          openDeleteModal(state.selectedId);
        } else if (e.key === ' ') {
          e.preventDefault();
          const task = state.tasks.get(state.selectedId);
          if (!task) return;
          if (task.status === 'downloading' || task.status === 'queued') {
            await window.icarus.pause(task.id);
          } else if (task.status === 'paused' || task.status === 'error') {
            await window.icarus.resume(task.id);
          }
        }
      }
    });
  }

  // IPC Subscription
  function subscribeEngineEvents() {
    window.icarus.onTaskAdded((snapshot) => {
      state.tasks.set(snapshot.id, snapshot);
      renderAll();
    });

    window.icarus.onTaskUpdate((snapshot) => {
      state.tasks.set(snapshot.id, snapshot);
      renderDownloadList();
      if (state.selectedId === snapshot.id) {
        renderInspector();
      }
      renderStats();
    });

    window.icarus.onTaskRemoved((id) => {
      state.tasks.delete(id);
      if (state.selectedId === id) state.selectedId = null;
      renderAll();
    });

    window.icarus.onStatsUpdate((stats) => {
      state.stats = stats;
      renderStats();
    });

    window.icarus.onSettingsUpdate((settings) => {
      state.settings = settings;
      renderStats();
    });

    window.icarus.onChecksumProgress(({ id, percent }) => {
      if (state.hashingId === id && state.selectedId === id) {
        $('insp-btn-hash').textContent = `Menghitung ${percent}%...`;
      }
    });

    window.icarus.onBrowserCaptured((event) => {
      if (event.mode === 'auto' && event.task) {
        state.selectedId = event.task.id;
        renderAll();
        showToast(`Ditangkap dari Chrome: ${event.task.fileName}`, 'success');
      } else if (event.mode === 'prompt' && event.payload) {
        // If Refresh Link modal is open, fill the fresh Chrome URL + cookies right into it!
        const refreshOpen = !$('modal-refresh').classList.contains('hidden') && state.refreshTargetId;
        if (refreshOpen) {
          const hdrs = event.payload.customHeaders || {};
          state.refreshCapturedHeaders = { ...hdrs };
          $('refresh-url').value = event.payload.url || '';
          $('refresh-referer').value = hdrs.Referer || '';
          $('refresh-auth').value = hdrs.Cookie
            ? `Cookie: ${hdrs.Cookie}`
            : hdrs.Authorization || '';
          $('refresh-status').textContent = 'Link & cookie baru dari Chrome sudah diisikan. Klik "Perbarui & Lanjutkan".';
          $('refresh-status').className = 'field-hint ok';
          showToast('Link baru dari Chrome diisikan ke dialog Perbarui Link', 'success');
          return;
        }
        openAddModal(event.payload.url, event.payload);
        showToast('Link unduhan ditangkap dari Chrome');
      }
    });

    window.icarus.onFullSync((sync) => {
      if (!sync) return;
      state.tasks.clear();
      for (const task of sync.tasks || []) {
        state.tasks.set(task.id, task);
      }
      if (sync.settings) state.settings = sync.settings;
      if (sync.stats) state.stats = sync.stats;
      if (state.selectedId && !state.tasks.has(state.selectedId)) {
        state.selectedId = null;
      }
      renderAll();
    });

    // Sparkline tick every 500ms
    setInterval(() => {
      pushSpeedSample(state.stats.totalSpeed || 0);
    }, 500);
  }

  // Bootstrap
  async function boot() {
    bindEvents();
    subscribeEngineEvents();

    const initial = await window.icarus.getState();
    state.settings = initial.settings;
    state.stats = initial.stats;
    if (initial.bridge) state.bridge = initial.bridge;
    for (const task of initial.tasks) {
      state.tasks.set(task.id, task);
    }
    pushSpeedSample(0);
    renderAll();
  }

  boot();
})();
