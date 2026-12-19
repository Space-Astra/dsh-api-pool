import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { normalizeConfig } from '../src/config.js';
import { ApiPoolService } from '../src/runtime.js';
import { createGatewayServer } from '../src/server.js';
import { MemoryCredentials, FakeLlm, createMockOpenAI, createMockAnthropic, closeServer } from './helpers.mjs';

const silentLogger = { info() {}, warn() {}, error() {} };

async function makeEnv({ credentials = new MemoryCredentials(), dir } = {}) {
  const dataDir = dir || await fs.mkdtemp(path.join(os.tmpdir(), 'api-pool-test-'));
  const config = normalizeConfig({ host: '127.0.0.1', port: 0, dataDir });
  const service = new ApiPoolService({ config, credentials, logger: silentLogger });
  await service.init();
  const gateway = createGatewayServer(service, config, silentLogger);
  await gateway.start();
  const llm = new FakeLlm();
  service.attachLlm(llm);
  return {
    service,
    gateway,
    credentials,
    llm,
    dir: dataDir,
    origin: gateway.info().origin,
    async stop({ remove = true } = {}) {
      service.detachLlm();
      await gateway.stop();
      if (remove) await fs.rm(dataDir, { recursive: true, force: true });
    },
  };
}

function sseEvents(text) {
  const events = [];
  for (const block of text.split(/\r?\n\r?\n/u)) {
    if (!block.trim()) continue;
    let event = '';
    const data = [];
    for (const line of block.split(/\r?\n/u)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    }
    if (data.length) events.push({ event, data: data.join('\n') });
  }
  return events;
}

async function postJson(url, body, headers = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

async function collectDshStream(adapter, options) {
  const chunks = [];
  for await (const chunk of adapter.stream(options)) chunks.push(chunk);
  return chunks;
}

test('OpenAI 同协议直通：模型映射、自定义头/参数、鉴权、流式与非流式、DSH 适配器', async () => {
  const mock = await createMockOpenAI();
  const env = await makeEnv();
  try {
    const created = await env.service.createContainer({
      id: 'relay-a',
      name: 'Relay A',
      protocol: 'openai-chat',
      exposeToDsh: true,
      models: [{ id: 'alias-model', name: 'Alias Model', contextWindow: 64000, maxTokens: 4096, reasoning: true }],
      pool: { strategy: 'priority', cooldownMs: 60000, maxAttempts: 2 },
      upstreams: [{
        id: 'u1',
        name: 'Mock OpenAI',
        protocol: 'openai-chat',
        baseUrl: mock.baseUrl,
        authMode: 'auto',
        apiKey: 'test-openai-key',
        headers: { 'X-Relay-Token': 'header-secret' },
        query: { 'api-version': '2026-01-01' },
        modelMap: { 'alias-model': 'upstream-model-a' },
      }],
    });
    assert.equal(created.container.id, 'relay-a');
    assert.match(created.clientKey, /^ap_/);
    const overview = await env.service.overview();
    assert.equal(overview.containers.length, 1);
    assert.equal(overview.containers[0].upstreams[0].hasKey, true);
    assert.equal(overview.containers[0].baseUrls.base, `${env.origin}/c/relay-a/v1`);
    assert.ok(!JSON.stringify(overview).includes('test-openai-key'));
    assert.ok(!JSON.stringify(overview).includes(created.clientKey));
    assert.deepEqual(overview.dsh.providers.map((p) => p.id), ['apipool-relay-a']);

    const base = `${env.origin}/c/relay-a/v1`;
    const unauthorized = await fetch(`${base}/models`);
    assert.equal(unauthorized.status, 401);

    const models = await fetch(`${base}/models`, { headers: { authorization: `Bearer ${created.clientKey}` } });
    assert.equal(models.status, 200);
    assert.deepEqual((await models.json()).data.map((m) => m.id), ['alias-model']);

    const streamRes = await postJson(`${base}/chat/completions`, {
      model: 'alias-model',
      stream: true,
      messages: [{ role: 'user', content: 'Hi' }],
    }, { authorization: `Bearer ${created.clientKey}` });
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get('content-type'), /text\/event-stream/u);
    const streamText = await streamRes.text();
    assert.match(streamText, /Hello /u);
    assert.match(streamText, /mock OpenAI upstream\./u);
    assert.match(streamText, /reasoning_content/u);
    assert.match(streamText, /\[DONE\]/u);
    const upstreamReq = mock.state.requests.at(-1);
    assert.equal(upstreamReq.path, '/v1/chat/completions');
    assert.equal(upstreamReq.query['api-version'], '2026-01-01');
    assert.equal(upstreamReq.headers['x-relay-token'], 'header-secret');
    assert.equal(upstreamReq.headers.authorization, 'Bearer test-openai-key');
    assert.equal(upstreamReq.body.model, 'upstream-model-a');
    assert.equal(upstreamReq.body.stream, true);

    const nonStreamRes = await postJson(`${base}/chat/completions`, {
      model: 'alias-model',
      messages: [{ role: 'user', content: 'Hi' }],
    }, { 'x-api-key': created.clientKey });
    assert.equal(nonStreamRes.status, 200);
    const nonStream = await nonStreamRes.json();
    assert.equal(nonStream.choices[0].message.content, 'Hello from mock OpenAI upstream.');
    assert.equal(nonStream.choices[0].message.reasoning_content, 'Mock OpenAI reasoning.');

    // DSH adapter path: model metadata and a tool-calling turn.
    const adapter = env.llm.adapters.get('apipool-relay-a');
    assert.ok(adapter);
    const info = await adapter.resolveModel('apipool-relay-a', 'alias-model');
    assert.ok(info.reasoning.efforts.some((e) => e.id === 'high'));
    const chunks = await collectDshStream(adapter, {
      provider: 'apipool-relay-a',
      model: 'alias-model',
      reasoningEffort: 'high',
      maxTokens: 2048,
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'You are a test agent.' }] },
        { role: 'user', content: [{ type: 'text', text: 'Check the weather' }] },
      ],
      tools: [{ name: 'lookup_weather', description: 'Look up weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }],
    });
    assert.ok(chunks.some((c) => c.type === 'reasoning-delta' && c.text.includes('Need a tool')));
    const toolEnd = chunks.find((c) => c.type === 'block-end' && c.block.type === 'tool-call');
    assert.equal(toolEnd.block.name, 'lookup_weather');
    assert.equal(toolEnd.block.arguments, '{"city":"Guangzhou"}');
    const finish = chunks.at(-1);
    assert.equal(finish.type, 'finish');
    assert.equal(finish.reason.kind, 'tool-calls');
    assert.equal(finish.replayState.blocks.length, 2);
    assert.ok(chunks.some((c) => c.type === 'usage' && c.usage.inputTokens === 8 && c.usage.cacheReadTokens === 4));
    const dshUpstreamReq = mock.state.requests.at(-1);
    assert.equal(dshUpstreamReq.body.reasoning_effort, 'high');
    assert.equal(dshUpstreamReq.body.tools[0].function.name, 'lookup_weather');
    assert.equal(dshUpstreamReq.body.messages[0].role, 'system');

    // Follow-up with the prior assistant tool-call and tool result.
    const replayBlocks = finish.replayState.blocks;
    const followUp = await collectDshStream(adapter, {
      provider: 'apipool-relay-a',
      model: 'alias-model',
      maxTokens: 2048,
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'You are a test agent.' }] },
        { role: 'user', content: [{ type: 'text', text: 'Check the weather' }] },
        {
          role: 'assistant',
          source: { kind: 'model', provider: 'apipool-relay-a', model: 'alias-model', replayState: { response: {}, blocks: replayBlocks } },
          content: [
            { type: 'reasoning', text: 'Need a tool. Calling now.' },
            { type: 'tool-call', id: 'call_openai_mock_1', name: 'lookup_weather', arguments: '{"city":"Guangzhou"}' },
          ],
        },
        { role: 'tool', toolCallId: 'call_openai_mock_1', source: { kind: 'tool', callId: 'call_openai_mock_1' }, content: [{ type: 'text', text: 'Sunny, 26C' }] },
      ],
    });
    assert.equal(followUp.at(-1).reason.kind, 'stop');
    const followReq = mock.state.requests.at(-1);
    const assistantMsg = followReq.body.messages.find((m) => m.role === 'assistant');
    assert.equal(assistantMsg.reasoning_content, 'Need a tool. Calling now.');
    assert.equal(assistantMsg.tool_calls[0].id, 'call_openai_mock_1');
    assert.equal(followReq.body.messages.at(-1).role, 'tool');
    assert.equal(followReq.body.messages.at(-1).tool_call_id, 'call_openai_mock_1');
  } finally {
    await env.stop();
    await closeServer(mock.server);
  }
});

