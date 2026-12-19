import {
  AUTH_MODES,
  CONTAINER_ID_RE,
  INGRESS_PROTOCOLS,
  MODEL_ID_MAX,
  STRATEGIES,
  UPSTREAM_ID_RE,
  UPSTREAM_PROTOCOLS,
  clone,
  credentialRefFor,
  invalid,
  isPlainObject,
  normalizeBaseUrl,
  normalizeInteger,
  notFound,
  nowIso,
  providerOf,
  randomKey,
  sanitizeId,
} from './util.js';
import { loadState, saveState } from './store.js';
import {
  PoolError,
  buildUpstreamUrl,
  failureFromError,
  makeId,
} from './protocols/common.js';
import { buildUpstreamHeaders } from './engine.js';
import { openUpstream, readResponseJson, readUpstreamFailure } from './upstream-http.js';
import { ApiPoolAdapter } from './dsh-adapter.js';
import { VERSION } from './config.js';

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const FORBIDDEN_UPSTREAM_HEADERS = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'accept-encoding', 'keep-alive', 'upgrade', 'proxy-connection']);
const MAX_COOLDOWN_MS = 10 * 60 * 1000;
export const MAX_SYSTEM_PROMPT_CHARS = 32768;

function normalizeSystemPrompt(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw invalid('自定义提示词必须是字符串');
  const text = value.replace(/\r\n?/gu, '\n').trim();
  if (text.length > MAX_SYSTEM_PROMPT_CHARS) throw invalid(`自定义提示词不能超过 ${MAX_SYSTEM_PROMPT_CHARS} 个字符`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text)) throw invalid('自定义提示词包含不可见的控制字符');
  return text;
}

function normalizeApiKey(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw invalid('API Key 必须是字符串');
  const key = value.trim();
  if (!key) return '';
  if (key.length > 8192 || !/^[\x21-\x7E]+$/u.test(key)) {
    throw invalid('API Key 只能包含可见 ASCII 字符，不能含空格、换行或控制字符');
  }
  return key;
}

function normalizeHeaders(value, label = '自定义 Headers') {
  if (value === undefined || value === null || value === '') return {};
  if (!isPlainObject(value)) throw invalid(`${label} 必须是 JSON 对象`);
  const out = {};
  const entries = Object.entries(value);
  if (entries.length > 60) throw invalid(`${label} 最多 60 项`);
  for (const [rawName, rawValue] of entries) {
    const name = String(rawName).trim();
    if (!HEADER_NAME_RE.test(name)) throw invalid(`${label} 中的请求头名称无效：${rawName}`);
    if (FORBIDDEN_UPSTREAM_HEADERS.has(name.toLowerCase())) {
      throw invalid(`${label} 不能设置 ${name}（由容器统一管理）`);
    }
    if (rawValue === undefined || rawValue === null) continue;
    const text = String(rawValue);
    if (text.length > 4000 || !/^[\x20-\x7E]*$/u.test(text)) {
      throw invalid(`${label} 中 ${name} 的值只能包含可见 ASCII 字符且不超过 4000 字`);
    }
    out[name] = text;
  }
  return out;
}

function normalizeQuery(value) {
  if (value === undefined || value === null || value === '') return {};
  if (!isPlainObject(value)) throw invalid('查询参数必须是 JSON 对象');
  const out = {};
  const entries = Object.entries(value);
  if (entries.length > 40) throw invalid('查询参数最多 40 项');
  for (const [rawKey, rawValue] of entries) {
    const key = String(rawKey).trim();
    if (!key) throw invalid('查询参数名不能为空');
    if (rawValue === undefined || rawValue === null) continue;
    if (typeof rawValue !== 'string' && typeof rawValue !== 'number' && typeof rawValue !== 'boolean') {
      throw invalid(`查询参数 ${key} 的值必须是字符串、数字或布尔值`);
    }
    out[key] = String(rawValue);
  }
  return out;
}

function normalizeModelMap(value) {
  if (value === undefined || value === null || value === '') return {};
  if (!isPlainObject(value)) throw invalid('模型映射必须是 JSON 对象，例如 {"gpt-4o":"上游模型名"}');
  const out = {};
  for (const [rawKey, rawValue] of Object.entries(value)) {
    const key = String(rawKey).trim();
    if (!key) throw invalid('模型映射的键不能为空');
    if (rawValue === false || rawValue === null) {
      out[key] = false;
      continue;
    }
    if (typeof rawValue !== 'string' || !rawValue.trim()) {
      throw invalid(`模型映射 ${key} 的值必须是非空字符串，或 false（表示该上游不承接此模型）`);
    }
    out[key] = rawValue.trim();
  }
  return out;
}

function normalizeExtraBody(value) {
  if (value === undefined || value === null || value === '') return {};
  if (!isPlainObject(value)) throw invalid('附加请求体必须是 JSON 对象');
  const text = JSON.stringify(value);
  if (text.length > 65536) throw invalid('附加请求体过大（最多 64 KiB）');
  return JSON.parse(text);
}

