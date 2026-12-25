'use strict';

const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { DownloadManager } = require('../src/engine/DownloadManager');

function waitForStatus(manager, id, targetStatuses, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const allowed = Array.isArray(targetStatuses) ? targetStatuses : [targetStatuses];
    const current = manager.tasks.get(id);
    if (current && allowed.includes(current.status)) {
      return resolve(current.getSnapshot());
    }

    const timer = setTimeout(() => {
      manager.removeListener('taskUpdate', onUpdate);
      reject(new Error(`Timeout waiting for ${id} -> ${allowed.join('/')}`));
    }, timeoutMs);

    const onUpdate = (snap) => {
      if (snap.id !== id) return;
      if (allowed.includes(snap.status)) {
        clearTimeout(timer);
        manager.removeListener('taskUpdate', onUpdate);
        resolve(snap);
      } else if (snap.status === 'error' && !allowed.includes('error')) {
        clearTimeout(timer);
        manager.removeListener('taskUpdate', onUpdate);
        reject(new Error(`Task errored unexpectedly: ${snap.error}`));
      }
    };

    manager.on('taskUpdate', onUpdate);
  });
}

function serveBufferWithRange(req, res, buf, fileName) {
  const headers = {
    'Accept-Ranges': 'bytes',
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${fileName}"`,
  };
  if (req.method === 'HEAD') {
    headers['Content-Length'] = buf.length;
    res.writeHead(200, headers);
    return res.end();
  }

  let start = 0;
  let end = buf.length - 1;
  let status = 200;
  const match = (req.headers.range || '').match(/bytes=(\d+)-(\d*)/);
  if (match) {
    start = parseInt(match[1], 10);
    end = match[2] ? Math.min(parseInt(match[2], 10), buf.length - 1) : buf.length - 1;
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${buf.length}`;
  }

  headers['Content-Length'] = end - start + 1;
  res.writeHead(status, headers);

  let offset = start;
  const pump = () => {
    if (res.destroyed) return;
    const nextEnd = Math.min(offset + 65536, end + 1);
    const slice = buf.subarray(offset, nextEnd);
    offset = nextEnd;
    const ok = res.write(slice);
    if (offset > end) res.end();
    else if (ok) setImmediate(pump);
    else res.once('drain', pump);
  };
  pump();
}

async function runTests() {
  const mainPayload = crypto.randomBytes(8 * 1024 * 1024); // 8 MB
  const mainHash = crypto.createHash('sha256').update(mainPayload).digest('hex');

  const wrongPayload = crypto.randomBytes(3 * 1024 * 1024); // 3 MB mismatched file
  const batchPayloads = [
    crypto.randomBytes(2 * 1024 * 1024),
    crypto.randomBytes(2 * 1024 * 1024),
    crypto.randomBytes(2 * 1024 * 1024),
  ];
  const batchHashes = batchPayloads.map((b) => crypto.createHash('sha256').update(b).digest('hex'));

  let v1Expired = false;

  const server = http.createServer((req, res) => {
    if (req.url === '/expired-v1') {
      if (v1Expired) {
        res.writeHead(410);
        return res.end('Link expired');
      }
      return serveBufferWithRange(req, res, mainPayload, 'game-part01.rar');
    }

    if (req.url === '/fresh-v2') {
      if (req.headers.cookie !== 'fresh_token=ok') {
        res.writeHead(403);
        return res.end('Missing fresh cookie');
      }
      return serveBufferWithRange(req, res, mainPayload, 'game-part01.rar');
    }

    if (req.url === '/wrong-size') {
      return serveBufferWithRange(req, res, wrongPayload, 'wrong-file.rar');
    }

    const batchMatch = req.url.match(/^\/opaque\/item(\d+)$/);
    if (batchMatch) {
      const idx = parseInt(batchMatch[1], 10) - 1;
      if (batchPayloads[idx]) {
        return serveBufferWithRange(req, res, batchPayloads[idx], `archive.part0${idx + 1}.rar`);
      }
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'icarus-features-test-'));
  const dataDir = path.join(tmpRoot, 'data');
  const downloadDir = path.join(tmpRoot, 'downloads');

  try {
    const manager = new DownloadManager({ dataDir, downloadDir });
    await manager.init();

    // 1. Refresh Expired Link test
    console.log('[1/3] Testing Refresh Expired Link (size guard + resume from saved bytes + SHA-256)...');
    const t1 = await manager.addDownload({
      url: `${baseUrl}/expired-v1`,
      connections: 4,
      speedLimit: 4 * 1024 * 1024,
    });
    await new Promise((r) => setTimeout(r, 400));
    await manager.pause(t1.id);
    const pausedSnap = manager.tasks.get(t1.id).getSnapshot();
    assert.ok(pausedSnap.downloadedBytes > 0 && pausedSnap.downloadedBytes < mainPayload.length, 'Expected partial progress');

    // Expire old URL
    v1Expired = true;

    // Must reject mismatched file size
    let rejectedMismatch = false;
    try {
      await manager.updateDownloadAddress(t1.id, { url: `${baseUrl}/wrong-size` });
    } catch (err) {
      rejectedMismatch = /tidak sama/i.test(err.message);
    }
    assert.strictEqual(rejectedMismatch, true, 'Should reject fresh link with different file size');

    // Refresh with valid fresh URL + new cookie and resume from saved offset
    await manager.setTaskSpeedLimit(t1.id, 0);
    await manager.updateDownloadAddress(t1.id, {
      url: `${baseUrl}/fresh-v2`,
      customHeaders: { Cookie: 'fresh_token=ok' },
      resumeImmediately: true,
    });
    await waitForStatus(manager, t1.id, 'completed');
    const refreshedHash = await manager.verifySha256(t1.id);
    assert.strictEqual(refreshedHash, mainHash, 'SHA-256 mismatch after refreshing expired link');
    console.log(`      PASS (resumed from ${pausedSnap.downloadedBytes} bytes on fresh URL & verified SHA-256)`);

    // 2. Batch Download test (messy text + duplicate removal + Content-Disposition auto-rename)
    console.log('[2/3] Testing Batch Download (dedup + Content-Disposition rename + SHA-256)...');
    const messyInput = `
      Daftar part game:
      1) ${baseUrl}/opaque/item1
      2) ${baseUrl}/opaque/item2,
      duplicate: ${baseUrl}/opaque/item1
      3) ${baseUrl}/opaque/item3
      invalid: ftp://ignored.example/file.bin
    `;
    const batchDir = path.join(tmpRoot, 'batch-folder');
    const batchRes = await manager.addBatchDownloads({
      rawText: messyInput,
      saveDir: batchDir,
      connections: 4,
      startImmediately: true,
    });
    assert.strictEqual(batchRes.count, 3, `Expected 3 unique HTTP URLs, got ${batchRes.count}`);

    for (let i = 0; i < 3; i++) {
      const doneSnap = await waitForStatus(manager, batchRes.added[i].id, 'completed');
      assert.strictEqual(doneSnap.fileName, `archive.part0${i + 1}.rar`, 'Batch auto-rename from Content-Disposition failed');
      const h = await manager.verifySha256(doneSnap.id);
      assert.strictEqual(h, batchHashes[i], `Batch item #${i + 1} SHA-256 mismatch`);
    }
    console.log('      PASS (3 deduplicated batch items renamed & verified SHA-256)');

    // 3. Disk Space Guard test (real statfs + simulated tight disk)
    console.log('[3/3] Testing Disk Space Guard (real statfs + low-disk protection)...');
    const realDisk = await manager.getDiskSpaceInfo(downloadDir);
    assert.ok(realDisk && realDisk.freeBytes > 0, 'Real disk space check should return positive bytes');

    const tightManager = new DownloadManager({
      dataDir: path.join(tmpRoot, 'data-tight'),
      downloadDir: path.join(tmpRoot, 'downloads-tight'),
      getDiskSpaceFn: async () => ({
        path: tmpRoot,
        root: 'Z:\\',
        freeBytes: 2 * 1024 * 1024, // Only 2 MB free!
        totalBytes: 100 * 1024 * 1024,
      }),
    });
    await tightManager.init();

    // Direct add with probed 8 MB file should be blocked immediately
    let blockedDirect = false;
    try {
      await tightManager.addDownload({
        url: `${baseUrl}/fresh-v2`,
        customHeaders: { Cookie: 'fresh_token=ok' },
      });
    } catch (err) {
      blockedDirect = /Ruang disk.*tidak cukup/i.test(err.message);
    }
    assert.strictEqual(blockedDirect, true, 'Direct add should reject when disk space is insufficient');

    // Batch-added task (size discovered at start()) should fail gracefully before allocating .icarus
    const batchTight = await tightManager.addBatchDownloads({
      urls: [`${baseUrl}/fresh-v2`],
      customHeaders: { Cookie: 'fresh_token=ok' },
      startImmediately: true,
    });
    const failedSnap = await waitForStatus(tightManager, batchTight.added[0].id, 'error');
    assert.ok(/Ruang disk.*tidak cukup/i.test(failedSnap.error), `Expected disk space error, got: ${failedSnap.error}`);
    assert.strictEqual(fs.existsSync(`${failedSnap.savePath}.icarus`), false, 'Should not allocate .icarus file when disk is full');

    await tightManager.shutdown();

    // 4. Auto-Category Folder Routing (IDM-style) + Override Precedence
    console.log('[4/4] Testing Auto-Category Folder Routing (IDM-style) & precedence...');
    const catManager = new DownloadManager({
      dataDir: path.join(tmpRoot, 'data-cat'),
      downloadDir: path.join(tmpRoot, 'downloads-cat'),
    });
    await catManager.init();
    const catBase = path.join(tmpRoot, 'downloads-cat');

    const cRar = await catManager.addDownload({
      url: `${baseUrl}/fresh-v2`,
      fileName: 'movie-pack.rar',
      customHeaders: { Cookie: 'fresh_token=ok' },
      startImmediately: false,
    });
    assert.strictEqual(path.dirname(cRar.savePath), path.join(catBase, 'Arsip'));

    const cIso = await catManager.addDownload({
      url: `${baseUrl}/fresh-v2`,
      fileName: 'ubuntu-24.04.iso',
      customHeaders: { Cookie: 'fresh_token=ok' },
      startImmediately: false,
    });
    assert.strictEqual(path.dirname(cIso.savePath), path.join(catBase, 'Program'));

    const cUnknown = await catManager.addDownload({
      url: `${baseUrl}/fresh-v2`,
      fileName: 'mystery.xyz',
      customHeaders: { Cookie: 'fresh_token=ok' },
      startImmediately: false,
    });
    assert.strictEqual(path.dirname(cUnknown.savePath), catBase);

    // Batch opaque URL -> Content-Disposition reveals .rar -> routes into Arsip subfolder automatically!
    const catBatch = await catManager.addBatchDownloads({
      urls: [`${baseUrl}/opaque/item1`],
      saveDir: catBase,
      useAutoCategory: true,
      startImmediately: true,
    });
    const catBatchDone = await waitForStatus(catManager, catBatch.added[0].id, 'completed');
    assert.strictEqual(path.dirname(catBatchDone.savePath), path.join(catBase, 'Arsip'));
    assert.strictEqual(catBatchDone.fileName, 'archive.part01.rar');

    // "Ingat path ini" must override auto-categorization cleanly
    const rememberedDir = path.join(tmpRoot, 'my-game-parts');
    await catManager.updateSettings({ rememberSaveDir: true, rememberedSaveDir: rememberedDir });
    const cRem = await catManager.addDownload({
      url: `${baseUrl}/fresh-v2`,
      fileName: 'game.part05.rar',
      customHeaders: { Cookie: 'fresh_token=ok' },
      startImmediately: false,
    });
    assert.strictEqual(path.dirname(cRem.savePath), rememberedDir);

    // Disabling autoCategorize puts .rar directly in default downloadDir
    await catManager.updateSettings({ rememberSaveDir: false, rememberedSaveDir: '', autoCategorize: false });
    const cOff = await catManager.addDownload({
      url: `${baseUrl}/fresh-v2`,
      fileName: 'plain.rar',
      customHeaders: { Cookie: 'fresh_token=ok' },
      startImmediately: false,
    });
    assert.strictEqual(path.dirname(cOff.savePath), catBase);

    await catManager.shutdown();

    // 5. Conservative Proactive Slow-Segment Rescue test (mid-download stuck edge -> reconnects on fresh socket)
    console.log('[5/5] Testing Conservative Proactive Slow-Segment Rescue...');
    const rescuePayload = crypto.randomBytes(16 * 1024 * 1024); // 16 MB
    const rescueHash = crypto.createHash('sha256').update(rescuePayload).digest('hex');
    let rescueReqSeq = 0;

    const rescueServer = http.createServer((req, res) => {
      const headers = {
        'Accept-Ranges': 'bytes',
        'Content-Type': 'application/octet-stream',
      };
      if (req.method === 'HEAD') {
        headers['Content-Length'] = rescuePayload.length;
        res.writeHead(200, headers);
        return res.end();
      }
      rescueReqSeq += 1;
      const mySeq = rescueReqSeq;
      const match = (req.headers.range || '').match(/bytes=(\d+)-(\d*)/);
      const start = match ? parseInt(match[1], 10) : 0;
      const end = match && match[2] ? Math.min(parseInt(match[2], 10), rescuePayload.length - 1) : rescuePayload.length - 1;
      headers['Content-Range'] = `bytes ${start}-${end}/${rescuePayload.length}`;
      headers['Content-Length'] = end - start + 1;
      res.writeHead(206, headers);

      // 1st connection gets stuck at 32 KB/s; peers run at ~1.1 MB/s; any rescued reconnect runs fast!
      let offset = start;
      const isStuck = mySeq === 1;
      const isPeer = mySeq >= 2 && mySeq <= 4;
      const sliceSize = isStuck ? 4096 : 32768;
      const intervalMs = isStuck ? 125 : isPeer ? 28 : 2;

      const timer = setInterval(() => {
        if (res.destroyed) {
          clearInterval(timer);
          return;
        }
        const next = Math.min(offset + sliceSize, end + 1);
        res.write(rescuePayload.subarray(offset, next));
        offset = next;
        if (offset > end) {
          clearInterval(timer);
          res.end();
        }
      }, intervalMs);
      res.on('close', () => clearInterval(timer));
    });

    await new Promise((r) => rescueServer.listen(0, '127.0.0.1', r));
    const rescuePort = rescueServer.address().port;

    const { DownloadTask } = require('../src/engine/DownloadTask');
    const rescueSavePath = path.join(tmpRoot, 'rescued.bin');
    const rescueTask = new DownloadTask({
      id: 'rescue-test',
      url: `http://127.0.0.1:${rescuePort}/stuck`,
      finalUrl: `http://127.0.0.1:${rescuePort}/stuck`,
      fileName: 'rescued.bin',
      savePath: rescueSavePath,
      totalSize: rescuePayload.length,
      acceptRanges: true,
      connections: 4,
      // Tighter window strictly for fast unit-test execution
      slowRescueWarmupMs: 800,
      slowRescueSeconds: 2,
      slowRescueMinPeerSpeed: 300 * 1024,
    });
    await rescueTask.start();
    assert.strictEqual(rescueTask.status, 'completed', 'Rescued task should complete');
    assert.ok(rescueTask._slowRescueCountTotal >= 1, `Expected >= 1 proactive slow rescue, got ${rescueTask._slowRescueCountTotal}`);
    const actualRescueHash = crypto.createHash('sha256').update(await fsp.readFile(rescueSavePath)).digest('hex');
    assert.strictEqual(actualRescueHash, rescueHash, 'SHA-256 mismatch after proactive slow-segment rescue');
    rescueServer.close();
    console.log(`      PASS (triggered ${rescueTask._slowRescueCountTotal}x proactive rescue mid-download & verified SHA-256)`);

    await manager.shutdown();
    console.log('\nAll 5 Feature integration tests PASSED!');
  } finally {
    server.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('\nFEATURES TEST FAILED:', err);
  process.exit(1);
});