test('Anthropic 同协议直通与 DSH 适配器的 thinking 签名回放', async () => {
  const mock = await createMockAnthropic();
  const env = await makeEnv();
  try {
    const created = await env.service.createContainer({
      id: 'claude-pool',
      name: 'Claude Pool',
      protocol: 'anthropic-messages',
      models: [{ id: 'claude-alias', name: 'Claude Alias', contextWindow: 200000, maxTokens: 8192, reasoning: true }],
      upstreams: [{
        id: 'u1',
        protocol: 'anthropic-messages',
        baseUrl: mock.baseUrl,
        apiKey: 'test-anthropic-key',
        modelMap: { 'claude-alias': 'claude-mock' },
      }],
    });
    const base = `${env.origin}/c/claude-pool`;
    assert.equal(created.container.baseUrls.base, base);

    const sseRes = await postJson(`${base}/v1/messages`, {
      model: 'claude-alias',
      max_tokens: 1200,
      stream: true,
      thinking: { type: 'enabled', budget_tokens: 1024 },
      tools: [{ name: 'lookup_weather', description: 'weather', input_schema: { type: 'object', properties: { q: { type: 'string' } } } }],
      messages: [{ role: 'user', content: 'Check it' }],
    }, { 'x-api-key': created.clientKey, 'anthropic-version': '2023-06-01' });
    assert.equal(sseRes.status, 200);
    const sseText = await sseRes.text();
    const events = sseEvents(sseText);
    assert.ok(events.some((e) => e.data.includes('signature_delta') && e.data.includes('sig_anthropic_mock_1')));
    assert.ok(events.some((e) => e.data.includes('tool_use') && e.data.includes('toolu_anthropic_mock_1')));
    const rawReq = mock.state.requests.at(-1);
    assert.equal(rawReq.path, '/v1/messages');
    assert.equal(rawReq.headers['x-api-key'], 'test-anthropic-key');
    assert.equal(rawReq.headers['anthropic-version'], '2023-06-01');
    assert.equal(rawReq.body.model, 'claude-mock');
    assert.equal(rawReq.body.thinking.type, 'enabled');

    const nonStream = await postJson(`${base}/v1/messages`, {
      model: 'claude-alias',
      max_tokens: 500,
      messages: [{ role: 'user', content: 'Hi' }],
    }, { authorization: `Bearer ${created.clientKey}` });
    assert.equal(nonStream.status, 200);
    const json = await nonStream.json();
    assert.equal(json.type, 'message');
    assert.equal(json.content[0].type, 'text');
    // Same-protocol passthrough preserves upstream bytes; the upstream model id is visible here.
    assert.equal(json.model, 'claude-mock');

    const adapter = env.llm.adapters.get('apipool-claude-pool');
    const first = await collectDshStream(adapter, {
      provider: 'apipool-claude-pool',
      model: 'claude-alias',
      reasoningEffort: 'high',
      maxTokens: 8192,
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'Be concise.' }] },
        { role: 'user', content: [{ type: 'text', text: 'Find weather' }] },
      ],
      tools: [{ name: 'lookup_weather', description: 'weather', parameters: { type: 'object', properties: { q: { type: 'string' } } } }],
    });
    const firstFinish = first.at(-1);
    assert.equal(firstFinish.reason.kind, 'tool-calls');
    assert.equal(firstFinish.replayState.blocks[0].signature, 'sig_anthropic_mock_1');
    const reasoningBlock = first.find((c) => c.type === 'block-end' && c.block.type === 'reasoning');
    assert.equal(reasoningBlock.block.text, 'Anthropic signed thought.');
    const firstReq = mock.state.requests.at(-1);
    assert.equal(firstReq.body.model, 'claude-mock');
    assert.equal(firstReq.body.thinking.type, 'enabled');
    assert.equal(firstReq.body.thinking.budget_tokens, 8192);
    assert.ok(firstReq.body.max_tokens > 8192);
    assert.equal(firstReq.body.temperature, undefined);

    const second = await collectDshStream(adapter, {
      provider: 'apipool-claude-pool',
      model: 'claude-alias',
      reasoningEffort: 'high',
      maxTokens: 8192,
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'Be concise.' }] },
        { role: 'user', content: [{ type: 'text', text: 'Find weather' }] },
        {
          role: 'assistant',
          source: { kind: 'model', provider: 'apipool-claude-pool', model: 'claude-alias', replayState: firstFinish.replayState },
          content: [
            { type: 'reasoning', text: 'Anthropic signed thought.' },
            { type: 'tool-call', id: 'toolu_anthropic_mock_1', name: 'lookup_weather', arguments: '{"q":"Guangzhou"}' },
          ],
        },
        { role: 'tool', toolCallId: 'toolu_anthropic_mock_1', source: { kind: 'tool', callId: 'toolu_anthropic_mock_1' }, content: [{ type: 'text', text: 'Sunny' }] },
      ],
    });
    assert.equal(second.at(-1).reason.kind, 'stop');
    const secondReq = mock.state.requests.at(-1);
    const assistant = secondReq.body.messages.find((m) => m.role === 'assistant');
    assert.equal(assistant.content[0].type, 'thinking');
    assert.equal(assistant.content[0].thinking, 'Anthropic signed thought.');
    assert.equal(assistant.content[0].signature, 'sig_anthropic_mock_1');
    assert.equal(assistant.content[1].type, 'tool_use');
    const toolResult = secondReq.body.messages.at(-1).content[0];
    assert.equal(toolResult.type, 'tool_result');
    assert.equal(toolResult.tool_use_id, 'toolu_anthropic_mock_1');
  } finally {
    await env.stop();
    await closeServer(mock.server);
  }
});

