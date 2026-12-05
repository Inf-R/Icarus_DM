'use strict';

const DEFAULT_SETTINGS = {
  enabled: true,
  autoStart: false, // false = tampilkan dialog konfirmasi di Icarus DM; true = langsung unduh
  minSizeMB: 1,
  port: 17420,
  extensions: [
    'iso', 'img', 'bin', 'dmg', 'pkg', 'exe', 'msi', 'apk', 'deb', 'rpm', 'appimage',
    'zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'xz', 'bz2', 'zst',
    'mp4', 'mkv', 'avi', 'mov', 'webm', 'flv', 'mp3', 'flac', 'wav',
    'vhd', 'vhdx', 'vmdk', 'ova', 'qcow2',
    'safetensors', 'gguf', 'pt', 'pth', 'onnx', 'parquet', 'sql', 'pdf'
  ],
  excludedDomains: [],
};

async function getSettings() {
  const stored = await chrome.storage.local.get('icarusSettings');
  return { ...DEFAULT_SETTINGS, ...(stored.icarusSettings || {}) };
}

async function saveSettings(partial) {
  const current = await getSettings();
  const next = { ...current, ...partial };
  await chrome.storage.local.set({ icarusSettings: next });
  await updateBadge(next.enabled);
  return next;
}

async function updateBadge(enabled) {
  if (enabled) {
    await chrome.action.setBadgeText({ text: '' });
  } else {
    await chrome.action.setBadgeBackgroundColor({ color: '#64748b' });
    await chrome.action.setBadgeText({ text: 'OFF' });
  }
}

async function pingDesktop(port, timeoutMs = 650) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/ping`, {
      method: 'GET',
      signal: controller.signal,
      cache: 'no-store',
    });
    if (!res.ok) return { online: false };
    const data = await res.json();
    return { online: Boolean(data && data.ok), info: data };
  } catch {
    return { online: false };
  } finally {
    clearTimeout(timer);
  }
}

async function getCookieHeader(url) {
  try {
    const cookies = await chrome.cookies.getAll({ url });
    if (!cookies || cookies.length === 0) return '';
    return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  } catch {
    return '';
  }
}

function getFileExtension(filename, url) {
  const check = (str) => {
    if (!str) return '';
    const base = str.split('?')[0].split('#')[0];
    const parts = base.split('.');
    if (parts.length < 2) return '';
    return parts[parts.length - 1].toLowerCase().trim();
  };
  return check(filename) || check(url);
}

function isDomainExcluded(url, excludedDomains) {
  if (!Array.isArray(excludedDomains) || excludedDomains.length === 0) return false;
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return excludedDomains.some((dom) => {
      const cleaned = String(dom || '').trim().toLowerCase();
      if (!cleaned) return false;
      return hostname === cleaned || hostname.endsWith(`.${cleaned}`);
    });
  } catch {
    return false;
  }
}

function shouldInterceptDownload(item, settings) {
  if (!settings.enabled) return false;

  const targetUrl = item.finalUrl || item.url || '';
  if (!/^https?:\/\//i.test(targetUrl)) return false;

  if (isDomainExcluded(targetUrl, settings.excludedDomains)) return false;

  const minBytes = Math.max(0, Number(settings.minSizeMB) || 0) * 1024 * 1024;
  const knownSize = typeof item.fileSize === 'number' && item.fileSize > 0 ? item.fileSize : -1;

  // If server reported file size and it is strictly below threshold, let Chrome handle tiny files
  if (minBytes > 0 && knownSize > 0 && knownSize < minBytes) {
    return false;
  }

  // If minSizeMB is 0, intercept all HTTP/HTTPS downloads
  if (minBytes === 0) return true;

  // If fileSize is >= minBytes, intercept immediately
  if (knownSize >= minBytes) return true;

  // If fileSize is unknown (-1), intercept if extension matches tracked list
  const ext = getFileExtension(item.filename, targetUrl);
  if (ext && Array.isArray(settings.extensions) && settings.extensions.includes(ext)) {
    return true;
  }

  // Also intercept generic binary streams with unknown size
  if (item.mime && item.mime.toLowerCase() === 'application/octet-stream') {
    return true;
  }

  return false;
}

async function sendToDesktop(payload, port) {
  const res = await fetch(`http://127.0.0.1:${port}/capture`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Icarus-Client': 'chrome-extension',
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.error || `HTTP ${res.status}`);
  }
  return res.json();
}

function notifyUser(title, message) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title,
    message,
  });
}

