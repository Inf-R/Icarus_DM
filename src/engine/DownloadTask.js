'use strict';

const EventEmitter = require('events');
const http = require('http');
const https = require('https');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const {
  DEFAULT_USER_AGENT,
  getHttpModule,
  probeUrl,
  getUniqueFilePath,
  getDiskSpace,
  formatBytesHuman,
  resolveCategoryForFile,
} = require('./utils');

const MAX_CONNECTIONS = 32;
const MIN_CHUNK_SIZE_FOR_MULTI = 256 * 1024; // 256 KB minimum per segment
const MIN_SPLIT_REMAINING = 256 * 1024; // Split active segment when >= 512 KB remains
const MAX_TASK_RAM_BUDGET = 96 * 1024 * 1024; // 96 MB adaptive RAM cap across all double-buffers
const MIN_WRITE_BUFFER = 512 * 1024; // 512 KB floor per buffer
const MAX_WRITE_BUFFER = 4 * 1024 * 1024; // 4 MB ceiling per buffer
const SOCKET_HIGH_WATER_MARK = 512 * 1024; // 512 KB socket read buffer
const MAX_RETRIES_PER_CHUNK = 8;
const MAX_SLOW_RESCUES_PER_SEGMENT = 2; // Hard cap to avoid server rate-limit / 429
const STALL_TIMEOUT_MS = 25000;

/**
 * Token bucket rate limiter shared by all segments of a download task.
 */
class SpeedLimiter {
  constructor(bytesPerSec = 0) {
    this.limit = bytesPerSec; // 0 = unlimited
    this.tokens = bytesPerSec;
    this.lastRefill = Date.now();
  }

  setLimit(bytesPerSec) {
    this.limit = Math.max(0, Number(bytesPerSec) || 0);
    this.tokens = this.limit;
    this.lastRefill = Date.now();
  }

  async consume(bytes, signal) {
    if (!this.limit || this.limit <= 0) return;

    while (true) {
      if (signal && signal.aborted) return;
      const now = Date.now();
      const elapsedSec = (now - this.lastRefill) / 1000;
      if (elapsedSec > 0) {
        this.tokens = Math.min(this.limit, this.tokens + elapsedSec * this.limit);
        this.lastRefill = now;
      }

      if (this.tokens >= bytes) {
        this.tokens -= bytes;
        return;
      }

      const deficit = bytes - this.tokens;
      const waitMs = Math.min(500, Math.max(15, Math.ceil((deficit / this.limit) * 1000)));
      await sleepAbortable(waitMs, signal);
    }
  }
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) return resolve();
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

class DownloadTask extends EventEmitter {
  constructor(data) {
    super();
    this.id = data.id;
    this.url = data.url;
    this.finalUrl = data.finalUrl || data.url;
    this.fileName = data.fileName || 'download.bin';
    this.savePath = data.savePath;
    this.tempPath = data.tempPath || `${data.savePath}.icarus`;
    this.totalSize = data.totalSize || 0;
    this.acceptRanges = Boolean(data.acceptRanges);
    this.mimeType = data.mimeType || 'application/octet-stream';
    this.etag = data.etag || null;
    this.isAutoName = Boolean(data.isAutoName);
    this.autoCategorizeBaseDir = data.autoCategorizeBaseDir || null;
    this.categoryName = data.categoryName || null;
    this.customHeaders = data.customHeaders || {};
    this._getDiskSpace = typeof data.getDiskSpaceFn === 'function' ? data.getDiskSpaceFn : getDiskSpace;
    this._getCategories = typeof data.getCategoriesFn === 'function' ? data.getCategoriesFn : null;
    this.connections = Math.max(1, Math.min(MAX_CONNECTIONS, Number(data.connections) || 8));
    this.speedLimit = Math.max(0, Number(data.speedLimit) || 0); // bytes/sec, 0 = unlimited
    this.status = data.status || 'queued'; // queued | probing | downloading | paused | completed | error | cancelled
    this.error = data.error || null;
    this.sha256 = data.sha256 || null;
    this.createdAt = data.createdAt || Date.now();
    this.completedAt = data.completedAt || null;

    // Conservative slow-segment rescue tuning (overridable for tests)
    this._slowRescueSeconds = Number(data.slowRescueSeconds) || 5;
    this._slowRescueWarmupMs = Number(data.slowRescueWarmupMs) || 3000;
    this._slowRescueMinPeerSpeed = Number(data.slowRescueMinPeerSpeed) || 512 * 1024; // 512 KB/s
    this._slowRescueCountTotal = 0;

    // Segments: [{ id, start, end, downloaded (flushed on disk), received (in-flight + disk), status }]
    this.segments = Array.isArray(data.segments)
      ? data.segments.map((s) => ({
          ...s,
          received: s.downloaded || 0,
        }))
      : [];
    this.downloadedBytes = data.downloadedBytes || this._sumDownloaded();

    // Runtime state (not persisted)
    this._abortController = null;
    this._fileHandle = null;
    this._inFlightWrites = new Set();
    this._workersPromise = null;
    this._httpAgent = null;
    this._httpsAgent = null;
    this._activeWorkers = 0;
    this._speedSamples = []; // { time, bytes }
    this._speedBytesSinceLastTick = 0;
    this._currentSpeed = 0;
    this._progressTimer = null;
    this._slowMonitorTimer = null;
    this._limiter = new SpeedLimiter(this.speedLimit);
    this._nextSegmentId = this.segments.reduce((m, s) => Math.max(m, s.id + 1), 0);
  }