test('跨协议互转：OpenAI Chat 入口 ↔ Anthropic Messages 上游，以及反向', async () => {
  const openai = await createMockOpenAI();
  const anthropic = await createMockAnthropic();
  const env = await makeEnv();
  try {
    await env.service.createContainer({
      id: 'to-anthropic',
      name: 'OpenAI facade to Anthropic',
      protocol: 'openai-chat',
      models: [{ id: 'claude-via-openai', contextWindow: 200000, maxTokens: 4096 }],
      upstreams: [{ id: 'u1', protocol: 'anthropic-messages', baseUrl: anthropic.baseUrl, apiKey: 'test-anthropic-key', modelMap: { 'claude-via-openai': 'claude-mock' } }],
    });
    const key1 = env.credentials.refs.get(env.service.getContainer('to-anthropic').authRef);
    const res1 = await postJson(`${env.origin}/c/to-anthropic/v1/chat/completions`, {
      model: 'claude-via-openai',
      stream: true,
      messages: [
        { role: 'system', content: 'System rule' },
        { role: 'user', content: 'Look up weather' },
      ],
      tools: [{ type: 'function', function: { name: 'lookup_weather', description: 'weather', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }],
    }, { authorization: `Bearer ${key1}` });
    assert.equal(res1.status, 200);
    const text1 = await res1.text();
    assert.match(text1, /tool_calls/u);
    assert.match(text1, /toolu_anthropic_mock_1/u);
    assert.match(text1, /\[DONE\]/u);
    const parsed1 = sseEvents(text1).filter((e) => e.data !== '[DONE]').map((e) => JSON.parse(e.data));
    assert.ok(parsed1.some((c) => c.choices?.[0]?.delta?.tool_calls?.[0]?.function?.name === 'lookup_weather'));
    assert.ok(parsed1.some((c) => c.choices?.[0]?.finish_reason === 'tool_calls'));
    const anthReq = anthropic.state.requests.at(-1);
    assert.equal(anthReq.body.system, 'System rule');
    assert.equal(anthReq.body.tools[0].input_schema.type, 'object');
    assert.equal(anthReq.body.messages[0].role, 'user');
    assert.equal(anthReq.body.messages[0].content[0].text, 'Look up weather');
    assert.equal(anthReq.body.model, 'claude-mock');
    assert.ok(anthReq.body.max_tokens > 0);
    const parsed1Usage = parsed1.find((c) => c.choices?.length === 0 && c.usage);
    assert.equal(parsed1Usage.usage.prompt_tokens, 23);
    assert.equal(parsed1Usage.usage.completion_tokens, 9);
    assert.equal(parsed1Usage.usage.prompt_tokens_details.cached_tokens, 3);

    await env.service.createContainer({
      id: 'to-openai',
      name: 'Anthropic facade to OpenAI',
      protocol: 'anthropic-messages',
      models: [{ id: 'gpt-via-anthropic', contextWindow: 64000, maxTokens: 4096 }],
      upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: openai.baseUrl, apiKey: 'test-openai-key', modelMap: { 'gpt-via-anthropic': 'upstream-model-b' } }],
    });
    const key2 = env.credentials.refs.get(env.service.getContainer('to-openai').authRef);
    const res2 = await postJson(`${env.origin}/c/to-openai/v1/messages`, {
      model: 'gpt-via-anthropic',
      max_tokens: 1024,
      stream: true,
      system: [{ type: 'text', text: 'System rule' }],
      tools: [{ name: 'lookup_weather', description: 'weather', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Check weather' }] }],
    }, { 'x-api-key': key2 });
    assert.equal(res2.status, 200);
    const text2 = await res2.text();
    const ev2 = sseEvents(text2);
    assert.ok(ev2.some((e) => e.event === 'message_start' || e.data.includes('message_start')));
    assert.ok(ev2.some((e) => e.data.includes('thinking_delta') && e.data.includes('Need a tool')));
    assert.ok(ev2.some((e) => e.data.includes('tool_use') && e.data.includes('call_openai_mock_1')));
    assert.ok(ev2.some((e) => e.data.includes('message_delta') && e.data.includes('tool_use')));
    assert.ok(ev2.some((e) => e.event === 'message_stop' || e.data.includes('message_stop')));
    const oaiReq = openai.state.requests.at(-1);
    assert.equal(oaiReq.body.model, 'upstream-model-b');
    assert.equal(oaiReq.body.messages[0].role, 'system');
    assert.equal(oaiReq.body.messages[0].content, 'System rule');
    assert.equal(oaiReq.body.tools[0].function.name, 'lookup_weather');
    assert.equal(oaiReq.body.stream, true);

    // Non-stream cross-protocol response shape.
    anthropic.state.scenario = 'text';
    const nonStream = await postJson(`${env.origin}/c/to-anthropic/v1/chat/completions`, {
      model: 'claude-via-openai',
      messages: [{ role: 'user', content: 'Just answer' }],
      reasoning_effort: 'low',
    }, { authorization: `Bearer ${key1}` });
    assert.equal(nonStream.status, 200);
    const ns = await nonStream.json();
    assert.equal(ns.object, 'chat.completion');
    assert.equal(ns.choices[0].message.content, 'Hello from mock Anthropic upstream.');
    assert.equal(ns.choices[0].finish_reason, 'stop');

    openai.state.scenario = 'text';
    const ns2Res = await postJson(`${env.origin}/c/to-openai/v1/messages`, {
      model: 'gpt-via-anthropic',
      max_tokens: 512,
      messages: [{ role: 'user', content: 'Just answer' }],
    }, { 'x-api-key': key2 });
    assert.equal(ns2Res.status, 200);
    const ns2 = await ns2Res.json();
    assert.equal(ns2.type, 'message');
    assert.equal(ns2.model, 'gpt-via-anthropic');
    assert.equal(ns2.stop_reason, 'end_turn');
    const textBlock = ns2.content.find((b) => b.type === 'text');
    assert.equal(textBlock.text, 'Hello from mock OpenAI upstream.');
  } finally {
    await env.stop();
    await closeServer(openai.server);
    await closeServer(anthropic.server);
  }
});

test('上游池：优先级故障转移、冷却跳过、健康重置、过滤模型与不可重试错误', async () => {
  const mock1 = await createMockOpenAI({ expectedKey: 'k1' });
  const mock2 = await createMockOpenAI({ expectedKey: 'k2' });
  const env = await makeEnv();
  try {
    await env.service.createContainer({
      id: 'pooled',
      name: 'Pooled Relay',
      protocol: 'openai-chat',
      models: [{ id: 'm', contextWindow: 32000, maxTokens: 1024 }],
      pool: { strategy: 'priority', cooldownMs: 60000, maxAttempts: 2 },
      upstreams: [
        { id: 'u1', name: 'Primary', protocol: 'openai-chat', baseUrl: mock1.baseUrl, apiKey: 'k1', modelMap: { m: 'upstream-model-a' } },
        { id: 'u2', name: 'Backup', protocol: 'openai-chat', baseUrl: mock2.baseUrl, apiKey: 'k2', modelMap: { m: 'upstream-model-b' } },
      ],
    });
    const key = env.credentials.refs.get(env.service.getContainer('pooled').authRef);
    const call = () => postJson(`${env.origin}/c/pooled/v1/chat/completions`, {
      model: 'm',
      stream: true,
      messages: [{ role: 'user', content: 'Hello' }],
    }, { authorization: `Bearer ${key}` });

    mock1.state.failures.push(503);
    const first = await call();
    assert.equal(first.status, 200);
    assert.match(await first.text(), /mock OpenAI upstream/u);
    assert.equal(mock1.state.hitCount, 1);
    assert.equal(mock2.state.hitCount, 1);
    let view = await env.service.publicContainer(env.service.getContainer('pooled'));
    assert.equal(view.upstreams[0].health.state, 'cooldown');
    assert.equal(view.upstreams[0].health.failures, 1);
    assert.ok(view.upstreams[0].health.cooldownUntil > Date.now());
    assert.equal(view.upstreams[1].health.state, 'ok');

    const second = await call();
    assert.equal(second.status, 200);
    await second.text();
    assert.equal(mock1.state.hitCount, 1, 'cooling primary should be skipped');
    assert.equal(mock2.state.hitCount, 2);

    env.service.resetHealth('pooled');
    const third = await call();
    assert.equal(third.status, 200);
    await third.text();
    assert.equal(mock1.state.hitCount, 2, 'after reset primary serves again');
    assert.equal(mock2.state.hitCount, 2);

    // A non-retryable 400 is not failed over and does not trigger cooling.
    mock1.state.before = ({ state }) => {
      if (state.hitCount === 3) return { status: 400, body: { error: { message: 'bad request', type: 'invalid_request_error' } } };
      return undefined;
    };
    const bad = await call();
    assert.equal(bad.status, 400);
    await bad.text();
    assert.equal(mock1.state.hitCount, 3);
    assert.equal(mock2.state.hitCount, 2);
    view = await env.service.publicContainer(env.service.getContainer('pooled'));
    assert.equal(view.upstreams[0].health.state, 'error');
    assert.ok(view.upstreams[0].health.cooldownUntil <= Date.now());
    mock1.state.before = undefined;

    // Round-robin rotates among healthy upstreams.
    await env.service.updateContainer('pooled', {
      name: 'Pooled Relay',
      protocol: 'openai-chat',
      models: [{ id: 'm', contextWindow: 32000, maxTokens: 1024 }],
      pool: { strategy: 'round-robin', cooldownMs: 60000, maxAttempts: 2 },
      upstreams: [
        { id: 'u1', name: 'Primary', protocol: 'openai-chat', baseUrl: mock1.baseUrl, modelMap: { m: 'upstream-model-a' } },
        { id: 'u2', name: 'Backup', protocol: 'openai-chat', baseUrl: mock2.baseUrl, modelMap: { m: 'upstream-model-b' } },
      ],
    });
    env.service.resetHealth('pooled');
    const hits1 = mock1.state.hitCount;
    const hits2 = mock2.state.hitCount;
    for (let i = 0; i < 4; i += 1) {
      const r = await call();
      assert.equal(r.status, 200);
      await r.text();
    }
    assert.equal(mock1.state.hitCount - hits1, 2);
    assert.equal(mock2.state.hitCount - hits2, 2);

    // A model explicitly excluded from every upstream returns 503 without upstream I/O.
    await env.service.updateContainer('pooled', {
      name: 'Pooled Relay',
      protocol: 'openai-chat',
      models: [{ id: 'm', contextWindow: 32000, maxTokens: 1024 }, { id: 'blocked', contextWindow: 32000, maxTokens: 1024 }],
      pool: { strategy: 'priority', cooldownMs: 0, maxAttempts: 2 },
      upstreams: [
        { id: 'u1', protocol: 'openai-chat', baseUrl: mock1.baseUrl, modelMap: { m: 'upstream-model-a', blocked: false } },
        { id: 'u2', protocol: 'openai-chat', baseUrl: mock2.baseUrl, modelMap: { m: 'upstream-model-b', blocked: false } },
      ],
    });
    const before1 = mock1.state.hitCount;
    const before2 = mock2.state.hitCount;
    const blocked = await postJson(`${env.origin}/c/pooled/v1/chat/completions`, {
      model: 'blocked',
      messages: [{ role: 'user', content: 'Hello' }],
    }, { authorization: `Bearer ${key}` });
    assert.equal(blocked.status, 503);
    assert.equal(mock1.state.hitCount, before1);
    assert.equal(mock2.state.hitCount, before2);
  } finally {
    await env.stop();
    await closeServer(mock1.server);
    await closeServer(mock2.server);
  }
});

test('凭据轮换、保留/清除、持久化、删除清理与发现/探测接口', async () => {
  const mock = await createMockOpenAI({ expectedKey: 'key-1' });
  const credentials = new MemoryCredentials();
  const env = await makeEnv({ credentials });
  let env2;
  try {
    const created = await env.service.createContainer({
      id: 'life',
      name: 'Lifecycle',
      protocol: 'openai-chat',
      models: [{ id: 'm', contextWindow: 32000, maxTokens: 1024 }],
      upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: mock.baseUrl, apiKey: 'key-1' }],
    });
    const oldKey = created.clientKey;
    const modelsUrl = `${env.origin}/c/life/v1/models`;
    assert.equal((await fetch(modelsUrl, { headers: { authorization: `Bearer ${oldKey}` } })).status, 200);

    const rotated = await env.service.rotateClientKey('life');
    assert.notEqual(rotated.clientKey, oldKey);
    assert.equal((await fetch(modelsUrl, { headers: { authorization: `Bearer ${oldKey}` } })).status, 401);
    assert.equal((await fetch(modelsUrl, { headers: { authorization: `Bearer ${rotated.clientKey}` } })).status, 200);
    assert.equal((await env.service.revealClientKey('life')).clientKey, rotated.clientKey);

    const chat = (key = rotated.clientKey) => postJson(`${env.origin}/c/life/v1/chat/completions`, {
      model: 'm',
      messages: [{ role: 'user', content: 'Hi' }],
    }, { authorization: `Bearer ${key}` });
    assert.equal((await chat()).status, 200);

    // Update without a new key keeps the stored upstream key.
    const kept = await env.service.updateContainer('life', {
      name: 'Lifecycle 2',
      protocol: 'openai-chat',
      models: [{ id: 'm', contextWindow: 32000, maxTokens: 1024 }],
      upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: mock.baseUrl, apiKey: '', clearKey: false }],
    });
    assert.equal(kept.name, 'Lifecycle 2');
    assert.equal((await chat()).status, 200);

    // Discovery through saved key, plus one-shot discovery with explicit key.
    const discovered = await env.service.discoverModels({ containerId: 'life', upstreamId: 'u1' });
    assert.equal(discovered.ok, true);
    assert.deepEqual(discovered.models.map((m) => m.id), ['upstream-model-a', 'upstream-model-b']);
    assert.equal(discovered.models[0].contextWindow, 64000);
    const discoveredBad = await env.service.discoverModels({ protocol: 'openai-chat', baseUrl: mock.baseUrl, apiKey: 'wrong' });
    assert.equal(discoveredBad.ok, false);
    assert.equal(discoveredBad.error, 'AUTH');
    const tested = await env.service.testUpstream({ containerId: 'life' });
    assert.equal(tested.ok, true);
    assert.equal(tested.results[0].count, 2);

    // Persistence: a fresh service on the same directory sees the container and keys.
    await env.stop({ remove: false });
    env2 = await makeEnv({ credentials, dir: env.dir });
    const overview2 = await env2.service.overview();
    assert.equal(overview2.containers[0].name, 'Lifecycle 2');
    assert.equal(overview2.containers[0].upstreams[0].hasKey, true);
    assert.equal((await fetch(`${env2.origin}/c/life/v1/models`, { headers: { authorization: `Bearer ${rotated.clientKey}` } })).status, 200);

    // Clearing the upstream key makes requests fail with a clear credential error.
    await env2.service.updateContainer('life', {
      name: 'Lifecycle 2',
      protocol: 'openai-chat',
      models: [{ id: 'm', contextWindow: 32000, maxTokens: 1024 }],
      upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: mock.baseUrl, clearKey: true }],
    });
    const missing = await postJson(`${env2.origin}/c/life/v1/chat/completions`, {
      model: 'm',
      messages: [{ role: 'user', content: 'Hi' }],
    }, { authorization: `Bearer ${rotated.clientKey}` });
    assert.equal(missing.status, 502);
    assert.equal((await missing.json()).error.code, 'MISSING_CREDENTIAL');

    const lifeContainer = env2.service.getContainer('life');
    const lifeRefs = [lifeContainer.authRef, ...lifeContainer.upstreams.map((u) => u.apiKeyRef)];
    await env2.service.deleteContainer('life');
    for (const ref of lifeRefs) assert.equal(env2.credentials.refs.has(ref), false);
    assert.equal(env2.service.state.containers.length, 0);
    assert.equal(env2.llm.adapters.size, 0);
  } finally {
    await env.stop().catch(() => {});
    await env2?.stop().catch(() => {});
    await closeServer(mock.server);
  }
});

