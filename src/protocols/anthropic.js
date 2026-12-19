import {
  PoolError,
  anthropicUsageFromCanonical,
  imageFromDataUrl,
  makeId,
  normalizeUsage,
} from './common.js';
import { readSse } from './sse.js';
import { headerOf, readResponseText } from '../upstream-http.js';
import { isPlainObject } from '../util.js';

function textFromBlocks(content, separator = '') {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (typeof block === 'string') return block;
      if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') return block.text;
      return '';
    })
    .filter((text) => text !== '')
    .join(separator);
}

function parseAnthropicImage(block) {
  const source = block?.source;
  if (!isPlainObject(source)) return undefined;
  if (source.type === 'base64' && typeof source.data === 'string') {
    return { type: 'image', mediaType: source.media_type || 'image/png', data: source.data };
  }
  if (source.type === 'url' && typeof source.url === 'string') {
    return { type: 'image', ...imageFromDataUrl(source.url) };
  }
  return undefined;
}

function flattenToolResultContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : String(content);
  return content
    .map((block) => {
      if (typeof block === 'string') return block;
      if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') return block.text;
      if (isPlainObject(block) && block.type === 'image') return '[image omitted in tool result]';
      return '';
    })
    .join('\n');
}

function effortFromThinking(body) {
  if (typeof body?.output_config?.effort === 'string' && body.output_config.effort) {
    return body.output_config.effort;
  }
  const thinking = body?.thinking;
  if (!isPlainObject(thinking)) return undefined;
  if (thinking.type === 'disabled') return 'off';
  if (thinking.type === 'enabled') {
    const budget = Number(thinking.budget_tokens);
    if (!Number.isFinite(budget) || budget <= 0) return 'medium';
    if (budget <= 2048) return 'low';
    if (budget <= 4096) return 'medium';
    if (budget <= 8192) return 'high';
    return 'max';
  }
  return undefined;
}

function parseAnthropicToolChoice(value) {
  if (!isPlainObject(value)) return undefined;
  switch (value.type) {
    case 'auto': return 'auto';
    case 'none': return 'none';
    case 'any': return 'required';
    case 'tool': return typeof value.name === 'string' && value.name ? { type: 'tool', name: value.name } : undefined;
    default: return undefined;
  }
}