// Intercept Chrome downloads right after response headers arrive (exact finalUrl, filename & fileSize!)
chrome.downloads.onDeterminingFilename.addListener((downloadItem, suggest) => {
  (async () => {
    try {
      const settings = await getSettings();
      const targetUrl = downloadItem.finalUrl || downloadItem.url || '';
      console.log('[Icarus DM] Download detected:', {
        id: downloadItem.id,
        url: targetUrl,
        filename: downloadItem.filename,
        fileSize: downloadItem.fileSize,
        mime: downloadItem.mime,
      });

      if (!shouldInterceptDownload(downloadItem, settings)) {
        console.log('[Icarus DM] Skipped by filter');
        suggest();
        return;
      }

      // Check if Icarus DM desktop app is running before cancelling Chrome's download
      const status = await pingDesktop(settings.port);
      if (!status.online) {
        console.log('[Icarus DM] Desktop offline, falling back to Chrome');
        suggest();
        return;
      }

      const cookies = await getCookieHeader(targetUrl);
      // Extract basename cleanly (Chrome may pass relative subfolder paths)
      const rawName = (downloadItem.filename || '').split(/[\\/]/).pop() || '';

      // Cancel Chrome's connection first so file hosts with strict 1-slot limits (like Datanodes) release the slot
      await chrome.downloads.cancel(downloadItem.id);
      await chrome.downloads.erase({ id: downloadItem.id });

      try {
        await sendToDesktop(
          {
            url: targetUrl,
            fileName: rawName || undefined,
            totalSize: downloadItem.fileSize > 0 ? downloadItem.fileSize : undefined,
            mimeType: downloadItem.mime || undefined,
            referrer: downloadItem.referrer || undefined,
            cookies: cookies || undefined,
            userAgent: navigator.userAgent,
            autoStart: Boolean(settings.autoStart),
            source: 'chrome-download',
          },
          settings.port
        );
      } catch (sendErr) {
        notifyUser('Icarus DM gagal menerima unduhan', sendErr.message || 'Pastikan aplikasi Icarus DM berjalan');
        return;
      }

      if (settings.autoStart) {
        notifyUser('Icarus DM', `Mengunduh: ${rawName || targetUrl}`);
      }
    } catch (err) {
      console.error('[Icarus DM] Intercept error:', err);
      // On any failure, fall back gracefully to Chrome's own downloader
      try {
        suggest();
      } catch {
        // ignore
      }
    }
  })();

  // Return true so Chrome waits asynchronously for our decision
  return true;
});

// Context menu: Right-click any link / media -> "Unduh dengan Icarus DM"
function registerContextMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'icarus-download-link',
      title: 'Unduh dengan Icarus DM',
      contexts: ['link', 'video', 'audio'],
    });
  });
}

chrome.runtime.onInstalled.addListener(async () => {
  registerContextMenu();
  const settings = await getSettings();
  await updateBadge(settings.enabled);
});

chrome.runtime.onStartup.addListener(async () => {
  registerContextMenu();
  const settings = await getSettings();
  await updateBadge(settings.enabled);
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'icarus-download-link') return;
  const targetUrl = info.linkUrl || info.srcUrl;
  if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) return;

  const settings = await getSettings();
  const status = await pingDesktop(settings.port);
  if (!status.online) {
    notifyUser('Icarus DM tidak aktif', 'Jalankan aplikasi desktop Icarus DM terlebih dahulu untuk menangkap unduhan.');
    return;
  }

  try {
    const cookies = await getCookieHeader(targetUrl);
    await sendToDesktop(
      {
        url: targetUrl,
        referrer: info.pageUrl || (tab && tab.url) || undefined,
        cookies: cookies || undefined,
        userAgent: navigator.userAgent,
        autoStart: Boolean(settings.autoStart),
        source: 'chrome-context-menu',
      },
      settings.port
    );
    if (settings.autoStart) {
      notifyUser('Icarus DM', 'Link dikirim ke Icarus DM');
    }
  } catch (err) {
    notifyUser('Icarus DM gagal menerima link', err.message || 'Terjadi kesalahan');
  }
});

// Messages from Popup UI
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      if (message.type === 'GET_STATE') {
        const settings = await getSettings();
        const status = await pingDesktop(settings.port, 900);
        return sendResponse({ ok: true, settings, status });
      }
      if (message.type === 'SAVE_SETTINGS') {
        const settings = await saveSettings(message.payload || {});
        return sendResponse({ ok: true, settings });
      }
      if (message.type === 'SEND_URL') {
        const settings = await getSettings();
        const url = String(message.url || '').trim();
        if (!/^https?:\/\/\S+/i.test(url)) {
          return sendResponse({ ok: false, error: 'URL harus diawali http:// atau https://' });
        }
        const cookies = await getCookieHeader(url);
        const result = await sendToDesktop(
          {
            url,
            cookies: cookies || undefined,
            userAgent: navigator.userAgent,
            autoStart: Boolean(settings.autoStart),
            source: 'chrome-popup',
          },
          settings.port
        );
        return sendResponse({ ok: true, result });
      }
      sendResponse({ ok: false, error: 'Unknown message type' });
    } catch (err) {
      sendResponse({ ok: false, error: err.message || 'Gagal memproses permintaan' });
    }
  })();
  return true;
});
