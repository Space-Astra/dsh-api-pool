import {
  anthropicUsageFromCanonical,
  makeId,
  openAiUsageFromCanonical,
} from './common.js';
import { parseChatRequest } from './openai-chat.js';
import { parseAnthropicRequest } from './anthropic.js';
import { sseFrame } from './sse.js';

export function parseIngressRequest(protocol, body) {
  if (protocol === 'openai-chat') return parseChatRequest(body);
  if (protocol === 'anthropic-messages') return parseAnthropicRequest(body);
  throw Object.assign(new Error(`不支持的入口协议：${protocol}`), { code: 'UNSUPPORTED_PROTOCOL', status: 400 });
}

function mapOpenAIFinish(reason) {
  if (reason === 'tool-calls') return 'tool_calls';
  if (reason === 'max-tokens') return 'length';
  return 'stop';
}

function mapAnthropicFinish(reason) {
  if (reason === 'tool-calls') return 'tool_use';
  if (reason === 'max-tokens') return 'max_tokens';
  return 'end_turn';
}

function anthropicErrorTypeFor(code, status) {
  if (status === 401 || status === 403 || code === 'AUTH') return 'authentication_error';
  if (status === 429 || code === 'RATE_LIMIT') return 'rate_limit_error';
  if (status === 404 || code === 'HTTP_404') return 'not_found_error';
  if (status === 400 || code === 'INVALID_REQUEST' || code === 'INVALID_TOOL_ARGUMENTS' || code === 'CONTEXT_WINDOW_EXCEEDED') return 'invalid_request_error';
  return 'api_error';
}

export function errorPayload(protocol, { status = 502, code = 'SERVER', message = 'API 池请求失败' } = {}) {
  if (protocol === 'anthropic-messages') {
    return {
      type: 'error',
      error: { type: anthropicErrorTypeFor(code, status), message },
    };
  }
  return {
    error: {
      message,
      type: code === 'RATE_LIMIT' ? 'rate_limit_error' : code === 'INVALID_REQUEST' ? 'invalid_request_error' : 'api_error',
      code,
    },
  };
}

/** Replay canonical events into a single aggregated result (used for non-stream ingress). */
export async function collectCanonical(events) {
  const agg = {
    responseId: undefined,
    model: undefined,
    text: '',
    reasoning: '',
    reasoningSignature: '',
    toolCalls: [],
    usage: undefined,
    finishReason: 'stop',
    stopReason: null,
    error: undefined,
  };
  let currentTool = null;
  for await (const event of events) {
    switch (event.type) {
      case 'meta':
        if (event.id) agg.responseId = event.id;
        if (event.model) agg.model = event.model;
        break;
      case 'reasoning-delta':
        agg.reasoning += event.text || '';
        break;
      case 'reasoning-signature':
        agg.reasoningSignature += event.signature || '';
        break;
      case 'text-delta':
        agg.text += event.text || '';
        break;
      case 'tool-start':
        currentTool = { id: event.id, name: event.name || '', arguments: '' };
        agg.toolCalls.push(currentTool);
        break;
      case 'tool-delta': {
        let target = currentTool && currentTool.id === event.id
          ? currentTool
          : agg.toolCalls.find((item) => item.id === event.id);
        if (!target) {
          target = { id: event.id, name: '', arguments: '' };
          agg.toolCalls.push(target);
        }
        target.arguments += event.argumentsDelta || '';
        break;
      }
      case 'tool-end':
        if (currentTool && currentTool.id === event.id) currentTool = null;
        break;
      case 'usage':
        agg.usage = event.usage;
        break;
      case 'finish':
        agg.finishReason = event.reason || 'stop';
        agg.stopReason = event.stopReason ?? null;
        break;
      case 'error':
        agg.error = event.failure;
        break;
      default:
        break;
    }
  }
  return agg;
}

function safeParseToolArgs(args) {
  try {
    const value = JSON.parse(args);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // fall through
  }
  return {};
}

export function buildNonStreamResponse(protocol, canonicalRequest, agg) {
  const model = canonicalRequest.model;
  if (protocol === 'openai-chat') {
    const body = {
      id: agg.responseId || makeId('chatcmpl-'),
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: agg.text || (agg.toolCalls.length > 0 ? null : ''),
          ...(agg.reasoning ? { reasoning_content: agg.reasoning } : {}),
          ...(agg.toolCalls.length > 0
            ? {
              tool_calls: agg.toolCalls.map((call) => ({
                id: call.id,
                type: 'function',
                function: { name: call.name, arguments: call.arguments || '{}' },
              })),
            }
            : {}),
        },
        finish_reason: mapOpenAIFinish(agg.finishReason),
      }],
    };
    if (agg.usage) body.usage = openAiUsageFromCanonical(agg.usage);
    return body;
  }
  const content = [];
  if (agg.reasoning) {
    content.push({
      type: 'thinking',
      thinking: agg.reasoning,
      signature: agg.reasoningSignature || '',
    });
  }
  if (agg.text) content.push({ type: 'text', text: agg.text });
  for (const call of agg.toolCalls) {
    content.push({
      type: 'tool_use',
      id: call.id,
      name: call.name,
      input: safeParseToolArgs(call.arguments || '{}'),
    });
  }
  const body = {
    id: agg.responseId && !agg.responseId.startsWith('chatcmpl-') ? agg.responseId : makeId('msg_'),
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: mapAnthropicFinish(agg.finishReason),
    stop_sequence: null,
    usage: anthropicUsageFromCanonical(agg.usage || { inputTokens: 0, outputTokens: 0 }),
  };
  return body;
}

/**
 * Encode canonical events as SSE frames for an external ingress client. The
 * returned async iterable yields complete SSE text frames; the HTTP handler
 * writes each frame as soon as it arrives.
 */
