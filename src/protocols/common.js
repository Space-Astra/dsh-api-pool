import crypto from 'node:crypto';
import { isPlainObject } from '../util.js';

const RETRYABLE_STATUSES = new Set([301, 302, 303, 307, 308, 401, 402, 403, 404, 405, 408, 409, 425, 429, 500, 501, 502, 503, 504, 505, 520, 521, 522, 523, 524, 529]);

export class PoolError extends Error {
  constructor(message, code = 'POOL_ERROR', options = {}) {
    super(String(message || 'API 池请求失败'));
    this.name = 'PoolError';
    this.code = code;
    this.status = options.status;
    this.retryable = options.retryable === true;
    this.providerRetryAfterMs = options.providerRetryAfterMs;
    this.requestId = options.requestId;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

export function failureFromError(error, signal) {
  if (signal?.aborted || error?.code === 'ABORTED' || error?.name === 'AbortError') {
    return { message: '请求已取消', code: 'ABORTED', retryable: false };
  }
  if (error instanceof PoolError) {
    return {
      message: error.message,
      code: error.code || 'POOL_ERROR',
      ...(error.status === undefined ? {} : { status: error.status }),
      retryable: error.retryable === true,
      ...(error.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: error.providerRetryAfterMs }),
      ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
    };
  }
  return {
    message: error instanceof Error && error.message ? error.message : String(error || '未知错误'),
    code: 'TRANSPORT',
    retryable: true,
  };
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      return Array.isArray(value) ? value.join(', ') : value == null ? undefined : String(value);
    }
  }
  return undefined;
}

export function requestIdFromHeaders(headers) {
  for (const name of ['x-request-id', 'request-id', 'x-amzn-requestid', 'anthropic-request-id', 'openai-request-id']) {
    const value = headerValue(headers, name)?.trim();
    if (value) return value;
  }
  return undefined;
}

export function retryAfterMsFromHeaders(headers) {
  const ms = headerValue(headers, 'retry-after-ms');
  if (ms !== undefined && /^\d+(?:\.\d+)?$/u.test(ms.trim())) {
    const value = Number(ms);
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }
  const raw = headerValue(headers, 'retry-after');
  if (!raw) return undefined;
  const text = raw.trim();
  if (/^\d+(?:\.\d+)?$/u.test(text)) {
    const seconds = Number(text);
    return seconds > 0 ? Math.round(seconds * 1000) : undefined;
  }
  const at = Date.parse(text);
  if (Number.isFinite(at)) {
    const delta = at - Date.now();
    return delta > 0 ? delta : undefined;
  }
  return undefined;
}

export function extractUpstreamMessage(text, fallback) {
  const raw = typeof text === 'string' ? text.trim() : '';
  if (!raw) return fallback;
  try {
    const json = JSON.parse(raw);
    const candidates = [
      json?.error?.message,
      typeof json?.error === 'string' ? json.error : undefined,
      json?.message,
      json?.detail,
      json?.msg,
    ];
    for (const item of candidates) {
      if (typeof item === 'string' && item.trim()) return item.trim().slice(0, 2000);
    }
  } catch {
    // Non-JSON error page: fall through to the trimmed body.
  }
  return raw.slice(0, 2000);
}

export function failureFromHttpStatus(status, headers, bodyText) {
  const detail = extractUpstreamMessage(bodyText, `上游返回 HTTP ${status}`);
  let code;
  if (status === 400) {
    code = /context[ _-]?(length|window)|maximum context|too many tokens|token limit/iu.test(detail)
      ? 'CONTEXT_WINDOW_EXCEEDED'
      : 'INVALID_REQUEST';
  } else if (status === 401 || status === 403) code = 'AUTH';
  else if (status === 402) code = 'QUOTA';
  else if (status === 408) code = 'TIMEOUT';
  else if (status === 429) code = 'RATE_LIMIT';
  else if (status === 529) code = 'RATE_LIMIT';
  else if (status >= 500) code = 'SERVER';
  else if (status === 413 || status === 422) code = 'INVALID_REQUEST';
  else code = `HTTP_${status}`;
  return {
    message: detail,
    code,
    status,
    retryable: RETRYABLE_STATUSES.has(status),
    ...(retryAfterMsFromHeaders(headers) === undefined ? {} : { providerRetryAfterMs: retryAfterMsFromHeaders(headers) }),
    ...(requestIdFromHeaders(headers) === undefined ? {} : { requestId: requestIdFromHeaders(headers) }),
  };
}

