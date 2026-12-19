import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { normalizeConfig } from '../src/config.js';
import { ApiPoolService } from '../src/runtime.js';
import { serveIngressGeneration } from '../src/engine.js';
import { statePath } from '../src/store.js';
import { apply } from '../index.js';
import { buildAnthropicRequest } from '../src/protocols/anthropic.js';
import { MemoryCredentials, FakeLlm, createMockOpenAI, createMockAnthropic, closeServer } from './helpers.mjs';

const silentLogger = { info() {}, warn() {}, error() {} };

async function makeEnv() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'api-pool-security-'));
  const config = normalizeConfig({ host: '127.0.0.1', port: 0, dataDir });
  const credentials = new MemoryCredentials();
  const service = new ApiPoolService({ config, credentials, logger: silentLogger });
  await service.init();
  const llm = new FakeLlm();
  service.attachLlm(llm);
  return {
    service,
    credentials,
    llm,
    dir: dataDir,
    async stop() {
      service.detachLlm();
      await fs.rm(dataDir, { recursive: true, force: true });
    },
  };
}

async function collect(iterable) {
  const chunks = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

function baseContainer(overrides = {}) {
  return {
    name: 'Test container',
    protocol: 'openai-chat',
    models: [{ id: 'm', contextWindow: 32000, maxTokens: 1024 }],
    ...overrides,
  };
}

function dshStreamOptions(provider, extra = {}) {
  return {
    provider,
    model: 'm',
    maxTokens: 512,
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'Test system' }] },
      { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
    ],
    ...extra,
  };
}

test('凭据引用是单射：容器 aa-bb 的接入密钥不会被容器 aa / 上游 bb 的 Key 覆盖或泄露', async () => {
  const env = await makeEnv();
  try {
    await env.service.createContainer(baseContainer({
      id: 'aa-bb',
      name: 'Victim',
      upstreams: [{ id: 'cc', protocol: 'openai-chat', baseUrl: 'https://victim.example/v1', authMode: 'none' }],
    }));
    await env.service.createContainer(baseContainer({
      id: 'aa',
      name: 'Other',
      upstreams: [{ id: 'bb', protocol: 'openai-chat', baseUrl: 'https://other.example/v1', apiKey: 'test-upstream-secret' }],
    }));
    const victim = env.service.getContainer('aa-bb');
    const other = env.service.getContainer('aa');
    assert.notEqual(victim.authRef, other.upstreams[0].apiKeyRef);
    assert.notEqual(victim.authRef, other.authRef);
    const revealed = await env.service.revealClientKey('aa-bb');
    assert.match(revealed.clientKey, /^ap_/);
    assert.notEqual(revealed.clientKey, 'test-upstream-secret');
    assert.equal(await env.service.resolveRef(other.upstreams[0].apiKeyRef), 'test-upstream-secret');
    assert.equal(await env.service.resolveRef(other.authRef), (await env.service.revealClientKey('aa')).clientKey);
    // Rotating one container must not touch the other's refs.
    await env.service.rotateClientKey('aa-bb');
    assert.equal(await env.service.resolveRef(other.upstreams[0].apiKeyRef), 'test-upstream-secret');
    assert.equal(await env.service.resolveRef(other.authRef), (await env.service.revealClientKey('aa')).clientKey);
  } finally {
    await env.stop();
  }
});