export async function* encodeIngressSse(protocol, events, { model }) {
  if (protocol === 'openai-chat') {
    const id = makeId('chatcmpl-');
    const created = Math.floor(Date.now() / 1000);
    const makeChunk = (delta, finishReason = null, extra = {}) => ({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...extra,
    });
    yield sseFrame(makeChunk({ role: 'assistant', content: '' }));
    let usage;
    let toolIndex = 0;
    const toolIndexById = new Map();
    const indexFor = (idValue) => {
      if (!toolIndexById.has(idValue)) toolIndexById.set(idValue, toolIndex++);
      return toolIndexById.get(idValue);
    };
    for await (const event of events) {
      if (event.type === 'reasoning-delta' && event.text) {
        yield sseFrame(makeChunk({ reasoning_content: event.text }));
      } else if (event.type === 'text-delta' && event.text) {
        yield sseFrame(makeChunk({ content: event.text }));
      } else if (event.type === 'tool-start') {
        const idx = indexFor(event.id);
        yield sseFrame(makeChunk({ tool_calls: [{ index: idx, id: event.id, type: 'function', function: { name: event.name, arguments: '' } }] }));
      } else if (event.type === 'tool-delta' && event.argumentsDelta) {
        yield sseFrame(makeChunk({ tool_calls: [{ index: indexFor(event.id), function: { arguments: event.argumentsDelta } }] }));
      } else if (event.type === 'usage') {
        usage = event.usage;
      } else if (event.type === 'finish') {
        yield sseFrame(makeChunk({}, mapOpenAIFinish(event.reason)));
        if (usage) yield sseFrame({ ...makeChunk({}), choices: [], usage: openAiUsageFromCanonical(usage) });
        yield sseFrame('[DONE]');
        return;
      } else if (event.type === 'error') {
        yield sseFrame(errorPayload('openai-chat', {
          status: event.failure?.status,
          code: event.failure?.code,
          message: event.failure?.message || '上游流失败',
        }));
        yield sseFrame('[DONE]');
        return;
      }
    }
    // The engine is expected to emit finish/error; keep the stream well-formed if it does not.
    yield sseFrame(makeChunk({}, 'stop'));
    yield sseFrame('[DONE]');
    return;
  }

  if (protocol === 'anthropic-messages') {
    const messageId = makeId('msg_');
    yield sseFrame({
      type: 'message_start',
      message: {
        id: messageId,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    }, 'message_start');
    let blockIndex = 0;
    let current = null; // { kind: 'text' | 'thinking', index }
    let usage;
    const toolBuffer = new Map();
    const toolOrder = [];
    function* closeCurrent() {
      if (!current) return;
      yield sseFrame({ type: 'content_block_stop', index: current.index }, 'content_block_stop');
      current = null;
    }
    function* ensure(kind) {
      if (current?.kind === kind) return;
      yield* closeCurrent();
      current = { kind, index: blockIndex++ };
      const contentBlock = kind === 'thinking' ? { type: 'thinking', thinking: '', signature: '' } : { type: 'text', text: '' };
      yield sseFrame({ type: 'content_block_start', index: current.index, content_block: contentBlock }, 'content_block_start');
    }
    for await (const event of events) {
      if (event.type === 'reasoning-delta' && event.text) {
        yield* ensure('thinking');
        yield sseFrame({ type: 'content_block_delta', index: current.index, delta: { type: 'thinking_delta', thinking: event.text } }, 'content_block_delta');
      } else if (event.type === 'reasoning-signature' && event.signature) {
        if (current?.kind === 'thinking') {
          yield sseFrame({ type: 'content_block_delta', index: current.index, delta: { type: 'signature_delta', signature: event.signature } }, 'content_block_delta');
        }
      } else if (event.type === 'text-delta' && event.text) {
        yield* ensure('text');
        yield sseFrame({ type: 'content_block_delta', index: current.index, delta: { type: 'text_delta', text: event.text } }, 'content_block_delta');
      } else if (event.type === 'tool-start') {
        const entry = { id: event.id, name: event.name || '', arguments: '' };
        toolBuffer.set(event.id, entry);
        toolOrder.push(entry);
      } else if (event.type === 'tool-delta') {
        const entry = toolBuffer.get(event.id);
        if (entry) entry.arguments += event.argumentsDelta || '';
      } else if (event.type === 'usage') {
        usage = event.usage;
      } else if (event.type === 'finish') {
        yield* closeCurrent();
        for (const entry of toolOrder) {
          const index = blockIndex++;
          yield sseFrame({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: entry.id, name: entry.name, input: {} } }, 'content_block_start');
          if (entry.arguments) {
            yield sseFrame({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: entry.arguments } }, 'content_block_delta');
          }
          yield sseFrame({ type: 'content_block_stop', index }, 'content_block_stop');
        }
        yield sseFrame({
          type: 'message_delta',
          delta: { stop_reason: mapAnthropicFinish(event.reason), stop_sequence: null },
          usage: anthropicUsageFromCanonical(usage || { inputTokens: 0, outputTokens: 0 }),
        }, 'message_delta');
        yield sseFrame({ type: 'message_stop' }, 'message_stop');
        return;
      } else if (event.type === 'error') {
        yield* closeCurrent();
        yield sseFrame(errorPayload('anthropic-messages', {
          status: event.failure?.status,
          code: event.failure?.code,
          message: event.failure?.message || '上游流失败',
        }), 'error');
        return;
      }
    }
    yield* closeCurrent();
    yield sseFrame({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 0 } }, 'message_delta');
    yield sseFrame({ type: 'message_stop' }, 'message_stop');
    return;
  }
  throw new Error(`不支持的入口协议：${protocol}`);
}