function normalizeAuthHeader(raw, authMode) {
  if (authMode !== 'custom') return { authHeader: '', authPrefix: '' };
  const name = typeof raw.authHeader === 'string' ? raw.authHeader.trim() : '';
  if (!name || !HEADER_NAME_RE.test(name)) throw invalid('自定义鉴权头名称无效');
  if (FORBIDDEN_UPSTREAM_HEADERS.has(name.toLowerCase())) throw invalid(`自定义鉴权头不能使用 ${name}`);
  const prefix = typeof raw.authPrefix === 'string' ? raw.authPrefix : 'Bearer ';
  if (prefix.length > 64 || !/^[\x20-\x7E]*$/u.test(prefix)) throw invalid('鉴权前缀只能包含可见 ASCII 字符');
  return { authHeader: name, authPrefix: prefix };
}

function upstreamIdCandidate(rawId, usedIds, index, { allowGenerate }) {
  const id = typeof rawId === 'string' ? rawId.trim().toLowerCase() : '';
  if (id) {
    if (!UPSTREAM_ID_RE.test(id)) throw invalid('上游 ID 需为 1–24 位小写字母、数字或连字符，且以字母或数字开头');
    if (usedIds.has(id)) throw invalid(`上游 ID 重复：${id}`);
    return id;
  }
  if (!allowGenerate) throw invalid('缺少上游 ID');
  let n = index + 1;
  while (usedIds.has(`u${n}`)) n += 1;
  return `u${n}`;
}

function normalizeUpstream(raw, { index, usedIds, allowGenerateId }) {
  if (!isPlainObject(raw)) throw invalid(`第 ${index + 1} 个上游不是对象`);
  const id = upstreamIdCandidate(raw.id, usedIds, index, { allowGenerate: allowGenerateId });
  usedIds.add(id);
  const protocol = UPSTREAM_PROTOCOLS.includes(raw.protocol) ? raw.protocol : null;
  if (!protocol) throw invalid(`上游 ${id} 的协议无效（支持 openai-chat、anthropic-messages）`);
  const authMode = AUTH_MODES.includes(raw.authMode) ? raw.authMode : 'auto';
  const { authHeader, authPrefix } = normalizeAuthHeader(raw, authMode);
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 80) : `上游 ${index + 1}`;
  const maxTokensField = ['auto', 'max_tokens', 'max_completion_tokens'].includes(raw.maxTokensField)
    ? raw.maxTokensField
    : 'auto';
  return {
    id,
    name,
    protocol,
    baseUrl: normalizeBaseUrl(raw.baseUrl),
    authMode,
    authHeader,
    authPrefix,
    headers: normalizeHeaders(raw.headers),
    query: normalizeQuery(raw.query),
    modelMap: normalizeModelMap(raw.modelMap),
    extraBody: normalizeExtraBody(raw.extraBody),
    insecureTLS: raw.insecureTLS === true,
    connectTimeoutMs: normalizeInteger(raw.connectTimeoutMs, { name: '连接超时', min: 1000, max: 120000, fallback: 20000 }),
    timeoutMs: normalizeInteger(raw.timeoutMs, { name: '空闲超时', min: 1000, max: 3600000, fallback: 300000 }),
    echoReasoning: raw.echoReasoning === undefined ? undefined : raw.echoReasoning === true,
    maxTokensField,
    _apiKey: normalizeApiKey(raw.apiKey),
    _clearKey: raw.clearKey === true,
  };
}

function normalizeModels(rawModels) {
  if (!Array.isArray(rawModels) || rawModels.length === 0) throw invalid('至少需要一个对外模型');
  if (rawModels.length > 200) throw invalid('对外模型最多 200 个');
  const seen = new Set();
  const models = [];
  for (const [index, raw] of rawModels.entries()) {
    if (!isPlainObject(raw)) throw invalid(`第 ${index + 1} 个模型不是对象`);
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!id || id.length > MODEL_ID_MAX || /[\u0000-\u001f\u007f]/u.test(id)) {
      throw invalid(`第 ${index + 1} 个模型的 ID 无效（1–${MODEL_ID_MAX} 个可见字符，不能包含换行或控制字符）`);
    }
    if (seen.has(id)) throw invalid(`模型 ID 重复：${id}`);
    seen.add(id);
    const contextWindow = normalizeInteger(raw.contextWindow, { name: `模型 ${id} 的上下文窗口`, min: 256, max: 100000000, fallback: 128000 });
    const maxTokens = normalizeInteger(raw.maxTokens, { name: `模型 ${id} 的最大输出`, min: 1, max: 10000000, fallback: 8192 });
    if (maxTokens > contextWindow) throw invalid(`模型 ${id} 的最大输出不能大于上下文窗口`);
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 120) : id;
    models.push({ id, name, contextWindow, maxTokens, reasoning: raw.reasoning === true });
  }
  return models;
}

function normalizePool(rawPool) {
  const raw = isPlainObject(rawPool) ? rawPool : {};
  return {
    strategy: STRATEGIES.includes(raw.strategy) ? raw.strategy : 'priority',
    cooldownMs: normalizeInteger(raw.cooldownMs, { name: '失败冷却时间', min: 0, max: 3600000, fallback: 60000 }),
    maxAttempts: normalizeInteger(raw.maxAttempts, { name: '单次最多尝试上游数', min: 1, max: 10, fallback: 3 }),
  };
}

/**
 * Validate a container draft from the admin UI or tests. Editor-only fields
 * (`apiKey`, `clearKey`, `hasKey`, `_...`) are consumed separately; the
 * returned object is the persisted container shape without credential refs.
 */
