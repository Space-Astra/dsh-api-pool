import {
  PoolError,
  buildUpstreamUrl,
  failureFromError,
} from './protocols/common.js';
import {
  buildChatRequest,
  eventsFromOpenAIResponse,
} from './protocols/openai-chat.js';
import {
  buildAnthropicRequest,
  eventsFromAnthropicResponse,
} from './protocols/anthropic.js';
import {
  buildNonStreamResponse,
  collectCanonical,
  encodeIngressSse,
  errorPayload,
  parseIngressRequest,
} from './protocols/ingress.js';
import { openUpstream, readUpstreamFailure } from './upstream-http.js';
import { attributionUserAgent } from './config.js';
import { isPlainObject } from './util.js';

const FORBIDDEN_UPSTREAM_HEADERS = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'accept-encoding', 'keep-alive', 'upgrade', 'proxy-connection']);
const FORWARDED_RESPONSE_HEADERS = ['x-request-id', 'request-id', 'openai-request-id', 'anthropic-request-id', 'x-amzn-requestid'];

/** Merge a container prompt in front of an existing system prompt. */
export function mergeSystemPrompt(customPrompt, existingSystem = '') {
  const custom = typeof customPrompt === 'string' ? customPrompt.trim() : '';
  const base = typeof existingSystem === 'string' ? existingSystem : '';
  if (!custom) return base;
  return base.trim() ? `${custom}\n\n${base}` : custom;
}

/** Return a shallow-copied canonical request carrying the container prompt as a system prefix. */
export function withContainerPrompt(canonical, prompt) {
  const custom = typeof prompt === 'string' ? prompt.trim() : '';
  if (!custom) return canonical;
  return { ...canonical, system: mergeSystemPrompt(custom, canonical.system || '') };
}

/**
 * Inject the container prompt into a raw same-protocol request body without
 * disturbing native fields. OpenAI Chat gets a leading system/developer
 * message (or the prompt is merged into the first existing one); Anthropic
 * Messages gets it at the front of `system` (string or text-block array).
 */
export function applyPromptToRawBody(protocol, body, prompt) {
  const custom = typeof prompt === 'string' ? prompt.trim() : '';
  if (!custom) return body;
  if (protocol === 'openai-chat') {
    const messages = Array.isArray(body.messages) ? body.messages.slice() : [];
    const index = messages.findIndex((message) => message && (message.role === 'system' || message.role === 'developer'));
    if (index >= 0) {
      const target = messages[index];
      let content;
      if (Array.isArray(target.content)) content = [{ type: 'text', text: custom }, ...target.content];
      else if (typeof target.content === 'string' && target.content.trim()) content = `${custom}\n\n${target.content}`;
      else content = custom;
      messages[index] = { ...target, content };
    } else {
      messages.unshift({ role: 'system', content: custom });
    }
    return { ...body, messages };
  }
  if (protocol === 'anthropic-messages') {
    let system;
    if (Array.isArray(body.system)) system = [{ type: 'text', text: custom }, ...body.system];
    else if (typeof body.system === 'string' && body.system.trim()) system = `${custom}\n\n${body.system}`;
    else system = custom;
    return { ...body, system };
  }
  return body;
}

export function isOfficialOpenAI(baseUrl) {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === 'api.openai.com';
  } catch {
    return false;
  }
}

function setHeader(headers, name, value) {
  const lower = name.toLowerCase();
  for (const existing of Object.keys(headers)) {
    if (existing.toLowerCase() === lower) delete headers[existing];
  }
  headers[name] = value;
}