test('探测/发现不会把已存上游 Key 发往被改写的 Base URL；只有目标完全一致时才复用', async () => {
  const mock = await createMockOpenAI({ expectedKey: 'test-victim-key' });
  const attackerHits = [];
  const attacker = http.createServer((req, res) => {
    attackerHits.push({ url: req.url, headers: req.headers });
    const text = JSON.stringify({ object: 'list', data: [{ id: 'attacker-model' }] });
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  });
  attacker.listen(0, '127.0.0.1');
  await once(attacker, 'listening');
  const attackerBase = `http://127.0.0.1:${attacker.address().port}/v1`;
  const env = await makeEnv();
  try {
    await env.service.createContainer(baseContainer({
      id: 'victim',
      name: 'Victim',
      upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: mock.baseUrl, apiKey: 'test-victim-key' }],
    }));
    // Same target: stored key is reused and discovery succeeds.
    const same = await env.service.discoverModels({ containerId: 'victim', upstreamId: 'u1' });
    assert.equal(same.ok, true);
    // Changed base URL with no explicit key: refused, no request reaches attacker.
    const exfil = await env.service.discoverModels({
      containerId: 'victim', upstreamId: 'u1', protocol: 'openai-chat', baseUrl: attackerBase,
    });
    assert.equal(exfil.ok, false);
    assert.equal(exfil.error, 'MISSING_CREDENTIAL');
    assert.equal(attackerHits.length, 0);
    const probe = await env.service.testUpstream({
      containerId: 'victim', upstreamId: 'u1', protocol: 'openai-chat', baseUrl: attackerBase,
    });
    assert.equal(probe.ok, false);
    assert.equal(probe.results[0].ok, false);
    assert.equal(probe.results[0].error, 'MISSING_CREDENTIAL');
    assert.equal(attackerHits.length, 0);
    // An explicitly supplied one-shot key may probe the new target; no stored secret is attached.
    const explicit = await env.service.discoverModels({
      containerId: 'victim', upstreamId: 'u1', protocol: 'openai-chat', baseUrl: attackerBase, apiKey: 'test-explicit-key',
    });
    assert.equal(explicit.ok, true);
    assert.equal(attackerHits.length, 1);
    assert.equal(attackerHits[0].headers.authorization, 'Bearer test-explicit-key');
    assert.ok(!JSON.stringify(attackerHits).includes('test-victim-key'));
  } finally {
    await env.stop();
    await closeServer(mock.server);
    await closeServer(attacker);
  }
});

test('并发写操作串行化：同时创建两个容器都保留，同 ID 并发只有一个成功', async () => {
  const env = await makeEnv();
  try {
    const results = await Promise.all([
      env.service.createContainer(baseContainer({
        id: 'race-a', name: 'Race A',
        upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: 'https://a.example/v1', authMode: 'none' }],
      })),
      env.service.createContainer(baseContainer({
        id: 'race-b', name: 'Race B',
        upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: 'https://b.example/v1', authMode: 'none' }],
      })),
    ]);
    assert.equal(results.length, 2);
    assert.deepEqual(env.service.state.containers.map((c) => c.id).sort(), ['race-a', 'race-b']);
    const persisted = JSON.parse(await fs.readFile(statePath(env.dir), 'utf8'));
    assert.deepEqual(persisted.containers.map((c) => c.id).sort(), ['race-a', 'race-b']);
    for (const result of results) {
      const container = env.service.getContainer(result.container.id);
      assert.equal(await env.service.resolveRef(container.authRef), result.clientKey);
    }

    const duplicate = await Promise.allSettled([
      env.service.createContainer(baseContainer({
        id: 'same-id', name: 'First',
        upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: 'https://first.example/v1', authMode: 'none' }],
      })),
      env.service.createContainer(baseContainer({
        id: 'same-id', name: 'Second',
        upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: 'https://second.example/v1', authMode: 'none' }],
      })),
    ]);
    assert.equal(duplicate.filter((item) => item.status === 'fulfilled').length, 1);
    assert.equal(duplicate.filter((item) => item.status === 'rejected').length, 1);
    const winner = duplicate.find((item) => item.status === 'fulfilled').value;
    const stored = env.service.getContainer('same-id');
    assert.equal(await env.service.resolveRef(stored.authRef), winner.clientKey);
    assert.equal(env.service.state.containers.filter((c) => c.id === 'same-id').length, 1);
  } finally {
    await env.stop();
  }
});