export function normalizeContainerDraft(input, {
  mode = 'create',
  existing,
  existingContainers = [],
  containerId,
} = {}) {
  if (!isPlainObject(input)) throw invalid('容器数据必须是 JSON 对象');
  const id = mode === 'create'
    ? sanitizeId(input.id, CONTAINER_ID_RE, '容器标识')
    : existing.id;
  if (mode === 'create' && existingContainers.some((container) => container.id === id)) {
    throw invalid(`容器标识已存在：${id}`, 'ALREADY_EXISTS', 409);
  }
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 80) throw invalid('容器名称不能为空且不超过 80 字');
  const description = typeof input.description === 'string' ? input.description.trim().slice(0, 500) : '';
  const systemPrompt = normalizeSystemPrompt(input.systemPrompt === undefined ? existing?.systemPrompt || '' : input.systemPrompt);
  const protocol = INGRESS_PROTOCOLS.includes(input.protocol) ? input.protocol : null;
  if (!protocol) throw invalid('入口协议无效（支持 openai-chat、anthropic-messages）');
  if (!Array.isArray(input.upstreams) || input.upstreams.length === 0) throw invalid('至少需要一个上游');
  if (input.upstreams.length > 20) throw invalid('上游最多 20 个');
  const usedIds = new Set();
  const upstreams = input.upstreams.map((raw, index) => normalizeUpstream(raw, {
    index,
    usedIds,
    allowGenerateId: true,
  }));
  return {
    id,
    name,
    description,
    systemPrompt,
    protocol,
    enabled: input.enabled === undefined
      ? existing?.enabled !== false
      : input.enabled !== false,
    exposeToDsh: input.exposeToDsh === undefined
      ? existing?.exposeToDsh !== false
      : input.exposeToDsh !== false,
    models: normalizeModels(input.models),
    pool: normalizePool(input.pool),
    upstreams,
    createdAt: existing?.createdAt || nowIso(),
    updatedAt: nowIso(),
  };
}

function stripEditorFields(upstream, apiKeyRef) {
  const { _apiKey, _clearKey, ...rest } = upstream;
  return { ...rest, apiKeyRef };
}

function stripContainer(container) {
  return {
    id: container.id,
    name: container.name,
    description: container.description || '',
    systemPrompt: container.systemPrompt || '',
    protocol: container.protocol,
    enabled: container.enabled !== false,
    exposeToDsh: container.exposeToDsh !== false,
    authRef: container.authRef,
    models: clone(container.models),
    pool: clone(container.pool),
    upstreams: container.upstreams.map((u) => ({
      id: u.id,
      name: u.name,
      protocol: u.protocol,
      baseUrl: u.baseUrl,
      authMode: u.authMode,
      authHeader: u.authHeader,
      authPrefix: u.authPrefix,
      headers: u.headers,
      query: u.query,
      modelMap: u.modelMap,
      extraBody: u.extraBody,
      insecureTLS: u.insecureTLS,
      connectTimeoutMs: u.connectTimeoutMs,
      timeoutMs: u.timeoutMs,
      ...(u.echoReasoning === undefined ? {} : { echoReasoning: u.echoReasoning }),
      maxTokensField: u.maxTokensField,
      apiKeyRef: u.apiKeyRef,
    })),
    createdAt: container.createdAt,
    updatedAt: container.updatedAt,
  };
}

function hydrateContainer(raw, logger) {
  try {
    const draft = normalizeContainerDraft({
      ...raw,
      id: raw?.id,
      name: raw?.name || raw?.id,
      protocol: raw?.protocol,
      models: raw?.models,
      upstreams: raw?.upstreams,
      enabled: raw?.enabled,
      exposeToDsh: raw?.exposeToDsh,
      pool: raw?.pool,
    }, { mode: 'create', existingContainers: [] });
    const container = {
      ...draft,
      id: raw.id,
      createdAt: raw.createdAt || nowIso(),
      updatedAt: raw.updatedAt || nowIso(),
      authRef: typeof raw.authRef === 'string' && raw.authRef ? raw.authRef : credentialRefFor(raw.id),
      upstreams: draft.upstreams.map((u) => stripEditorFields(
        u,
        typeof raw.upstreams?.find((item) => item?.id === u.id)?.apiKeyRef === 'string'
          ? raw.upstreams.find((item) => item?.id === u.id).apiKeyRef
          : credentialRefFor(raw.id, u.id),
      )),
    };
    return container;
  } catch (error) {
    logger?.warn?.(`api-pool: 跳过无法解析的容器 ${String(raw?.id)}：${error.message}`);
    return null;
  }
}

function pickNumber(...values) {
  for (const value of values) {
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    if (typeof n === 'number' && Number.isFinite(n) && n > 0) return Math.round(n);
  }
  return undefined;
}