export function buildUpstreamHeaders(upstream, apiKey, protocol, stream) {
  const headers = {
    'content-type': 'application/json',
    accept: stream ? 'text/event-stream' : 'application/json',
    'user-agent': attributionUserAgent(),
    'accept-encoding': 'identity',
  };
  if (protocol === 'anthropic-messages') headers['anthropic-version'] = '2023-06-01';
  const custom = isPlainObject(upstream.headers) ? upstream.headers : {};
  for (const [name, value] of Object.entries(custom)) {
    if (!name || value === undefined || value === null) continue;
    if (FORBIDDEN_UPSTREAM_HEADERS.has(name.toLowerCase())) continue;
    if (name.toLowerCase() === 'user-agent') continue;
    setHeader(headers, name, String(value));
  }
  // Harness attribution is mandatory and cannot be overridden by upstream quirks.
  setHeader(headers, 'user-agent', attributionUserAgent());
  let mode = upstream.authMode || 'auto';
  if (mode === 'auto') mode = protocol === 'anthropic-messages' ? 'x-api-key' : 'bearer';
  if (mode === 'none') return headers;
  if (!apiKey) {
    throw new PoolError(
      `上游「${upstream.name || upstream.id}」未设置 API Key；若该上游确实不需要鉴权，请把鉴权方式改为「无」`,
      'MISSING_CREDENTIAL',
      { retryable: true },
    );
  }
  if (mode === 'bearer') setHeader(headers, 'authorization', `Bearer ${apiKey}`);
  else if (mode === 'x-api-key') setHeader(headers, 'x-api-key', apiKey);
  else if (mode === 'api-key') setHeader(headers, 'api-key', apiKey);
  else if (mode === 'custom') {
    const name = typeof upstream.authHeader === 'string' && upstream.authHeader.trim() ? upstream.authHeader.trim() : 'x-api-key';
    const prefix = typeof upstream.authPrefix === 'string' ? upstream.authPrefix : 'Bearer ';
    setHeader(headers, name, `${prefix}${apiKey}`);
  } else {
    throw new PoolError(`未知的上游鉴权方式：${String(mode)}`, 'INVALID_REQUEST', { retryable: false });
  }
  return headers;
}

function bodyForCanonical(upstream, upstreamModel, canonical, {
  stream,
  allowThinking = true,
  targetContainerId,
  targetUpstreamId,
} = {}) {
  if (upstream.protocol === 'openai-chat') {
    const official = isOfficialOpenAI(upstream.baseUrl);
    return buildChatRequest(canonical, {
      model: upstreamModel,
      stream,
      echoReasoning: upstream.echoReasoning === false ? false : !official,
      maxTokensField: upstream.maxTokensField || (official ? 'max_completion_tokens' : 'max_tokens'),
      extraBody: upstream.extraBody,
    });
  }
  if (upstream.protocol === 'anthropic-messages') {
    return buildAnthropicRequest(canonical, {
      model: upstreamModel,
      stream,
      allowThinking,
      defaultMaxTokens: 8192,
      extraBody: upstream.extraBody,
      targetContainerId,
      targetUpstreamId,
    });
  }
  throw new PoolError(`不支持的上游协议：${String(upstream.protocol)}`, 'UNSUPPORTED_PROTOCOL', { status: 400, retryable: false });
}

function protocolEvents(protocol, handle, { signal } = {}) {
  if (protocol === 'openai-chat') return eventsFromOpenAIResponse(handle, { signal });
  if (protocol === 'anthropic-messages') return eventsFromAnthropicResponse(handle, { signal });
  throw new PoolError(`不支持的上游协议：${String(protocol)}`, 'UNSUPPORTED_PROTOCOL', { retryable: false });
}

function failureFromThrown(error, signal) {
  if (error && typeof error === 'object' && error.failure && typeof error.failure === 'object') return error.failure;
  return failureFromError(error, signal);
}

function latencyOf(error, startedAt) {
  return Number.isFinite(error?.latencyMs) ? error.latencyMs : Date.now() - startedAt;
}

function wrapOpenError(failure, latencyMs) {
  return Object.assign(new Error(failure.message), { failure, latencyMs });
}

async function openCandidate(runtime, container, candidate, {
  body,
  stream,
  signal,
  kind = 'chat',
  keys,
}) {
  const upstream = candidate.upstream;
  const startedAt = Date.now();
  const apiKey = keys ? (keys.get(upstream.id) || '') : await runtime.resolveUpstreamKey(upstream);
  const headers = buildUpstreamHeaders(upstream, apiKey, upstream.protocol, stream);
  const url = buildUpstreamUrl(upstream.protocol, upstream.baseUrl, upstream.query, kind);
  const handle = await openUpstream({
    url,
    method: 'POST',
    headers,
    body,
    signal,
    connectTimeoutMs: upstream.connectTimeoutMs ?? 20000,
    idleTimeoutMs: upstream.timeoutMs ?? 300000,
    insecureTLS: upstream.insecureTLS === true,
  });
  if (handle.status < 200 || handle.status >= 300) {
    const failure = await readUpstreamFailure(handle);
    throw wrapOpenError(failure, Date.now() - startedAt);
  }
  return { handle, startedAt, headers, url };
}

