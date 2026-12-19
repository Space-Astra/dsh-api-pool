import { PoolError, failureFromError } from './protocols/common.js';
import { headerOfNode, readJsonBody, sendJson } from './http-utils.js';
import { isPlainObject } from './util.js';

const ADMIN_PREFIX = '/api-pool/api';

function isLoopbackHostHeader(host) {
  const normalized = String(host || '').trim().toLowerCase();
  const hostname = normalized.startsWith('[') ? normalized.slice(0, normalized.indexOf(']') + 1) : normalized.split(':')[0];
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1';
}

/**
 * The admin routes are mounted with DSH's normal `auth: 'required'` admission
 * and additionally enforce loopback Host plus same-origin checks. Requiring a
 * loopback Host closes DNS-rebinding and LAN bypasses; the Origin check blocks
 * cross-site browser requests.
 */
export function allowAdminRequest(req, res) {
  const site = headerOfNode(req, 'sec-fetch-site').toLowerCase();
  if (site === 'cross-site') {
    sendJson(res, 403, { ok: false, error: 'cross-origin-request-rejected', message: '拒绝跨站请求' });
    return false;
  }
  const host = headerOfNode(req, 'host').trim();
  if (!host) {
    sendJson(res, 403, { ok: false, error: 'host-required', message: '缺少 Host 请求头' });
    return false;
  }
  if (!isLoopbackHostHeader(host)) {
    sendJson(res, 403, { ok: false, error: 'loopback-required', message: '管理接口只接受本机回环访问' });
    return false;
  }
  const origin = headerOfNode(req, 'origin').trim();
  if (origin === 'null') {
    sendJson(res, 403, { ok: false, error: 'cross-origin-request-rejected', message: '拒绝不透明来源的请求' });
    return false;
  }
  if (origin) {
    let originHost = '';
    try {
      originHost = new URL(origin).host;
    } catch {
      sendJson(res, 403, { ok: false, error: 'cross-origin-request-rejected', message: 'Origin 无效' });
      return false;
    }
    if (originHost.toLowerCase() !== host.toLowerCase()) {
      sendJson(res, 403, { ok: false, error: 'cross-origin-request-rejected', message: '拒绝跨站管理请求' });
      return false;
    }
    return true;
  }
  return true;
}

async function handleAdmin(service, req, res, logger) {
  if (!allowAdminRequest(req, res)) return;
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  let sub = url.pathname.slice(ADMIN_PREFIX.length).replace(/\/+$/u, '');
  if (!sub.startsWith('/')) sub = `/${sub}`;
  const method = (req.method || 'GET').toUpperCase();
  let body;
  try {
    if (method === 'POST') {
      body = await readJsonBody(req, 2 * 1024 * 1024);
      if (!isPlainObject(body)) throw new PoolError('请求体必须是 JSON 对象', 'INVALID_INPUT', { status: 400 });
    }
    if (method === 'GET' && sub === '/overview') {
      sendJson(res, 200, await service.overview());
      return;
    }
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED', message: '请求方法不支持' });
      return;
    }
    if (sub === '/containers/create') {
      const result = await service.createContainer(body);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }
    if (sub === '/containers/update') {
      const { id, ...rest } = body;
      if (typeof id !== 'string' || !id) throw new PoolError('缺少容器 id', 'INVALID_INPUT', { status: 400 });
      const container = await service.updateContainer(id, rest);
      sendJson(res, 200, { ok: true, container });
      return;
    }
    if (sub === '/containers/delete') {
      if (typeof body.id !== 'string' || !body.id) throw new PoolError('缺少容器 id', 'INVALID_INPUT', { status: 400 });
      const result = await service.deleteContainer(body.id);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }
    if (sub === '/containers/flags') {
      if (typeof body.id !== 'string' || !body.id) throw new PoolError('缺少容器 id', 'INVALID_INPUT', { status: 400 });
      const container = await service.setFlags(body.id, {
        ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
        ...(typeof body.exposeToDsh === 'boolean' ? { exposeToDsh: body.exposeToDsh } : {}),
      });
      sendJson(res, 200, { ok: true, container });
      return;
    }
    if (sub === '/containers/rotate-key') {
      if (typeof body.id !== 'string' || !body.id) throw new PoolError('缺少容器 id', 'INVALID_INPUT', { status: 400 });
      sendJson(res, 200, { ok: true, ...(await service.rotateClientKey(body.id)) });
      return;
    }
    if (sub === '/containers/client-key') {
      if (typeof body.id !== 'string' || !body.id) throw new PoolError('缺少容器 id', 'INVALID_INPUT', { status: 400 });
      sendJson(res, 200, { ok: true, ...(await service.revealClientKey(body.id)) });
      return;
    }
    if (sub === '/discover-models') {
      sendJson(res, 200, await service.discoverModels(body));
      return;
    }
    if (sub === '/test-upstream' || sub === '/containers/test') {
      sendJson(res, 200, await service.testUpstream(body));
      return;
    }
    if (sub === '/reset-health') {
      service.resetHealth(typeof body.containerId === 'string' && body.containerId ? body.containerId : undefined);
      sendJson(res, 200, { ok: true });
      return;
    }
    sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: `未知的管理接口：${sub}` });
  } catch (error) {
    const failure = error?.failure || failureFromError(error);
    const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
      ? error.status
      : failure.code === 'INVALID_INPUT' || failure.code === 'INVALID_REQUEST'
        ? 400
        : 500;
    if (status >= 500) logger?.warn?.(`api-pool admin ${sub} failed: ${failure.message}`);
    sendJson(res, status, {
      ok: false,
      error: error?.code || failure.code || 'SERVER',
      message: error?.message || failure.message || '操作失败',
    });
  }
}

export function registerAdminRoutes(host, service, logger) {
  const dispose = host.webServer.register({
    kind: 'prefix',
    path: ADMIN_PREFIX,
    auth: 'required',
    handler: (req, res) => handleAdmin(service, req, res, logger),
  });
  logger?.info?.(`api-pool: admin API mounted at ${ADMIN_PREFIX}`);
  return () => {
    try { dispose?.(); } catch { /* ignore */ }
  };
}