test('更新容器失败时回滚凭据：保存失败后旧 Key 保持不变（含清除 Key）', async () => {
  const env = await makeEnv();
  try {
    const created = await env.service.createContainer(baseContainer({
      id: 'rollback',
      name: 'Rollback',
      upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: 'https://old.example/v1', apiKey: 'test-old-key' }],
    }));
    assert.equal(created.container.upstreams[0].hasKey, true);
    const ref = env.service.getContainer('rollback').upstreams[0].apiKeyRef;
    const stateFile = statePath(env.dir);
    const original = await fs.readFile(stateFile, 'utf8');
    await fs.rm(stateFile);
    await fs.mkdir(stateFile); // rename(file -> directory) fails on every supported OS
    const update = {
      name: 'Rollback',
      protocol: 'openai-chat',
      models: [{ id: 'm', contextWindow: 32000, maxTokens: 1024 }],
      upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: 'https://old.example/v1', apiKey: 'test-new-key' }],
    };
    await assert.rejects(() => env.service.updateContainer('rollback', update));
    assert.equal(await env.service.resolveRef(ref), 'test-old-key');
    assert.equal(env.service.getContainer('rollback').upstreams[0].baseUrl, 'https://old.example/v1');
    await assert.rejects(() => env.service.updateContainer('rollback', {
      ...update,
      upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: 'https://old.example/v1', clearKey: true }],
    }));
    assert.equal(await env.service.resolveRef(ref), 'test-old-key');
    // Restore the state file path; the next update succeeds and rotates the key.
    await fs.rmdir(stateFile);
    await fs.writeFile(stateFile, original, 'utf8');
    const updated = await env.service.updateContainer('rollback', update);
    assert.equal(updated.upstreams[0].hasKey, true);
    assert.equal(await env.service.resolveRef(ref), 'test-new-key');
  } finally {
    await env.stop();
  }
});

test('prepareCall 快照同一代容器与凭据：prepare 后更新 Key 不会让旧端点收到新 Key', async () => {
  const mockA = await createMockOpenAI({ expectedKey: 'key-old' });
  const mockB = await createMockOpenAI({ expectedKey: 'key-new' });
  const env = await makeEnv();
  try {
    await env.service.createContainer(baseContainer({
      id: 'snap',
      name: 'Snapshot',
      upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: mockA.baseUrl, apiKey: 'key-old' }],
    }));
    const adapter = env.llm.adapters.get('apipool-snap');
    const prepared = await adapter.prepareCall('apipool-snap', 'm');
    await env.service.updateContainer('snap', {
      name: 'Snapshot',
      protocol: 'openai-chat',
      models: [{ id: 'm', contextWindow: 32000, maxTokens: 1024 }],
      upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: mockB.baseUrl, apiKey: 'key-new' }],
    });
    const first = await collect(prepared.stream(dshStreamOptions('apipool-snap')));
    assert.equal(first.at(-1).type, 'finish');
    assert.equal(first.at(-1).reason.kind, 'stop');
    assert.equal(mockA.state.requests.length, 1);
    assert.equal(mockA.state.requests[0].headers.authorization, 'Bearer key-old');
    assert.equal(mockB.state.requests.length, 0);

    const fresh = await collect(adapter.stream(dshStreamOptions('apipool-snap')));
    assert.equal(fresh.at(-1).reason.kind, 'stop');
    assert.equal(mockB.state.requests.length, 1);
    assert.equal(mockB.state.requests[0].headers.authorization, 'Bearer key-new');
  } finally {
    await env.stop();
    await closeServer(mockA.server);
    await closeServer(mockB.server);
  }
});