function parseDiscoveredModels(protocol, json) {
  let items = [];
  if (Array.isArray(json?.data)) items = json.data;
  else if (Array.isArray(json?.models)) items = json.models;
  else if (isPlainObject(json?.models)) {
    items = Object.entries(json.models).map(([id, value]) => (isPlainObject(value) ? { id, ...value } : { id }));
  }
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (out.length >= 300) break;
    if (typeof item === 'string') {
      if (item && !seen.has(item)) {
        seen.add(item);
        out.push({ id: item });
      }
      continue;
    }
    if (!isPlainObject(item)) continue;
    let id = item.id ?? item.name ?? item.model;
    if (typeof id !== 'string' || !id.trim()) continue;
    id = id.trim();
    if (id.startsWith('models/')) id = id.slice('models/'.length);
    if (seen.has(id)) continue;
    seen.add(id);
    const model = { id };
    const display = item.display_name ?? item.displayName ?? item.name;
    if (typeof display === 'string' && display.trim() && display.trim() !== id) model.name = display.trim();
    const context = pickNumber(
      item.context_length,
      item.context_window,
      item.contextWindow,
      item.max_context_tokens,
      item.max_input_tokens,
      item.inputTokenLimit,
      item.input_token_limit,
      item.max_model_len,
    );
    if (context) model.contextWindow = context;
    const maxTokens = pickNumber(
      item.max_output_tokens,
      item.maxOutputTokens,
      item.outputTokenLimit,
      item.output_token_limit,
      item.max_completion_tokens,
      protocol === 'anthropic-messages' ? item.max_tokens : undefined,
    );
    if (maxTokens) model.maxTokens = maxTokens;
    out.push(model);
  }
  return out;
}

function protocolName(protocol) {
  return protocol === 'anthropic-messages' ? 'Anthropic Messages' : 'OpenAI Chat';
}

export class ApiPoolService {
  constructor({ config, credentials, logger, version = VERSION }) {
    this.config = config;
    this.credentials = credentials;
    this.logger = logger;
    this.version = version;
    this.state = { version: 1, containers: [] };
    this.health = new Map();
    this.rr = new Map();
    this.gateway = { host: config.host, port: config.port, origin: null, listening: false, error: null };
    this.llm = null;
    this.llmHandle = null;
    this.liveProviders = [];
    this.adapterError = null;
    this.adapter = new ApiPoolAdapter(this);
    this.startedAt = Date.now();
    this.mutationQueue = Promise.resolve();
  }

  async init() {
    const loaded = await loadState(this.config.dataDir);
    const containers = [];
    for (const raw of loaded.containers) {
      const hydrated = hydrateContainer(raw, this.logger);
      if (hydrated) containers.push(hydrated);
    }
    this.state = { version: 1, containers };
  }

  dispose() {
    this.detachLlm();
  }

  setGateway({ host, port, origin, listening, error = null }) {
    this.gateway = { host, port, origin, listening, error };
  }

  requireCredentials() {
    if (!this.credentials || typeof this.credentials.resolve !== 'function' || typeof this.credentials.set !== 'function') {
      throw new PoolError('Harness 凭据服务不可用，无法保存或解析密钥', 'CREDENTIALS_UNAVAILABLE', { status: 503, retryable: false });
    }
  }

  async resolveRef(ref) {
    if (!ref || !this.credentials || typeof this.credentials.resolve !== 'function') return '';
    const hit = await this.credentials.resolve(ref);
    if (typeof hit === 'string') return hit;
    return typeof hit?.value === 'string' ? hit.value : '';
  }

  async describeRef(ref) {
    if (!ref) return { configured: false, writable: false };
    try {
      if (this.credentials && typeof this.credentials.describe === 'function') {
        const info = await this.credentials.describe(ref);
        return {
          configured: info?.configured === true,
          writable: info?.writable !== false,
          ...(typeof info?.masked === 'string' ? { masked: info.masked } : {}),
        };
      }
      const value = await this.resolveRef(ref);
      return { configured: Boolean(value), writable: true };
    } catch {
      return { configured: false, writable: true };
    }
  }

  async resolveUpstreamKey(upstream) {
    if (!upstream?.apiKeyRef) return '';
    return this.resolveRef(upstream.apiKeyRef);
  }

  getContainer(id) {
    return this.state.containers.find((container) => container.id === id);
  }

  findProviderContainer(provider) {
    const id = provider.startsWith('apipool-') ? provider.slice('apipool-'.length) : '';
    const container = this.getContainer(id);
    if (!container || container.enabled === false || container.exposeToDsh === false) return undefined;
    return container;
  }

  findModel(container, modelId) {
    return container?.models?.find((model) => model.id === modelId);
  }

  healthKey(container, upstream) {
    return `${container.id}/${upstream.id}`;
  }

  healthFor(container, upstream) {
    const key = this.healthKey(container, upstream);
    const current = this.health.get(key);
    if (current && current.state === 'cooldown' && (current.cooldownUntil || 0) <= Date.now()) {
      // Cooldown elapsed: treat the upstream as usable again and reset the
      // consecutive-failure counter for the next failure's backoff.
      const ready = { ...current, state: 'idle', failures: 0, cooldownUntil: 0 };
      this.health.set(key, ready);
      return ready;
    }
    return current || {
      state: 'idle',
      failures: 0,
      cooldownUntil: 0,
      lastStatus: null,
      lastLatencyMs: null,
      lastError: null,
      lastErrorCode: null,
      lastUsedAt: null,
      lastModel: null,
      successCount: 0,
      failureCount: 0,
    };
  }

  recordSuccess(container, upstream, { latencyMs, status, model } = {}) {
    const key = this.healthKey(container, upstream);
    const previous = this.health.get(key) || {};
    this.health.set(key, {
      ...previous,
      state: 'ok',
      failures: 0,
      cooldownUntil: 0,
      lastStatus: status ?? previous.lastStatus ?? null,
      lastLatencyMs: latencyMs ?? null,
      lastError: null,
      lastErrorCode: null,
      lastUsedAt: nowIso(),
      lastModel: model || previous.lastModel || null,
      successCount: (previous.successCount || 0) + 1,
      failureCount: previous.failureCount || 0,
    });
  }