test('入口边界：错误协议路径、未知模型、停用容器与上游流中断', async () => {
  const mock = await createMockOpenAI();
  const env = await makeEnv();
  try {
    await env.service.createContainer({
      id: 'edges',
      name: 'Edges',
      protocol: 'openai-chat',
      models: [{ id: 'm', contextWindow: 32000, maxTokens: 1024 }],
      pool: { strategy: 'priority', cooldownMs: 0, maxAttempts: 1 },
      upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: mock.baseUrl, apiKey: 'test-openai-key' }],
    });
    const key = env.credentials.refs.get(env.service.getContainer('edges').authRef);
    const headers = { authorization: `Bearer ${key}` };

    const wrongPath = await postJson(`${env.origin}/c/edges/v1/messages`, { model: 'm', messages: [] }, headers);
    assert.equal(wrongPath.status, 404);
    const unknownModel = await postJson(`${env.origin}/c/edges/v1/chat/completions`, { model: 'nope', messages: [{ role: 'user', content: 'hi' }] }, headers);
    assert.equal(unknownModel.status, 404);
    const malformed = await fetch(`${env.origin}/c/edges/v1/chat/completions`, { method: 'POST', headers, body: '{bad' });
    assert.equal(malformed.status, 400);

    // Force a mid-stream protocol error: upstream emits text then closes without finish_reason or [DONE].
    mock.state.before = async ({ req, res }) => {
      if (req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.flushHeaders?.();
        res.write('data: {"id":"x","choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}\n\n');
        await new Promise((resolve) => setTimeout(resolve, 30));
        res.destroy();
        return { handled: true };
      }
      return undefined;
    };
    const broken = await postJson(`${env.origin}/c/edges/v1/chat/completions`, {
      model: 'm',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }, headers);
    // Same-protocol passthrough: headers are already 200 when upstream cuts; client sees a truncated stream.
    assert.equal(broken.status, 200);
    await assert.rejects(broken.text());
    mock.state.before = undefined;

    await env.service.setFlags('edges', { enabled: false });
    const disabled = await postJson(`${env.origin}/c/edges/v1/chat/completions`, { model: 'm', messages: [{ role: 'user', content: 'hi' }] }, headers);
    assert.equal(disabled.status, 503);
  } finally {
    await env.stop();
    await closeServer(mock.server);
  }
});

