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
      reject(new Error(`Timeout waiting for status ${allowed.join('/')}`));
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

async function runTests() {
  const payloadSize = 10 * 1024 * 1024; // 10 MB random payload
  const payload = crypto.randomBytes(payloadSize);
  const expectedSha256 = crypto.createHash('sha256').update(payload).digest('hex');

  let droppedOnce = false;

  const server = http.createServer((req, res) => {
    if (req.url === '/redirect-file') {
      res.writeHead(302, { Location: '/ranged-file' });
      return res.end();
    }

    if (req.url === '/ranged-file' || req.url === '/flaky-file') {
      const headers = {
        'Content-Type': 'application/octet-stream',
        'Accept-Ranges': 'bytes',
        'Content-Disposition': 'attachment; filename="test-archive.iso"',
      };

      if (req.method === 'HEAD') {
        headers['Content-Length'] = payloadSize;
        res.writeHead(200, headers);
        return res.end();
      }

      const rangeHeader = req.headers.range;
      let start = 0;
      let end = payloadSize - 1;
      let status = 200;

      if (rangeHeader) {
        const match = rangeHeader.match(/bytes=(\d+)-(\d*)/);
        if (match) {
          start = parseInt(match[1], 10);
          end = match[2] ? parseInt(match[2], 10) : payloadSize - 1;
          end = Math.min(end, payloadSize - 1);
          status = 206;
          headers['Content-Range'] = `bytes ${start}-${end}/${payloadSize}`;
        }
      }

      const chunkLen = end - start + 1;
      headers['Content-Length'] = chunkLen;
      res.writeHead(status, headers);

      // Stream in 64KB slices so pause/resume and flaky drops can happen mid-flight
      let offset = start;
      const shouldDrop = req.url === '/flaky-file' && !droppedOnce && start > 0;
      if (shouldDrop) droppedOnce = true;

      const writeNext = () => {
        if (res.destroyed) return;
        const sliceEnd = Math.min(offset + 65536, end + 1);
        const slice = payload.subarray(offset, sliceEnd);
        offset = sliceEnd;

        if (shouldDrop && offset - start > 256 * 1024) {
          res.destroy(); // Simulate sudden TCP drop
          return;
        }

        const ok = res.write(slice);
        if (offset > end) {
          res.end();
        } else if (ok) {
          setImmediate(writeNext);
        } else {
          res.once('drain', writeNext);
        }
      };

      writeNext();
      return;
    }

    if (req.url === '/single-stream') {
      const headers = {
        'Content-Type': 'application/octet-stream',
        'Content-Length': payloadSize,
      };
      if (req.method === 'HEAD') {
        res.writeHead(405); // Simulate server rejecting HEAD
        return res.end();
      }
      res.writeHead(200, headers);
      res.end(payload);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'icarus-dm-test-'));
  const dataDir = path.join(tmpRoot, 'data');
  const downloadDir = path.join(tmpRoot, 'downloads');

  try {
    const manager = new DownloadManager({ dataDir, downloadDir });
    await manager.init();

    // Test 1: Redirect + Probe + 8-connection download + SHA-256 verification
    console.log('[1/4] Testing redirect probe + 8-connection segmented download...');
    const probe = await manager.probe(`${baseUrl}/redirect-file`);
    assert.strictEqual(probe.fileName, 'test-archive.iso');
    assert.strictEqual(probe.totalSize, payloadSize);
    assert.strictEqual(probe.acceptRanges, true);

    const t1 = await manager.addDownload({
      url: `${baseUrl}/redirect-file`,
      connections: 8,
    });
    const done1 = await waitForStatus(manager, t1.id, 'completed');
    assert.ok(done1.segments.length >= 8, `Expected >= 8 segments, got ${done1.segments.length}`);
    const hash1 = await manager.verifySha256(t1.id);
    assert.strictEqual(hash1, expectedSha256, 'SHA-256 mismatch on multi-connection download');
    console.log(`      PASS (SHA-256 verified, ${done1.segments.length} segments)`);

    // Test 2: Pause mid-download -> shutdown -> restart manager -> resume -> SHA-256 check
    console.log('[2/4] Testing pause, persistence across restart, and resume...');
    const t2 = await manager.addDownload({
      url: `${baseUrl}/ranged-file`,
      fileName: 'resumable.iso',
      connections: 6,
      speedLimit: 3 * 1024 * 1024, // Throttle slightly so we catch it mid-flight
    });

    await new Promise((r) => setTimeout(r, 350));
    await manager.pause(t2.id);
    const pausedSnap = manager.tasks.get(t2.id).getSnapshot();
    assert.strictEqual(pausedSnap.status, 'paused');
    assert.ok(pausedSnap.downloadedBytes > 0 && pausedSnap.downloadedBytes < payloadSize, 'Expected partial progress before pause');
    await manager.shutdown();

    // Reboot fresh manager reading from disk
    const manager2 = new DownloadManager({ dataDir, downloadDir });
    await manager2.init();
    const restored = manager2.tasks.get(t2.id);
    assert.ok(restored, 'Task should persist across restart');
    assert.strictEqual(restored.status, 'paused');
    await manager2.setTaskSpeedLimit(t2.id, 0); // Uncap for fast finish
    await manager2.resume(t2.id);
    await waitForStatus(manager2, t2.id, 'completed');
    const hash2 = await manager2.verifySha256(t2.id);
    assert.strictEqual(hash2, expectedSha256, 'SHA-256 mismatch after pause/restart/resume');
    console.log(`      PASS (resumed from ${pausedSnap.downloadedBytes} bytes & verified SHA-256)`);

    // Test 3: Flaky socket drop + auto-retry
    console.log('[3/4] Testing automatic retry after sudden mid-segment TCP drop...');
    const t3 = await manager2.addDownload({
      url: `${baseUrl}/flaky-file`,
      fileName: 'flaky-recovered.iso',
      connections: 4,
    });
    await waitForStatus(manager2, t3.id, 'completed');
    const hash3 = await manager2.verifySha256(t3.id);
    assert.strictEqual(hash3, expectedSha256, 'SHA-256 mismatch after flaky retry');
    console.log('      PASS (recovered automatically & verified SHA-256)');

    // Test 4: Single-connection fallback when HEAD is 405 and Range is unsupported
    console.log('[4/5] Testing single-connection fallback (no Range, HEAD 405)...');
    const t4 = await manager2.addDownload({
      url: `${baseUrl}/single-stream`,
      fileName: 'single.bin',
      connections: 8,
    });
    await waitForStatus(manager2, t4.id, 'completed');
    const hash4 = await manager2.verifySha256(t4.id);
    assert.strictEqual(hash4, expectedSha256, 'SHA-256 mismatch on single-stream fallback');
    console.log('      PASS (fallback streaming verified SHA-256)');

    // Test 5: Remembered save directory persists and is used when saveDir is omitted
    console.log('[5/5] Testing "Ingat path ini" remembered save path...');
    const customDir = path.join(tmpRoot, 'custom-game-parts');
    await manager2.updateSettings({ rememberSaveDir: true, rememberedSaveDir: customDir });
    const t5 = await manager2.addDownload({
      url: `${baseUrl}/ranged-file`,
      fileName: 'part02.rar',
      connections: 4,
    });
    assert.strictEqual(path.dirname(t5.savePath), customDir, 'Should save into rememberedSaveDir');
    await waitForStatus(manager2, t5.id, 'completed');
    await manager2.updateSettings({ rememberSaveDir: false, rememberedSaveDir: '' });
    const t6 = await manager2.addDownload({
      url: `${baseUrl}/ranged-file`,
      fileName: 'back-to-default.rar',
      connections: 2,
      startImmediately: false,
    });
    assert.strictEqual(
      path.dirname(t6.savePath),
      path.join(downloadDir, 'Arsip'),
      'Should revert to default downloadDir (+ auto category Arsip) when unchecked'
    );
    console.log('      PASS (remembered path saved and reverted cleanly)');

    await manager2.shutdown();
    console.log('\nAll 5 Icarus DM engine integration tests PASSED!');
  } finally {
    server.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('\nTEST FAILED:', err);
  process.exit(1);
});
