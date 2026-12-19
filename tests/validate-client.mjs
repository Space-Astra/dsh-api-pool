import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(root, 'client.js'), 'utf8');
let captured;
const sandbox = {
  window: { __ModuleLoader__: { load(def) { captured = def; } } },
  URL, console, setTimeout, clearTimeout,
};
vm.runInNewContext(src, sandbox, { filename: 'client.js' });
if (!captured) throw new Error('client.js did not call window.__ModuleLoader__.load');

let dicts;
let slot;
const fakeReact = {
  createElement() { return null; },
  useState() { return [null, () => {}]; },
  useEffect() {},
  useCallback(fn) { return fn; },
  useRef() { return { current: null }; },
  Fragment: 'fragment',
};
const mod = captured.factory((name) => {
  if (name === 'react') return fakeReact;
  throw new Error(`unexpected require: ${name}`);
});
const ctx = {
  effect(fn) { return fn(); },
  locale: {
    register(ns, d) { dicts = { ns, ...d }; return () => {}; },
    bind() { return (key) => (dicts.zh && dicts.zh[key]) || key; },
  },
  slots: {
    inject(name, callback) { callback(); },
    register(spec, component) {
      slot = { spec: { ...spec, label: spec.label && spec.label() }, component };
      return () => {};
    },
  },
};
mod.apply(ctx);

const errors = [];
if (captured.id !== '@local/dsh-api-pool') errors.push(`bad module id: ${captured.id}`);
if (!slot) errors.push('no slot registered');
else {
  if (slot.spec.name !== 'plugins.tab' || slot.spec.id !== 'api-pool') errors.push('unexpected slot registration');
  if (typeof slot.component !== 'function') errors.push('slot component is not a function');
}
if (!dicts) errors.push('locale dictionaries not registered');
else {
  const zhKeys = new Set(Object.keys(dicts.zh));
  const enKeys = new Set(Object.keys(dicts.en));
  for (const key of zhKeys) if (!enKeys.has(key)) errors.push(`en missing key: ${key}`);
  for (const key of enKeys) if (!zhKeys.has(key)) errors.push(`zh missing key: ${key}`);
  const usedLiterals = [...src.matchAll(/\bT\('([^']+)'/g)].map((m) => m[1]);
  for (const key of new Set(usedLiterals)) {
    if (key === 'card.health.' || key === 'protocol.' || key === 'form.strategy.') continue;
    if (!zhKeys.has(key)) errors.push(`zh missing used key: ${key}`);
    if (!enKeys.has(key)) errors.push(`en missing used key: ${key}`);
  }
  // Dynamic key families used by template strings.
  for (const state of ['idle', 'ok', 'cooldown', 'error']) {
    if (!zhKeys.has(`card.health.${state}`)) errors.push(`missing health key ${state}`);
  }
  for (const protocol of ['openai-chat', 'anthropic-messages']) {
    if (!zhKeys.has(`protocol.${protocol}`)) errors.push(`missing protocol key ${protocol}`);
  }
  for (const strategy of ['priority', 'round-robin']) {
    if (!zhKeys.has(`form.strategy.${strategy}`)) errors.push(`missing strategy key ${strategy}`);
  }
}

// Cheap duplicate-key detector for the two top-level dictionary literals.
for (const lang of ['zh', 'en']) {
  const start = src.indexOf(`const ${lang} = {`);
  const end = src.indexOf('\n    };', start);
  const body = src.slice(start, end);
  const seen = new Map();
  for (const match of body.matchAll(/^\s{6}'([^']+)':/gm)) {
    const key = match[1];
    if (seen.has(key)) errors.push(`duplicate key in ${lang}: ${key} (lines-offset ${seen.get(key)} & ${match.index})`);
    seen.set(key, match.index);
  }
}

if (errors.length) {
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log(`client ok: id=${captured.id}, slot=${slot.spec.name}#${slot.spec.id}, label=${slot.spec.label}, zh=${Object.keys(dicts.zh).length}, en=${Object.keys(dicts.en).length}`);