test('流式模式错配：上游对流式请求返回 JSON 时，容器仍按 SSE 转码返回', async () => {
  const mock = await createMockOpenAI();
  const env = await makeEnv();
  try {
    await env.service.createContainer({
      id: 'mode-mismatch',
      name: 'Mode mismatch',
      protocol: 'openai-chat',
      models: [{ id: 'm', contextWindow: 32000, maxTokens: 1024 }],
      upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: mock.baseUrl, apiKey: 'test-openai-key' }],
    });
    mock.state.forceJsonForStream = true;
    const key = env.credentials.refs.get(env.service.getContainer('mode-mismatch').authRef);
    const res = await postJson(`${env.origin}/c/mode-mismatch/v1/chat/completions`, {
      model: 'm',
      stream: true,
      messages: [{ role: 'user', content: 'Hi' }],
    }, { authorization: `Bearer ${key}` });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/u);
    const text = await res.text();
    assert.match(text, /Hello from mock OpenAI upstream\./u);
    assert.match(text, /\[DONE\]/u);
    const chunks = sseEvents(text).filter((e) => e.data !== '[DONE]').map((e) => JSON.parse(e.data));
    assert.ok(chunks.some((c) => c.choices?.[0]?.delta?.content === 'Hello from mock OpenAI upstream.'));
    assert.ok(chunks.some((c) => c.choices?.[0]?.finish_reason === 'stop'));
    const upstream = await env.service.publicContainer(env.service.getContainer('mode-mismatch'));
    assert.equal(upstream.upstreams[0].health.successCount, 1);
  } finally {
    await env.stop();
    await closeServer(mock.server);
  }
});

