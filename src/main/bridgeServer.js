'use strict';

const http = require('http');

const DEFAULT_BRIDGE_PORT = 17420;
const BRIDGE_HOST = '127.0.0.1';
const MAX_BODY_BYTES = 128 * 1024; // 128 KB

function isAllowedOrigin(origin) {
  if (!origin) return true; // Service worker / direct local requests without Origin
  return (
    origin.startsWith('chrome-extension://') ||
    origin.startsWith('edge-extension://') ||
    origin.startsWith('moz-extension://')
  );
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        return reject(new Error('Payload terlalu besar'));
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Format JSON tidak valid'));
      }
    });
    req.on('error', reject);
  });
}

class BridgeServer {
  constructor({ port = DEFAULT_BRIDGE_PORT, onPing, onCapture }) {
    this.port = port;
    this.onPing = onPing;
    this.onCapture = onCapture;
    this.server = null;
    this.listening = false;
  }

  start() {
    return new Promise((resolve) => {
      this.server = http.createServer((req, res) => {
        this._handleRequest(req, res).catch((err) => {
          this._sendJson(res, 500, { ok: false, error: err.message || 'Internal error' });
        });
      });

      this.server.on('error', (err) => {
        // Don't crash app if port is already bound by another instance
        console.error('[BridgeServer] Error:', err.message);
        this.listening = false;
        resolve(false);
      });

      this.server.listen(this.port, BRIDGE_HOST, () => {
        this.listening = true;
        resolve(true);
      });
    });
  }

  stop() {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      this.listening = false;
      this.server.close(() => resolve());
    });
  }

  _setCorsHeaders(req, res) {
    const origin = req.headers.origin;
    if (origin && isAllowedOrigin(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Icarus-Client');
  }

  _sendJson(res, statusCode, payload) {
    if (res.writableEnded) return;
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  async _handleRequest(req, res) {
    const origin = req.headers.origin;
    if (!isAllowedOrigin(origin)) {
      return this._sendJson(res, 403, { ok: false, error: 'Origin tidak diizinkan' });
    }

    this._setCorsHeaders(req, res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    const urlPath = (req.url || '/').split('?')[0];

    if (req.method === 'GET' && urlPath === '/ping') {
      const info = this.onPing ? await this.onPing() : {};
      return this._sendJson(res, 200, {
        ok: true,
        app: 'Icarus DM',
        version: '1.0.0',
        port: this.port,
        ...info,
      });
    }

    if (req.method === 'POST' && urlPath === '/capture') {
      // Require custom header to prevent simple form/XHR CSRF from non-extension origins
      const clientHeader = req.headers['x-icarus-client'];
      if (clientHeader !== 'chrome-extension') {
        return this._sendJson(res, 403, { ok: false, error: 'Header klien tidak valid' });
      }

      const body = await readJsonBody(req);
      const targetUrl = typeof body.url === 'string' ? body.url.trim() : '';
      if (!/^https?:\/\/\S+/i.test(targetUrl)) {
        return this._sendJson(res, 400, { ok: false, error: 'URL harus diawali http:// atau https://' });
      }

      const customHeaders = {};
      if (typeof body.referrer === 'string' && body.referrer.trim()) {
        customHeaders.Referer = body.referrer.trim();
      }
      if (typeof body.cookies === 'string' && body.cookies.trim()) {
        customHeaders.Cookie = body.cookies.trim();
      }
      if (typeof body.userAgent === 'string' && body.userAgent.trim()) {
        customHeaders['User-Agent'] = body.userAgent.trim();
      }

      const result = await this.onCapture({
        url: targetUrl,
        fileName: typeof body.fileName === 'string' && body.fileName.trim() ? body.fileName.trim() : undefined,
        totalSize: Number.isFinite(Number(body.totalSize)) && Number(body.totalSize) > 0 ? Number(body.totalSize) : undefined,
        mimeType: typeof body.mimeType === 'string' ? body.mimeType : undefined,
        customHeaders,
        autoStart: Boolean(body.autoStart),
        source: typeof body.source === 'string' ? body.source : 'chrome-download',
      });

      return this._sendJson(res, 200, { ok: true, ...result });
    }

    return this._sendJson(res, 404, { ok: false, error: 'Endpoint tidak ditemukan' });
  }
}

module.exports = {
  BridgeServer,
  DEFAULT_BRIDGE_PORT,
};
