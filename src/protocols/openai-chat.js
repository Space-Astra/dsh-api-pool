import {
  PoolError,
  dataUrlFor,
  imageFromDataUrl,
  makeId,
  normalizeUsage,
} from './common.js';
import { readSse } from './sse.js';
import { headerOf, readResponseText } from '../upstream-http.js';
import { isPlainObject } from '../util.js';

export function textFromOpenAIContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const pieces = [];
  for (const part of content) {
    if (typeof part === 'string') pieces.push(part);
    else if (part && typeof part === 'object' && (part.type === 'text' || part.type === 'input_text') && typeof part.text === 'string') {
      pieces.push(part.text);
    }
  }
  return pieces.join('');
}

function parseOpenAIUserContent(content) {
  if (typeof content === 'string') {
    return content === '' ? [] : [{ type: 'text', text: content }];
  }
  if (!Array.isArray(content)) return [];
  const parts = [];
  for (const part of content) {
    if (typeof part === 'string') {
      if (part) parts.push({ type: 'text', text: part });
      continue;
    }
    if (!isPlainObject(part)) continue;
    if ((part.type === 'text' || part.type === 'input_text') && typeof part.text === 'string') {
      if (part.text) parts.push({ type: 'text', text: part.text });
    } else if (part.type === 'image_url') {
      const raw = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      const image = imageFromDataUrl(raw);
      if (image) parts.push({ type: 'image', ...image, ...(part.image_url?.detail ? { detail: part.image_url.detail } : {}) });
    }
  }
  return parts;
}

function parseToolChoice(value) {
  if (value === 'auto' || value === 'none' || value === 'required') return value;
  if (!isPlainObject(value)) return undefined;
  const name = value.function?.name ?? value.name ?? (value.type === 'tool' ? value.name : undefined);
  if (typeof name === 'string' && name) return { type: 'tool', name };
  return undefined;
}

function parseTools(tools) {
  if (!Array.isArray(tools)) return [];
  const out = [];
  for (const tool of tools) {
    if (!isPlainObject(tool)) continue;
    const fn = isPlainObject(tool.function) ? tool.function : tool;
    const name = typeof fn.name === 'string' ? fn.name.trim() : '';
    if (!name) continue;
    out.push({
      name,
      description: typeof fn.description === 'string' ? fn.description : '',
      parameters: isPlainObject(fn.parameters) ? fn.parameters : { type: 'object', properties: {} },
    });
  }
  return out;
}

function parseStop(stop) {
  if (typeof stop === 'string' && stop) return [stop];
  if (Array.isArray(stop)) {
    const list = stop.filter((item) => typeof item === 'string' && item);
    return list.length ? list : undefined;
  }
  return undefined;
}

