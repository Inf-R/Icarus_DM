'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 IcarusDM/1.0';

function getHttpModule(urlStr) {
  const parsed = new URL(urlStr);
  if (parsed.protocol === 'https:') return https;
  if (parsed.protocol === 'http:') return http;
  throw new Error(`Protokol tidak didukung: ${parsed.protocol}`);
}

function sanitizeFilename(name) {
  if (!name || typeof name !== 'string') return 'download.bin';
  let cleaned = name
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  // Strip trailing dots/spaces (illegal on Windows)
  cleaned = cleaned.replace(/[. ]+$/, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'download.bin';
  }
  if (cleaned.length > 200) {
    const ext = path.extname(cleaned);
    const base = path.basename(cleaned, ext).slice(0, 200 - ext.length);
    cleaned = base + ext;
  }
  return cleaned;
}

function parseContentDisposition(header) {
  if (!header) return null;
  // RFC 5987 filename*=UTF-8''...
  const starMatch = header.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;]+)/i);
  if (starMatch && starMatch[1]) {
    try {
      return sanitizeFilename(decodeURIComponent(starMatch[1].trim().replace(/^"|"$/g, '')));
    } catch {
      return sanitizeFilename(starMatch[1].trim());
    }
  }
  const plainMatch = header.match(/filename\s*=\s*"([^"]+)"/i) || header.match(/filename\s*=\s*([^;]+)/i);
  if (plainMatch && plainMatch[1]) {
    return sanitizeFilename(plainMatch[1].trim());
  }
  return null;
}

function extractFilenameFromUrl(urlStr) {
  try {
    const parsed = new URL(urlStr);
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length > 0) {
      const last = decodeURIComponent(segments[segments.length - 1]);
      if (last && last.includes('.')) {
        return sanitizeFilename(last);
      }
      if (last) {
        return sanitizeFilename(last);
      }
    }
  } catch {
    // ignore
  }
  return 'download.bin';
}

function parseContentRangeTotal(header) {
  if (!header) return null;
  // Example: "bytes 0-0/104857600" or "bytes 0-99/*"
  const match = header.match(/bytes\s+\d+-\d+\/(\d+)/i);
  if (match && match[1]) {
    const total = Number(match[1]);
    return Number.isFinite(total) && total > 0 ? total : null;
  }
  return null;
}

function sendSingleProbe(urlStr, method, extraHeaders, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (err) {
      return reject(new Error(`URL tidak valid: ${urlStr}`));
    }

    const mod = getHttpModule(urlStr);
    const headers = {
      'User-Agent': DEFAULT_USER_AGENT,
      Accept: '*/*',
      'Accept-Encoding': 'identity',
      ...extraHeaders,
    };

    const req = mod.request(
      parsed,
      {
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        // Consume/destroy body immediately; we only need headers
        res.destroy();
        resolve({
          statusCode: res.statusCode || 0,
          headers: res.headers,
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Koneksi timeout saat memeriksa file'));
    });

    req.on('error', (err) => {
      reject(err);
    });

    req.end();
  });
}

/**
 * Probes a direct URL, following redirects and detecting size, Range support, and filename.
 */
