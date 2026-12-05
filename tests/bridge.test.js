'use strict';

const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { BridgeServer } = require('../src/main/bridgeServer');
const { DownloadManager } = require('../src/engine/DownloadManager');

function requestJson(port, method, urlPath, headers = {}, bodyObj = null) {
  return new Promise((resolve, reject) => {
    const body = bodyObj ? JSON.stringify(bodyObj) : null;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: urlPath,
        headers: {
          ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ statusCode: res.statusCode, json, headers: res.headers });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function run() {
  const payload = crypto.randomBytes(4 * 1024 * 1024); // 4 MB
  const expectedHash = crypto.createHash('sha256').update(payload).digest('hex');

  // Cookie-protected file server
  const fileServer = http.createServer((req, res) => {
    if (req.headers.cookie !== 'session=icarus_token_99' || req.headers.referer !== 'https://portal.example/files') {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    const headers = {
      'Accept-Ranges': 'bytes',
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="protected-release.zip"',
    };
    if (req.method === 'HEAD') {
      headers['Content-Length'] = payload.length;
      res.writeHead(200, headers);
      return res.end();
    }
    const match = (req.headers.range || '').match(/bytes=(\d+)-(\d*)/);
    if (match) {
      const start = parseInt(match[1], 10);
      const end = match[2] ? Math.min(parseInt(match[2], 10), payload.length - 1) : payload.length - 1;
      headers['Content-Range'] = `bytes ${start}-${end}/${payload.length}`;
      headers['Content-Length'] = end - start + 1;
      res.writeHead(206, headers);
      return res.end(payload.subarray(start, end + 1));
    }
    headers['Content-Length'] = payload.length;
    res.writeHead(200, headers);
    res.end(payload);
  });

  await new Promise((r) => fileServer.listen(0, '127.0.0.1', r));
  const filePort = fileServer.address().port;

  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'icarus-bridge-test-'));
  const manager = new DownloadManager({
    dataDir: path.join(tmpRoot, 'data'),
    downloadDir: path.join(tmpRoot, 'downloads'),
  });
  await manager.init();

  const bridgePort = 17429;
  const bridge = new BridgeServer({
    port: bridgePort,
    onPing: () => ({ activeCount: 0, totalSpeed: 0 }),
    onCapture: async (payloadData) => {
      const created = await manager.addDownload({
        url: payloadData.url,
        fileName: payloadData.fileName,
        customHeaders: payloadData.customHeaders,
        connections: 4,
        startImmediately: true,
      });
      return { mode: 'auto', id: created.id, fileName: created.fileName };
    },
  });
  const started = await bridge.start();
  assert.strictEqual(started, true, 'Bridge should start listening');

  try {
    console.log('[1/4] Testing GET /ping...');
    const ping = await requestJson(bridgePort, 'GET', '/ping');
    assert.strictEqual(ping.statusCode, 200);
    assert.strictEqual(ping.json.ok, true);
    assert.strictEqual(ping.json.app, 'Icarus DM');
    console.log('      PASS');

    console.log('[2/4] Testing security: reject web page Origin...');
    const evilOrigin = await requestJson(
      bridgePort,
      'POST',
      '/capture',
      { Origin: 'https://evil-site.example', 'X-Icarus-Client': 'chrome-extension' },
      { url: `http://127.0.0.1:${filePort}/file.zip` }
    );
    assert.strictEqual(evilOrigin.statusCode, 403);
    console.log('      PASS (blocked with 403)');

    console.log('[3/4] Testing security: reject missing X-Icarus-Client header...');
    const missingHdr = await requestJson(
      bridgePort,
      'POST',
      '/capture',
      { Origin: 'chrome-extension://abcdefghijklmnop' },
      { url: `http://127.0.0.1:${filePort}/file.zip` }
    );
    assert.strictEqual(missingHdr.statusCode, 403);
    console.log('      PASS (blocked with 403)');

    console.log('[4/4] Testing authenticated capture (Cookie + Referer) -> 4-conn download -> SHA-256...');
    const captured = await requestJson(
      bridgePort,
      'POST',
      '/capture',
      { Origin: 'chrome-extension://abcdefghijklmnop', 'X-Icarus-Client': 'chrome-extension' },
      {
        url: `http://127.0.0.1:${filePort}/protected`,
        cookies: 'session=icarus_token_99',
        referrer: 'https://portal.example/files',
        autoStart: true,
      }
    );
    assert.strictEqual(captured.statusCode, 200);
    assert.strictEqual(captured.json.ok, true);
    assert.strictEqual(captured.json.fileName, 'protected-release.zip');

    await new Promise((resolve, reject) => {
      const task = manager.tasks.get(captured.json.id);
      if (task && task.status === 'completed') return resolve();
      const onUpd = (snap) => {
        if (snap.id !== captured.json.id) return;
        if (snap.status === 'completed') {
          manager.removeListener('taskUpdate', onUpd);
          resolve();
        } else if (snap.status === 'error') {
          manager.removeListener('taskUpdate', onUpd);
          reject(new Error(snap.error));
        }
      };
      manager.on('taskUpdate', onUpd);
    });

    const sha = await manager.verifySha256(captured.json.id);
    assert.strictEqual(sha, expectedHash, 'SHA-256 mismatch on cookie-authenticated capture');
    console.log('      PASS (authenticated multi-connection download verified SHA-256)');

    console.log('\nAll 4 Bridge + Extension integration tests PASSED!');
  } finally {
    await bridge.stop();
    await manager.shutdown();
    fileServer.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('\nBRIDGE TEST FAILED:', err);
  process.exit(1);
});
