import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { isPlainObject } from './util.js';

export function statePath(dataDir) {
  return path.join(dataDir, 'state.json');
}

export async function loadState(dataDir) {
  const file = statePath(dataDir);
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { version: 1, containers: [] };
    throw new Error(`API 池无法读取状态文件 ${file}：${error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`API 池状态文件 ${file} 不是合法 JSON：${error.message}`);
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.containers)) {
    throw new Error(`API 池状态文件 ${file} 结构无效：缺少 containers 数组`);
  }
  return { version: 1, containers: parsed.containers };
}

export async function saveState(dataDir, state) {
  await fs.mkdir(dataDir, { recursive: true });
  const file = statePath(dataDir);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const text = `${JSON.stringify({ version: 1, containers: state.containers }, null, 2)}\n`;
  await fs.writeFile(tmp, text, { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmp, file);
}