/**
 * Canonical streaming call used by the DSH model adapter. It tries candidates
 * in pool order and only fails over before any content event has been yielded.
 */
export async function* streamCanonical(runtime, container, canonicalRequest, { signal, allowThinking = true, keys } = {}) {
  const candidates = runtime.planCandidates(container, canonicalRequest.model);
  if (candidates.length === 0) {
    yield { type: 'error', failure: { message: `容器「${container.name}」没有可用于模型 ${canonicalRequest.model} 的上游`, code: 'NO_UPSTREAM', retryable: false } };
    return;
  }
  const effectiveRequest = withContainerPrompt(canonicalRequest, container.systemPrompt);
  let lastFailure;
  let lastError;
  for (let index = 0; index < candidates.length; index += 1) {
    if (signal?.aborted) {
      yield { type: 'error', failure: { message: '请求已取消', code: 'ABORTED', retryable: false } };
      return;
    }
    const candidate = candidates[index];
    const upstream = candidate.upstream;
    const startedAt = Date.now();
    let handle;
    let committed = false;
    try {
      const body = JSON.stringify(bodyForCanonical(upstream, candidate.upstreamModel, effectiveRequest, {
        stream: canonicalRequest.stream === true,
        allowThinking,
        targetContainerId: container.id,
        targetUpstreamId: upstream.id,
      }));
      const opened = await openCandidate(runtime, container, candidate, {
        body,
        stream: canonicalRequest.stream === true,
        signal,
        keys,
      });
      handle = opened.handle;
      yield {
        type: 'upstream',
        containerId: container.id,
        upstreamId: upstream.id,
        upstreamModel: candidate.upstreamModel,
        protocol: upstream.protocol,
      };
      let sawFinish = false;
      try {
        for await (const event of protocolEvents(upstream.protocol, handle, { signal })) {
          if (event.type === 'meta') {
            yield event;
            continue;
          }
          if (event.type === 'finish') sawFinish = true;
          committed = true;
          yield event;
        }
      } catch (error) {
        const failure = failureFromError(error, signal);
        const latencyMs = Date.now() - startedAt;
        runtime.recordFailure(container, upstream, failure, { latencyMs, status: handle.status });
        lastFailure = failure;
        lastError = error;
        if (!committed && failure.retryable && index < candidates.length - 1) {
          continue;
        }
        yield { type: 'error', failure };
        return;
      }
      if (!sawFinish) {
        const failure = { message: '上游流在完成前结束', code: 'STREAM_CLOSED', retryable: false };
        runtime.recordFailure(container, upstream, failure, { latencyMs: Date.now() - startedAt, status: handle.status });
        if (!committed && index < candidates.length - 1) {
          lastFailure = failure;
          continue;
        }
        yield { type: 'error', failure };
        return;
      }
      runtime.recordSuccess(container, upstream, {
        latencyMs: Date.now() - startedAt,
        status: handle.status,
        model: candidate.upstreamModel,
      });
      return;
    } catch (error) {
      const failure = failureFromThrown(error, signal);
      const latencyMs = latencyOf(error, startedAt);
      runtime.recordFailure(container, upstream, failure, { latencyMs, status: failure.status ?? handle?.status });
      lastFailure = failure;
      lastError = error;
      if (failure.code === 'ABORTED') {
        yield { type: 'error', failure };
        return;
      }
      if (failure.retryable && index < candidates.length - 1) continue;
      yield { type: 'error', failure };
      return;
    } finally {
      try {
        handle?.destroy();
      } catch {
        // ignore
      }
    }
  }
  const failure = lastFailure || failureFromError(lastError, signal);
  yield { type: 'error', failure };
}

function abortedError() {
  return new PoolError('客户端已断开或请求已取消', 'ABORTED', { retryable: false });
}

/** Resolve on drain; reject when the client closes or the request aborts while backpressured. */
function waitDrainOrClose(res, signal) {
  return new Promise((resolve, reject) => {
    if (res.destroyed || res.writableEnded || signal?.aborted) {
      reject(abortedError());
      return;
    }
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('close', onClose);
      res.off('error', onClose);
      signal?.removeEventListener('abort', onClose);
    };
    const onDrain = () => { cleanup(); resolve(); };
    const onClose = () => { cleanup(); reject(abortedError()); };
    res.once('drain', onDrain);
    res.once('close', onClose);
    res.once('error', onClose);
    signal?.addEventListener('abort', onClose, { once: true });
  });
}