test('推理等级：DSH reasoningEffort 逐档控制上游，缺省 medium，max 映射为 xhigh', async () => {
  const mock = await createMockOpenAI();
  const env = await makeEnv();
  try {
    await env.service.createContainer({
      id: 'reason',
      name: 'Reason',
      protocol: 'openai-chat',
      models: [{ id: 'family-model', name: 'Family Model', contextWindow: 64000, maxTokens: 4096, reasoning: true }],
      upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: mock.baseUrl, apiKey: 'test-openai-key' }],
    });
    const adapter = env.llm.adapters.get('apipool-reason');
    const info = await adapter.resolveModel('apipool-reason', 'family-model');
    assert.deepEqual(info.reasoning.efforts.map((e) => e.id), ['low', 'medium', 'high', 'max']);
    assert.equal(info.reasoning.defaultEffort, 'medium');
    assert.ok(!info.reasoning.efforts.some((e) => e.id === 'off'));

    const send = async (extra = {}) => {
      await collectDshStream(adapter, {
        provider: 'apipool-reason',
        model: 'family-model',
        maxTokens: 1024,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
        ...extra,
      });
      return mock.state.requests.at(-1).body.reasoning_effort;
    };
    // Omitted effort falls back to the adapter default (DSH itself materializes the same default).
    assert.equal(await send(), 'medium');
    assert.equal(await send({ reasoningEffort: 'low' }), 'low');
    assert.equal(await send({ reasoningEffort: 'medium' }), 'medium');
    assert.equal(await send({ reasoningEffort: 'high' }), 'high');
    assert.equal(await send({ reasoningEffort: 'max' }), 'xhigh');
  } finally {
    await env.stop();
    await closeServer(mock.server);
  }
});