  recordFailure(container, upstream, failure, { latencyMs, status } = {}) {
    if (!failure || failure.code === 'ABORTED') return;
    const key = this.healthKey(container, upstream);
    const previous = this.health.get(key) || {};
    const consecutive = (previous.failures || 0) + 1;
    const cooldownMs = Math.max(0, container.pool?.cooldownMs ?? 60000);
    const delay = failure.retryable ? Math.min(cooldownMs * 2 ** Math.max(0, consecutive - 1), MAX_COOLDOWN_MS) : 0;
    this.health.set(key, {
      ...previous,
      state: failure.retryable && delay > 0 ? 'cooldown' : 'error',
      failures: failure.retryable ? consecutive : previous.failures || 0,
      cooldownUntil: failure.retryable && delay > 0 ? Date.now() + delay : previous.cooldownUntil || 0,
      lastStatus: status ?? failure.status ?? previous.lastStatus ?? null,
      lastLatencyMs: latencyMs ?? null,
      lastError: String(failure.message || '请求失败').slice(0, 400),
      lastErrorCode: failure.code || 'SERVER',
      lastUsedAt: nowIso(),
      lastModel: previous.lastModel || null,
      successCount: previous.successCount || 0,
      failureCount: (previous.failureCount || 0) + 1,
    });
  }

  resetHealth(containerId) {
    for (const key of [...this.health.keys()]) {
      if (!containerId || key.startsWith(`${containerId}/`)) this.health.delete(key);
    }
    if (!containerId) this.rr.clear();
  }

  planCandidates(container, modelId) {
    const eligible = [];
    for (const upstream of container.upstreams) {
      if (upstream.enabled === false) continue;
      const map = upstream.modelMap || {};
      const mapped = map[modelId];
      if (mapped === false || mapped === null) continue;
      const upstreamModel = typeof mapped === 'string' && mapped.trim() ? mapped.trim() : modelId;
      eligible.push({ upstream, upstreamModel });
    }
    if (eligible.length === 0) return [];
    const now = Date.now();
    const healthy = [];
    const cooling = [];
    for (const candidate of eligible) {
      const health = this.healthFor(container, candidate.upstream);
      if ((health.cooldownUntil || 0) <= now) healthy.push(candidate);
      else cooling.push({ candidate, until: health.cooldownUntil });
    }
    cooling.sort((a, b) => a.until - b.until);
    let ordered;
    if (container.pool?.strategy === 'round-robin' && healthy.length > 0) {
      const counter = this.rr.get(container.id) || 0;
      const offset = counter % healthy.length;
      this.rr.set(container.id, counter + 1);
      ordered = [...healthy.slice(offset), ...healthy.slice(0, offset), ...cooling.map((item) => item.candidate)];
    } else {
      ordered = [...healthy, ...cooling.map((item) => item.candidate)];
    }
    const maxAttempts = Math.max(1, Math.min(container.pool?.maxAttempts || ordered.length, 10));
    return ordered.slice(0, maxAttempts);
  }

  // ---- DSH adapter registration -----------------------------------------

  attachLlm(llm) {
    this.llm = llm;
    this.syncLlm();
  }

  detachLlm() {
    if (this.llmHandle) {
      try {
        this.llmHandle();
      } catch {
        // ignore disposal errors
      }
      this.llmHandle = null;
    }
    this.llm = null;
    this.liveProviders = [];
  }

  syncLlm() {
    if (!this.llm) return;
    const next = this.state.containers
      .filter((container) => container.enabled !== false && container.exposeToDsh !== false && container.models.length > 0)
      .map((container) => providerOf(container.id));
    try {
      if (next.length === 0) {
        if (this.llmHandle) {
          this.llmHandle();
          this.llmHandle = null;
        }
      } else if (!this.llmHandle) {
        this.llmHandle = this.llm.registerAdapter(next, this.adapter);
      } else {
        this.llmHandle.replace(next);
      }
      this.adapterError = null;
      this.liveProviders = next;
    } catch (error) {
      this.adapterError = error instanceof Error ? error.message : String(error);
      this.logger?.warn?.(`api-pool: 注册 DSH 模型提供方失败：${this.adapterError}`);
    }
  }

  // ---- container operations ---------------------------------------------

