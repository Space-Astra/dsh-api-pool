import http from 'node:http';
import { PoolError, failureFromError } from './protocols/common.js';
import { errorPayload } from './protocols/ingress.js';
import { serveIngressGeneration } from './engine.js';
import { headerOfNode, readJsonBody, sendJson } from './http-utils.js';
import { constantTimeEqual, invalid } from './util.js';
import { originOf } from './config.js';

function advertiseHost(host) {
  if (host === '0.0.0.0') return '127.0.0.1';
  if (host === '::') return '::1';
  return host;
}

function decodeSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new PoolError('路径编码无效', 'INVALID_REQUEST', { status: 400, retryable: false });
  }
}

function ingressError(res, protocol, failure) {
  const status = Number.isInteger(failure?.status) && failure.status >= 400 && failure.status <= 599
    ? failure.status
    : failure?.code === 'RATE_LIMIT'
      ? 429
      : 502;
  const headers = {};
  if (status === 401) headers['www-authenticate'] = protocol === 'anthropic-messages' ? 'ApiKey' : 'Bearer';
  sendJson(res, status, errorPayload(protocol, {
    status,
    code: failure?.code || 'SERVER',
    message: failure?.message || 'API 池请求失败',
  }), headers);
}

function authorizeIngress(req, res, protocol, clientKey) {
  const authorization = headerOfNode(req, 'authorization').trim();
  const apiKey = headerOfNode(req, 'x-api-key').trim();
  let presented = '';
  const match = /^Bearer\s+(.+)$/iu.exec(authorization);
  if (match) presented = match[1].trim();
  else if (apiKey) presented = apiKey;
  if (!presented || !constantTimeEqual(presented, clientKey)) {
    ingressError(res, protocol, { status: 401, code: 'AUTH', message: '缺少或无效的容器接入密钥' });
    return false;
  }
  return true;
}

/**
 * Local container gateway. It binds its own listener and authenticates every
 * container route with that container's access key.
 */