/** Parse an Anthropic Messages body into the canonical request IR. */
export function parseAnthropicRequest(body) {
  if (!isPlainObject(body)) throw new PoolError('请求体必须是 JSON 对象', 'INVALID_REQUEST', { status: 400 });
  const model = typeof body.model === 'string' ? body.model.trim() : '';
  if (!model) throw new PoolError('缺少 model 字段', 'INVALID_REQUEST', { status: 400 });
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new PoolError('messages 必须是非空数组', 'INVALID_REQUEST', { status: 400 });
  }
  const canonical = {
    model,
    system: textFromBlocks(body.system, '\n\n'),
    messages: [],
    tools: [],
    stream: body.stream === true,
  };
  for (const [index, msg] of body.messages.entries()) {
    if (!isPlainObject(msg)) throw new PoolError(`messages[${index}] 不是对象`, 'INVALID_REQUEST', { status: 400 });
    const role = msg.role;
    if (role === 'user') {
      const parts = [];
      const toolMessages = [];
      if (typeof msg.content === 'string') {
        if (msg.content) parts.push({ type: 'text', text: msg.content });
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!isPlainObject(block)) continue;
          if (block.type === 'text' && typeof block.text === 'string') {
            if (block.text) parts.push({ type: 'text', text: block.text });
          } else if (block.type === 'image') {
            const image = parseAnthropicImage(block);
            if (image) parts.push(image);
          } else if (block.type === 'tool_result') {
            const callId = block.tool_use_id || block.toolUseId;
            if (typeof callId !== 'string' || !callId) {
              throw new PoolError(`messages[${index}] 的 tool_result 缺少 tool_use_id`, 'INVALID_REQUEST', { status: 400 });
            }
            toolMessages.push({
              role: 'tool',
              tool_call_id: callId,
              content: flattenToolResultContent(block.content),
              ...(block.is_error === true ? { isError: true } : {}),
            });
          }
        }
      }
      canonical.messages.push(...toolMessages);
      if (parts.length) canonical.messages.push({ role: 'user', content: parts });
    } else if (role === 'assistant') {
      const parts = [];
      if (typeof msg.content === 'string') {
        if (msg.content) parts.push({ type: 'text', text: msg.content });
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!isPlainObject(block)) continue;
          if (block.type === 'thinking' && typeof block.thinking === 'string') {
            if (block.thinking) {
              parts.push({
                type: 'reasoning',
                text: block.thinking,
                ...(typeof block.signature === 'string' && block.signature ? { signature: block.signature } : {}),
              });
            }
          } else if (block.type === 'text' && typeof block.text === 'string') {
            if (block.text) parts.push({ type: 'text', text: block.text });
          } else if (block.type === 'tool_use') {
            const name = typeof block.name === 'string' ? block.name : '';
            if (!name) continue;
            parts.push({
              type: 'tool_use',
              id: typeof block.id === 'string' && block.id ? block.id : makeId('toolu_'),
              name,
              arguments: JSON.stringify(block.input ?? {}),
            });
          }
        }
      }
      if (parts.length) canonical.messages.push({ role: 'assistant', content: parts });
    } else {
      throw new PoolError(`不支持的 message role：${String(role)}`, 'INVALID_REQUEST', { status: 400 });
    }
  }
  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      if (!isPlainObject(tool)) continue;
      const name = typeof tool.name === 'string' ? tool.name.trim() : '';
      if (!name) continue;
      canonical.tools.push({
        name,
        description: typeof tool.description === 'string' ? tool.description : '',
        parameters: isPlainObject(tool.input_schema) ? tool.input_schema : { type: 'object', properties: {} },
      });
    }
  }
  const choice = parseAnthropicToolChoice(body.tool_choice);
  if (choice !== undefined) canonical.tool_choice = choice;
  if (typeof body.temperature === 'number' && Number.isFinite(body.temperature)) canonical.temperature = body.temperature;
  if (typeof body.max_tokens === 'number' && Number.isFinite(body.max_tokens) && body.max_tokens > 0) {
    canonical.maxTokens = Math.round(body.max_tokens);
  }
  if (Array.isArray(body.stop_sequences)) {
    const stop = body.stop_sequences.filter((item) => typeof item === 'string' && item);
    if (stop.length) canonical.stop = stop;
  }
  const effort = effortFromThinking(body);
  if (effort) canonical.reasoningEffort = effort;
  return canonical;
}

const THINKING_BUDGETS = {
  minimal: 1024,
  low: 2048,
  medium: 4096,
  high: 8192,
  xhigh: 12288,
  max: 16384,
};

function parseToolArguments(raw, toolName) {
  if (isPlainObject(raw)) return raw;
  if (raw === undefined || raw === null || raw === '') return {};
  if (typeof raw !== 'string') {
    throw new PoolError(`工具 ${toolName || ''} 的参数不是 JSON 对象`, 'INVALID_TOOL_ARGUMENTS', { status: 400 });
  }
  try {
    const parsed = JSON.parse(raw);
    if (isPlainObject(parsed)) return parsed;
  } catch {
    // fall through
  }
  throw new PoolError(`工具 ${toolName || ''} 的参数不是合法 JSON 对象`, 'INVALID_TOOL_ARGUMENTS', { status: 400 });
}

/**
 * Serialize canonical request IR to an Anthropic Messages body.
 * Unsigned reasoning blocks are omitted (Anthropic rejects thinking without a
 * valid signature); signed blocks from prior turns are replayed verbatim.
 */