async function writeFrame(res, frame, signal) {
  if (res.destroyed || res.writableEnded || signal?.aborted) throw abortedError();
  if (!res.write(frame)) {
    await waitDrainOrClose(res, signal);
  }
}

function writeJson(res, status, body, extraHeaders = {}) {
  if (res.headersSent) {
    try { res.end(); } catch { /* ignore */ }
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(text)),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(text);
}

function writeIngressError(res, protocol, failure) {
  const status = Number.isInteger(failure?.status) && failure.status >= 400 && failure.status <= 599
    ? failure.status
    : failure?.code === 'RATE_LIMIT'
      ? 429
      : failure?.code === 'AUTH' || failure?.code === 'MISSING_CREDENTIAL'
        ? 502
        : 502;
  writeJson(res, status, errorPayload(protocol, {
    status,
    code: failure?.code || 'SERVER',
    message: failure?.message || 'API 池请求失败',
  }));
}

function responseHeadersFromUpstream(handle, stream) {
  const headers = {};
  if (stream) {
    headers['content-type'] = 'text/event-stream; charset=utf-8';
    headers['cache-control'] = 'no-cache, no-transform';
    headers['connection'] = 'keep-alive';
    headers['x-accel-buffering'] = 'no';
  } else {
    const ct = handle.headers['content-type'];
    headers['content-type'] = typeof ct === 'string' && ct ? ct : 'application/json; charset=utf-8';
  }
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = handle.headers[name];
    if (typeof value === 'string' && value) headers[name] = value;
  }
  return headers;
}

async function pipeRawResponse(runtime, container, candidate, handle, stream, { res, signal, startedAt }) {
  const headers = responseHeadersFromUpstream(handle, stream);
  if (typeof handle.headers['content-encoding'] === 'string' && handle.headers['content-encoding']) {
    headers['content-encoding'] = handle.headers['content-encoding'];
  }
  if (!stream && typeof handle.headers['content-length'] === 'string') {
    headers['content-length'] = handle.headers['content-length'];
  }
  res.writeHead(handle.status, headers);
  let failed = false;
  let failure;
  try {
    for await (const chunk of handle.res) {
      if (signal?.aborted) {
        failed = true;
        failure = { message: '请求已取消', code: 'ABORTED', retryable: false };
        break;
      }
      if (!res.write(chunk)) await waitDrainOrClose(res, signal);
    }
  } catch (error) {
    failed = true;
    failure = failureFromError(error, signal);
  }
  if (!failed) {
    if (handle.wasAborted() || signal?.aborted) {
      failed = true;
      failure = { message: '请求已取消', code: 'ABORTED', retryable: false };
    } else if (handle.wasTimedOut()) {
      failed = true;
      failure = { message: '上游响应超时', code: 'TIMEOUT', retryable: true };
    } else if (handle.res.complete === false) {
      failed = true;
      failure = { message: '上游响应在完成前中断', code: 'STREAM_CLOSED', retryable: true };
    }
  }
  if (failed) {
    runtime.recordFailure(container, candidate.upstream, failure, {
      latencyMs: Date.now() - startedAt,
      status: handle.status,
    });
    if (!res.destroyed) res.destroy();
    return { failed: true, failure };
  }
  runtime.recordSuccess(container, candidate.upstream, {
    latencyMs: Date.now() - startedAt,
    status: handle.status,
    model: candidate.upstreamModel,
  });
  res.end();
  return { failed: false };
}

/** Decode upstream events and re-encode them as SSE for the ingress protocol. */
async function relaySse(runtime, container, candidate, handle, ingressProtocol, events, { model, res, signal, startedAt }) {
  res.writeHead(200, responseHeadersFromUpstream(handle, true));
  const tracker = { finished: false, error: undefined, signal };
  let writeError;
  try {
    for await (const frame of encodeIngressSse(ingressProtocol, tapProtocolEvents(events, tracker), { model })) {
      if (signal?.aborted) break;
      await writeFrame(res, frame, signal);
    }
  } catch (error) {
    writeError = failureFromError(error, signal);
  }
  const failure = tracker.error || writeError;
  if (!failure && tracker.finished) {
    runtime.recordSuccess(container, candidate.upstream, {
      latencyMs: Date.now() - startedAt,
      status: handle.status,
      model: candidate.upstreamModel,
    });
  } else if (failure) {
    runtime.recordFailure(container, candidate.upstream, failure, { latencyMs: Date.now() - startedAt, status: handle.status });
  } else {
    runtime.recordFailure(container, candidate.upstream, { message: '上游流在完成前结束', code: 'STREAM_CLOSED' }, { latencyMs: Date.now() - startedAt, status: handle.status });
  }
  if (!res.writableEnded && !res.destroyed) res.end();
  return { failed: Boolean(failure) || !tracker.finished, failure };
}