  /**
   * Adaptive per-buffer threshold keeping 2 ping-pong buffers per connection within MAX_TASK_RAM_BUDGET.
   */
  _getWriteBufferThreshold() {
    const activeSlots = Math.max(1, this.connections);
    const perBuffer = Math.floor(MAX_TASK_RAM_BUDGET / (activeSlots * 2));
    return Math.max(MIN_WRITE_BUFFER, Math.min(MAX_WRITE_BUFFER, perBuffer));
  }

  _sumDownloaded() {
    if (this.segments.length === 0) return this.downloadedBytes || 0;
    return this.segments.reduce((sum, s) => sum + (s.downloaded || 0), 0);
  }

  _sumReceived() {
    if (this.segments.length === 0) return this.downloadedBytes || 0;
    return this.segments.reduce((sum, s) => sum + (s.received !== undefined ? s.received : s.downloaded || 0), 0);
  }

  setSpeedLimit(bytesPerSec) {
    this.speedLimit = Math.max(0, Number(bytesPerSec) || 0);
    this._limiter.setLimit(this.speedLimit);
  }

  _ensureAgents() {
    if (!this._httpAgent) {
      this._httpAgent = new http.Agent({
        keepAlive: true,
        keepAliveMsecs: 15000,
        maxSockets: Math.max(64, this.connections * 2),
        maxFreeSockets: this.connections,
        scheduling: 'fifo',
      });
    }
    if (!this._httpsAgent) {
      this._httpsAgent = new https.Agent({
        keepAlive: true,
        keepAliveMsecs: 15000,
        maxSockets: Math.max(64, this.connections * 2),
        maxFreeSockets: this.connections,
        scheduling: 'fifo',
      });
    }
  }

  _destroyAgents() {
    if (this._httpAgent) {
      this._httpAgent.destroy();
      this._httpAgent = null;
    }
    if (this._httpsAgent) {
      this._httpsAgent.destroy();
      this._httpsAgent = null;
    }
  }

  _getAgentForUrl(urlStr) {
    this._ensureAgents();
    return urlStr.startsWith('https:') ? this._httpsAgent : this._httpAgent;
  }

  toJSON() {
    return {
      id: this.id,
      url: this.url,
      finalUrl: this.finalUrl,
      fileName: this.fileName,
      savePath: this.savePath,
      tempPath: this.tempPath,
      totalSize: this.totalSize,
      acceptRanges: this.acceptRanges,
      mimeType: this.mimeType,
      etag: this.etag,
      isAutoName: this.isAutoName,
      autoCategorizeBaseDir: this.autoCategorizeBaseDir,
      categoryName: this.categoryName,
      customHeaders: this.customHeaders,
      connections: this.connections,
      speedLimit: this.speedLimit,
      status: this.status,
      error: this.error,
      sha256: this.sha256,
      createdAt: this.createdAt,
      completedAt: this.completedAt,
      // Persist durable on-disk bytes only so crash/restart resumes safely without holes
      downloadedBytes: this._sumDownloaded(),
      segments: this.segments.map((s) => ({
        id: s.id,
        start: s.start,
        end: s.end,
        downloaded: s.downloaded,
        status: s.status === 'downloading' ? 'paused' : s.status,
      })),
    };
  }