async function probeUrl(initialUrl, customHeaders = {}, maxRedirects = 10) {
  let currentUrl = initialUrl.trim();
  let redirects = 0;

  // Step 1: Try HEAD while following redirects
  let response = null;
  let headFailed = false;

  while (redirects <= maxRedirects) {
    try {
      response = await sendSingleProbe(currentUrl, 'HEAD', customHeaders);
    } catch (err) {
      headFailed = true;
      break;
    }

    const { statusCode, headers } = response;
    if ([301, 302, 303, 307, 308].includes(statusCode) && headers.location) {
      currentUrl = new URL(headers.location, currentUrl).toString();
      redirects += 1;
      continue;
    }

    if (statusCode >= 200 && statusCode < 300) {
      break;
    }

    // Some servers reject HEAD (403, 405, 501); fall back to ranged GET
    headFailed = true;
    break;
  }

  let totalSize = 0;
  let acceptRanges = false;
  let headers = response ? response.headers : {};

  if (!headFailed && response) {
    const cl = Number(headers['content-length']);
    if (Number.isFinite(cl) && cl > 0) totalSize = cl;
    const ar = (headers['accept-ranges'] || '').toLowerCase();
    if (ar.includes('bytes')) acceptRanges = true;
  }

  // Step 2: If HEAD failed or didn't tell us size/ranges, probe via GET Range: bytes=0-0
  if (headFailed || !acceptRanges || totalSize === 0) {
    let rUrl = currentUrl;
    let rCount = 0;
    while (rCount <= maxRedirects) {
      const rangeRes = await sendSingleProbe(rUrl, 'GET', {
        ...customHeaders,
        Range: 'bytes=0-0',
      });

      if ([301, 302, 303, 307, 308].includes(rangeRes.statusCode) && rangeRes.headers.location) {
        rUrl = new URL(rangeRes.headers.location, rUrl).toString();
        rCount += 1;
        continue;
      }

      if (rangeRes.statusCode >= 400) {
        throw new Error(`Server menolak permintaan (HTTP ${rangeRes.statusCode})`);
      }

      currentUrl = rUrl;
      headers = { ...headers, ...rangeRes.headers };

      if (rangeRes.statusCode === 206) {
        acceptRanges = true;
        const rangeTotal = parseContentRangeTotal(rangeRes.headers['content-range']);
        if (rangeTotal) totalSize = rangeTotal;
      } else if (rangeRes.statusCode === 200) {
        const cl = Number(rangeRes.headers['content-length']);
        if (Number.isFinite(cl) && cl > 0) totalSize = cl;
        const ar = (rangeRes.headers['accept-ranges'] || '').toLowerCase();
        if (ar.includes('bytes')) acceptRanges = true;
      }
      break;
    }
  }

  const dispositionName = parseContentDisposition(headers['content-disposition']);
  const fileName = dispositionName || extractFilenameFromUrl(currentUrl);

  return {
    originalUrl: initialUrl.trim(),
    finalUrl: currentUrl,
    fileName,
    totalSize,
    acceptRanges: Boolean(acceptRanges && totalSize > 0),
    mimeType: headers['content-type'] || 'application/octet-stream',
    etag: headers.etag || null,
    lastModified: headers['last-modified'] || null,
  };
}

/**
 * Resolves a unique file path in dir so existing files aren't clobbered.
 */
async function getUniqueFilePath(dir, fileName) {
  await fsp.mkdir(dir, { recursive: true });
  const ext = path.extname(fileName);
  const base = path.basename(fileName, ext);

  let candidate = path.join(dir, fileName);
  let counter = 1;
  while (true) {
    const existsFinal = fs.existsSync(candidate);
    const existsTemp = fs.existsSync(candidate + '.icarus');
    if (!existsFinal && !existsTemp) {
      return candidate;
    }
    candidate = path.join(dir, `${base} (${counter})${ext}`);
    counter += 1;
  }
}

/**
 * Streams a file to calculate its SHA-256 hash without loading it into memory.
 */
function computeSha256(filePath, onProgress) {
  return new Promise((resolve, reject) => {
    fs.stat(filePath, (statErr, stats) => {
      if (statErr) return reject(statErr);
      const total = stats.size || 1;
      let processed = 0;

      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(filePath, { highWaterMark: 4 * 1024 * 1024 });

      stream.on('data', (chunk) => {
        hash.update(chunk);
        processed += chunk.length;
        if (onProgress) {
          onProgress(Math.min(100, Math.round((processed / total) * 100)));
        }
      });

      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', (err) => reject(err));
    });
  });
}

/**
 * Resolves free and total disk space for a target directory (walking up if it doesn't exist yet).
 */
