import crypto from 'node:crypto';

export const CONTAINER_ID_RE = /^[a-z0-9][a-z0-9-]{1,31}$/u;
export const UPSTREAM_ID_RE = /^[a-z0-9][a-z0-9-]{0,23}$/u;
export const MODEL_ID_MAX = 200;
export const PROVIDER_PREFIX = 'apipool-';

export const INGRESS_PROTOCOLS = ['openai-chat', 'anthropic-messages'];
export const UPSTREAM_PROTOCOLS = ['openai-chat', 'anthropic-messages'];
export const AUTH_MODES = ['auto', 'bearer', 'x-api-key', 'api-key', 'custom', 'none'];
export const STRATEGIES = ['priority', 'round-robin'];

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

export function nowIso() {
  return new Date().toISOString();
}

export function randomKey(prefix = 'ap_') {
  return `${prefix}${crypto.randomBytes(24).toString('base64url')}`;
}

export function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) {
    // Compare against itself to keep the rejection roughly constant-time.
    crypto.timingSafeEqual(left, left);
    return false;
  }
  return crypto.timingSafeEqual(left, right);
}

/** Turn a label into a conservative URL-safe slug candidate for the UI/backend. */
export function suggestSlug(input) {
  return String(input ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 32)
    .replace(/-+$/gu, '');
}

export function providerOf(containerId) {
  return `${PROVIDER_PREFIX}${containerId}`;
}

export function credentialRefFor(containerId, upstreamId) {
  // The reference must be injective over (containerId, client | upstreamId):
  // naive underscore joining collides ('aa-bb' client vs container 'aa'
  // upstream 'bb'), which could let containers overwrite or leak each other's
  // credentials. Hash a NUL-delimited tuple instead.
  const tuple = upstreamId === undefined
    ? `${containerId}\u0000client`
    : `${containerId}\u0000upstream\u0000${upstreamId}`;
  const digest = crypto.createHash('sha256').update(tuple, 'utf8').digest('hex').slice(0, 24).toUpperCase();
  return upstreamId === undefined ? `APIPOOL_CLIENT_${digest}` : `APIPOOL_UP_${digest}`;
}

/**
 * Validate and normalize an upstream base URL. Query parameters belong in the
 * separate `query` map, and embedded credentials are refused so secrets stay
 * in the credential store.
 */
export function normalizeBaseUrl(value, { required = true } = {}) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) {
    if (!required) return '';
    throw invalid('上游 Base URL 不能为空');
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw invalid('上游 Base URL 不是合法地址');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw invalid('上游 Base URL 只支持 http:// 或 https://');
  }
  if (url.username || url.password) {
    throw invalid('请勿把用户名或密码写进 Base URL，API Key 请填在密钥字段');
  }
  if (url.search || url.hash) {
    throw invalid('Base URL 不能带查询参数或片段，请填到「高级 → 查询参数」');
  }
  const pathname = url.pathname.replace(/\/+$/u, '');
  return `${url.origin}${pathname}`;
}

export function invalid(message, code = 'INVALID_INPUT', status = 400) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  return error;
}

export function notFound(message, code = 'NOT_FOUND') {
  return invalid(message, code, 404);
}

export function sanitizeId(value, pattern, label) {
  const id = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!pattern.test(id)) {
    throw invalid(`${label} 需为 2–32 位小写字母、数字或连字符（上游 ID 为 1–24 位），且以字母或数字开头`);
  }
  return id;
}

export function normalizeInteger(value, { name, min, max, fallback }) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    throw invalid(`${name} 必须是 ${min}–${max} 的整数`);
  }
  return n;
}