  getSnapshot() {
    const total = this.totalSize;
    const displayBytes =
      this.segments.length > 0
        ? this.status === 'downloading'
          ? this._sumReceived()
          : this._sumDownloaded()
        : this.downloadedBytes;
    const percent = total > 0 ? Math.min(100, (displayBytes / total) * 100) : this.status === 'completed' ? 100 : 0;
    const remaining = total > 0 ? Math.max(0, total - displayBytes) : 0;
    const eta =
      this.status === 'downloading' && this._currentSpeed > 0 && total > 0 ? remaining / this._currentSpeed : null;

    return {
      id: this.id,
      url: this.url,
      finalUrl: this.finalUrl,
      fileName: this.fileName,
      savePath: this.savePath,
      totalSize: this.totalSize,
      downloadedBytes: displayBytes,
      percent: Number(percent.toFixed(2)),
      speed: this.status === 'downloading' ? this._currentSpeed : 0,
      eta,
      acceptRanges: this.acceptRanges,
      mimeType: this.mimeType,
      categoryName: this.categoryName,
      connections: this.connections,
      activeConnections: this.status === 'downloading' ? this._activeWorkers : 0,
      speedLimit: this.speedLimit,
      status: this.status,
      error: this.error,
      sha256: this.sha256,
      createdAt: this.createdAt,
      completedAt: this.completedAt,
      slowRescues: this._slowRescueCountTotal,
      segments: this.segments.map((s) => {
        const segSize = s.end >= s.start ? s.end - s.start + 1 : 0;
        const shown = this.status === 'downloading' && s.received !== undefined ? s.received : s.downloaded;
        return {
          id: s.id,
          start: s.start,
          end: s.end,
          size: segSize,
          downloaded: shown,
          percent: segSize > 0 ? Math.min(100, (shown / segSize) * 100) : 0,
          status: s.status,
        };
      }),
    };
  }

  async start() {
    if (this.status === 'downloading' || this.status === 'completed') return;

    this.error = null;
    this._abortController = new AbortController();
    const signal = this._abortController.signal;

    try {
      // Probe if we haven't probed yet (e.g. direct add or batch import)
      if (!this.totalSize && this.segments.length === 0) {
        this.status = 'probing';
        this.emit('stateChange', this.getSnapshot());
        const info = await probeUrl(this.url, this.customHeaders);
        if (signal.aborted) return;
        this.finalUrl = info.finalUrl;
        this.totalSize = info.totalSize;
        this.acceptRanges = info.acceptRanges;
        this.mimeType = info.mimeType;
        this.etag = info.etag;

        // If added via batch with provisional URL filename, upgrade to server's Content-Disposition name & category folder
        if (this.isAutoName && info.fileName && !fs.existsSync(this.tempPath)) {
          let targetDir = path.dirname(this.savePath);
          if (this.autoCategorizeBaseDir) {
            const cats = this._getCategories ? this._getCategories() : undefined;
            const matchedCat = resolveCategoryForFile(info.fileName, cats);
            if (matchedCat && matchedCat.folder) {
              targetDir = path.join(this.autoCategorizeBaseDir, matchedCat.folder);
              this.categoryName = matchedCat.name;
            } else {
              targetDir = this.autoCategorizeBaseDir;
              this.categoryName = null;
            }
          }

          if (info.fileName !== this.fileName || targetDir !== path.dirname(this.savePath)) {
            const resolvedPath = await getUniqueFilePath(targetDir, info.fileName);
            this.savePath = resolvedPath;
            this.tempPath = `${resolvedPath}.icarus`;
            this.fileName = path.basename(resolvedPath);
          }
        }
        this.isAutoName = false;
        this.autoCategorizeBaseDir = null;
      }

      // Disk Space Guard before allocating or streaming file to disk
      await this._checkDiskSpaceBeforeWrite();
      if (signal.aborted) return;

      this.status = 'downloading';
      this._speedSamples = [];
      this._speedBytesSinceLastTick = 0;
      this._currentSpeed = 0;
      this._startProgressTicker();
      this._startSlowSegmentMonitor();
      this.emit('stateChange', this.getSnapshot());

      await fsp.mkdir(path.dirname(this.savePath), { recursive: true });

      const canMulti =
        this.acceptRanges &&
        this.totalSize > 0 &&
        this.totalSize >= MIN_CHUNK_SIZE_FOR_MULTI * 2 &&
        this.connections > 1;

      if (canMulti || (this.acceptRanges && this.totalSize > 0)) {
        await this._runSegmentedDownload(signal);
      } else {
        await this._runSingleStreamDownload(signal);
      }
    } catch (err) {
      if (signal.aborted || this.status === 'paused' || this.status === 'cancelled') {
        return;
      }
      this.status = 'error';
      this.error = err.message || 'Gagal mengunduh file';
      this._stopTimers();
      await this._flushAndClose();
      this._destroyAgents();
      this.emit('stateChange', this.getSnapshot());
    }
  }