/** Parse an OpenAI Chat Completions body into the canonical request IR. */
export function parseChatRequest(body) {
  if (!isPlainObject(body)) throw new PoolError('请求体必须是 JSON 对象', 'INVALID_REQUEST', { status: 400 });
  const model = typeof body.model === 'string' ? body.model.trim() : '';
  if (!model) throw new PoolError('缺少 model 字段', 'INVALID_REQUEST', { status: 400 });
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new PoolError('messages 必须是非空数组', 'INVALID_REQUEST', { status: 400 });
  }
  if (body.n !== undefined && Number(body.n) !== 1) {
    throw new PoolError('API 容器池只支持 n=1', 'INVALID_REQUEST', { status: 400 });
  }
  const canonical = {
    model,
    system: '',
    messages: [],
    tools: parseTools(body.tools),
    stream: body.stream === true,
  };
  const systemTexts = [];
  for (const [index, msg] of body.messages.entries()) {
    if (!isPlainObject(msg)) throw new PoolError(`messages[${index}] 不是对象`, 'INVALID_REQUEST', { status: 400 });
    const role = msg.role;
    if (role === 'system' || role === 'developer') {
      const text = textFromOpenAIContent(msg.content);
      if (text) systemTexts.push(text);
    } else if (role === 'user') {
      const parts = parseOpenAIUserContent(msg.content);
      if (parts.length) canonical.messages.push({ role: 'user', content: parts });
    } else if (role === 'assistant') {
      const parts = [];
      const reasoning = typeof msg.reasoning_content === 'string'
        ? msg.reasoning_content
        : typeof msg.reasoning === 'string'
          ? msg.reasoning
          : typeof msg.thinking === 'string' ? msg.thinking : '';
      if (reasoning) parts.push({ type: 'reasoning', text: reasoning });
      const text = textFromOpenAIContent(msg.content);
      if (text) parts.push({ type: 'text', text });
      const calls = Array.isArray(msg.tool_calls) ? [...msg.tool_calls] : [];
      if (isPlainObject(msg.function_call)) calls.push({ function: msg.function_call, id: msg.tool_call_id });
      for (const call of calls) {
        if (!isPlainObject(call)) continue;
        const fn = isPlainObject(call.function) ? call.function : call;
        const name = typeof fn.name === 'string' ? fn.name : '';
        if (!name) continue;
        const rawArgs = fn.arguments;
        const args = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? {});
        parts.push({ type: 'tool_use', id: typeof call.id === 'string' && call.id ? call.id : makeId('call_'), name, arguments: args || '{}' });
      }
      if (parts.length) canonical.messages.push({ role: 'assistant', content: parts });
    } else if (role === 'tool') {
      const callId = msg.tool_call_id || msg.toolCallId;
      if (typeof callId !== 'string' || !callId) {
        throw new PoolError(`messages[${index}] 是 tool 消息但缺少 tool_call_id`, 'INVALID_REQUEST', { status: 400 });
      }
      canonical.messages.push({
        role: 'tool',
        tool_call_id: callId,
        ...(typeof msg.name === 'string' && msg.name ? { name: msg.name } : {}),
        content: textFromOpenAIContent(msg.content),
      });
    } else {
      throw new PoolError(`不支持的 message role：${String(role)}`, 'INVALID_REQUEST', { status: 400 });
    }
  }
  canonical.system = systemTexts.join('\n\n');
  if (isPlainObject(body.tool_choice) || typeof body.tool_choice === 'string') {
    const choice = parseToolChoice(body.tool_choice);
    if (choice !== undefined) canonical.tool_choice = choice;
  }
  if (typeof body.temperature === 'number' && Number.isFinite(body.temperature)) canonical.temperature = body.temperature;
  const maxTokens = body.max_completion_tokens ?? body.max_tokens;
  if (typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0) canonical.maxTokens = Math.round(maxTokens);
  const stop = parseStop(body.stop);
  if (stop) canonical.stop = stop;
  const effort = typeof body.reasoning_effort === 'string'
    ? body.reasoning_effort
    : isPlainObject(body.reasoning) && typeof body.reasoning.effort === 'string'
      ? body.reasoning.effort
      : undefined;
  if (effort) canonical.reasoningEffort = effort;
  return canonical;
}

function buildOpenAIMessages(canonical, { echoReasoning = true } = {}) {
  const messages = [];
  if (canonical.system) messages.push({ role: 'system', content: canonical.system });
  for (const msg of canonical.messages) {
    if (msg.role === 'user') {
      const images = msg.content.filter((part) => part.type === 'image');
      const texts = msg.content.filter((part) => part.type === 'text').map((part) => part.text);
      if (images.length === 0) {
        const text = texts.join('\n');
        if (text) messages.push({ role: 'user', content: text });
      } else {
        const content = [];
        for (const part of msg.content) {
          if (part.type === 'text') {
            if (part.text) content.push({ type: 'text', text: part.text });
          } else if (part.type === 'image') {
            content.push({
              type: 'image_url',
              image_url: { url: dataUrlFor(part), ...(part.detail ? { detail: part.detail } : {}) },
            });
          }
        }
        if (content.length) messages.push({ role: 'user', content });
      }
    } else if (msg.role === 'assistant') {
      const reasoning = msg.content.filter((part) => part.type === 'reasoning').map((part) => part.text).join('\n');
      const text = msg.content.filter((part) => part.type === 'text').map((part) => part.text).join('');
      const toolCalls = msg.content.filter((part) => part.type === 'tool_use');
      if (!text && toolCalls.length === 0) continue;
      const out = { role: 'assistant', content: text || null };
      if (echoReasoning && reasoning) out.reasoning_content = reasoning;
      if (toolCalls.length) {
        out.tool_calls = toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.arguments || '{}' },
        }));
      }
      messages.push(out);
    } else if (msg.role === 'tool') {
      const text = typeof msg.content === 'string'
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n')
          : String(msg.content ?? '');
      messages.push({
        role: 'tool',
        tool_call_id: msg.tool_call_id,
        content: text || ' ',
        ...(msg.name ? { name: msg.name } : {}),
      });
    }
  }
  return messages;
}