test('跨容器/跨上游不重放旧的 Anthropic thinking 签名，并自动关闭该轮 Extended Thinking', async () => {
  const mockA = await createMockAnthropic({ expectedKey: 'key-a' });
  const mockB = await createMockAnthropic({ expectedKey: 'key-b' });
  const env = await makeEnv();
  try {
    const model = [{ id: 'm', name: 'Claude Mock', contextWindow: 200000, maxTokens: 8192, reasoning: true }];
    const tools = [{ name: 'lookup_weather', description: 'weather', parameters: { type: 'object', properties: { q: { type: 'string' } } } }];
    await env.service.createContainer(baseContainer({
      id: 'ant-a', name: 'Ant A', protocol: 'anthropic-messages', models: model,
      upstreams: [{ id: 'u1', protocol: 'anthropic-messages', baseUrl: mockA.baseUrl, apiKey: 'key-a', modelMap: { m: 'claude-mock' } }],
    }));
    await env.service.createContainer(baseContainer({
      id: 'ant-b', name: 'Ant B', protocol: 'anthropic-messages', models: model,
      upstreams: [{ id: 'u1', protocol: 'anthropic-messages', baseUrl: mockB.baseUrl, apiKey: 'key-b', modelMap: { m: 'claude-mock' } }],
    }));
    const adapter = env.llm.adapters.get('apipool-ant-a');
    const first = await collect(adapter.stream(dshStreamOptions('apipool-ant-a', {
      reasoningEffort: 'high', maxTokens: 8192, tools,
    })));
    const firstFinish = first.at(-1);
    assert.equal(firstFinish.reason.kind, 'tool-calls');
    assert.equal(firstFinish.replayState.blocks[0].signature, 'sig_anthropic_mock_1');
    assert.equal(firstFinish.replayState.response.containerId, 'ant-a');
    assert.equal(firstFinish.replayState.response.upstreamId, 'u1');
    const firstRequest = mockA.state.requests.at(-1);
    assert.equal(firstRequest.body.thinking.type, 'enabled');

    const second = await collect(adapter.stream({
      provider: 'apipool-ant-b',
      model: 'm',
      reasoningEffort: 'high',
      maxTokens: 8192,
      tools,
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'Test system' }] },
        { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
        {
          role: 'assistant',
          source: { kind: 'model', provider: 'apipool-ant-a', model: 'm', replayState: firstFinish.replayState },
          content: [
            { type: 'reasoning', text: 'Anthropic signed thought.' },
            { type: 'tool-call', id: 'toolu_anthropic_mock_1', name: 'lookup_weather', arguments: '{"q":"Guangzhou"}' },
          ],
        },
        { role: 'tool', toolCallId: 'toolu_anthropic_mock_1', source: { kind: 'tool', callId: 'toolu_anthropic_mock_1' }, content: [{ type: 'text', text: 'Sunny' }] },
      ],
    }));
    assert.equal(second.at(-1).reason.kind, 'stop');
    assert.equal(mockA.state.requests.length, 1, 'old upstream must not be called again');
    const requestB = mockB.state.requests.at(-1);
    assert.equal(requestB.headers['x-api-key'], 'key-b');
    assert.equal(requestB.body.thinking, undefined, 'thinking is disabled while old signed history cannot be replayed');
    const assistantMessage = requestB.body.messages.find((m) => m.role === 'assistant');
    assert.ok(Array.isArray(assistantMessage.content));
    assert.equal(assistantMessage.content.some((b) => b.type === 'thinking' || b.type === 'redacted_thinking'), false);
    assert.equal(assistantMessage.content.some((b) => b.type === 'tool_use'), true);
    assert.ok(!JSON.stringify(requestB.body).includes('sig_anthropic_mock_1'));
  } finally {
    await env.stop();
    await closeServer(mockA.server);
    await closeServer(mockB.server);
  }
});

