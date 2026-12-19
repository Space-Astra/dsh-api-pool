import http from 'node:http';
import { once } from 'node:events';

export class MemoryCredentials {
  constructor(initial = {}) {
    this.refs = new Map(Object.entries(initial));
  }
  async resolve(ref) {
    const value = this.refs.get(ref);
    return value ? { value, source: 'memory' } : undefined;
  }
  async describe(ref) {
    const value = this.refs.get(ref);
    return { configured: Boolean(value), writable: true, ...(value ? { masked: '***' } : {}) };
  }
  async set(ref, value) {
    if (!value) throw new Error('empty credential');
    this.refs.set(ref, value);
  }
  async unset(ref) {
    this.refs.delete(ref);
  }
}

// Mirrors the concrete LlmRuntime.registerAdapter contract closely enough that a
// duck-typed adapter missing a default method (providerRetryPolicy,
// imageRequestPricing, imageRequestTarget, ...) fails here instead of only in
// the real DSH Host.
function validateAdapterForProvider(adapter, provider) {
  if (!adapter || typeof adapter !== 'object') throw new TypeError('adapter must be an object');
  for (const method of ['providerInfo', 'providerRetryPolicy', 'imageRequestPricing', 'imageRequestTarget', 'listModels', 'resolveModel', 'prepareCall', 'stream']) {
    if (typeof adapter[method] !== 'function') throw new TypeError(`adapter.${method} is not a function`);
  }
  const info = adapter.providerInfo(provider);
  if (!info || typeof info.id !== 'string' || info.id !== provider || typeof info.name !== 'string' || info.name.length === 0) {
    throw new TypeError(`adapter metadata for provider "${provider}" must preserve its id and have a non-empty name`);
  }
  const policy = adapter.providerRetryPolicy(provider);
  if (policy !== undefined) {
    if (typeof policy !== 'object' || policy === null) throw new TypeError('providerRetryPolicy must return an object or undefined');
    if (policy.mode === 'normal') {
      if (!Number.isSafeInteger(policy.maxRetries) || policy.maxRetries < 0) throw new TypeError('normal retry policy needs a non-negative integer maxRetries');
      if (!Array.isArray(policy.retryableCodes)) throw new TypeError('normal retry policy needs retryableCodes');
      if (!policy.backoff || typeof policy.backoff !== 'object') throw new TypeError('normal retry policy needs backoff');
    } else if (policy.mode === 'always') {
      if (!policy.backoff || typeof policy.backoff !== 'object') throw new TypeError('always retry policy needs backoff');
    } else {
      throw new TypeError('providerRetryPolicy returned an unknown mode');
    }
  }
  // Runtime paths call these unconditionally for registered providers.
  adapter.imageRequestPricing(provider, '__probe_model__');
  adapter.imageRequestTarget(provider, '__probe_model__', { width: 1, height: 1, bytes: 1 });
  return policy;
}

export class FakeLlm {
  constructor() {
    this.adapters = new Map();
    this.adapterInstances = new Set();
    this.events = 0;
  }
  registerAdapter(providers, adapter) {
    this.adapterInstances.add(adapter);
    for (const provider of providers) {
      if (this.adapters.has(provider)) throw new Error(`duplicate adapter ${provider}`);
      validateAdapterForProvider(adapter, provider);
    }
    const owned = new Set(providers);
    for (const provider of owned) this.adapters.set(provider, adapter);
    this.events += 1;
    let disposed = false;
    const handle = () => {
      if (disposed) return;
      disposed = true;
      for (const provider of owned) this.adapters.delete(provider);
      owned.clear();
      this.events += 1;
    };
    handle.replace = (next) => {
      if (disposed) throw new Error('disposed');
      for (const provider of next) {
        if (this.adapters.has(provider) && !owned.has(provider)) throw new Error(`duplicate adapter ${provider}`);
        validateAdapterForProvider(adapter, provider);
      }
      for (const provider of owned) this.adapters.delete(provider);
      owned.clear();
      for (const provider of next) {
        this.adapters.set(provider, adapter);
        owned.add(provider);
      }
      this.events += 1;
    };
    return handle;
  }
  listProviders() {
    return [...this.adapters.keys()].map((id) => ({ id, name: id }));
  }
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { _raw: text };
  }
}