export function buildChatRequest(canonical, {
  model = canonical.model,
  stream = canonical.stream === true,
  echoReasoning = true,
  maxTokensField = 'auto',
  extraBody,
} = {}) {
  const body = {};
  const useCompletion = maxTokensField === 'max_completion_tokens';
  body.model = model;
  body.messages = buildOpenAIMessages(canonical, { echoReasoning });
  if (canonical.tools?.length) {
    body.tools = canonical.tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description || '',
        parameters: tool.parameters || { type: 'object', properties: {} },
      },
    }));
  }
  if (canonical.tool_choice !== undefined) {
    if (typeof canonical.tool_choice === 'string') body.tool_choice = canonical.tool_choice;
    else if (canonical.tool_choice?.type === 'tool') {
      body.tool_choice = { type: 'function', function: { name: canonical.tool_choice.name } };
    }
  }
  if (canonical.temperature !== undefined) body.temperature = canonical.temperature;
  if (canonical.maxTokens !== undefined) {
    if (useCompletion) body.max_completion_tokens = canonical.maxTokens;
    else body.max_tokens = canonical.maxTokens;
  }
  if (canonical.stop?.length) body.stop = canonical.stop;
  if (canonical.reasoningEffort && canonical.reasoningEffort !== 'off') {
    // DSH's top level is "max"; OpenAI-compatible gateways that expose the top
    // tier spell it "xhigh". Existing "xhigh" callers pass through unchanged.
    body.reasoning_effort = canonical.reasoningEffort === 'max' ? 'xhigh' : canonical.reasoningEffort;
  }
  body.stream = stream === true;
  return { ...(isPlainObject(extraBody) ? extraBody : {}), ...body };
}

export function parseOpenAIUsage(raw) {
  if (!isPlainObject(raw)) return undefined;
  const prompt = Number(raw.prompt_tokens ?? raw.input_tokens ?? 0);
  const completion = Number(raw.completion_tokens ?? raw.output_tokens ?? 0);
  const cached = Number(raw.prompt_tokens_details?.cached_tokens ?? raw.prompt_cache_hit_tokens ?? raw.cache_read_input_tokens ?? 0);
  const reasoning = Number(raw.completion_tokens_details?.reasoning_tokens ?? raw.reasoning_tokens ?? 0);
  const total = Number(raw.total_tokens);
  return normalizeUsage({
    input: Math.max(0, prompt - (Number.isFinite(cached) ? cached : 0)),
    output: completion,
    cacheRead: cached,
    reasoning,
    ...(Number.isFinite(total) && total > 0 ? { total } : {}),
  });
}

function openAIErrorMessage(error) {
  if (typeof error === 'string') return error;
  if (!isPlainObject(error)) return '上游返回错误';
  if (typeof error.error?.message === 'string') return error.error.message;
  if (typeof error.message === 'string') return error.message;
  return '上游返回错误';
}

function errorCodeFromType(error, status) {
  const code = String(error?.code || error?.type || '').toLowerCase();
  if (code.includes('rate_limit') || status === 429) return 'RATE_LIMIT';
  if (code.includes('insufficient_quota') || code.includes('quota') || status === 402) return 'QUOTA';
  if (code.includes('invalid_api_key') || code.includes('authentication') || status === 401 || status === 403) return 'AUTH';
  if (code.includes('context_length') || code.includes('max_tokens')) return 'CONTEXT_WINDOW_EXCEEDED';
  if (code.includes('invalid_request')) return 'INVALID_REQUEST';
  if (status && status >= 500 || code.includes('server_error')) return 'SERVER';
  return status ? `HTTP_${String(status)}` : 'SERVER';
}

export function errorFromOpenAI(error, status) {
  const message = openAIErrorMessage(error);
  const code = errorCodeFromType(error, status);
  return new PoolError(message, code, {
    ...(status === undefined ? {} : { status }),
    retryable: status === undefined ? false : [401, 402, 403, 404, 408, 409, 425, 429, 500, 502, 503, 504, 529].includes(status),
  });
}

function mapFinishReason(reason) {
  if (reason === 'tool_calls' || reason === 'function_call') return 'tool-calls';
  if (reason === 'length' || reason === 'max_tokens') return 'max-tokens';
  return 'stop';
}

function collectOpenAIText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '')).join('');
}