async function getDiskSpace(targetDir) {
  let probePath = path.resolve(targetDir || '.');
  while (true) {
    if (fs.existsSync(probePath)) break;
    const parent = path.dirname(probePath);
    if (!parent || parent === probePath) break;
    probePath = parent;
  }

  try {
    const stats = await fsp.statfs(probePath);
    const blockSize = Number(stats.bsize) || 4096;
    const freeBytes = Number(stats.bavail) * blockSize;
    const totalBytes = Number(stats.blocks) * blockSize;
    const root = path.parse(probePath).root || probePath;
    return {
      path: probePath,
      root,
      freeBytes: Number.isFinite(freeBytes) ? freeBytes : 0,
      totalBytes: Number.isFinite(totalBytes) ? totalBytes : 0,
    };
  } catch {
    return null;
  }
}

function formatBytesHuman(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / Math.pow(1024, i);
  return `${val >= 100 || i === 0 ? val.toFixed(0) : val.toFixed(2)} ${units[i]}`;
}

/**
 * Extracts and deduplicates valid http(s) URLs from raw multi-line text.
 */
function extractUrlsFromText(rawText) {
  if (!rawText || typeof rawText !== 'string') return [];
  const matches = rawText.match(/https?:\/\/[^\s"'<>`]+/gi) || [];
  const seen = new Set();
  const result = [];
  for (let raw of matches) {
    // Strip common trailing punctuation from pasted prose/markdown lists
    raw = raw.replace(/[),.;\]]+$/, '');
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      const normalized = parsed.toString();
      if (!seen.has(normalized)) {
        seen.add(normalized);
        result.push(normalized);
      }
    } catch {
      // ignore invalid URLs
    }
  }
  return result;
}

const DEFAULT_CATEGORIES = [
  {
    id: 'compressed',
    name: 'Arsip',
    folder: 'Arsip',
    extensions: ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'xz', 'bz2', 'zst', 'cab'],
  },
  {
    id: 'programs',
    name: 'Program & ISO',
    folder: 'Program',
    extensions: ['exe', 'msi', 'msix', 'iso', 'img', 'dmg', 'pkg', 'deb', 'rpm', 'apk', 'appimage', 'bin', 'vhd', 'vhdx', 'vmdk', 'ova'],
  },
  {
    id: 'video',
    name: 'Video',
    folder: 'Video',
    extensions: ['mp4', 'mkv', 'avi', 'mov', 'webm', 'flv', 'wmv', 'm4v', 'ts'],
  },
  {
    id: 'music',
    name: 'Musik',
    folder: 'Musik',
    extensions: ['mp3', 'flac', 'wav', 'aac', 'ogg', 'm4a', 'opus', 'wma'],
  },
  {
    id: 'documents',
    name: 'Dokumen',
    folder: 'Dokumen',
    extensions: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'epub', 'txt', 'csv', 'md', 'rtf'],
  },
  {
    id: 'datasets',
    name: 'Dataset & AI',
    folder: 'Dataset',
    extensions: ['safetensors', 'gguf', 'pt', 'pth', 'onnx', 'parquet', 'sql', 'sqlite', 'db', 'jsonl', 'h5'],
  },
];

function cloneDefaultCategories() {
  return DEFAULT_CATEGORIES.map((c) => ({ ...c, extensions: [...c.extensions] }));
}

function resolveCategoryForFile(fileName, categories = DEFAULT_CATEGORIES) {
  if (!fileName || typeof fileName !== 'string' || !Array.isArray(categories)) return null;
  const ext = path.extname(fileName).replace(/^\./, '').toLowerCase().trim();
  if (!ext) return null;
  for (const cat of categories) {
    if (Array.isArray(cat.extensions) && cat.extensions.includes(ext)) {
      return cat;
    }
  }
  return null;
}

module.exports = {
  DEFAULT_USER_AGENT,
  DEFAULT_CATEGORIES,
  cloneDefaultCategories,
  resolveCategoryForFile,
  getHttpModule,
  sanitizeFilename,
  parseContentDisposition,
  extractFilenameFromUrl,
  probeUrl,
  getUniqueFilePath,
  computeSha256,
  getDiskSpace,
  formatBytesHuman,
  extractUrlsFromText,
};