export function buildAnthropicRequest(canonical, {
  model = canonical.model,
  stream = canonical.stream === true,
  allowThinking = true,
  defaultMaxTokens = 8192,
  extraBody,
  targetContainerId,
  targetUpstreamId,
} = {}) {
  const messages = [];
  let reasoningHistoryIncomplete = false;
  const matchesTarget = (source) => isPlainObject(source)
    && source.containerId === targetContainerId
    && source.upstreamId === targetUpstreamId
    && source.upstreamModel === model
    && source.protocol === 'anthropic-messages';
  const append = (role, blocks) => {
    if (!blocks.length) return;
    const last = messages[messages.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else messages.push({ role, content: [...blocks] });
  };
  for (const msg of canonical.messages) {
    if (msg.role === 'user') {
      const blocks = [];
      for (const part of msg.content) {
        if (part.type === 'text' && part.text) blocks.push({ type: 'text', text: part.text });
        else if (part.type === 'image') {
          let mediaType = part.mediaType;
          let data = part.data;
          if (!data && part.url) {
            const parsed = imageFromDataUrl(part.url);
            if (parsed?.data) {
              mediaType = parsed.mediaType;
              data = parsed.data;
            } else {
              throw new PoolError('Anthropic 上游不支持远程图片 URL，请改用 base64 图片', 'INVALID_REQUEST', { status: 400 });
            }
          }
          if (data) blocks.push({ type: 'image', source: { type: 'base64', media_type: mediaType || 'image/png', data } });
        }
      }
      append('user', blocks);
    } else if (msg.role === 'assistant') {
      const thinking = [];
      const others = [];
      for (const part of msg.content) {
        if (part.type === 'reasoning') {
          if (part.signature && matchesTarget(part.signatureSource)) {
            thinking.push({ type: 'thinking', thinking: part.text, signature: part.signature });
          } else if (part.text || part.signature) {
            // A signature from another container/upstream/model (or a missing
            // one) must not be replayed here. Marking the history incomplete
            // also prevents enabling Extended Thinking against an unsigned
            // tool-use history, which Anthropic would reject.
            reasoningHistoryIncomplete = true;
          }
        } else if (part.type === 'opaque_thinking') {
          if (typeof part.data === 'string' && part.data && matchesTarget(part.signatureSource)) {
            thinking.push({ type: 'redacted_thinking', data: part.data });
          } else if (part.data) {
            reasoningHistoryIncomplete = true;
          }
        } else if (part.type === 'text') {
          if (part.text) others.push({ type: 'text', text: part.text });
        } else if (part.type === 'tool_use') {
          others.push({
            type: 'tool_use',
            id: part.id,
            name: part.name,
            input: parseToolArguments(part.arguments, part.name),
          });
        }
      }
      append('assistant', [...thinking, ...others]);
    } else if (msg.role === 'tool') {
      const blocks = [{
        type: 'tool_result',
        tool_use_id: msg.tool_call_id,
        content: msg.content || ' ',
        ...(msg.isError ? { is_error: true } : {}),
      }];
      append('user', blocks);
    }
  }
  for (const message of messages) {
    if (message.role === 'user') {
      // Anthropic requires every tool_result in a user turn to precede text/images.
      message.content = [
        ...message.content.filter((block) => block.type === 'tool_result'),
        ...message.content.filter((block) => block.type !== 'tool_result'),
      ];
      if (message.content.length === 0) message.content.push({ type: 'text', text: ' ' });
    } else {
      message.content = [
        ...message.content.filter((block) => block.type === 'thinking' || block.type === 'redacted_thinking'),
        ...message.content.filter((block) => block.type !== 'thinking' && block.type !== 'redacted_thinking'),
      ];
      if (message.content.length === 0) message.content.push({ type: 'text', text: ' ' });
    }
  }
  if (messages.length === 0) throw new PoolError('消息列表为空，无法发送给 Anthropic 上游', 'INVALID_REQUEST', { status: 400 });

  // Anthropic only accepts thinking/redacted_thinking blocks while Extended
  // Thinking is enabled. If any reasoning history could not be replayed
  // (mixed sources, stale signature, missing signature), strip every collected
  // thinking block — including ones whose source matched — before disabling
  // the thinking parameter.
  if (reasoningHistoryIncomplete) {
    for (const message of messages) {
      if (message.role !== 'assistant') continue;
      const remaining = message.content.filter((block) => block.type !== 'thinking' && block.type !== 'redacted_thinking');
      message.content = remaining.length ? remaining : [{ type: 'text', text: ' ' }];
    }
  }

  let maxTokens = Number.isInteger(canonical.maxTokens) && canonical.maxTokens > 0 ? canonical.maxTokens : defaultMaxTokens;
  let thinking;
  const effort = canonical.reasoningEffort;
  const thinkingEnabled = allowThinking
    && !reasoningHistoryIncomplete
    && typeof effort === 'string'
    && effort !== 'off'
    && Object.prototype.hasOwnProperty.call(THINKING_BUDGETS, effort);
  if (thinkingEnabled) {
    const budget = THINKING_BUDGETS[effort];
    if (maxTokens <= budget) maxTokens = budget + 4096;
    thinking = { type: 'enabled', budget_tokens: budget };
  }
  const body = {
    model,
    max_tokens: maxTokens,
    messages,
    stream: stream === true,
  };
  if (canonical.system) body.system = canonical.system;
  if (canonical.tools?.length) {
    body.tools = canonical.tools.map((tool) => ({
      name: tool.name,
      description: tool.description || '',
      input_schema: tool.parameters || { type: 'object', properties: {} },
    }));
  }
  if (canonical.tool_choice !== undefined) {
    if (canonical.tool_choice === 'auto') body.tool_choice = { type: 'auto' };
    else if (canonical.tool_choice === 'none') body.tool_choice = { type: 'none' };
    else if (canonical.tool_choice === 'required') body.tool_choice = { type: 'any' };
    else if (canonical.tool_choice?.type === 'tool') body.tool_choice = { type: 'tool', name: canonical.tool_choice.name };
  }
  // Extended thinking rejects an explicit custom temperature on Anthropic.
  if (canonical.temperature !== undefined && !thinkingEnabled) body.temperature = canonical.temperature;
  if (canonical.stop?.length) body.stop_sequences = canonical.stop;
  if (thinking) body.thinking = thinking;
  return { ...(isPlainObject(extraBody) ? extraBody : {}), ...body };
}

export function parseAnthropicUsage(raw) {
  if (!isPlainObject(raw)) return undefined;
  const input = Number(raw.input_tokens ?? 0);
  const output = Number(raw.output_tokens ?? 0);
  const cacheRead = Number(raw.cache_read_input_tokens ?? 0);
  const cacheWrite = Number(raw.cache_creation_input_tokens ?? 0);
  return normalizeUsage({ input, output, cacheRead, cacheWrite });
}

function anthropicErrorType(error) {
  return String(error?.type || error?.error?.type || '').toLowerCase();
}

export function errorFromAnthropic(error) {
  const type = anthropicErrorType(error);
  const message = typeof error?.message === 'string'
    ? error.message
    : typeof error?.error?.message === 'string'
      ? error.error.message
      : 'Anthropic 上游返回错误';
  let code = 'SERVER';
  let status;
  if (type.includes('overloaded') || type.includes('rate_limit')) {
    code = 'RATE_LIMIT';
    status = 429;
  } else if (type.includes('authentication') || type.includes('permission')) {
    code = 'AUTH';
    status = 401;
  } else if (type.includes('not_found')) {
    code = 'HTTP_404';
    status = 404;
  } else if (type.includes('invalid_request')) {
    code = /context|token|too long|max_tokens/iu.test(message) ? 'CONTEXT_WINDOW_EXCEEDED' : 'INVALID_REQUEST';
    status = 400;
  } else if (type.includes('api_error')) {
    code = 'SERVER';
    status = 500;
  }
  return new PoolError(message, code, {
    ...(status === undefined ? {} : { status }),
    retryable: ['RATE_LIMIT', 'SERVER', 'AUTH'].includes(code),
  });
}

function mapStopReason(reason, sawTool) {
  if (reason === 'tool_use') return 'tool-calls';
  if (reason === 'max_tokens' || reason === 'model_context_window_exceeded') return 'max-tokens';
  if (reason === 'end_turn' || reason === 'stop_sequence' || reason === 'pause_turn' || reason === 'refusal') return 'stop';
  return sawTool ? 'tool-calls' : 'stop';
}

export async function* eventsFromAnthropicJson(json) {
  if (!isPlainObject(json)) throw new PoolError('上游返回了非对象 JSON', 'MALFORMED_RESPONSE', { retryable: false });
  if (json.type === 'error' || json.error) throw errorFromAnthropic(json.error || json);
  if (typeof json.id === 'string') yield { type: 'meta', id: json.id, ...(typeof json.model === 'string' ? { model: json.model } : {}) };
  let sawTool = false;
  const content = Array.isArray(json.content) ? json.content : [];
  for (const block of content) {
    if (!isPlainObject(block)) continue;
    if (block.type === 'thinking' && typeof block.thinking === 'string') {
      if (block.thinking) yield { type: 'reasoning-delta', text: block.thinking };
      if (typeof block.signature === 'string' && block.signature) yield { type: 'reasoning-signature', signature: block.signature };
    } else if (block.type === 'redacted_thinking') {
      if (typeof block.data === 'string' && block.data) yield { type: 'opaque-thinking', data: block.data };
    } else if (block.type === 'text' && typeof block.text === 'string') {
      if (block.text) yield { type: 'text-delta', text: block.text };
    } else if (block.type === 'tool_use') {
      sawTool = true;
      const id = typeof block.id === 'string' && block.id ? block.id : makeId('toolu_');
      const name = typeof block.name === 'string' ? block.name : '';
      yield { type: 'tool-start', id, name };
      yield { type: 'tool-delta', id, argumentsDelta: JSON.stringify(block.input ?? {}) };
      yield { type: 'tool-end', id };
    }
  }
  const usage = parseAnthropicUsage(json.usage);
  if (usage) yield { type: 'usage', usage };
  yield { type: 'finish', reason: mapStopReason(json.stop_reason, sawTool), stopReason: json.stop_reason ?? null };
}

export async function* eventsFromAnthropicStream(handle, { signal, text } = {}) {
  let started = false;
  let sawStop = false;
  let stopReason = null;
  let sawTool = false;
  let responseId;
  let model;
  const usage = {
    input_tokens: undefined,
    output_tokens: undefined,
    cache_read_input_tokens: undefined,
    cache_creation_input_tokens: undefined,
  };
  const mergeUsage = (raw) => {
    if (!isPlainObject(raw)) return;
    for (const key of Object.keys(usage)) {
      if (typeof raw[key] === 'number' && Number.isFinite(raw[key])) usage[key] = raw[key];
    }
  };
  const blocks = new Map();

  const frames = text === undefined ? readSse(handle.res) : readSse([text]);
  for await (const frame of frames) {
    if (signal?.aborted) throw new PoolError('请求已取消', 'ABORTED', { retryable: false });
    if (!frame.data) continue;
    let data;
    try {
      data = JSON.parse(frame.data);
    } catch (error) {
      throw new PoolError(`Anthropic 流中包含无效 JSON：${frame.data.slice(0, 120)}`, 'MALFORMED_RESPONSE', { retryable: false, cause: error });
    }
    const type = data.type || frame.event;
    if (type === 'message_start') {
      started = true;
      const message = data.message || {};
      if (typeof message.id === 'string') responseId = message.id;
      if (typeof message.model === 'string') model = message.model;
      mergeUsage(message.usage);
      if (responseId || model) yield { type: 'meta', ...(responseId ? { id: responseId } : {}), ...(model ? { model } : {}) };
      continue;
    }
    if (type === 'content_block_start') {
      const index = Number(data.index ?? 0);
      const block = data.content_block || {};
      if (block.type === 'text') {
        blocks.set(index, { type: 'text' });
        if (typeof block.text === 'string' && block.text) yield { type: 'text-delta', text: block.text };
      } else if (block.type === 'thinking') {
        blocks.set(index, { type: 'thinking' });
        if (typeof block.thinking === 'string' && block.thinking) yield { type: 'reasoning-delta', text: block.thinking };
        if (typeof block.signature === 'string' && block.signature) yield { type: 'reasoning-signature', signature: block.signature };
      } else if (block.type === 'redacted_thinking') {
        blocks.set(index, { type: 'redacted_thinking' });
        if (typeof block.data === 'string' && block.data) yield { type: 'opaque-thinking', data: block.data };
      } else if (block.type === 'tool_use') {
        const id = typeof block.id === 'string' && block.id ? block.id : makeId('toolu_');
        const name = typeof block.name === 'string' ? block.name : '';
        sawTool = true;
        blocks.set(index, { type: 'tool_use', id, name });
        yield { type: 'tool-start', id, name };
        if (isPlainObject(block.input) && Object.keys(block.input).length > 0) {
          yield { type: 'tool-delta', id, argumentsDelta: JSON.stringify(block.input) };
        }
      } else {
        blocks.set(index, { type: String(block.type || 'unknown') });
      }
      continue;
    }
    if (type === 'content_block_delta') {
      const index = Number(data.index ?? 0);
      const delta = data.delta || {};
      const block = blocks.get(index);
      if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
        yield { type: 'text-delta', text: delta.text };
      } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
        yield { type: 'reasoning-delta', text: delta.thinking };
      } else if (delta.type === 'signature_delta' && typeof delta.signature === 'string' && delta.signature) {
        yield { type: 'reasoning-signature', signature: delta.signature };
      } else if (delta.type === 'input_json_delta' && block?.type === 'tool_use') {
        yield { type: 'tool-delta', id: block.id, argumentsDelta: typeof delta.partial_json === 'string' ? delta.partial_json : '' };
      }
      continue;
    }
    if (type === 'content_block_stop') {
      const index = Number(data.index ?? 0);
      const block = blocks.get(index);
      if (block?.type === 'tool_use') yield { type: 'tool-end', id: block.id };
      continue;
    }
    if (type === 'message_delta') {
      if (typeof data.delta?.stop_reason === 'string') stopReason = data.delta.stop_reason;
      mergeUsage(data.usage);
      mergeUsage(data.delta?.usage);
      continue;
    }
    if (type === 'message_stop') {
      sawStop = true;
      break;
    }
    if (type === 'error') {
      throw errorFromAnthropic(data.error || data);
    }
    // ping and future event types are ignored.
  }
  if (handle.wasAborted()) throw new PoolError('请求已取消', 'ABORTED', { retryable: false });
  if (handle.wasTimedOut()) throw new PoolError('Anthropic 上游流空闲超时', 'TIMEOUT', { retryable: true });
  if (!started || (!sawStop && !stopReason)) {
    throw new PoolError('Anthropic 上游流在完成前中断', 'STREAM_CLOSED', { retryable: true });
  }
  if (Object.values(usage).some((value) => typeof value === 'number')) {
    yield { type: 'usage', usage: parseAnthropicUsage(usage) };
  }
  yield { type: 'finish', reason: mapStopReason(stopReason, sawTool), stopReason };
}