test('自定义提示词：OpenAI Chat 同协议直通合并到系统提示词最前', async () => {
  const mock = await createMockOpenAI();
  const env = await makeEnv();
  try {
    await env.service.createContainer({
      id: 'prompt-openai',
      name: 'Prompt OpenAI',
      protocol: 'openai-chat',
      systemPrompt: 'Container rule: be brief.',
      models: [{ id: 'm', contextWindow: 32000, maxTokens: 1024 }],
      upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: mock.baseUrl, apiKey: 'test-openai-key' }],
    });
    const key = env.credentials.refs.get(env.service.getContainer('prompt-openai').authRef);
    const base = `${env.origin}/c/prompt-openai/v1/chat/completions`;

    const withSystem = await postJson(base, {
      model: 'm',
      messages: [{ role: 'system', content: 'Original system.' }, { role: 'user', content: 'Hi' }],
    }, { authorization: `Bearer ${key}` });
    assert.equal(withSystem.status, 200);
    assert.equal((await withSystem.json()).choices[0].message.content.includes('mock OpenAI upstream'), true);
    let upstream = mock.state.requests.at(-1).body;
    assert.equal(upstream.messages[0].role, 'system');
    assert.equal(upstream.messages[0].content, 'Container rule: be brief.\n\nOriginal system.');
    assert.equal(upstream.messages[1].role, 'user');
    assert.equal(upstream.messages.length, 2);

    const withoutSystem = await postJson(base, {
      model: 'm',
      stream: true,
      messages: [{ role: 'user', content: 'Hi again' }],
    }, { authorization: `Bearer ${key}` });
    assert.equal(withoutSystem.status, 200);
    assert.match(await withoutSystem.text(), /mock OpenAI upstream/u);
    upstream = mock.state.requests.at(-1).body;
    assert.equal(upstream.messages.length, 2);
    assert.equal(upstream.messages[0].role, 'system');
    assert.equal(upstream.messages[0].content, 'Container rule: be brief.');
    assert.equal(upstream.messages[1].role, 'user');
  } finally {
    await env.stop();
    await closeServer(mock.server);
  }
});

test('自定义提示词：Anthropic Messages 同协议直通支持字符串/块数组/缺省 system，空白提示词不注入', async () => {
  const mock = await createMockAnthropic();
  const env = await makeEnv();
  try {
    await env.service.createContainer({
      id: 'prompt-anthropic',
      name: 'Prompt Anthropic',
      protocol: 'anthropic-messages',
      systemPrompt: 'Anthropic rule: cite sources.',
      models: [{ id: 'm', contextWindow: 200000, maxTokens: 4096 }],
      upstreams: [{
        id: 'u1', protocol: 'anthropic-messages', baseUrl: mock.baseUrl,
        apiKey: 'test-anthropic-key', modelMap: { m: 'claude-mock' },
      }],
    });
    const key = env.credentials.refs.get(env.service.getContainer('prompt-anthropic').authRef);
    const base = `${env.origin}/c/prompt-anthropic/v1/messages`;

    const stringSystem = await postJson(base, {
      model: 'm', max_tokens: 256,
      system: 'Original system.',
      messages: [{ role: 'user', content: 'Hi' }],
    }, { 'x-api-key': key });
    assert.equal(stringSystem.status, 200);
    let upstream = mock.state.requests.at(-1).body;
    assert.equal(upstream.system, 'Anthropic rule: cite sources.\n\nOriginal system.');

    const blockSystem = await postJson(base, {
      model: 'm', max_tokens: 256,
      system: [{ type: 'text', text: 'Block system.', cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: 'Hi' }],
    }, { 'x-api-key': key });
    assert.equal(blockSystem.status, 200);
    upstream = mock.state.requests.at(-1).body;
    assert.ok(Array.isArray(upstream.system));
    assert.equal(upstream.system.length, 2);
    assert.deepEqual(upstream.system[0], { type: 'text', text: 'Anthropic rule: cite sources.' });
    assert.equal(upstream.system[1].text, 'Block system.');
    assert.deepEqual(upstream.system[1].cache_control, { type: 'ephemeral' });

    const noSystem = await postJson(base, {
      model: 'm', max_tokens: 256,
      messages: [{ role: 'user', content: 'Hi' }],
    }, { 'x-api-key': key });
    assert.equal(noSystem.status, 200);
    upstream = mock.state.requests.at(-1).body;
    assert.equal(upstream.system, 'Anthropic rule: cite sources.');

    const blank = await env.service.createContainer({
      id: 'prompt-blank',
      name: 'Blank prompt',
      protocol: 'openai-chat',
      systemPrompt: '  \r\n  ',
      models: [{ id: 'm', contextWindow: 32000, maxTokens: 1024 }],
      upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: mock.baseUrl, apiKey: 'test-anthropic-key' }],
    });
    assert.equal(blank.container.systemPrompt, '');
  } finally {
    await env.stop();
    await closeServer(mock.server);
  }
});