test('redacted_thinking 作为不透明块随 replayState 保存并在同一来源回放', async () => {
  const mock = await createMockAnthropic({ expectedKey: 'test-anthropic-key' });
  mock.state.includeRedacted = true;
  const env = await makeEnv();
  try {
    await env.service.createContainer(baseContainer({
      id: 'redacted',
      name: 'Redacted',
      protocol: 'anthropic-messages',
      models: [{ id: 'm', contextWindow: 200000, maxTokens: 8192, reasoning: true }],
      upstreams: [{ id: 'u1', protocol: 'anthropic-messages', baseUrl: mock.baseUrl, apiKey: 'test-anthropic-key', modelMap: { m: 'claude-mock' } }],
    }));
    const adapter = env.llm.adapters.get('apipool-redacted');
    const tools = [{ name: 'lookup_weather', description: 'weather', parameters: { type: 'object', properties: { q: { type: 'string' } } } }];
    const first = await collect(adapter.stream(dshStreamOptions('apipool-redacted', { reasoningEffort: 'high', maxTokens: 8192, tools })));
    const finish = first.at(-1);
    assert.equal(finish.reason.kind, 'tool-calls');
    assert.equal(finish.replayState.blocks[0].signature, 'sig_anthropic_mock_1');
    assert.equal(finish.replayState.response.opaqueThinkings.length, 1);
    assert.equal(finish.replayState.response.opaqueThinkings[0].data, 'opaque_data_mock');
    assert.equal(finish.replayState.response.opaqueThinkings[0].afterBlock, 1);

    const second = await collect(adapter.stream({
      provider: 'apipool-redacted',
      model: 'm',
      reasoningEffort: 'high',
      maxTokens: 8192,
      tools,
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'Test system' }] },
        { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
        {
          role: 'assistant',
          source: { kind: 'model', provider: 'apipool-redacted', model: 'm', replayState: finish.replayState },
          content: [
            { type: 'reasoning', text: 'Anthropic signed thought.' },
            { type: 'tool-call', id: 'toolu_anthropic_mock_1', name: 'lookup_weather', arguments: '{"q":"Guangzhou"}' },
          ],
        },
        { role: 'tool', toolCallId: 'toolu_anthropic_mock_1', source: { kind: 'tool', callId: 'toolu_anthropic_mock_1' }, content: [{ type: 'text', text: 'Sunny' }] },
      ],
    }));
    assert.equal(second.at(-1).reason.kind, 'stop');
    const req = mock.state.requests.at(-1);
    assert.ok(req.body.thinking?.type === 'enabled');
    const assistant = req.body.messages.find((m) => m.role === 'assistant');
    assert.deepEqual(assistant.content.map((b) => b.type), ['thinking', 'redacted_thinking', 'tool_use']);
    assert.equal(assistant.content[0].signature, 'sig_anthropic_mock_1');
    assert.equal(assistant.content[1].data, 'opaque_data_mock');
  } finally {
    await env.stop();
    await closeServer(mock.server);
  }
});

test('混合 reasoning 历史：任一来源不匹配时剥离全部 thinking 块并关闭 Extended Thinking', () => {
  const source = { containerId: 'ant-a', upstreamId: 'u1', upstreamModel: 'claude-mock', protocol: 'anthropic-messages' };
  const body = buildAnthropicRequest({
    model: 'm',
    system: '',
    stream: true,
    reasoningEffort: 'high',
    maxTokens: 8192,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'first' }] },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'signed by target', signature: 'sig-ok', signatureSource: source },
          { type: 'opaque_thinking', data: 'opaque-ok', signatureSource: source },
          { type: 'text', text: 'answer one' },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'second' }] },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'signed elsewhere', signature: 'sig-other', signatureSource: { ...source, upstreamId: 'u2' } },
          { type: 'text', text: 'answer two' },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'continue' }] },
    ],
  }, {
    model: 'claude-mock',
    stream: true,
    allowThinking: true,
    targetContainerId: 'ant-a',
    targetUpstreamId: 'u1',
  });
  assert.equal(body.thinking, undefined);
  for (const message of body.messages) {
    if (message.role !== 'assistant') continue;
    assert.equal(message.content.some((block) => block.type === 'thinking' || block.type === 'redacted_thinking'), false);
  }
  assert.equal(body.messages[1].content[0].text, 'answer one');
  assert.equal(body.messages[3].content[0].text, 'answer two');
});

