'use strict';

// Match main.js libuv threadpool optimization
if (!process.env.UV_THREADPOOL_SIZE) {
  process.env.UV_THREADPOOL_SIZE = '16';
}

const http = require('http');
const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { DownloadManager } = require('../src/engine/DownloadManager');

function waitCompleted(manager, id) {
  return new Promise((resolve, reject) => {
    const cur = manager.tasks.get(id);
    if (cur && cur.status === 'completed') return resolve(cur.getSnapshot());
    const onUpd = (snap) => {
      if (snap.id !== id) return;
      if (snap.status === 'completed') {
        manager.removeListener('taskUpdate', onUpd);
        resolve(snap);
      } else if (snap.status === 'error') {
        manager.removeListener('taskUpdate', onUpd);
        reject(new Error(snap.error));
      }
    };
    manager.on('taskUpdate', onUpd);
  });
}

async function runBenchmark() {
  // 100 MB reusable pattern buffer (fast to allocate, non-zero entropy)
  const chunk1MB = crypto.randomBytes(1024 * 1024);
  const size100MB = 100 * 1024 * 1024;
  const buf100MB = Buffer.allocUnsafe(size100MB);
  for (let i = 0; i < 100; i++) {
    chunk1MB.copy(buf100MB, i * 1024 * 1024);
  }
  const expected100Hash = crypto.createHash('sha256').update(buf100MB).digest('hex');

  const size24MB = 24 * 1024 * 1024;
  const buf24MB = buf100MB.subarray(0, size24MB);
  const expected24Hash = crypto.createHash('sha256').update(buf24MB).digest('hex');

  const size32MB = 32 * 1024 * 1024;
  const buf32MB = buf100MB.subarray(0, size32MB);
  const expected32Hash = crypto.createHash('sha256').update(buf32MB).digest('hex');

  let slowTailReqCount = 0;

  const server = http.createServer((req, res) => {
    const targetBuf =
      req.url === '/fast-100mb'
        ? buf100MB
        : req.url === '/throttled-24mb'
          ? buf24MB
          : req.url === '/slowtail-32mb'
            ? buf32MB
            : null;

    if (!targetBuf) {
      res.writeHead(404);
      return res.end();
    }

    const headers = {
      'Accept-Ranges': 'bytes',
      'Content-Type': 'application/octet-stream',
    };

    if (req.method === 'HEAD') {
      headers['Content-Length'] = targetBuf.length;
      res.writeHead(200, headers);
      return res.end();
    }

    let start = 0;
    let end = targetBuf.length - 1;
    let status = 200;
    const match = (req.headers.range || '').match(/bytes=(\d+)-(\d*)/);
    if (match) {
      start = parseInt(match[1], 10);
      end = match[2] ? Math.min(parseInt(match[2], 10), targetBuf.length - 1) : targetBuf.length - 1;
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${targetBuf.length}`;
    }

    headers['Content-Length'] = end - start + 1;
    res.writeHead(status, headers);

    // Scenario A: full line rate in 64KB network packets
    if (req.url === '/fast-100mb') {
      let offset = start;
      const pump = () => {
        if (res.destroyed) return;
        while (offset <= end) {
          const next = Math.min(offset + 65536, end + 1);
          const ok = res.write(targetBuf.subarray(offset, next));
          offset = next;
          if (!ok) {
            res.once('drain', pump);
            return;
          }
        }
        res.end();
      };
      pump();
      return;
    }

    // Scenario B: per-connection throttled at 2 MB/s (64KB every 31.25ms)
    if (req.url === '/throttled-24mb') {
      let offset = start;
      const sliceSize = 65536;
      const intervalMs = 31;
      const timer = setInterval(() => {
        if (res.destroyed) {
          clearInterval(timer);
          return;
        }
        const next = Math.min(offset + sliceSize, end + 1);
        res.write(targetBuf.subarray(offset, next));
        offset = next;
        if (offset > end) {
          clearInterval(timer);
          res.end();
        }
      }, intervalMs);
      res.on('close', () => clearInterval(timer));
      return;
    }

    // Scenario C: slow-tail CDN (1st connection throttled to ~1.2 MB/s, all others fast!)
    if (req.url === '/slowtail-32mb') {
      slowTailReqCount += 1;
      const isSlow = slowTailReqCount === 1;
      let offset = start;
      if (!isSlow) {
        const pump = () => {
          if (res.destroyed) return;
          while (offset <= end) {
            const next = Math.min(offset + 65536, end + 1);
            const ok = res.write(targetBuf.subarray(offset, next));
            offset = next;
            if (!ok) {
              res.once('drain', pump);
              return;
            }
          }
          res.end();
        };
        pump();
      } else {
        // ~1.2 MB/s slow edge
        const timer = setInterval(() => {
          if (res.destroyed) {
            clearInterval(timer);
            return;
          }
          const next = Math.min(offset + 32768, end + 1);
          res.write(targetBuf.subarray(offset, next));
          offset = next;
          if (offset > end) {
            clearInterval(timer);
            res.end();
          }
        }, 26);
        res.on('close', () => clearInterval(timer));
      }
    }
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'icarus-bench-'));
  const manager = new DownloadManager({
    dataDir: path.join(tmpRoot, 'data'),
    downloadDir: path.join(tmpRoot, 'downloads'),
  });
  await manager.init();
  await manager.updateSettings({ autoCategorize: false });

  try {
    console.log('=== ICARUS DM ENGINE BENCHMARK ===\n');

    // Scenario A: 100 MB raw throughput (8 connections)
    const tA0 = performance.now();
    const taskA = await manager.addDownload({
      url: `${baseUrl}/fast-100mb`,
      fileName: 'bench-100mb.bin',
      connections: 8,
    });
    const doneA = await waitCompleted(manager, taskA.id);
    const msA = performance.now() - tA0;
    const hashA = await manager.verifySha256(taskA.id);
    const mbpsA = (100 / (msA / 1000)).toFixed(2);
    console.log(`[A] 100 MB Full-Speed Local (8 conn)     : ${mbpsA} MB/s  (${msA.toFixed(0)} ms, ${doneA.segments.length} segs, SHA-256 ${hashA === expected100Hash ? 'OK' : 'FAIL'})`);

    // Scenario B1: 24 MB per-conn throttled (8 conn)
    const tB1 = performance.now();
    const taskB1 = await manager.addDownload({
      url: `${baseUrl}/throttled-24mb`,
      fileName: 'bench-24mb-8c.bin',
      connections: 8,
    });
    const doneB1 = await waitCompleted(manager, taskB1.id);
    const msB1 = performance.now() - tB1;
    const hashB1 = await manager.verifySha256(taskB1.id);
    console.log(`[B1] 24 MB Per-Conn Throttled (8 conn)   : ${(24 / (msB1 / 1000)).toFixed(2)} MB/s  (${msB1.toFixed(0)} ms, ${doneB1.segments.length} segs, SHA-256 ${hashB1 === expected24Hash ? 'OK' : 'FAIL'})`);

    // Scenario B2: 24 MB per-conn throttled (request 32 conn — capped to 16 on old engine, 32 on optimized!)
    const tB2 = performance.now();
    const taskB2 = await manager.addDownload({
      url: `${baseUrl}/throttled-24mb`,
      fileName: 'bench-24mb-32c.bin',
      connections: 32,
    });
    const doneB2 = await waitCompleted(manager, taskB2.id);
    const msB2 = performance.now() - tB2;
    const hashB2 = await manager.verifySha256(taskB2.id);
    console.log(`[B2] 24 MB Per-Conn Throttled (32 conn)  : ${(24 / (msB2 / 1000)).toFixed(2)} MB/s  (${msB2.toFixed(0)} ms, ${doneB2.segments.length} segs, SHA-256 ${hashB2 === expected24Hash ? 'OK' : 'FAIL'})`);

    // Scenario C: 32 MB slow-tail CDN (1 of 8 connections throttled to 1.2 MB/s)
    slowTailReqCount = 0;
    const tC = performance.now();
    const taskC = await manager.addDownload({
      url: `${baseUrl}/slowtail-32mb`,
      fileName: 'bench-32mb-slowtail.bin',
      connections: 8,
    });
    const doneC = await waitCompleted(manager, taskC.id);
    const msC = performance.now() - tC;
    const hashC = await manager.verifySha256(taskC.id);
    console.log(`[C] 32 MB Slow-Tail Rescue (8 conn)      : ${(32 / (msC / 1000)).toFixed(2)} MB/s  (${msC.toFixed(0)} ms, ${doneC.segments.length} segs, SHA-256 ${hashC === expected32Hash ? 'OK' : 'FAIL'})`);
  } finally {
    await manager.shutdown();
    server.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
}

runBenchmark().catch((err) => {
  console.error('BENCHMARK FAILED:', err);
  process.exit(1);
});