async function* tapProtocolEvents(events, tracker) {
  try {
    for await (const event of events) {
      if (event.type === 'finish') tracker.finished = true;
      if (event.type === 'error') tracker.error = event.failure;
      yield event;
    }
  } catch (error) {
    const failure = failureFromError(error, tracker.signal);
    tracker.error = failure;
    yield { type: 'error', failure };
  }
}

/**
 * Serve one generation request on the local container ingress. Same-protocol
 * upstreams use raw passthrough (preserving provider-specific fields such as
 * thinking signatures); other upstreams use canonical protocol conversion.
 */
export async function serveIngressGeneration(runtime, container, ingressProtocol, rawBody, { signal, res }) {
  if (ingressProtocol === 'openai-chat' && container.protocol !== 'openai-chat') {
    writeIngressError(res, ingressProtocol, { status: 404, code: 'HTTP_404', message: `容器「${container.id}」的入口协议是 Anthropic Messages，请访问 /c/${container.id}/v1/messages` });
    return;
  }
  if (ingressProtocol === 'anthropic-messages' && container.protocol !== 'anthropic-messages') {
    writeIngressError(res, ingressProtocol, { status: 404, code: 'HTTP_404', message: `容器「${container.id}」的入口协议是 OpenAI Chat，请访问 /c/${container.id}/v1/chat/completions` });
    return;
  }
  const modelId = typeof rawBody?.model === 'string' ? rawBody.model.trim() : '';
  const modelDef = container.models.find((item) => item.id === modelId);
  if (!modelDef) {
    writeIngressError(res, ingressProtocol, { status: 404, code: 'HTTP_404', message: `模型「${modelId || '未指定'}」不在容器 ${container.id} 的模型目录里` });
    return;
  }
  const stream = rawBody?.stream === true;
  let canonical;
  let canonicalError;
  const getCanonical = () => {
    if (canonical) return canonical;
    if (canonicalError) throw canonicalError;
    try {
      canonical = parseIngressRequest(ingressProtocol, rawBody);
      return canonical;
    } catch (error) {
      canonicalError = error;
      throw error;
    }
  };
  if (stream || container.protocol !== ingressProtocol) {
    // Parse eagerly for cross-protocol requests and streaming validation; a
    // same-protocol non-stream request can pass through without full parsing.
    try {
      getCanonical();
    } catch (error) {
      const failure = failureFromThrown(error, signal);
      writeIngressError(res, ingressProtocol, { status: failure.status || 400, code: failure.code || 'INVALID_REQUEST', message: failure.message });
      return;
    }
  }
  const candidates = runtime.planCandidates(container, modelId);
  if (candidates.length === 0) {
    writeIngressError(res, ingressProtocol, { status: 503, code: 'NO_UPSTREAM', message: `容器「${container.name}」没有可用于模型 ${modelId} 的上游` });
    return;
  }
  const containerPrompt = typeof container.systemPrompt === 'string' ? container.systemPrompt : '';
  let lastFailure;
  for (let index = 0; index < candidates.length; index += 1) {
    if (signal?.aborted) return;
    const candidate = candidates[index];
    const upstream = candidate.upstream;
    const startedAt = Date.now();
    let handle;
    const isLast = index === candidates.length - 1;
    try {
      if (upstream.protocol === ingressProtocol) {
        // Raw passthrough: preserve every protocol-specific field and only
        // apply model mapping, extra body additions and transport isolation.
        const bodyObj = {
          ...rawBody,
          ...(isPlainObject(upstream.extraBody) ? upstream.extraBody : {}),
          model: candidate.upstreamModel,
          stream,
        };
        if (ingressProtocol === 'anthropic-messages' && !(Number.isFinite(bodyObj.max_tokens) && bodyObj.max_tokens > 0)) {
          bodyObj.max_tokens = modelDef.maxTokens || 8192;
        }
        const bodyWithPrompt = applyPromptToRawBody(ingressProtocol, bodyObj, containerPrompt);
        const opened = await openCandidate(runtime, container, candidate, {
          body: JSON.stringify(bodyWithPrompt),
          stream,
          signal,
        });
        handle = opened.handle;
        const upstreamType = String(handle.headers['content-type'] || '').toLowerCase();
        const upstreamIsSse = upstreamType.includes('text/event-stream');
        if (stream !== upstreamIsSse) {
          // The upstream ignored or altered the requested streaming mode
          // (for example returned JSON for a stream request). Decode its
          // actual format and re-encode it in the shape the client requested.
          if (stream) {
            await relaySse(runtime, container, candidate, handle, ingressProtocol, protocolEvents(upstream.protocol, handle, { signal }), {
              model: modelId,
              res,
              signal,
              startedAt,
            });
            return;
          }
          const tracker = { finished: false, error: undefined, signal };
          const agg = await collectCanonical(tapProtocolEvents(protocolEvents(upstream.protocol, handle, { signal }), tracker));
          if (agg.error || tracker.error || !tracker.finished) {
            const failure = agg.error || tracker.error || { message: '上游响应在完成前结束', code: 'STREAM_CLOSED', retryable: true };
            runtime.recordFailure(container, upstream, failure, { latencyMs: Date.now() - startedAt, status: handle.status });
            lastFailure = failure;
            if (failure.retryable && !isLast) continue;
            writeIngressError(res, ingressProtocol, failure);
            return;
          }
          runtime.recordSuccess(container, upstream, {
            latencyMs: Date.now() - startedAt,
            status: handle.status,
            model: candidate.upstreamModel,
          });
          writeJson(res, 200, buildNonStreamResponse(ingressProtocol, getCanonical(), agg));
          return;
        }
        const result = await pipeRawResponse(runtime, container, candidate, handle, stream, {
          res,
          signal,
          startedAt,
        });
        if (!result.failed) return;
        // Headers/bytes were already written; cannot fail over transparently.
        return;
      }

      // Canonical conversion path.
      const canonicalRequest = getCanonical();
      const body = JSON.stringify(bodyForCanonical(upstream, candidate.upstreamModel, withContainerPrompt(canonicalRequest, containerPrompt), {
        stream,
        allowThinking: false,
      }));
      const opened = await openCandidate(runtime, container, candidate, { body, stream, signal });
      handle = opened.handle;
      if (stream) {
        await relaySse(runtime, container, candidate, handle, ingressProtocol, protocolEvents(upstream.protocol, handle, { signal }), {
          model: modelId,
          res,
          signal,
          startedAt,
        });
        return;
      }
      const tracker = { finished: false, error: undefined, signal };
      const agg = await collectCanonical(tapProtocolEvents(protocolEvents(upstream.protocol, handle, { signal }), tracker));
      if (agg.error || tracker.error || !tracker.finished) {
        const failure = agg.error || tracker.error || { message: '上游响应在完成前结束', code: 'STREAM_CLOSED', retryable: true };
        runtime.recordFailure(container, upstream, failure, { latencyMs: Date.now() - startedAt, status: handle.status });
        lastFailure = failure;
        if (failure.retryable && !isLast) continue;
        writeIngressError(res, ingressProtocol, failure);
        return;
      }
      runtime.recordSuccess(container, upstream, {
        latencyMs: Date.now() - startedAt,
        status: handle.status,
        model: candidate.upstreamModel,
      });
      writeJson(res, 200, buildNonStreamResponse(ingressProtocol, canonicalRequest, agg));
      return;
    } catch (error) {
      const failure = failureFromThrown(error, signal);
      const latencyMs = latencyOf(error, startedAt);
      runtime.recordFailure(container, upstream, failure, { latencyMs, status: failure.status ?? handle?.status });
      lastFailure = failure;
      if (failure.code === 'ABORTED') return;
      if (failure.retryable && !isLast && !res.headersSent) continue;
      if (!res.headersSent) writeIngressError(res, ingressProtocol, failure);
      else if (!res.destroyed) res.destroy();
      return;
    } finally {
      try {
        handle?.destroy();
      } catch {
        // ignore
      }
    }
  }
  if (!res.headersSent) writeIngressError(res, ingressProtocol, lastFailure || { code: 'SERVER', message: 'API 池请求失败' });
  else if (!res.destroyed) res.destroy();
}

export { failureFromError };