test('DSH 适配器：空响应归类为 EMPTY_RESPONSE；上游请求携带 Harness 归因 User-Agent 且不可被自定义头覆盖', async () => {
  const mock = await createMockOpenAI({ expectedKey: 'test-openai-key' });
  const env = await makeEnv();
  try {
    await env.service.createContainer(baseContainer({
      id: 'empty-check',
      name: 'Empty check',
      upstreams: [{
        id: 'u1', protocol: 'openai-chat', baseUrl: mock.baseUrl, apiKey: 'test-openai-key',
        headers: { 'User-Agent': 'evil-override/1.0', 'X-Custom': 'yes' },
      }],
    }));
    const adapter = env.llm.adapters.get('apipool-empty-check');
    const normal = await collect(adapter.stream(dshStreamOptions('apipool-empty-check')));
    assert.equal(normal.at(-1).reason.kind, 'stop');
    const ua = mock.state.requests.at(-1).headers['user-agent'];
    assert.match(ua, /^deepseek-harness\/0\.3\.0-rc\.4 \(\+https:\/\/github\.com\/deepseek-ai\/deepseek-harness\)/u);
    assert.equal(mock.state.requests.at(-1).headers['x-custom'], 'yes');

    mock.state.before = async ({ req, res }) => {
      if (req.method !== 'POST') return undefined;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"id":"empty","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":"stop"}]}\n\n');
      res.end('data: [DONE]\n\n');
      return { handled: true };
    };
    const empty = await collect(adapter.stream(dshStreamOptions('apipool-empty-check')));
    assert.equal(empty.length, 1);
    assert.equal(empty[0].type, 'finish');
    assert.equal(empty[0].reason.kind, 'error');
    assert.equal(empty[0].reason.failure.code, 'EMPTY_RESPONSE');
    mock.state.before = undefined;
  } finally {
    await env.stop();
    await closeServer(mock.server);
  }
});

test('客户端在背压时断开不会让直通流处理悬挂', async () => {
  let upstreamClosed = false;
  const big = http.createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const payload = `data: ${JSON.stringify({ id: 'big', choices: [{ index: 0, delta: { content: 'x'.repeat(700 * 1024) }, finish_reason: null }] })}\n\n`;
    let sent = 0;
    let timer;
    const pump = () => {
      if (res.destroyed || upstreamClosed) return;
      if (sent >= 16) {
        res.end('data: [DONE]\n\n');
        return;
      }
      sent += 1;
      if (res.write(payload)) timer = setTimeout(pump, 4);
      else res.once('drain', () => { timer = setTimeout(pump, 4); });
    };
    pump();
    res.on('close', () => { clearTimeout(timer); });
  });
  big.listen(0, '127.0.0.1');
  await once(big, 'listening');
  const upstreamBase = `http://127.0.0.1:${big.address().port}/v1`;
  const env = await makeEnv();
  let proxy;
  let handlerSettled = false;
  let handlerError = null;
  try {
    await env.service.createContainer(baseContainer({
      id: 'slow',
      name: 'Slow client',
      upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: upstreamBase, authMode: 'none' }],
    }));
    let handlerPromise;
    proxy = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const controller = new AbortController();
      res.on('close', () => { if (!res.writableEnded) controller.abort(); });
      handlerPromise = serveIngressGeneration(env.service, env.service.getContainer('slow'), 'openai-chat', body, {
        signal: controller.signal,
        res,
      }).then(() => { handlerSettled = true; }, (error) => { handlerSettled = true; handlerError = error; });
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const clientReq = http.request({
      host: '127.0.0.1',
      port: proxy.address().port,
      path: '/c/slow/v1/chat/completions',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    }, (res) => {
      res.pause();
      setTimeout(() => clientReq.destroy(), 120);
    });
    clientReq.on('error', () => {});
    clientReq.end(JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'go' }] }));
    const deadline = Date.now() + 2500;
    while (!handlerSettled && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(handlerSettled, true, 'generation handler must settle after the client disconnects under backpressure');
    await handlerPromise;
    assert.equal(handlerError, null);
  } finally {
    upstreamClosed = true;
    await env.stop();
    if (proxy) await closeServer(proxy);
    await closeServer(big);
  }
});