  async pause() {
    if (this.status !== 'downloading' && this.status !== 'probing' && this.status !== 'queued') return;
    this.status = 'paused';
    if (this._abortController) {
      this._abortController.abort();
    }
    this._stopTimers();
    this._currentSpeed = 0;

    // Wait for active workers to flush their buffered RAM chunks before closing FileHandle
    if (this._workersPromise) {
      try {
        await this._workersPromise;
      } catch {
        // ignore abort errors
      }
    }

    await this._flushAndClose();
    this._destroyAgents();
    this._activeWorkers = 0;

    for (const seg of this.segments) {
      if (seg.status === 'downloading') seg.status = 'paused';
      seg.received = seg.downloaded;
      seg._rescueAbort = null;
    }
    this.downloadedBytes = this._sumDownloaded();
    this.emit('stateChange', this.getSnapshot());
  }

  async cancel(deleteTemp = true) {
    this.status = 'cancelled';
    if (this._abortController) {
      this._abortController.abort();
    }
    this._stopTimers();
    this._currentSpeed = 0;

    if (this._workersPromise) {
      try {
        await this._workersPromise;
      } catch {
        // ignore
      }
    }

    await this._flushAndClose();
    this._destroyAgents();
    this._activeWorkers = 0;

    if (deleteTemp && this.tempPath && fs.existsSync(this.tempPath)) {
      try {
        await fsp.unlink(this.tempPath);
      } catch {
        // ignore
      }
    }
    this.emit('stateChange', this.getSnapshot());
  }

  async _checkDiskSpaceBeforeWrite() {
    if (!this.totalSize || this.totalSize <= 0) return;
    const dir = path.dirname(this.savePath);
    let existingAllocated = 0;
    if (fs.existsSync(this.tempPath)) {
      try {
        const st = await fsp.stat(this.tempPath);
        existingAllocated = st.size || 0;
      } catch {
        existingAllocated = 0;
      }
    }
    const additionalNeeded = Math.max(0, this.totalSize - existingAllocated);
    if (additionalNeeded <= 0) return;

    const disk = await this._getDiskSpace(dir);
    if (!disk) return;

    if (additionalNeeded > disk.freeBytes) {
      throw new Error(
        `Ruang disk di ${disk.root} tidak cukup (butuh ${formatBytesHuman(additionalNeeded)}, tersisa ${formatBytesHuman(disk.freeBytes)})`
      );
    }
  }

  async _runSegmentedDownload(signal) {
    if (this.segments.length === 0) {
      const effectiveConns = Math.max(
        1,
        Math.min(this.connections, Math.floor(this.totalSize / MIN_CHUNK_SIZE_FOR_MULTI) || 1)
      );
      const chunkSize = Math.floor(this.totalSize / effectiveConns);
      this.segments = [];
      for (let i = 0; i < effectiveConns; i++) {
        const start = i * chunkSize;
        const end = i === effectiveConns - 1 ? this.totalSize - 1 : (i + 1) * chunkSize - 1;
        this.segments.push({
          id: i,
          start,
          end,
          downloaded: 0,
          received: 0,
          status: 'pending',
        });
      }
      this._nextSegmentId = effectiveConns;
    } else {
      for (const seg of this.segments) {
        seg.received = seg.downloaded;
      }
    }

    const tempExists = fs.existsSync(this.tempPath);
    if (tempExists) {
      this._fileHandle = await fsp.open(this.tempPath, 'r+');
      const stat = await this._fileHandle.stat();
      if (stat.size !== this.totalSize) {
        await this._fileHandle.truncate(this.totalSize);
      }
    } else {
      for (const seg of this.segments) {
        seg.downloaded = 0;
        seg.received = 0;
        seg.status = 'pending';
      }
      this._fileHandle = await fsp.open(this.tempPath, 'w+');
      await this._fileHandle.truncate(this.totalSize);
    }

    this._ensureAgents();

    const workerErrors = [];
    const maxWorkers = Math.min(this.connections, Math.max(this.segments.length, this.connections));
    const maxTotalSegments = Math.max(this.connections * 4, 64);

    const pickNextSegment = () => {
      // 1. Pick any unstarted/paused/errored segment
      const pending = this.segments.find(
        (s) =>
          (s.status === 'pending' || s.status === 'paused' || s.status === 'error') &&
          s.start + s.downloaded <= s.end
      );
      if (pending) return pending;

      // 2. Dynamic segmentation (work stealing): split active segment with largest remaining bytes
      let largest = null;
      let maxRemaining = 0;
      for (const seg of this.segments) {
        if (seg.status === 'downloading') {
          const curRecv = seg.start + (seg.received !== undefined ? seg.received : seg.downloaded);
          const rem = seg.end - curRecv + 1;
          if (rem > maxRemaining) {
            maxRemaining = rem;
            largest = seg;
          }
        }
      }

      if (largest && maxRemaining >= MIN_SPLIT_REMAINING * 2 && this.segments.length < maxTotalSegments) {
        const currentPos = largest.start + (largest.received !== undefined ? largest.received : largest.downloaded);
        const splitPoint = currentPos + Math.floor(maxRemaining / 2);
        const newSeg = {
          id: this._nextSegmentId++,
          start: splitPoint,
          end: largest.end,
          downloaded: 0,
          received: 0,
          status: 'pending',
        };
        largest.end = splitPoint - 1;
        this.segments.push(newSeg);
        this.segments.sort((a, b) => a.start - b.start);
        return newSeg;
      }

      return null;
    };

    const runWorker = async () => {
      while (!signal.aborted) {
        const seg = pickNextSegment();
        if (!seg) break;

        seg.status = 'downloading';
        seg.received = seg.downloaded;
        seg._rescueCount = seg._rescueCount || 0;
        this._activeWorkers += 1;
        try {
          await this._downloadSegmentWithRetry(seg, signal);
        } catch (err) {
          if (!signal.aborted) {
            seg.status = 'error';
            workerErrors.push(err);
            this._abortController.abort();
          }
        } finally {
          seg._rescueAbort = null;
          this._activeWorkers = Math.max(0, this._activeWorkers - 1);
        }
      }
    };

    const workers = [];
    for (let i = 0; i < maxWorkers; i++) {
      workers.push(runWorker());
    }

    this._workersPromise = Promise.all(workers);
    await this._workersPromise;
    this._workersPromise = null;

    if (signal.aborted) {
      if (workerErrors.length > 0 && this.status === 'downloading') {
        throw workerErrors[0];
      }
      return;
    }

    const allDone = this.segments.every((s) => s.start + s.downloaded > s.end);
    if (!allDone) {
      throw new Error('Beberapa segmen belum selesai diunduh');
    }

    await this._finalizeDownload();
  }