test('自定义提示词：跨协议转换与 DSH 适配器都注入，保存时归一化/校验并支持更新与缺省保留', async () => {
  const openai = await createMockOpenAI();
  const anthropic = await createMockAnthropic();
  const env = await makeEnv();
  try {
    await env.service.createContainer({
      id: 'cross-anthropic',
      name: 'Cross to Anthropic',
      protocol: 'openai-chat',
      systemPrompt: 'Cross forward rule.',
      models: [{ id: 'cross-model', contextWindow: 64000, maxTokens: 2048 }],
      upstreams: [{
        id: 'u1', protocol: 'anthropic-messages', baseUrl: anthropic.baseUrl,
        apiKey: 'test-anthropic-key', modelMap: { 'cross-model': 'claude-mock' },
      }],
    });
    const keyForward = env.credentials.refs.get(env.service.getContainer('cross-anthropic').authRef);
    const forward = await postJson(`${env.origin}/c/cross-anthropic/v1/chat/completions`, {
      model: 'cross-model',
      messages: [{ role: 'system', content: 'Client rule.' }, { role: 'user', content: 'Hi' }],
    }, { authorization: `Bearer ${keyForward}` });
    assert.equal(forward.status, 200);
    assert.equal((await forward.json()).choices[0].message.content, 'Hello from mock Anthropic upstream.');
    assert.equal(anthropic.state.requests.at(-1).body.system, 'Cross forward rule.\n\nClient rule.');

    await env.service.createContainer({
      id: 'cross-openai',
      name: 'Cross to OpenAI',
      protocol: 'anthropic-messages',
      systemPrompt: 'Cross reverse rule.',
      models: [{ id: 'reverse-model', contextWindow: 64000, maxTokens: 2048 }],
      upstreams: [{
        id: 'u1', protocol: 'openai-chat', baseUrl: openai.baseUrl,
        apiKey: 'test-openai-key', modelMap: { 'reverse-model': 'upstream-model-a' },
      }],
    });
    const keyReverse = env.credentials.refs.get(env.service.getContainer('cross-openai').authRef);
    const reverse = await postJson(`${env.origin}/c/cross-openai/v1/messages`, {
      model: 'reverse-model', max_tokens: 256,
      system: 'Client reverse.',
      messages: [{ role: 'user', content: 'Hi' }],
    }, { 'x-api-key': keyReverse });
    assert.equal(reverse.status, 200);
    const reverseBody = openai.state.requests.at(-1).body;
    assert.equal(reverseBody.messages[0].role, 'system');
    assert.equal(reverseBody.messages[0].content, 'Cross reverse rule.\n\nClient reverse.');

    const dshCreated = await env.service.createContainer({
      id: 'dsh-prompt',
      name: 'DSH Prompt',
      protocol: 'openai-chat',
      systemPrompt: 'DSH rule.',
      models: [{ id: 'm', contextWindow: 32000, maxTokens: 1024 }],
      upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: openai.baseUrl, apiKey: 'test-openai-key' }],
    });
    assert.equal(dshCreated.container.systemPrompt, 'DSH rule.');
    const adapter = env.llm.adapters.get('apipool-dsh-prompt');
    await collectDshStream(adapter, {
      provider: 'apipool-dsh-prompt',
      model: 'm',
      maxTokens: 256,
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'DSH system.' }] },
        { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
      ],
    });
    const dshBody = openai.state.requests.at(-1).body;
    assert.equal(dshBody.messages[0].role, 'system');
    assert.equal(dshBody.messages[0].content, 'DSH rule.\n\nDSH system.');

    const normalized = await env.service.createContainer({
      id: 'prompt-edit',
      name: 'Edit Prompt',
      protocol: 'openai-chat',
      systemPrompt: '  Line1\r\nLine2  ',
      models: [{ id: 'm', contextWindow: 32000, maxTokens: 1024 }],
      upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: openai.baseUrl, apiKey: 'test-openai-key' }],
    });
    assert.equal(normalized.container.systemPrompt, 'Line1\nLine2');
    const baseUpdate = {
      name: 'Edit Prompt',
      protocol: 'openai-chat',
      models: [{ id: 'm', contextWindow: 32000, maxTokens: 1024 }],
      upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: openai.baseUrl }],
    };
    // Omitting systemPrompt on update keeps the existing prompt.
    const preserved = await env.service.updateContainer('prompt-edit', baseUpdate);
    assert.equal(preserved.systemPrompt, 'Line1\nLine2');
    const changed = await env.service.updateContainer('prompt-edit', { ...baseUpdate, systemPrompt: 'New rule.' });
    assert.equal(changed.systemPrompt, 'New rule.');
    assert.equal((await env.service.overview()).containers.find((c) => c.id === 'prompt-edit').systemPrompt, 'New rule.');
    await assert.rejects(
      () => env.service.createContainer({
        id: 'prompt-too-long',
        name: 'Too long',
        protocol: 'openai-chat',
        systemPrompt: 'x'.repeat(32769),
        models: [{ id: 'm', contextWindow: 32000, maxTokens: 1024 }],
        upstreams: [{ id: 'u1', protocol: 'openai-chat', baseUrl: openai.baseUrl, apiKey: 'test-openai-key' }],
      }),
      (error) => error.code === 'INVALID_INPUT',
    );
  } finally {
    await env.stop();
    await closeServer(openai.server);
    await closeServer(anthropic.server);
  }
});