export async function* eventsFromAnthropicResponse(handle, { signal } = {}) {
  const contentType = String(headerOf(handle.headers, 'content-type') || '').toLowerCase();
  if (contentType.includes('text/event-stream')) {
    yield* eventsFromAnthropicStream(handle, { signal });
    return;
  }
  if (contentType.includes('application/json') || contentType.includes('+json') || !contentType) {
    const text = await readResponseText(handle.res, 64 * 1024 * 1024);
    if (handle.wasAborted()) throw new PoolError('请求已取消', 'ABORTED', { retryable: false });
    if (handle.wasTimedOut()) throw new PoolError('Anthropic 上游响应超时', 'TIMEOUT', { retryable: true });
    if (/^(?:data:|event:|:|id:|retry:)/mu.test(text.trimStart())) {
      yield* eventsFromAnthropicStream(handle, { signal, text });
      return;
    }
    let json;
    try {
      json = JSON.parse(text);
    } catch (error) {
      throw new PoolError('Anthropic 上游返回了无法解析的 JSON', 'MALFORMED_RESPONSE', { retryable: false, cause: error });
    }
    yield* eventsFromAnthropicJson(json);
    return;
  }
  {
    const text = await readResponseText(handle.res, 64 * 1024 * 1024);
    if (handle.wasAborted()) throw new PoolError('请求已取消', 'ABORTED', { retryable: false });
    if (handle.wasTimedOut()) throw new PoolError('Anthropic 上游响应超时', 'TIMEOUT', { retryable: true });
    if (/^(?:data:|event:|:|id:|retry:)/mu.test(text.trimStart())) {
      yield* eventsFromAnthropicStream(handle, { signal, text });
      return;
    }
    let json;
    try {
      json = JSON.parse(text);
    } catch (error) {
      throw new PoolError(`Anthropic 上游返回了不支持的 Content-Type（${contentType}）且内容不是 JSON`, 'MALFORMED_RESPONSE', { retryable: false, cause: error });
    }
    yield* eventsFromAnthropicJson(json);
  }
}

export { anthropicUsageFromCanonical };