function reasoningFromDelta(delta) {
  if (typeof delta?.reasoning_content === 'string' && delta.reasoning_content) return delta.reasoning_content;
  if (typeof delta?.reasoning === 'string' && delta.reasoning) return delta.reasoning;
  if (Array.isArray(delta?.reasoning_details)) {
    const text = delta.reasoning_details
      .map((item) => (typeof item?.text === 'string' ? item.text : typeof item?.summary === 'string' ? item.summary : ''))
      .join('');
    if (text) return text;
  }
  if (typeof delta?.thinking === 'string' && delta.thinking) return delta.thinking;
  return '';
}

export async function* eventsFromOpenAIJson(json) {
  if (!isPlainObject(json)) throw new PoolError('上游返回了非对象 JSON', 'MALFORMED_RESPONSE', { retryable: false });
  if (json.error) throw errorFromOpenAI(json.error);
  const choice = Array.isArray(json.choices) ? json.choices[0] : undefined;
  const message = choice?.message || {};
  if (typeof json.id === 'string') yield { type: 'meta', id: json.id, ...(typeof json.model === 'string' ? { model: json.model } : {}) };
  const reasoning = reasoningFromDelta(message);
  if (reasoning) yield { type: 'reasoning-delta', text: reasoning };
  const text = collectOpenAIText(message.content);
  if (text) yield { type: 'text-delta', text };
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      const fn = call?.function || call;
      const id = typeof call?.id === 'string' && call.id ? call.id : makeId('call_');
      const name = typeof fn?.name === 'string' ? fn.name : '';
      const args = typeof fn?.arguments === 'string' ? fn.arguments : JSON.stringify(fn?.arguments ?? {});
      yield { type: 'tool-start', id, name };
      if (args) yield { type: 'tool-delta', id, argumentsDelta: args };
      yield { type: 'tool-end', id };
    }
  }
  const usage = parseOpenAIUsage(json.usage);
  if (usage) yield { type: 'usage', usage };
  yield { type: 'finish', reason: mapFinishReason(choice?.finish_reason), stopReason: choice?.finish_reason ?? null };
}