  async _downloadSegmentWithRetry(seg, signal) {
    let attempt = 0;
    let forceFreshSocket = false;

    while (!signal.aborted) {
      seg.received = seg.downloaded;
      seg._rescued = false;
      seg._slowTicks = 0;
      seg._bytesInWindow = 0;
      seg._recentSpeed = 0;
      seg._startedAt = Date.now();

      const rangeStart = seg.start + seg.downloaded;
      if (rangeStart > seg.end) {
        seg.status = 'completed';
        return;
      }

      try {
        await this._streamSegmentRange(seg, rangeStart, signal, forceFreshSocket);
        forceFreshSocket = false;

        if (seg.start + seg.downloaded > seg.end) {
          seg.status = 'completed';
          return;
        }
        if (signal.aborted) return;

        // If proactively rescued from a slow CDN edge, reconnect politely on a fresh socket without counting as an error
        if (seg._rescued) {
          forceFreshSocket = true;
          await sleepAbortable(150, signal);
          continue;
        }

        throw new Error('Koneksi terputus sebelum segmen selesai');
      } catch (err) {
        forceFreshSocket = false;
        if (signal.aborted) return;
        attempt += 1;
        if (attempt > MAX_RETRIES_PER_CHUNK) {
          throw new Error(`Segmen #${seg.id + 1} gagal setelah ${MAX_RETRIES_PER_CHUNK} percobaan: ${err.message}`);
        }
        const backoffMs = Math.min(10000, 1000 * Math.pow(2, attempt - 1));
        await sleepAbortable(backoffMs, signal);
      }
    }
  }