/**
 * Build a protocol endpoint URL from the user's base URL. Semantics:
 *  - OpenAI Chat: empty path -> /v1/chat/completions; ends with /v1 -> +/chat/completions;
 *    otherwise +/chat/completions. A full /chat/completions URL is kept.
 *  - Anthropic Messages: empty path -> /v1/messages; ends with /v1 -> +/messages;
 *    otherwise +/v1/messages. A full /v1/messages or /messages URL is kept.
 */
export function upstreamEndpoint(protocol, baseUrl, kind = 'chat') {
  const url = new URL(baseUrl);
  let pathname = url.pathname.replace(/\/+$/u, '');
  const isChat = kind === 'chat';
  if (protocol === 'openai-chat') {
    if (isChat) {
      if (!pathname.endsWith('/chat/completions')) {
        pathname = pathname === '' ? '/v1/chat/completions' : `${pathname}/chat/completions`;
      }
    } else if (pathname.endsWith('/chat/completions')) {
      pathname = pathname.slice(0, -'/chat/completions'.length) + '/models';
    } else {
      pathname = pathname === '' ? '/v1/models' : `${pathname}/models`;
    }
  } else if (protocol === 'anthropic-messages') {
    if (isChat) {
      if (pathname.endsWith('/messages')) {
        // exact endpoint supplied
      } else if (pathname.endsWith('/v1')) {
        pathname = `${pathname}/messages`;
      } else {
        pathname = pathname === '' ? '/v1/messages' : `${pathname}/v1/messages`;
      }
    } else if (pathname.endsWith('/messages')) {
      pathname = pathname.slice(0, -'/messages'.length) + '/models';
    } else if (pathname.endsWith('/v1')) {
      pathname = `${pathname}/models`;
    } else {
      pathname = pathname === '' ? '/v1/models' : `${pathname}/v1/models`;
    }
  } else {
    throw new PoolError(`不支持的协议：${protocol}`, 'UNSUPPORTED_PROTOCOL', { status: 400 });
  }
  url.pathname = pathname;
  url.search = '';
  url.hash = '';
  return url;
}

export function buildUpstreamUrl(protocol, baseUrl, query, kind = 'chat') {
  const url = upstreamEndpoint(protocol, baseUrl, kind);
  if (isPlainObject(query)) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === '') continue;
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

export function makeId(prefix) {
  return `${prefix}${crypto.randomUUID().replace(/-/gu, '').slice(0, 24)}`;
}

export function dataUrlFor(image) {
  if (image.url) return image.url;
  return `data:${image.mediaType || 'image/png'};base64,${image.data || ''}`;
}

export function imageFromDataUrl(url) {
  if (typeof url !== 'string') return undefined;
  const match = /^data:([^;,]+);base64,(.*)$/su.exec(url);
  if (!match) return { url };
  return { mediaType: match[1], data: match[2] };
}

export function normalizeUsage({ input = 0, output = 0, cacheRead = 0, cacheWrite = 0, reasoning = 0, total } = {}) {
  const num = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.round(Number(v))) : 0);
  const cacheReadTokens = num(cacheRead);
  const cacheWriteTokens = num(cacheWrite);
  const rawInput = num(input);
  const outputTokens = num(output);
  const usage = {
    inputTokens: rawInput,
    outputTokens,
  };
  if (cacheReadTokens > 0) usage.cacheReadTokens = cacheReadTokens;
  if (cacheWriteTokens > 0) usage.cacheWriteTokens = cacheWriteTokens;
  const reasoningTokens = num(reasoning);
  if (reasoningTokens > 0) usage.reasoningTokens = reasoningTokens;
  const computedTotal = rawInput + outputTokens + cacheReadTokens + cacheWriteTokens;
  if (Number.isFinite(Number(total)) && Number(total) > 0) usage.totalTokens = Math.round(Number(total));
  else if (computedTotal > 0) usage.totalTokens = computedTotal;
  return usage;
}

export function openAiUsageFromCanonical(usage) {
  const prompt = (usage.inputTokens || 0) + (usage.cacheReadTokens || 0) + (usage.cacheWriteTokens || 0);
  const completion = usage.outputTokens || 0;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: usage.totalTokens ?? prompt + completion,
    ...(usage.cacheReadTokens ? { prompt_tokens_details: { cached_tokens: usage.cacheReadTokens } } : {}),
    ...(usage.reasoningTokens ? { completion_tokens_details: { reasoning_tokens: usage.reasoningTokens } } : {}),
  };
}

export function anthropicUsageFromCanonical(usage) {
  return {
    input_tokens: usage.inputTokens || 0,
    output_tokens: usage.outputTokens || 0,
    ...(usage.cacheReadTokens ? { cache_read_input_tokens: usage.cacheReadTokens } : {}),
    ...(usage.cacheWriteTokens ? { cache_creation_input_tokens: usage.cacheWriteTokens } : {}),
  };
}