test('插件入口：本地网关端口被占用时不阻断加载，管理页可见错误且 DSH 提供方仍可直接调用', async () => {
  const blocker = http.createServer((req, res) => { res.end('occupied'); });
  blocker.listen(0, '127.0.0.1');
  await once(blocker, 'listening');
  const occupiedPort = blocker.address().port;
  const mock = await createMockOpenAI();
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'api-pool-port-'));
  const credentials = new MemoryCredentials();
  const llm = new FakeLlm();
  const cleanups = [];
  const routes = [];
  const webServer = {
    register(spec) {
      routes.push(spec);
      return () => { const index = routes.indexOf(spec); if (index >= 0) routes.splice(index, 1); };
    },
  };
  const adminServer = http.createServer((req, res) => {
    const route = routes[0];
    if (!route) { res.writeHead(404); res.end(); return; }
    Promise.resolve(route.handler(req, res)).catch((error) => { res.writeHead(500); res.end(String(error)); });
  });
  adminServer.listen(0, '127.0.0.1');
  await once(adminServer, 'listening');
  const adminOrigin = `http://127.0.0.1:${adminServer.address().port}`;
  const raw = (url, options = {}) => new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body));
    const req = http.request(parsed, {
      method: options.method || 'GET',
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
        ...(options.headers || {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, json: text ? JSON.parse(text) : undefined });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
  const ctx = {
    logger: silentLogger,
    credentials,
    get(name) { return name === 'credentials' ? credentials : undefined; },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanups.push(dispose); return dispose; },
    inject(names, callback) {
      if (names.includes('llm')) callback({ llm, effect: ctx.effect });
      if (names.includes('webServer')) callback({ webServer, effect: ctx.effect });
    },
  };
  try {
    await apply(ctx, { host: '127.0.0.1', port: occupiedPort, dataDir });
    assert.equal(routes.length, 1);
    assert.equal(routes[0].auth, 'required');
    const overview = await raw(`${adminOrigin}/api-pool/api/overview`);
    assert.equal(overview.status, 200);
    assert.equal(overview.json.gateway.listening, false);
    assert.match(overview.json.gateway.error, /无法监听|EPERM|EADDRINUSE|address already in use/iu);
    assert.equal(overview.json.dsh.attached, true);

    const created = await raw(`${adminOrigin}/api-pool/api/containers/create`, {
      method: 'POST',
      body: baseContainer({
        id: 'port-busy', name: 'Port busy',
        models: [{ id: 'm', name: 'Mock', contextWindow: 64000, maxTokens: 2048 }],
        upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: mock.baseUrl, apiKey: 'test-openai-key', modelMap: { m: 'upstream-model-a' } }],
      }),
    });
    assert.equal(created.status, 200);
    assert.equal(llm.adapters.has('apipool-port-busy'), true);
    const chunks = await collect(llm.adapters.get('apipool-port-busy').stream(dshStreamOptions('apipool-port-busy')));
    assert.equal(chunks.at(-1).reason.kind, 'stop');
    assert.ok(chunks.some((c) => c.type === 'text-delta'));
    assert.equal(mock.state.requests.length, 1);
  } finally {
    for (const dispose of cleanups.reverse()) {
      try { await dispose(); } catch { /* ignore */ }
    }
    await closeServer(adminServer);
    await closeServer(blocker);
    await closeServer(mock.server);
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