  /**
   * Streams a segment range with adaptive double-buffering (zero res.pause() while disk keeps up).
   */
  _streamSegmentRange(seg, rangeStart, signal, forceFreshSocket = false) {
    return new Promise((resolve, reject) => {
      const mod = getHttpModule(this.finalUrl);
      const parsed = new URL(this.finalUrl);
      const agent = forceFreshSocket ? false : this._getAgentForUrl(this.finalUrl);
      const bufferThreshold = this._getWriteBufferThreshold();

      const headers = {
        'User-Agent': DEFAULT_USER_AGENT,
        Accept: '*/*',
        'Accept-Encoding': 'identity',
        Connection: forceFreshSocket ? 'close' : 'keep-alive',
        Range: `bytes=${rangeStart}-${seg.end}`,
        ...this.customHeaders,
      };

      // Double-buffering state: up to 1 writev() in flight while socket fills the next buffer!
      let bufChunks = [];
      let bufBytes = 0;
      let nextWriteOffset = rangeStart;
      let isFlushing = false;
      let segFlushChain = Promise.resolve();
      let flushError = null;

      const kickBackgroundFlush = () => {
        if (bufBytes === 0) return segFlushChain;
        const chunksToWrite = bufChunks;
        const bytesToWrite = bufBytes;
        const writePos = nextWriteOffset;
        bufChunks = [];
        bufBytes = 0;
        nextWriteOffset += bytesToWrite;
        isFlushing = true;

        segFlushChain = segFlushChain.then(() => {
          if (!this._fileHandle || flushError) {
            isFlushing = false;
            return;
          }
          const p = this._writeBuffersAtOffset(chunksToWrite, writePos).then(() => {
            seg.downloaded += bytesToWrite;
            this.downloadedBytes += bytesToWrite;
          });
          this._inFlightWrites.add(p);
          return p
            .catch((err) => {
              flushError = err;
              throw err;
            })
            .finally(() => {
              this._inFlightWrites.delete(p);
              isFlushing = false;
            });
        });
        return segFlushChain;
      };

      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(stallTimer);
        seg._rescueAbort = null;
        signal.removeEventListener('abort', onAbort);

        // Flush any remaining buffered bytes in Buffer B + await in-flight Buffer A cleanly
        kickBackgroundFlush()
          .then(() => {
            const finalErr = err || flushError;
            if (finalErr && !signal.aborted && !seg._rescued) reject(finalErr);
            else resolve();
          })
          .catch((fErr) => {
            if (signal.aborted || seg._rescued) resolve();
            else reject(err || fErr);
          });
      };

      let stallTimer = setTimeout(() => {
        req.destroy(new Error('Koneksi macet (stall timeout)'));
      }, STALL_TIMEOUT_MS);

      const resetStall = () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          req.destroy(new Error('Koneksi macet (stall timeout)'));
        }, STALL_TIMEOUT_MS);
      };

      const req = mod.request(
        parsed,
        {
          method: 'GET',
          headers,
          agent,
          highWaterMark: SOCKET_HIGH_WATER_MARK,
        },
        (res) => {
          if (res.statusCode !== 206 && res.statusCode !== 200) {
            res.resume();
            return done(new Error(`HTTP ${res.statusCode} saat mengunduh segmen`));
          }

          if (res.statusCode === 200 && rangeStart > 0) {
            res.resume();
            return done(new Error('Server tidak menghormati header Range (HTTP 200)'));
          }

          res.on('data', (chunk) => {
            resetStall();
            if (signal.aborted || seg._rescued || !this._fileHandle || this.status !== 'downloading') {
              res.destroy();
              return;
            }

            if (flushError) {
              res.destroy();
              return done(flushError);
            }

            const currentRecvPos = seg.start + seg.received;
            const remainingAllowed = seg.end - currentRecvPos + 1;
            if (remainingAllowed <= 0) {
              res.destroy();
              return done();
            }

            const slice = chunk.length > remainingAllowed ? chunk.subarray(0, remainingAllowed) : chunk;
            const len = slice.length;

            bufChunks.push(slice);
            bufBytes += len;
            seg.received += len;
            seg._bytesInWindow = (seg._bytesInWindow || 0) + len;
            this._speedBytesSinceLastTick += len;

            const reachedEnd = seg.start + seg.received > seg.end;
            if (reachedEnd) {
              res.destroy();
              return done();
            }

            const needsThrottle = this._limiter.limit > 0;
            const bufferFull = bufBytes >= bufferThreshold;

            if (bufferFull && !isFlushing && !needsThrottle) {
              // Double-buffering fast path: flush Buffer A in background while TCP keeps filling Buffer B!
              kickBackgroundFlush().catch((writeErr) => {
                if (!settled) {
                  res.destroy();
                  done(writeErr);
                }
              });
              return;
            }

            if ((bufferFull && isFlushing) || needsThrottle) {
              // Backpressure path: wait for Buffer A to finish (caps RAM at 2x bufferThreshold) or obey speed limiter
              res.pause();
              const waitOp = bufferFull ? segFlushChain.then(() => kickBackgroundFlush()) : Promise.resolve();
              waitOp
                .then(() => (needsThrottle ? this._limiter.consume(len, signal) : null))
                .then(() => {
                  if (signal.aborted || seg._rescued) {
                    res.destroy();
                    return done();
                  }
                  if (seg.start + seg.received > seg.end) {
                    res.destroy();
                    return done();
                  }
                  res.resume();
                })
                .catch((writeErr) => {
                  res.destroy();
                  done(writeErr);
                });
            }
          });

          res.on('end', () => done());
          res.on('close', () => {
            if (!settled) {
              if (signal.aborted || seg._rescued || seg.start + seg.received > seg.end) {
                done();
              } else {
                done(new Error('Stream ditutup oleh server sebelum selesai'));
              }
            }
          });
          res.on('error', (err) => done(err));
        }
      );

      // Expose conservative proactive rescue hook for this segment's active request
      seg._rescueAbort = () => {
        seg._rescued = true;
        seg._rescueCount = (seg._rescueCount || 0) + 1;
        this._slowRescueCountTotal += 1;
        req.destroy();
        done();
      };

      req.on('socket', (socket) => {
        socket.setNoDelay(true);
      });

      const onAbort = () => {
        req.destroy();
        done();
      };
      signal.addEventListener('abort', onAbort, { once: true });

      req.on('error', (err) => {
        if (signal.aborted || seg._rescued) return done();
        done(err);
      });

      req.end();
    });
  }

  /**
   * Conservative Proactive Slow-Segment Rescue:
   * Only rescues an outlier connection stuck < 12% of peer average for N consecutive seconds (max 2x/seg).
   */
  _startSlowSegmentMonitor() {
    this._stopSlowSegmentMonitor();
    this._slowMonitorTimer = setInterval(() => {
      if (this.status !== 'downloading' || this._limiter.limit > 0) return;

      const now = Date.now();
      const active = this.segments.filter((s) => s.status === 'downloading');

      // Update per-segment smoothed speed every 1s
      for (const seg of active) {
        const bytes = seg._bytesInWindow || 0;
        seg._bytesInWindow = 0;
        seg._recentSpeed = seg._recentSpeed > 0 ? seg._recentSpeed * 0.4 + bytes * 0.6 : bytes;
      }

      if (active.length < 3) return;

      for (const seg of active) {
        if (!seg._rescueAbort) continue;
        if ((seg._rescueCount || 0) >= MAX_SLOW_RESCUES_PER_SEGMENT) continue;
        if (now - (seg._startedAt || now) < this._slowRescueWarmupMs) continue;

        const remaining = seg.end - (seg.start + (seg.received || seg.downloaded)) + 1;
        if (remaining < 1024 * 1024) continue; // Don't waste reconnect when < 1 MB remains

        // Compare against peer average speed (excluding this segment)
        let peerSum = 0;
        let peerCount = 0;
        for (const other of active) {
          if (other === seg) continue;
          if (now - (other._startedAt || now) < 1000) continue;
          peerSum += other._recentSpeed || 0;
          peerCount += 1;
        }
        if (peerCount < 2) continue;

        const peerAvg = peerSum / peerCount;
        if (peerAvg < this._slowRescueMinPeerSpeed) {
          seg._slowTicks = 0;
          continue;
        }

        const isOutlier = seg._recentSpeed < peerAvg * 0.12 && seg._recentSpeed < 256 * 1024;
        if (isOutlier) {
          seg._slowTicks = (seg._slowTicks || 0) + 1;
          if (seg._slowTicks >= this._slowRescueSeconds) {
            seg._slowTicks = 0;
            seg._rescueAbort();
          }
        } else {
          seg._slowTicks = 0;
        }
      }
    }, 1000);
  }

  _stopSlowSegmentMonitor() {
    if (this._slowMonitorTimer) {
      clearInterval(this._slowMonitorTimer);
      this._slowMonitorTimer = null;
    }
  }

  /**
   * Parallel disjoint-offset vectored write using FileHandle.writev() with short-write loop safety.
   */
  async _writeBuffersAtOffset(buffers, position) {
    if (!this._fileHandle || buffers.length === 0) return;

    let remaining = buffers;
    let curPos = position;

    while (remaining.length > 0) {
      if (!this._fileHandle) return;
      const { bytesWritten } = await this._fileHandle.writev(remaining, curPos);
      if (bytesWritten <= 0) {
        throw new Error('Gagal menulis data ke disk (0 byte tertulis)');
      }
      curPos += bytesWritten;

      let consumed = bytesWritten;
      let idx = 0;
      while (idx < remaining.length && consumed >= remaining[idx].length) {
        consumed -= remaining[idx].length;
        idx += 1;
      }
      if (idx >= remaining.length) break;
      if (consumed > 0) {
        remaining = [remaining[idx].subarray(consumed), ...remaining.slice(idx + 1)];
      } else {
        remaining = remaining.slice(idx);
      }
    }
  }

  /**
   * Fallback mode when server doesn't support HTTP Range requests.
   */
  async _runSingleStreamDownload(signal) {
    this.segments = [
      {
        id: 0,
        start: 0,
        end: this.totalSize > 0 ? this.totalSize - 1 : -1,
        downloaded: 0,
        received: 0,
        status: 'downloading',
      },
    ];
    this.downloadedBytes = 0;
    this._activeWorkers = 1;
    this._ensureAgents();

    await new Promise((resolve, reject) => {
      const mod = getHttpModule(this.finalUrl);
      const parsed = new URL(this.finalUrl);
      const outStream = fs.createWriteStream(this.tempPath, { highWaterMark: MAX_WRITE_BUFFER });
      const headers = {
        'User-Agent': DEFAULT_USER_AGENT,
        Accept: '*/*',
        'Accept-Encoding': 'identity',
        ...this.customHeaders,
      };

      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        this._activeWorkers = 0;
        if (err) reject(err);
        else resolve();
      };

      const req = mod.request(
        parsed,
        {
          method: 'GET',
          headers,
          agent: this._getAgentForUrl(this.finalUrl),
          highWaterMark: SOCKET_HIGH_WATER_MARK,
        },
        (res) => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            res.resume();
            outStream.close();
            return done(new Error(`HTTP ${res.statusCode}`));
          }

          const cl = Number(res.headers['content-length']);
          if (!this.totalSize && Number.isFinite(cl) && cl > 0) {
            this.totalSize = cl;
            this.segments[0].end = cl - 1;
          }

          res.on('data', (chunk) => {
            if (signal.aborted) {
              res.destroy();
              return;
            }
            this.downloadedBytes += chunk.length;
            this.segments[0].downloaded = this.downloadedBytes;
            this.segments[0].received = this.downloadedBytes;
            this._speedBytesSinceLastTick += chunk.length;

            const canContinue = outStream.write(chunk);
            if (!canContinue || this._limiter.limit > 0) {
              res.pause();
              Promise.resolve()
                .then(() => (canContinue ? null : new Promise((r) => outStream.once('drain', r))))
                .then(() => this._limiter.consume(chunk.length, signal))
                .then(() => {
                  if (!signal.aborted) res.resume();
                })
                .catch((e) => done(e));
            }
          });

          res.on('end', () => {
            outStream.end(() => {
              this.segments[0].status = 'completed';
              if (!this.totalSize) this.totalSize = this.downloadedBytes;
              done();
            });
          });
          res.on('error', (err) => {
            outStream.destroy();
            done(err);
          });
        }
      );

      req.on('socket', (socket) => socket.setNoDelay(true));

      const onAbort = () => {
        req.destroy();
        outStream.destroy();
        done();
      };
      signal.addEventListener('abort', onAbort, { once: true });

      req.on('error', (err) => {
        outStream.destroy();
        if (signal.aborted) return done();
        done(err);
      });

      req.end();
    });

    if (signal.aborted) return;
    await this._finalizeDownload();
  }

  async _finalizeDownload() {
    await this._flushAndClose();
    this._destroyAgents();

    if (fs.existsSync(this.tempPath)) {
      if (fs.existsSync(this.savePath)) {
        await fsp.unlink(this.savePath);
      }
      await fsp.rename(this.tempPath, this.savePath);
    }

    this._stopTimers();
    this._currentSpeed = 0;
    this._activeWorkers = 0;
    this.downloadedBytes = this.totalSize || this.downloadedBytes;
    for (const seg of this.segments) {
      seg.status = 'completed';
      seg.received = seg.downloaded;
      seg._rescueAbort = null;
    }
    this.status = 'completed';
    this.completedAt = Date.now();
    this.emit('stateChange', this.getSnapshot());
  }

  async _flushAndClose() {
    if (this._inFlightWrites.size > 0) {
      await Promise.allSettled(Array.from(this._inFlightWrites));
    }
    await this._closeFileHandle();
  }

  async _closeFileHandle() {
    if (this._fileHandle) {
      const fh = this._fileHandle;
      this._fileHandle = null;
      try {
        await fh.close();
      } catch {
        // ignore
      }
    }
  }

  _startProgressTicker() {
    this._stopProgressTicker();
    this._progressTimer = setInterval(() => {
      const now = Date.now();
      const delta = this._speedBytesSinceLastTick;
      this._speedBytesSinceLastTick = 0;

      this._speedSamples.push({ time: now, bytes: delta });
      const cutoff = now - 2500;
      while (this._speedSamples.length > 0 && this._speedSamples[0].time < cutoff) {
        this._speedSamples.shift();
      }

      const windowBytes = this._speedSamples.reduce((s, x) => s + x.bytes, 0);
      const oldest = this._speedSamples.length > 0 ? this._speedSamples[0].time : now - 150;
      const elapsedSec = Math.max(0.25, (now - oldest) / 1000);
      this._currentSpeed = Math.round(windowBytes / elapsedSec);

      this.emit('progress', this.getSnapshot());
    }, 150);
  }

  _stopProgressTicker() {
    if (this._progressTimer) {
      clearInterval(this._progressTimer);
      this._progressTimer = null;
    }
  }

  _stopTimers() {
    this._stopProgressTicker();
    this._stopSlowSegmentMonitor();
  }
}

module.exports = {
  DownloadTask,
  MAX_CONNECTIONS,
};