  withMutation(operation) {
    const run = this.mutationQueue.then(operation, operation);
    this.mutationQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  async createContainer(input) {
    return this.withMutation(() => this.createContainerLocked(input));
  }

  async createContainerLocked(input) {
    this.requireCredentials();
    const draft = normalizeContainerDraft(input, {
      mode: 'create',
      existingContainers: this.state.containers,
    });
    const clientKey = randomKey();
    const authRef = credentialRefFor(draft.id);
    const createdRefs = [];
    try {
      await this.credentials.set(authRef, clientKey);
      createdRefs.push(authRef);
      const upstreams = [];
      for (const upstream of draft.upstreams) {
        const ref = credentialRefFor(draft.id, upstream.id);
        if (upstream._apiKey) {
          await this.credentials.set(ref, upstream._apiKey);
          createdRefs.push(ref);
        }
        upstreams.push(stripEditorFields(upstream, ref));
      }
      const container = { ...draft, authRef, upstreams };
      const nextContainers = [...this.state.containers, container];
      await saveState(this.config.dataDir, { containers: nextContainers });
      this.state.containers = nextContainers;
    } catch (error) {
      await this.rollbackRefs(createdRefs);
      throw error;
    }
    this.syncLlm();
    return { container: await this.publicContainer(this.getContainer(draft.id)), clientKey };
  }

  async updateContainer(id, input) {
    return this.withMutation(() => this.updateContainerLocked(id, input));
  }

  async updateContainerLocked(id, input) {
    this.requireCredentials();
    const existing = this.getContainer(id);
    if (!existing) throw notFound(`找不到容器：${id}`);
    const draft = normalizeContainerDraft(input, {
      mode: 'update',
      existing,
      existingContainers: this.state.containers,
    });
    const oldUpstreams = new Map(existing.upstreams.map((upstream) => [upstream.id, upstream]));
    const newIds = new Set(draft.upstreams.map((upstream) => upstream.id));
    const removedRefs = existing.upstreams.filter((upstream) => !newIds.has(upstream.id)).map((upstream) => upstream.apiKeyRef);
    const upstreams = [];
    const credentialOps = [];
    for (const upstream of draft.upstreams) {
      const old = oldUpstreams.get(upstream.id);
      const ref = old?.apiKeyRef || credentialRefFor(draft.id, upstream.id);
      if (upstream._apiKey) credentialOps.push({ ref, kind: 'set', value: upstream._apiKey });
      else if (upstream._clearKey && old) credentialOps.push({ ref, kind: 'unset' });
      upstreams.push(stripEditorFields(upstream, ref));
    }
    const container = {
      ...draft,
      authRef: existing.authRef || credentialRefFor(existing.id),
      upstreams,
    };
    const nextContainers = this.state.containers.map((item) => (item.id === id ? container : item));
    // Credential edits and the state write form one transaction: if either
    // fails, restore the previous credential values so the running container
    // never mixes its old endpoint with a new key (or a cleared key).
    const transaction = await this.applyCredentialOps(credentialOps);
    try {
      await saveState(this.config.dataDir, { containers: nextContainers });
    } catch (error) {
      await this.rollbackCredentialOps(transaction.applied, transaction.snapshots);
      throw error;
    }
    this.state.containers = nextContainers;
    for (const ref of removedRefs) {
      try { await this.credentials.unset(ref); } catch { /* key cleanup is best effort */ }
    }
    // Remove round-robin counters and health for upstreams that disappeared.
    for (const old of existing.upstreams) {
      if (!newIds.has(old.id)) this.health.delete(this.healthKey(existing, old));
    }
    this.syncLlm();
    return this.publicContainer(this.getContainer(id));
  }

  async deleteContainer(id) {
    return this.withMutation(() => this.deleteContainerLocked(id));
  }

  async deleteContainerLocked(id) {
    const existing = this.getContainer(id);
    if (!existing) throw notFound(`找不到容器：${id}`);
    const nextContainers = this.state.containers.filter((item) => item.id !== id);
    await saveState(this.config.dataDir, { containers: nextContainers });
    this.state.containers = nextContainers;
    for (const ref of [existing.authRef, ...existing.upstreams.map((upstream) => upstream.apiKeyRef)]) {
      if (ref && this.credentials && typeof this.credentials.unset === 'function') {
        try { await this.credentials.unset(ref); } catch { /* best effort */ }
      }
    }
    this.resetHealth(id);
    this.syncLlm();
    return { id };
  }

  async setFlags(id, patch) {
    return this.withMutation(() => this.setFlagsLocked(id, patch));
  }

  async setFlagsLocked(id, patch) {
    const existing = this.getContainer(id);
    if (!existing) throw notFound(`找不到容器：${id}`);
    const container = {
      ...existing,
      ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
      ...(typeof patch.exposeToDsh === 'boolean' ? { exposeToDsh: patch.exposeToDsh } : {}),
      updatedAt: nowIso(),
    };
    const nextContainers = this.state.containers.map((item) => (item.id === id ? container : item));
    await saveState(this.config.dataDir, { containers: nextContainers });
    this.state.containers = nextContainers;
    this.syncLlm();
    return this.publicContainer(container);
  }

  async rotateClientKey(id) {
    return this.withMutation(() => this.rotateClientKeyLocked(id));
  }

  async rotateClientKeyLocked(id) {
    this.requireCredentials();
    const existing = this.getContainer(id);
    if (!existing) throw notFound(`找不到容器：${id}`);
    const ref = existing.authRef || credentialRefFor(id);
    const clientKey = randomKey();
    if (!existing.authRef) {
      const oldValue = await this.snapshotRef(ref);
      await this.credentials.set(ref, clientKey);
      const updated = { ...existing, authRef: ref };
      const nextContainers = this.state.containers.map((item) => (item.id === id ? updated : item));
      try {
        await saveState(this.config.dataDir, { containers: nextContainers });
        this.state.containers = nextContainers;
      } catch (error) {
        await this.rollbackCredentialOps([{ ref, kind: 'set' }], new Map([[ref, oldValue]]));
        throw error;
      }
      return { id, clientKey };
    }
    await this.credentials.set(ref, clientKey);
    return { id, clientKey };
  }

  async revealClientKey(id) {
    const existing = this.getContainer(id);
    if (!existing) throw notFound(`找不到容器：${id}`);
    const clientKey = await this.resolveRef(existing.authRef);
    if (!clientKey) throw invalid('该容器尚未生成接入密钥，请点击「轮换密钥」生成', 'MISSING_CREDENTIAL', 409);
    return { id, clientKey };
  }

  async rollbackRefs(refs) {
    if (!this.credentials || typeof this.credentials.unset !== 'function') return;
    for (const ref of refs.reverse()) {
      try { await this.credentials.unset(ref); } catch { /* best effort */ }
    }
  }

  async snapshotRef(ref) {
    try {
      return await this.resolveRef(ref);
    } catch {
      return '';
    }
  }

  async applyCredentialOps(ops) {
    if (!ops.length) return { snapshots: new Map(), applied: [] };
    const snapshots = new Map();
    for (const op of ops) {
      if (!snapshots.has(op.ref)) snapshots.set(op.ref, await this.snapshotRef(op.ref));
    }
    const applied = [];
    try {
      for (const op of ops) {
        if (op.kind === 'set') await this.credentials.set(op.ref, op.value);
        else await this.credentials.unset(op.ref);
        applied.push(op);
      }
      return { snapshots, applied };
    } catch (error) {
      await this.rollbackCredentialOps(applied, snapshots);
      throw error;
    }
  }

  async rollbackCredentialOps(applied, snapshots) {
    for (const op of [...applied].reverse()) {
      const old = snapshots.get(op.ref) || '';
      try {
        if (old) await this.credentials.set(op.ref, old);
        else if (typeof this.credentials.unset === 'function') await this.credentials.unset(op.ref);
      } catch {
        // best effort compensation
      }
    }
  }

  // ---- credential / discovery helpers -----------------------------------

  async resolveDraftKey(input, { containerId, upstreamId } = {}) {
    const explicit = normalizeApiKey(input?.apiKey);
    if (explicit) return explicit;
    if (input?.clearKey === true) return '';
    if (containerId && upstreamId) {
      const container = this.getContainer(containerId);
      const stored = container?.upstreams?.find((item) => item.id === upstreamId);
      if (stored) {
        // Only reuse a stored key when the probe targets exactly the same
        // endpoint and auth shape. Letting a different baseUrl borrow the saved
        // key would turn discovery into a credential-exfiltration primitive.
        const draft = this.normalizeProbeDraft(input, { containerId, upstreamId });
        const sameTarget = draft.protocol === stored.protocol
          && draft.baseUrl === stored.baseUrl
          && (draft.authMode || 'auto') === (stored.authMode || 'auto')
          && (draft.authHeader || '') === (stored.authHeader || '')
          && (draft.authPrefix || '') === (stored.authPrefix || '');
        if (sameTarget) return this.resolveUpstreamKey(stored);
      }
    }
    return '';
  }

  normalizeProbeDraft(input, { containerId, upstreamId } = {}) {
    const existingUpstream = containerId && upstreamId
      ? this.getContainer(containerId)?.upstreams?.find((item) => item.id === upstreamId)
      : undefined;
    const merged = { ...(existingUpstream || {}), ...(isPlainObject(input) ? input : {}) };
    const probe = normalizeUpstream(merged, {
      index: 0,
      usedIds: new Set(),
      allowGenerateId: true,
    });
    return probe;
  }

  async fetchDiscoveredModels(upstream, apiKey) {
    const url = buildUpstreamUrl(upstream.protocol, upstream.baseUrl, upstream.query, 'models');
    const headers = buildUpstreamHeaders(upstream, apiKey, upstream.protocol, false);
    const startedAt = Date.now();
    const handle = await openUpstream({
      url,
      method: 'GET',
      headers,
      connectTimeoutMs: Math.min(upstream.connectTimeoutMs ?? 20000, 20000),
      idleTimeoutMs: Math.min(upstream.timeoutMs ?? 30000, 30000),
      insecureTLS: upstream.insecureTLS === true,
    });
    if (handle.status < 200 || handle.status >= 300) {
      const failure = await readUpstreamFailure(handle);
      throw Object.assign(new Error(failure.message), { failure, latencyMs: Date.now() - startedAt });
    }
    const json = await readResponseJson(handle.res, 8 * 1024 * 1024);
    handle.destroy();
    return { models: parseDiscoveredModels(upstream.protocol, json), latencyMs: Date.now() - startedAt };
  }

  async discoverModels(input) {
    const containerId = typeof input?.containerId === 'string' ? input.containerId : '';
    const upstreamId = typeof input?.upstreamId === 'string' ? input.upstreamId : '';
    const startedAt = Date.now();
    try {
      const probe = this.normalizeProbeDraft(input, { containerId, upstreamId });
      const apiKey = await this.resolveDraftKey(input, { containerId, upstreamId });
      const result = await this.fetchDiscoveredModels(probe, apiKey);
      return { ok: true, models: result.models, latencyMs: result.latencyMs };
    } catch (error) {
      const failure = error?.failure || failureFromError(error);
      return {
        ok: false,
        error: failure.code || 'SERVER',
        message: failure.message || String(error?.message || error),
        latencyMs: Date.now() - startedAt,
      };
    }
  }

  async testUpstream(input) {
    const startedAt = Date.now();
    const ids = Array.isArray(input?.upstreamIds) ? input.upstreamIds : [];
    const targets = [];
    if (typeof input?.containerId === 'string' && input?.upstreamId === undefined && !('baseUrl' in (input || {}))) {
      const container = this.getContainer(input.containerId);
      if (!container) throw notFound(`找不到容器：${input.containerId}`);
      const selected = ids.length > 0 ? container.upstreams.filter((u) => ids.includes(u.id)) : container.upstreams;
      for (const upstream of selected) targets.push({ upstream, apiKey: await this.resolveUpstreamKey(upstream) });
    } else {
      const probe = this.normalizeProbeDraft(input, { containerId: input?.containerId, upstreamId: input?.upstreamId });
      const apiKey = await this.resolveDraftKey(input, { containerId: input?.containerId, upstreamId: input?.upstreamId });
      targets.push({ upstream: probe, apiKey });
    }
    const results = [];
    for (const { upstream, apiKey } of targets) {
      const probeStarted = Date.now();
      try {
        const result = await this.fetchDiscoveredModels(upstream, apiKey);
        results.push({
          upstreamId: upstream.id,
          ok: true,
          latencyMs: result.latencyMs,
          count: result.models.length,
          models: result.models.slice(0, 8),
        });
      } catch (error) {
        const failure = error?.failure || failureFromError(error);
        results.push({
          upstreamId: upstream.id,
          ok: false,
          latencyMs: Date.now() - probeStarted,
          error: failure.code || 'SERVER',
          message: failure.message || String(error?.message || error),
        });
      }
    }
    return {
      ok: results.every((item) => item.ok),
      results,
      latencyMs: Date.now() - startedAt,
    };
  }

  // ---- public views ------------------------------------------------------

  baseOrigin() {
    if (this.gateway.origin) return this.gateway.origin;
    const host = this.config.host.includes(':') ? `[${this.config.host}]` : this.config.host;
    return `http://${host}:${this.config.port}`;
  }

  async publicContainer(container) {
    const origin = this.baseOrigin();
    const base = `${origin}/c/${container.id}`;
    const authInfo = await this.describeRef(container.authRef);
    const upstreams = [];
    for (const [index, upstream] of container.upstreams.entries()) {
      const keyInfo = await this.describeRef(upstream.apiKeyRef);
      const health = this.healthFor(container, upstream);
      upstreams.push({
        id: upstream.id,
        name: upstream.name,
        protocol: upstream.protocol,
        baseUrl: upstream.baseUrl,
        authMode: upstream.authMode,
        authHeader: upstream.authHeader,
        authPrefix: upstream.authPrefix,
        headers: upstream.headers || {},
        query: upstream.query || {},
        modelMap: upstream.modelMap || {},
        extraBody: upstream.extraBody || {},
        insecureTLS: upstream.insecureTLS === true,
        connectTimeoutMs: upstream.connectTimeoutMs ?? 20000,
        timeoutMs: upstream.timeoutMs ?? 300000,
        echoReasoning: upstream.echoReasoning !== false,
        maxTokensField: upstream.maxTokensField || 'auto',
        hasKey: keyInfo.configured,
        order: index,
        health: {
          state: health.state,
          failures: health.failures,
          cooldownUntil: health.cooldownUntil,
          lastStatus: health.lastStatus,
          lastLatencyMs: health.lastLatencyMs,
          lastError: health.lastError,
          lastErrorCode: health.lastErrorCode,
          lastUsedAt: health.lastUsedAt,
          lastModel: health.lastModel,
          successCount: health.successCount,
          failureCount: health.failureCount,
        },
      });
    }
    return {
      id: container.id,
      name: container.name,
      description: container.description || '',
      systemPrompt: container.systemPrompt || '',
      protocol: container.protocol,
      protocolLabel: protocolName(container.protocol),
      enabled: container.enabled !== false,
      exposeToDsh: container.exposeToDsh !== false,
      provider: providerOf(container.id),
      models: clone(container.models),
      pool: clone(container.pool),
      upstreams,
      clientKeyConfigured: authInfo.configured,
      baseUrls: {
        protocol: container.protocol,
        base: container.protocol === 'anthropic-messages' ? base : `${base}/v1`,
        endpoint: container.protocol === 'anthropic-messages' ? `${base}/v1/messages` : `${base}/v1/chat/completions`,
        models: `${base}/v1/models`,
      },
      createdAt: container.createdAt,
      updatedAt: container.updatedAt,
    };
  }

  async overview() {
    const containers = [];
    for (const container of this.state.containers) containers.push(await this.publicContainer(container));
    let liveProviders = [];
    if (this.llm && typeof this.llm.listProviders === 'function') {
      try {
        liveProviders = this.llm.listProviders()
          .filter((provider) => typeof provider?.id === 'string' && provider.id.startsWith('apipool-'));
      } catch {
        liveProviders = [];
      }
    }
    return {
      ok: true,
      version: this.version,
      gateway: {
        host: this.gateway.host,
        port: this.gateway.port,
        origin: this.baseOrigin(),
        listening: this.gateway.listening === true,
        error: this.gateway.error || null,
      },
      containers,
      dsh: {
        attached: Boolean(this.llm),
        providers: liveProviders,
        adapterError: this.adapterError,
      },
    };
  }
}

export { parseDiscoveredModels, normalizeApiKey, normalizeHeaders, normalizeQuery, normalizeModelMap, normalizeExtraBody };