function sendJson(res, status, payload) {
  const text = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function writeSse(res, data, event) {
  if (event) res.write(`event: ${event}\n`);
  res.write(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
}

function authOk(req, expectedKey, mode = 'bearer') {
  if (!expectedKey) return true;
  const header = mode === 'anthropic' ? req.headers['x-api-key'] : (req.headers.authorization || '').replace(/^Bearer\s+/iu, '');
  return header === expectedKey;
}

/**
 * Mock OpenAI-compatible upstream. Records every request, supports one-shot
 * failures, streaming/non-streaming text or tool-call output, and mid-stream cuts.
 */
export async function createMockOpenAI({ expectedKey = 'test-openai-key', models = ['upstream-model-a', 'upstream-model-b'] } = {}) {
  const state = {
    requests: [],
    failures: [],
    scenario: 'auto',
    hitCount: 0,
    forceJsonForStream: false,
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const body = req.method === 'POST' ? await readBody(req) : undefined;
    state.requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body });
    if (!authOk(req, expectedKey, 'openai')) {
      sendJson(res, 401, { error: { message: 'bad openai key', type: 'authentication_error', code: 'invalid_api_key' } });
      return;
    }
    if (req.method === 'GET' && url.pathname.endsWith('/models')) {
      sendJson(res, 200, {
        object: 'list',
        data: models.map((id, index) => ({ id, object: 'model', context_length: 64000 + index, max_output_tokens: 4096 })),
      });
      return;
    }
    if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) {
      sendJson(res, 404, { error: { message: 'not found' } });
      return;
    }
    state.hitCount += 1;
    if (typeof state.before === 'function') {
      const action = await state.before({ body, req, res, state });
      if (action?.status) {
        sendJson(res, action.status, action.body || { error: { message: `injected ${action.status}` } });
        return;
      }
      if (action?.handled) return;
    }
    if (state.failures.length > 0) {
      const status = state.failures.shift();
      sendJson(res, status, { error: { message: `injected failure ${status}`, type: status >= 500 ? 'server_error' : 'rate_limit_error' } });
      return;
    }
    const stream = body?.stream === true;
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const last = messages[messages.length - 1];
    const lastIsTool = last?.role === 'tool';
    const wantsTool = !lastIsTool && state.scenario !== 'text' && Array.isArray(body?.tools) && body.tools.length > 0 && last?.role === 'user';
    const toolName = body?.tools?.[0]?.function?.name || 'lookup';
    if (state.scenario === 'slow') await new Promise((r) => setTimeout(r, state.slowMs || 250));
    if (!stream || state.forceJsonForStream) {
      const message = {
        role: 'assistant',
        content: wantsTool ? null : lastIsTool ? 'OpenAI tool result accepted.' : 'Hello from mock OpenAI upstream.',
        ...(wantsTool ? {} : { reasoning_content: 'Mock OpenAI reasoning.' }),
        ...(wantsTool ? { tool_calls: [{ id: 'call_openai_mock_1', type: 'function', function: { name: toolName, arguments: '{"city":"Guangzhou"}' } }] } : {}),
      };
      sendJson(res, 200, {
        id: 'chatcmpl-mock',
        object: 'chat.completion',
        model: body.model,
        choices: [{ index: 0, message, finish_reason: wantsTool ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17, prompt_tokens_details: { cached_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 2 } },
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-request-id': 'req_openai_mock' });
    const base = { id: 'chatcmpl-mock-stream', object: 'chat.completion.chunk', created: 1700000000, model: body.model };
    const push = (delta, finish = null) => writeSse(res, { ...base, choices: [{ index: 0, delta, finish_reason: finish }] });
    push({ role: 'assistant', content: '' });
    if (wantsTool) {
      writeSse(res, { ...base, choices: [{ index: 0, delta: { reasoning_content: 'Need a tool. ' }, finish_reason: null }] });
      writeSse(res, { ...base, choices: [{ index: 0, delta: { reasoning_content: 'Calling now.' }, finish_reason: null }] });
      writeSse(res, { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_openai_mock_1', type: 'function', function: { name: toolName, arguments: '' } }] }, finish_reason: null }] });
      writeSse(res, { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] }, finish_reason: null }] });
      writeSse(res, { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"Guangzhou"}' } }] }, finish_reason: null }] });
      push({}, 'tool_calls');
    } else if (state.scenario === 'midcut') {
      push({ content: 'partial ' });
      writeSse(res, '[DONE]');
      res.end();
      return;
    } else if (lastIsTool) {
      push({ content: 'OpenAI ' });
      push({ content: 'tool result accepted.' });
      push({}, 'stop');
    } else {
      push({ reasoning_content: 'Mock ' });
      push({ reasoning_content: 'OpenAI reasoning.' });
      push({ content: 'Hello ' });
      push({ content: 'from mock OpenAI upstream.' });
      push({}, 'stop');
    }
    writeSse(res, {
      ...base,
      choices: [],
      usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17, prompt_tokens_details: { cached_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 2 } },
    });
    writeSse(res, '[DONE]');
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  return { server, state, baseUrl: `http://127.0.0.1:${port}/v1`, rootUrl: `http://127.0.0.1:${port}`, port };
}

/**
 * Mock Anthropic Messages upstream. Emits signed thinking blocks when thinking
 * is requested, tool_use blocks when tools are given, and deterministic SSE.
 */
export async function createMockAnthropic({ expectedKey = 'test-anthropic-key' } = {}) {
  const state = { requests: [], scenario: 'auto', hitCount: 0, lastThinkingSignature: 'sig_anthropic_mock_1', forceJsonForStream: false, includeRedacted: false };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const body = req.method === 'POST' ? await readBody(req) : undefined;
    state.requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body });
    if (!authOk(req, expectedKey, 'anthropic')) {
      sendJson(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'bad anthropic key' } });
      return;
    }
    if (req.method === 'GET' && url.pathname.endsWith('/models')) {
      sendJson(res, 200, {
        data: [{ type: 'model', id: 'claude-mock', display_name: 'Claude Mock', max_input_tokens: 200000, max_tokens: 16384 }],
        has_more: false,
      });
      return;
    }
    if (req.method !== 'POST' || !url.pathname.endsWith('/messages')) {
      sendJson(res, 404, { type: 'error', error: { type: 'not_found_error', message: 'not found' } });
      return;
    }
    state.hitCount += 1;
    if (typeof state.before === 'function') {
      const action = await state.before({ body, req, res, state });
      if (action?.status) {
        sendJson(res, action.status, action.body || { type: 'error', error: { type: 'api_error', message: `injected ${action.status}` } });
        return;
      }
      if (action?.handled) return;
    }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const last = messages[messages.length - 1];
    const lastBlocks = Array.isArray(last?.content) ? last.content : [];
    const lastIsToolResult = last?.role === 'user' && lastBlocks.some((b) => b.type === 'tool_result');
    const thinkingEnabled = body.thinking?.type === 'enabled';
    const wantsTool = !lastIsToolResult && state.scenario !== 'text' && Array.isArray(body.tools) && body.tools.length > 0 && last?.role === 'user' && !lastBlocks.some((b) => b.type === 'tool_result');
    const toolName = body.tools?.[0]?.name || 'lookup';
    const usage = { input_tokens: 20, output_tokens: 9, cache_read_input_tokens: 3, cache_creation_input_tokens: 0 };
    const content = [];
    if (thinkingEnabled) content.push({ type: 'thinking', thinking: 'Anthropic signed thought.', signature: state.lastThinkingSignature });
    if (thinkingEnabled && state.includeRedacted) content.push({ type: 'redacted_thinking', data: 'opaque_data_mock' });
    if (wantsTool) content.push({ type: 'tool_use', id: 'toolu_anthropic_mock_1', name: toolName, input: { q: 'Guangzhou' } });
    else content.push({ type: 'text', text: lastIsToolResult ? 'Anthropic tool result accepted.' : 'Hello from mock Anthropic upstream.' });
    const stopReason = wantsTool ? 'tool_use' : 'end_turn';
    if (body.stream !== true || state.forceJsonForStream) {
      sendJson(res, 200, {
        id: 'msg_anthropic_mock',
        type: 'message',
        role: 'assistant',
        model: body.model,
        content,
        stop_reason: stopReason,
        stop_sequence: null,
        usage,
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': 'req_anthropic_mock' });
    const push = (data, event) => writeSse(res, data, event || data.type);
    push({
      type: 'message_start',
      message: { id: 'msg_anthropic_mock', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0, cache_read_input_tokens: 3, cache_creation_input_tokens: 0 } },
    });
    let index = 0;
    if (thinkingEnabled) {
      push({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } });
      push({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: 'Anthropic ' } });
      push({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: 'signed thought.' } });
      push({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: state.lastThinkingSignature } });
      push({ type: 'content_block_stop', index });
      index += 1;
    }
    if (thinkingEnabled && state.includeRedacted) {
      push({ type: 'content_block_start', index, content_block: { type: 'redacted_thinking', data: 'opaque_data_mock' } });
      push({ type: 'content_block_stop', index });
      index += 1;
    }
    if (wantsTool) {
      push({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: 'toolu_anthropic_mock_1', name: toolName, input: {} } });
      push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: '{"q":' } });
      push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: '"Guangzhou"}' } });
      push({ type: 'content_block_stop', index });
    } else {
      push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
      push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: lastIsToolResult ? 'Anthropic tool ' : 'Hello from mock ' } });
      push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: lastIsToolResult ? 'result accepted.' : 'Anthropic upstream.' } });
      push({ type: 'content_block_stop', index });
    }
    push({ type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 9 } });
    push({ type: 'message_stop' });
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  return { server, state, rootUrl: `http://127.0.0.1:${port}`, baseUrl: `http://127.0.0.1:${port}`, port };
}

export function closeServer(server) {
  return new Promise((resolve) => {
    try { server.closeAllConnections?.(); } catch { /* ignore */ }
    server.close(() => resolve());
    setTimeout(resolve, 500).unref?.();
  });
}
