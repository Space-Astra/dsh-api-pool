import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { apply, inject, name as pluginName } from '../index.js';
import { MemoryCredentials, FakeLlm, createMockOpenAI, createMockAnthropic, closeServer } from './helpers.mjs';

const silentLogger = { info() {}, warn() {}, error() {} };

function rawRequest(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = body === undefined ? undefined : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request(parsed, {
      method,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try { json = JSON.parse(text); } catch { json = undefined; }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('插件入口全链路：apply、管理 API 守卫、动态适配器、网关与清理', async () => {
  const mock = await createMockOpenAI();
  const mockAnt = await createMockAnthropic();
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'api-pool-plugin-'));
  const credentials = new MemoryCredentials();
  const llm = new FakeLlm();
  const cleanups = [];
  const routes = [];
  const webServer = {
    register(spec) {
      routes.push(spec);
      return () => { const i = routes.indexOf(spec); if (i >= 0) routes.splice(i, 1); };
    },
  };
  const adminServer = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const route = routes.find((r) => r.kind === 'prefix' && url.pathname.startsWith(r.path));
    if (!route) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"no route"}');
      return;
    }
    Promise.resolve(route.handler(req, res)).catch((error) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: String(error) }));
    });
  });
  adminServer.listen(0, '127.0.0.1');
  await once(adminServer, 'listening');
  const adminPort = adminServer.address().port;
  const adminBase = `http://127.0.0.1:${adminPort}/api-pool/api`;
  const ctx = {
    logger: silentLogger,
    credentials,
    get(name) { return name === 'credentials' ? credentials : undefined; },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
      return dispose;
    },
    inject(names, callback) {
      if (names.includes('llm')) callback({ llm, effect: ctx.effect });
      if (names.includes('webServer')) callback({ webServer, effect: ctx.effect });
    },
  };

  try {
    await apply(ctx, { host: '127.0.0.1', port: 0, dataDir });
    assert.equal(routes.length, 1);
    assert.equal(routes[0].path, '/api-pool/api');
    assert.equal(routes[0].auth, 'required');

    const overview = await rawRequest(`${adminBase}/overview`);
    assert.equal(overview.status, 200);
    assert.equal(overview.json.ok, true);
    assert.equal(overview.json.gateway.listening, true);
    assert.notEqual(overview.json.gateway.port, 0);
    assert.equal(overview.json.dsh.attached, true);
    assert.deepEqual(overview.json.dsh.providers, []);
    const gatewayOrigin = overview.json.gateway.origin;
    const health = await rawRequest(`${gatewayOrigin}/health`);
    assert.equal(health.json.ok, true);

    // Cross-origin and cross-site admin calls are refused.
    const crossOrigin = await rawRequest(`${adminBase}/overview`, {
      headers: { origin: 'http://evil.example', host: `127.0.0.1:${adminPort}` },
    });
    assert.equal(crossOrigin.status, 403);
    assert.equal(crossOrigin.json.error, 'cross-origin-request-rejected');
    const crossSite = await rawRequest(`${adminBase}/overview`, {
      headers: { 'sec-fetch-site': 'cross-site', host: `127.0.0.1:${adminPort}` },
    });
    assert.equal(crossSite.status, 403);
    const sameOrigin = await rawRequest(`${adminBase}/overview`, {
      headers: { origin: `http://127.0.0.1:${adminPort}` },
    });
    assert.equal(sameOrigin.status, 200);
    const badHost = await rawRequest(`${adminBase}/overview`, {
      headers: { host: 'remote.example:1234' },
    });
    assert.equal(badHost.status, 403);
    const rebind = await rawRequest(`${adminBase}/overview`, {
      headers: { host: 'rebind.evil.example:58578', origin: 'http://rebind.evil.example:58578', 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(rebind.status, 403);
    assert.equal(rebind.json.error, 'loopback-required');

    const createBody = {
      id: 'main-relay',
      name: 'Main Relay',
      protocol: 'openai-chat',
      exposeToDsh: true,
      models: [{ id: 'demo-model', name: 'Demo Model', contextWindow: 64000, maxTokens: 4096, reasoning: true }],
      pool: { strategy: 'priority', cooldownMs: 60000, maxAttempts: 2 },
      upstreams: [{
        id: 'u1',
        name: 'Mock',
        protocol: 'openai-chat',
        baseUrl: mock.baseUrl,
        apiKey: 'test-openai-key',
        modelMap: { 'demo-model': 'upstream-model-a' },
      }],
    };
    const created = await rawRequest(`${adminBase}/containers/create`, { method: 'POST', body: createBody });
    assert.equal(created.status, 200);
    assert.equal(created.json.ok, true);
    assert.match(created.json.clientKey, /^ap_/);
    assert.equal(created.json.container.models[0].reasoning, true);
    assert.equal(created.json.container.upstreams[0].hasKey, true);
    assert.ok(!JSON.stringify(created.json.container).includes('test-openai-key'));

    // Provider is live after creation, and the external gateway works with the returned key.
    const overview2 = await rawRequest(`${adminBase}/overview`);
    assert.deepEqual(overview2.json.dsh.providers.map((p) => p.id), ['apipool-main-relay']);
    assert.equal(llm.adapters.has('apipool-main-relay'), true);
    const models = await rawRequest(`${gatewayOrigin}/c/main-relay/v1/models`, {
      headers: { authorization: `Bearer ${created.json.clientKey}` },
    });
    assert.equal(models.status, 200);
    assert.deepEqual(models.json.data.map((m) => m.id), ['demo-model']);
    const chat = await rawRequest(`${gatewayOrigin}/c/main-relay/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${created.json.clientKey}` },
      body: { model: 'demo-model', stream: true, messages: [{ role: 'user', content: 'Hello' }] },
    });
    assert.equal(chat.status, 200);
    assert.match(chat.text, /mock OpenAI upstream/u);

    // Discovery and probes via admin API.
    const discovered = await rawRequest(`${adminBase}/discover-models`, {
      method: 'POST',
      body: { containerId: 'main-relay', upstreamId: 'u1' },
    });
    assert.equal(discovered.status, 200);
    assert.equal(discovered.json.ok, true);
    assert.deepEqual(discovered.json.models.map((m) => m.id), ['upstream-model-a', 'upstream-model-b']);
    const tested = await rawRequest(`${adminBase}/test-upstream`, { method: 'POST', body: { containerId: 'main-relay' } });
    assert.equal(tested.json.ok, true);
    assert.equal(tested.json.results[0].ok, true);

    // Reveal + rotate keys.
    const revealed = await rawRequest(`${adminBase}/containers/client-key`, { method: 'POST', body: { id: 'main-relay' } });
    assert.equal(revealed.json.clientKey, created.json.clientKey);
    const rotated = await rawRequest(`${adminBase}/containers/rotate-key`, { method: 'POST', body: { id: 'main-relay' } });
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.json.clientKey, created.json.clientKey);
    const oldKey = await rawRequest(`${gatewayOrigin}/c/main-relay/v1/models`, { headers: { authorization: `Bearer ${created.json.clientKey}` } });
    assert.equal(oldKey.status, 401);
    const newKey = await rawRequest(`${gatewayOrigin}/c/main-relay/v1/models`, { headers: { authorization: `Bearer ${rotated.json.clientKey}` } });
    assert.equal(newKey.status, 200);

    // Expose toggle removes and restores the DSH provider while the local API keeps its key.
    const hidden = await rawRequest(`${adminBase}/containers/flags`, { method: 'POST', body: { id: 'main-relay', exposeToDsh: false } });
    assert.equal(hidden.status, 200);
    assert.equal(hidden.json.container.exposeToDsh, false);
    assert.equal(llm.adapters.has('apipool-main-relay'), false);
    const stillLocal = await rawRequest(`${gatewayOrigin}/c/main-relay/v1/models`, { headers: { 'x-api-key': rotated.json.clientKey } });
    assert.equal(stillLocal.status, 200);
    const shown = await rawRequest(`${adminBase}/containers/flags`, { method: 'POST', body: { id: 'main-relay', exposeToDsh: true } });
    assert.equal(shown.json.container.exposeToDsh, true);
    assert.equal(llm.adapters.has('apipool-main-relay'), true);

    // Update to Anthropic ingress with both protocols in the pool.
    const updated = await rawRequest(`${adminBase}/containers/update`, {
      method: 'POST',
      body: {
        id: 'main-relay',
        name: 'Main Relay v2',
        protocol: 'anthropic-messages',
        exposeToDsh: true,
        models: [{ id: 'demo-model', contextWindow: 64000, maxTokens: 4096 }],
        pool: { strategy: 'priority', cooldownMs: 30000, maxAttempts: 2 },
        upstreams: [
          { id: 'u1', protocol: 'openai-chat', baseUrl: mock.baseUrl, modelMap: { 'demo-model': 'upstream-model-b' } },
          { id: 'u2', protocol: 'anthropic-messages', baseUrl: mockAnt.baseUrl, apiKey: 'test-anthropic-key', modelMap: { 'demo-model': 'claude-mock' } },
        ],
      },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.json.container.name, 'Main Relay v2');
    assert.equal(updated.json.container.protocol, 'anthropic-messages');
    assert.equal(updated.json.container.upstreams[0].hasKey, true, 'u1 key preserved when omitted');
    assert.equal(updated.json.container.upstreams[1].hasKey, true, 'u2 new key saved');
    const wrongPath = await rawRequest(`${gatewayOrigin}/c/main-relay/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${rotated.json.clientKey}` },
      body: { model: 'demo-model', messages: [{ role: 'user', content: 'Hi' }] },
    });
    assert.equal(wrongPath.status, 404);
    const anth = await rawRequest(`${gatewayOrigin}/c/main-relay/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': rotated.json.clientKey },
      body: { model: 'demo-model', max_tokens: 256, stream: true, messages: [{ role: 'user', content: 'Hi' }] },
    });
    assert.equal(anth.status, 200);
    assert.match(anth.text, /message_start/u);
    // First upstream is OpenAI; Anthropic ingress to OpenAI upstream is cross-protocol conversion.
    assert.match(anth.text, /message_stop/u);

    // Delete cleans provider + keys + gateway route.
    const deleted = await rawRequest(`${adminBase}/containers/delete`, { method: 'POST', body: { id: 'main-relay' } });
    assert.equal(deleted.status, 200);
    assert.equal(llm.adapters.has('apipool-main-relay'), false);
    assert.equal(credentials.refs.size, 0);
    const gone = await rawRequest(`${gatewayOrigin}/c/main-relay/v1/models`, { headers: { 'x-api-key': rotated.json.clientKey } });
    assert.equal(gone.status, 404);
    const overview3 = await rawRequest(`${adminBase}/overview`);
    assert.equal(overview3.json.containers.length, 0);
    assert.equal(overview3.json.dsh.providers.length, 0);

    // Invalid admin input surfaces a 400 with a message.
    const bad = await rawRequest(`${adminBase}/containers/create`, { method: 'POST', body: { id: 'X', name: '' } });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.ok, false);
    assert.ok(bad.json.message);
  } finally {
    // Run plugin-owned disposers: webServer route cleanup, LLM detach, gateway stop.
    for (const dispose of cleanups.reverse()) {
      try { await dispose(); } catch { /* ignore */ }
    }
    await closeServer(adminServer);
    await closeServer(mock.server);
    await closeServer(mockAnt.server);
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('冷启动依赖：插件声明 credentials 注入，且不会在凭据未激活时访问 ctx.credentials', async () => {
  assert.equal(pluginName, 'dsh-api-pool');
  assert.deepEqual(inject, ['credentials']);
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'api-pool-inject-'));
  const llm = new FakeLlm();
  const cleanups = [];
  const routes = [];
  const webServer = {
    register(spec) { routes.push(spec); return () => { const i = routes.indexOf(spec); if (i >= 0) routes.splice(i, 1); }; },
  };
  let getCalls = 0;
  const ctx = {
    logger: silentLogger,
    get(name) {
      if (name === 'credentials') {
        getCalls += 1;
        return undefined; // simulates the provider not being active yet
      }
      return undefined;
    },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanups.push(dispose); return dispose; },
    inject(names, callback) {
      if (names.includes('llm')) callback({ llm, effect: ctx.effect });
      if (names.includes('webServer')) callback({ webServer, effect: ctx.effect });
    },
  };
  Object.defineProperty(ctx, 'credentials', {
    get() { throw new Error('cannot get property "credentials" without inject'); },
  });
  try {
    // In Cordis the exported `inject` delays apply until credentials is active.
    // Even when called early in a harness, reading only through ctx.get must
    // not touch the guarded ctx.credentials property.
    await apply(ctx, { host: '127.0.0.1', port: 0, dataDir });
    assert.ok(getCalls >= 1);
    assert.equal(routes.length, 1);
    assert.equal(routes[0].auth, 'required');
    assert.equal(llm.adapters.size, 0);
  } finally {
    for (const dispose of cleanups.reverse()) {
      try { await dispose(); } catch { /* ignore */ }
    }
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
