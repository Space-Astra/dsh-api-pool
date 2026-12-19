import { PoolError } from './protocols/common.js';

export function headerOfNode(req, name) {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(req.headers || {})) {
    if (key.toLowerCase() === target) {
      return Array.isArray(value) ? value.join(', ') : value == null ? '' : String(value);
    }
  }
  return '';
}

export function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.headersSent || res.writableEnded) return;
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(text)),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(text);
}

export function readJsonBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', (chunk) => {
      if (failed) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > limit) {
        failed = true;
        reject(new PoolError(`请求体超过 ${Math.round(limit / 1024)} KiB 上限`, 'BODY_TOO_LARGE', { status: 413, retryable: false }));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (failed) return;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new PoolError('请求体不是合法 JSON', 'INVALID_JSON', { status: 400, retryable: false }));
      }
    });
    req.on('error', (error) => {
      if (!failed) reject(error);
    });
    req.on('aborted', () => {
      if (!failed) reject(new PoolError('请求已取消', 'ABORTED', { status: 400, retryable: false }));
    });
  });
}
