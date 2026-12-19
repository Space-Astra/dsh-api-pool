import http from 'node:http';
import https from 'node:https';
import { PoolError, failureFromHttpStatus } from './protocols/common.js';

/**
 * Open one upstream HTTP(S) request and resolve as soon as response headers
 * arrive. Redirects are never followed (a 3xx is returned as an error status),
 * caller cancellation destroys the request, and an idle deadline bounds both
 * header wait and body/SSE inactivity.
 */
export function openUpstream({
  url,
  method = 'POST',
  headers = {},
  body,
  signal,
  connectTimeoutMs = 20000,
  idleTimeoutMs = 300000,
  insecureTLS = false,
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new PoolError('请求已取消', 'ABORTED', { retryable: false }));
      return;
    }
    let parsed;
    try {
      parsed = new URL(url);
    } catch (error) {
      reject(new PoolError(`上游地址无效：${url}`, 'INVALID_REQUEST', { retryable: false, cause: error }));
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      reject(new PoolError('上游地址只支持 http 或 https', 'INVALID_REQUEST', { retryable: false }));
      return;
    }
    const lib = parsed.protocol === 'https:' ? https : http;
    const payload = body === undefined || body === null
      ? undefined
      : Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
    const outgoing = { ...headers };
    if (payload !== undefined && !hasHeader(outgoing, 'content-length')) {
      outgoing['content-length'] = String(payload.length);
    }
    if (!hasHeader(outgoing, 'accept-encoding')) outgoing['accept-encoding'] = 'identity';

    let settled = false;
    let timedOut = false;
    let headerTimer;
    let req;

    const abortError = () => new PoolError('请求已取消', 'ABORTED', { retryable: false });
    const timeoutError = () => new PoolError(`上游在 ${Math.max(1, Math.round(idleTimeoutMs / 1000))} 秒内无响应或空闲超时`, 'TIMEOUT', { retryable: true });

    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(headerTimer);
      reject(error);
    };

    try {
      req = lib.request(parsed, {
        method,
        headers: outgoing,
        ...(parsed.protocol === 'https:' ? { rejectUnauthorized: !insecureTLS } : {}),
      });
    } catch (error) {
      fail(new PoolError(`无法创建上游请求：${error.message}`, 'INVALID_REQUEST', { retryable: false, cause: error }));
      return;
    }

    headerTimer = setTimeout(() => {
      timedOut = true;
      req.destroy(new PoolError(`上游在 ${Math.max(1, Math.round(connectTimeoutMs / 1000))} 秒内没有返回响应头`, 'TIMEOUT', { retryable: true }));
    }, connectTimeoutMs);

    const onAbort = () => {
      req.destroy(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const detachAbort = () => signal?.removeEventListener('abort', onAbort);

    req.on('error', (error) => {
      if (!settled) {
        detachAbort();
        if (signal?.aborted) fail(abortError());
        else if (timedOut || error?.code === 'TIMEOUT') fail(error instanceof PoolError ? error : timeoutError());
        else if (error instanceof PoolError) fail(error);
        else fail(new PoolError(`无法连接上游：${error?.message || error}`, 'TRANSPORT', { retryable: true, cause: error }));
      }
    });

    req.on('response', (res) => {
      if (settled) {
        res.destroy();
        return;
      }
      settled = true;
      clearTimeout(headerTimer);
      res.on('error', () => {});
      // Idle timeout for the body/SSE phase. Node resets socket timeouts on activity.
      res.setTimeout(idleTimeoutMs, () => {
        timedOut = true;
        res.destroy(timeoutError());
        req.destroy();
      });
      res.on('close', () => {
        clearTimeout(headerTimer);
        detachAbort();
      });
      resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        res,
        req,
        url: parsed.toString(),
        wasTimedOut: () => timedOut,
        wasAborted: () => signal?.aborted === true,
        destroy: () => {
          try {
            res.destroy();
          } catch {
            // ignore
          }
          try {
            req.destroy();
          } catch {
            // ignore
          }
        },
      });
    });

    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function hasHeader(headers, name) {
  const target = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === target);
}

export function headerOf(headers, name) {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      return Array.isArray(value) ? value.join(', ') : value == null ? undefined : String(value);
    }
  }
  return undefined;
}

export async function readResponseText(res, maxBytes = 128 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (size < maxBytes) {
      const room = maxBytes - size;
      chunks.push(buf.length > room ? buf.subarray(0, room) : buf);
      size += Math.min(buf.length, room);
    }
    if (size >= maxBytes) break;
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function readResponseJson(res, maxBytes = 64 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) {
      throw new PoolError('上游响应过大', 'INVALID_RESPONSE', { retryable: false });
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new PoolError(`上游返回了无法解析的 JSON：${text.slice(0, 160)}`, 'MALFORMED_RESPONSE', { retryable: false, cause: error });
  }
}

/**
 * Inspect a non-2xx upstream response and build a classified failure. The body
 * is read up to 64 KiB for diagnostics and then the response is destroyed.
 */
export async function readUpstreamFailure(handle, fallback = '上游请求失败') {
  let text = '';
  try {
    text = await readResponseText(handle.res, 64 * 1024);
  } catch {
    // ignore body read failures; status still classifies the request
  }
  try {
    handle.destroy();
  } catch {
    // ignore
  }
  return failureFromHttpStatus(handle.status, handle.headers, text || fallback);
}