export function createGatewayServer(service, config, logger) {
  let server;
  let listening = false;
  let actualPort = config.port;
  let origin = null;
  let started = false;

  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const rawPath = url.pathname.replace(/\/+$/u, '') || '/';
    const method = (req.method || 'GET').toUpperCase();

    if (rawPath === '/health' && method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        name: 'dsh-api-pool',
        version: service.version,
        uptimeMs: Date.now() - service.startedAt,
        containers: service.state.containers.map((container) => ({
          id: container.id,
          enabled: container.enabled !== false,
          protocol: container.protocol,
          models: container.models.map((model) => model.id),
          upstreams: container.upstreams.length,
        })),
        // Sanitized DSH integration state for local diagnostics: whether the
        // Host attached the LLM service, which apipool-* routes it reports as
        // live, and the last registration error (never contains credentials).
        dsh: {
          attached: Boolean(service.llm),
          providers: Array.isArray(service.liveProviders) ? [...service.liveProviders] : [],
          adapterError: service.adapterError || null,
        },
      });
      return;
    }

    if (rawPath === '/' && method === 'GET') {
      sendJson(res, 200, {
        name: 'dsh-api-pool',
        version: service.version,
        hint: '容器入口位于 /c/<容器标识>/v1；管理界面在 DeepSeek Harness 的「插件 → API 池」页签。',
        health: '/health',
      });
      return;
    }

    const parts = rawPath.split('/').filter(Boolean);
    if (parts[0] !== 'c' || parts.length < 4) {
      sendJson(res, 404, { error: { message: '未找到该 API 路径', type: 'api_error', code: 'HTTP_404' } });
      return;
    }
    const containerId = decodeSegment(parts[1]);
    const container = service.getContainer(containerId);
    if (!container) {
      sendJson(res, 404, { error: { message: `找不到容器：${containerId}`, type: 'api_error', code: 'HTTP_404' } });
      return;
    }
    const rest = parts.slice(2).join('/');
    const protocol = container.protocol;
    if (container.enabled === false) {
      ingressError(res, protocol, { status: 503, code: 'SERVICE_UNAVAILABLE', message: `容器「${container.name}」已停用` });
      return;
    }
    if (rest === 'v1/models') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, errorPayload(protocol, { status: 405, code: 'METHOD_NOT_ALLOWED', message: '仅支持 GET' }), { allow: 'GET, HEAD' });
        return;
      }
      const clientKey = await service.resolveRef(container.authRef);
      if (!clientKey) {
        ingressError(res, protocol, { status: 503, code: 'MISSING_CREDENTIAL', message: '容器尚未生成接入密钥，请在插件管理页轮换或重新保存' });
        return;
      }
      if (!authorizeIngress(req, res, protocol, clientKey)) return;
      if (protocol === 'anthropic-messages') {
        const data = container.models.map((model) => ({
          type: 'model',
          id: model.id,
          display_name: model.name || model.id,
          created_at: '1970-01-01T00:00:00Z',
        }));
        sendJson(res, 200, { data, has_more: false, first_id: data[0]?.id ?? null, last_id: data[data.length - 1]?.id ?? null });
      } else {
        sendJson(res, 200, {
          object: 'list',
          data: container.models.map((model) => ({ id: model.id, object: 'model', created: 0, owned_by: 'api-pool' })),
        });
      }
      return;
    }

    let ingressProtocol;
    if (rest === 'v1/chat/completions') ingressProtocol = 'openai-chat';
    else if (rest === 'v1/messages') ingressProtocol = 'anthropic-messages';
    else {
      sendJson(res, 404, errorPayload(protocol, { status: 404, code: 'HTTP_404', message: '未找到该 API 路径' }));
      return;
    }
    if (method !== 'POST') {
      sendJson(res, 405, errorPayload(ingressProtocol, { status: 405, code: 'METHOD_NOT_ALLOWED', message: '仅支持 POST' }), { allow: 'POST' });
      return;
    }
    const clientKey = await service.resolveRef(container.authRef);
    if (!clientKey) {
      ingressError(res, ingressProtocol, { status: 503, code: 'MISSING_CREDENTIAL', message: '容器尚未生成接入密钥，请在插件管理页轮换或重新保存' });
      return;
    }
    if (!authorizeIngress(req, res, ingressProtocol, clientKey)) return;

    let body;
    try {
      body = await readJsonBody(req, 64 * 1024 * 1024);
    } catch (error) {
      const failure = failureFromError(error);
      ingressError(res, ingressProtocol, { status: error.status || 400, code: failure.code, message: failure.message });
      return;
    }
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on('close', onClose);
    try {
      await serveIngressGeneration(service, container, ingressProtocol, body, {
        signal: controller.signal,
        res,
      });
    } finally {
      res.off('close', onClose);
    }
  }

  server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      const failure = failureFromError(error);
      logger?.warn?.(`api-pool gateway request failed: ${failure.message}`);
      if (!res.headersSent) {
        sendJson(res, Number.isInteger(error?.status) ? error.status : 500, {
          error: { message: failure.message, type: 'api_error', code: failure.code },
        });
      } else if (!res.destroyed) {
        res.destroy();
      }
    });
  });
  server.on('clientError', (error, socket) => {
    try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch { /* ignore */ }
    void error;
  });

  return {
    async start() {
      if (started) return this.info();
      started = true;
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          server.off('listening', onListening);
          reject(new Error(`API 池网关无法监听 ${config.host}:${config.port}：${error.message}`));
        };
        const onListening = () => {
          server.off('error', onError);
          listening = true;
          const address = server.address();
          actualPort = typeof address === 'object' && address ? address.port : config.port;
          origin = originOf(advertiseHost(config.host), actualPort);
          service.setGateway({ host: advertiseHost(config.host), port: actualPort, origin, listening: true, error: null });
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        try {
          server.listen(config.port, config.host);
        } catch (error) {
          server.off('error', onError);
          server.off('listening', onListening);
          reject(new Error(`API 池网关无法监听 ${config.host}:${config.port}：${error.message}`));
        }
      });
      return this.info();
    },
    async stop() {
      if (!listening) return;
      listening = false;
      await new Promise((resolve) => {
        try { server.closeAllConnections?.(); } catch { /* ignore */ }
        server.close(() => resolve());
        setTimeout(resolve, 1500).unref?.();
      });
    },
    info() {
      return {
        host: advertiseHost(config.host),
        port: actualPort,
        origin: origin || originOf(advertiseHost(config.host), config.port),
        listening,
      };
    },
  };
}
