import os from 'node:os';
import path from 'node:path';

export const VERSION = '0.1.0';
// The running Harness version this bundle targets; used only for the public
// User-Agent attribution sent on upstream model calls (DSH's LlmAdapter
// contract). Keep in sync with package.json engines.dsh.
export const HARNESS_ATTRIBUTION_VERSION = '0.3.0-rc.4';
const PRODUCT_SUFFIX_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+(?:\/[!#$%&'*+.^_`|~0-9A-Za-z-]+)?$/u;

/** Standard DeepSeek Harness attribution User-Agent, including DSH_USER_AGENT_SUFFIX when valid. */
export function attributionUserAgent() {
  const base = `deepseek-harness/${HARNESS_ATTRIBUTION_VERSION} (+https://github.com/deepseek-ai/deepseek-harness)`;
  const suffix = process.env.DSH_USER_AGENT_SUFFIX;
  return suffix && PRODUCT_SUFFIX_RE.test(suffix) ? `${base} ${suffix}` : base;
}

function expandHome(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (text === '~') return os.homedir();
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(os.homedir(), text.slice(2));
  return text;
}

/**
 * Resolve the Host plugin row's configuration.
 * `dataDir` defaults to <DSH_HOME>/api-pool; tests may pass an explicit directory.
 */
export function normalizeConfig(rawConfig, env = process.env) {
  const raw = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  const host = typeof raw.host === 'string' && raw.host.trim() ? raw.host.trim() : '127.0.0.1';
  if (/[\s/?#@]/u.test(host)) {
    throw new Error('api-pool: config.host 必须是单个主机名或 IP 地址，不能包含协议、路径或空格');
  }
  const port = raw.port === undefined || raw.port === null || raw.port === '' ? 17890 : Number(raw.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('api-pool: config.port 必须是 0–65535 的整数');
  }
  let dataDir = expandHome(raw.dataDir);
  if (!dataDir) {
    const home = env.DSH_HOME && String(env.DSH_HOME).trim()
      ? env.DSH_HOME
      : path.join(os.homedir(), '.dsh');
    dataDir = path.join(home, 'api-pool');
  } else if (!path.isAbsolute(dataDir)) {
    dataDir = path.resolve(dataDir);
  }
  return { host, port, dataDir };
}

export function originOf(host, port) {
  const normalizedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${normalizedHost}:${port}`;
}