export async function* eventsFromOpenAIStream(handle, { signal, text } = {}) {
  let finishReason = null;
  let sawDone = false;
  let metaYielded = false;
  const toolByIndex = new Map();
  const toolOrder = [];

  const ensureTool = (tc, index) => {
    let entry = toolByIndex.get(index);
    if (!entry) {
      entry = {
        id: typeof tc?.id === 'string' && tc.id ? tc.id : makeId('call_'),
        name: typeof tc?.function?.name === 'string' ? tc.function.name : typeof tc?.name === 'string' ? tc.name : '',
        started: false,
        pendingArgs: '',
      };
      toolByIndex.set(index, entry);
      toolOrder.push(entry);
    } else {
      if (!entry.started && typeof tc?.id === 'string' && tc.id) entry.id = tc.id;
      if (!entry.started && typeof tc?.function?.name === 'string' && tc.function.name) entry.name = tc.function.name;
    }
    return entry;
  };

  const frames = text === undefined ? readSse(handle.res) : readSse([text]);
  for await (const frame of frames) {
    if (signal?.aborted) throw new PoolError('请求已取消', 'ABORTED', { retryable: false });
    if (!frame.data) continue;
    if (frame.data.trim() === '[DONE]') {
      sawDone = true;
      break;
    }
    let chunk;
    try {
      chunk = JSON.parse(frame.data);
    } catch (error) {
      throw new PoolError(`上游流中包含无效 JSON：${frame.data.slice(0, 120)}`, 'MALFORMED_RESPONSE', { retryable: false, cause: error });
    }
    if (chunk?.error) throw errorFromOpenAI(chunk.error);
    if (!metaYielded && typeof chunk?.id === 'string') {
      metaYielded = true;
      yield { type: 'meta', id: chunk.id, ...(typeof chunk.model === 'string' ? { model: chunk.model } : {}) };
    }
    const usage = parseOpenAIUsage(chunk?.usage);
    if (usage) {
      yield { type: 'usage', usage };
    }
    const choice = Array.isArray(chunk?.choices) ? (chunk.choices.find((c) => c && (c.index === 0 || c.index === undefined)) || chunk.choices[0]) : undefined;
    if (!choice) continue;
    const delta = choice.delta || choice.message || {};
    const reasoning = reasoningFromDelta(delta);
    if (reasoning) yield { type: 'reasoning-delta', text: reasoning };
    const text = collectOpenAIText(delta.content);
    if (text) yield { type: 'text-delta', text };
    if (Array.isArray(delta.tool_calls)) {
      for (const [position, tc] of delta.tool_calls.entries()) {
        if (!isPlainObject(tc)) continue;
        const index = Number.isInteger(tc.index) ? tc.index : position;
        const entry = ensureTool(tc, index);
        if (!entry.started && entry.name) {
          entry.started = true;
          yield { type: 'tool-start', id: entry.id, name: entry.name };
          if (entry.pendingArgs) {
            yield { type: 'tool-delta', id: entry.id, argumentsDelta: entry.pendingArgs };
            entry.pendingArgs = '';
          }
        }
        const fragment = tc.function?.arguments;
        if (typeof fragment === 'string' && fragment) {
          if (entry.started) yield { type: 'tool-delta', id: entry.id, argumentsDelta: fragment };
          else entry.pendingArgs += fragment;
        }
      }
    }
    if (typeof choice.finish_reason === 'string' && choice.finish_reason) finishReason = choice.finish_reason;
  }

  if (handle.wasAborted()) throw new PoolError('请求已取消', 'ABORTED', { retryable: false });
  if (handle.wasTimedOut()) throw new PoolError('上游流空闲超时', 'TIMEOUT', { retryable: true });
  if (!finishReason && !sawDone) {
    throw new PoolError('上游流在完成前中断', 'STREAM_CLOSED', { retryable: true });
  }
  for (const entry of toolOrder) {
    if (!entry.name) {
      if (entry.pendingArgs) throw new PoolError('上游返回了缺少函数名的工具调用', 'MALFORMED_RESPONSE', { retryable: false });
      continue;
    }
    if (!entry.started) {
      entry.started = true;
      yield { type: 'tool-start', id: entry.id, name: entry.name };
      if (entry.pendingArgs) yield { type: 'tool-delta', id: entry.id, argumentsDelta: entry.pendingArgs };
    }
    yield { type: 'tool-end', id: entry.id };
  }
  const reason = finishReason ? mapFinishReason(finishReason) : toolOrder.length > 0 ? 'tool-calls' : 'stop';
  yield { type: 'finish', reason, stopReason: finishReason };
}

export async function* eventsFromOpenAIResponse(handle, { signal } = {}) {
  const contentType = String(headerOf(handle.headers, 'content-type') || '').toLowerCase();
  if (contentType.includes('text/event-stream')) {
    yield* eventsFromOpenAIStream(handle, { signal });
    return;
  }
  if (contentType.includes('application/json') || contentType.includes('+json') || !contentType) {
    const text = await readResponseText(handle.res, 64 * 1024 * 1024);
    if (handle.wasAborted()) throw new PoolError('请求已取消', 'ABORTED', { retryable: false });
    if (handle.wasTimedOut()) throw new PoolError('上游响应超时', 'TIMEOUT', { retryable: true });
    if (/^(?:data:|event:|:|id:|retry:)/mu.test(text.trimStart())) {
      yield* eventsFromOpenAIStream(handle, { signal, text });
      return;
    }
    let json;
    try {
      json = JSON.parse(text);
    } catch (error) {
      throw new PoolError('上游返回了无法解析的 JSON', 'MALFORMED_RESPONSE', { retryable: false, cause: error });
    }
    yield* eventsFromOpenAIJson(json);
    return;
  }
  // Unknown/mislabeled content type: read the body and detect SSE vs JSON.
  {
    const text = await readResponseText(handle.res, 64 * 1024 * 1024);
    if (handle.wasAborted()) throw new PoolError('请求已取消', 'ABORTED', { retryable: false });
    if (handle.wasTimedOut()) throw new PoolError('上游响应超时', 'TIMEOUT', { retryable: true });
    if (/^(?:data:|event:|:|id:|retry:)/mu.test(text.trimStart())) {
      yield* eventsFromOpenAIStream(handle, { signal, text });
      return;
    }
    let json;
    try {
      json = JSON.parse(text);
    } catch (error) {
      throw new PoolError(`上游返回了不支持的 Content-Type（${contentType}）且内容不是 JSON`, 'MALFORMED_RESPONSE', { retryable: false, cause: error });
    }
    yield* eventsFromOpenAIJson(json);
  }
}
