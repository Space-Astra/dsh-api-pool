import { streamCanonical } from './engine.js';
import { isPlainObject } from './util.js';

const TEXT_ONLY = ['text'];

// Selectable reasoning levels for reasoning-enabled container models. Only
// levels the wire translation can actually honor are offered: "low", "medium",
// "high" and "max" map to upstream tiers (max is sent as xhigh on OpenAI Chat,
// the top Antigravity variant). An "off" effort is intentionally omitted
// because Antigravity Gemini variants cannot reliably disable thinking.
const REASONING_INFO = {
  efforts: [
    { id: 'low', name: 'Low', description: '低思考强度' },
    { id: 'medium', name: 'Medium', description: '中等思考强度（默认）' },
    { id: 'high', name: 'High', description: '高思考强度' },
    { id: 'max', name: 'Max', description: '最高思考强度（OpenAI Chat 上游发送 xhigh）' },
  ],
  defaultEffort: 'medium',
};

// DSH's abstract LlmAdapter is a concrete base class whose default methods are
// inherited by subclasses. This adapter is deliberately dependency-free and
// duck-typed, so it must provide those methods itself. Without
// providerRetryPolicy the real LlmRuntime.registerAdapter throws a TypeError.
// A zero-retry normal policy keeps the pool from hammering a quota-limited
// upstream; the container engine already owns its own cooldown/failover.
const NO_RETRY_POLICY = Object.freeze({
  mode: 'normal',
  maxRetries: 0,
  retryableCodes: Object.freeze([]),
  backoff: Object.freeze({ initialDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0.1 }),
});

function codedError(message, code) {
  const error = new Error(message);
  error.code = code;
  error.failure = { message, code };
  return error;
}

function textOfBlocks(blocks, separator = '\n') {
  if (!Array.isArray(blocks)) return '';
  const pieces = [];
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text) pieces.push(block.text);
    else if (block?.type === 'image') pieces.push('[image omitted: 当前 API 池模型声明为文本输入]');
  }
  return pieces.join(separator);
}

function normalizeFailure(failure) {
  const message = typeof failure?.message === 'string' && failure.message ? failure.message : 'API 池请求失败';
  const code = typeof failure?.code === 'string' && failure.code ? failure.code : 'SERVER';
  const out = { message, code };
  if (Number.isInteger(failure?.status) && failure.status >= 100 && failure.status <= 599) out.status = failure.status;
  if (Number.isFinite(failure?.providerRetryAfterMs) && failure.providerRetryAfterMs > 0) out.providerRetryAfterMs = failure.providerRetryAfterMs;
  if (typeof failure?.requestId === 'string' && failure.requestId) out.requestId = failure.requestId;
  return out;
}

function convertTools(tools) {
  if (!Array.isArray(tools)) return [];
  const out = [];
  for (const tool of tools) {
    if (!isPlainObject(tool) || typeof tool.name !== 'string' || !tool.name) continue;
    out.push({
      name: tool.name,
      description: typeof tool.description === 'string' ? tool.description : '',
      parameters: isPlainObject(tool.parameters) ? tool.parameters : { type: 'object', properties: {} },
    });
  }
  return out;
}

/**
 * Convert a DSH GenerateOptions request into the canonical IR. Replay metadata
 * from prior responses restores Anthropic thinking signatures block-for-block.
 */
export function canonicalFromDsh(options, modelDef) {
  const systemParts = [];
  if (typeof options.system === 'string' && options.system) systemParts.push(options.system);
  const messages = [];
  for (const message of options.messages || []) {
    if (!isPlainObject(message)) continue;
    if (message.role === 'system') {
      const text = textOfBlocks(message.content);
      if (text) systemParts.push(text);
      continue;
    }
    if (message.role === 'developer') {
      const text = textOfBlocks(message.content);
      if (text) systemParts.push(text);
      continue;
    }
    if (message.role === 'user') {
      const parts = [];
      for (const block of message.content || []) {
        if (block?.type === 'text' && typeof block.text === 'string') {
          if (block.text) parts.push({ type: 'text', text: block.text });
        } else if (block?.type === 'image') {
          parts.push({ type: 'text', text: '[image omitted: 当前 API 池模型声明为文本输入]' });
        }
      }
      if (parts.length) messages.push({ role: 'user', content: parts });
      continue;
    }
    if (message.role === 'assistant') {
      const replay = message.source?.replayState;
      const replayBlocks = Array.isArray(replay?.blocks) ? replay.blocks : [];
      const opaqueBlocks = Array.isArray(replay?.response?.opaqueThinkings) ? replay.response.opaqueThinkings : [];
      const parts = [];
      const pushOpaqueAfter = (position) => {
        for (const item of opaqueBlocks) {
          if (!isPlainObject(item) || item.afterBlock !== position || typeof item.data !== 'string' || !item.data) continue;
          parts.push({
            type: 'opaque_thinking',
            data: item.data,
            ...(typeof item.containerId === 'string' && typeof item.upstreamId === 'string' && typeof item.upstreamModel === 'string'
              ? {
                signatureSource: {
                  containerId: item.containerId,
                  upstreamId: item.upstreamId,
                  upstreamModel: item.upstreamModel,
                  protocol: item.protocol,
                },
              }
              : {}),
          });
        }
      };
      pushOpaqueAfter(0);
      for (const [index, block] of (message.content || []).entries()) {
        if (block?.type === 'reasoning' && typeof block.text === 'string') {
          const meta = replayBlocks[index];
          const signature = meta?.signature;
          const hasSource = typeof meta?.containerId === 'string' && typeof meta?.upstreamId === 'string' && typeof meta?.upstreamModel === 'string';
          parts.push({
            type: 'reasoning',
            text: block.text,
            ...(typeof signature === 'string' && signature && hasSource
              ? {
                signature,
                signatureSource: {
                  containerId: meta.containerId,
                  upstreamId: meta.upstreamId,
                  upstreamModel: meta.upstreamModel,
                  protocol: meta.protocol,
                },
              }
              : {}),
          });
        } else if (block?.type === 'text' && typeof block.text === 'string') {
          if (block.text) parts.push({ type: 'text', text: block.text });
        } else if (block?.type === 'tool-call') {
          parts.push({
            type: 'tool_use',
            id: typeof block.id === 'string' && block.id ? block.id : `call_${index}`,
            name: typeof block.name === 'string' ? block.name : '',
            arguments: typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}),
          });
        }
        pushOpaqueAfter(index + 1);
      }
      if (parts.length) messages.push({ role: 'assistant', content: parts });
      continue;
    }
    if (message.role === 'tool') {
      const callId = message.toolCallId || message.source?.callId;
      if (typeof callId !== 'string' || !callId) continue;
      messages.push({
        role: 'tool',
        tool_call_id: callId,
        content: textOfBlocks(message.content) || ' ',
        ...(message.isError === true ? { isError: true } : {}),
      });
    }
  }
  const canonical = {
    model: options.model,
    system: systemParts.join('\n\n'),
    messages,
    tools: convertTools(options.tools),
    stream: true,
  };
  if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) canonical.temperature = options.temperature;
  if (typeof options.maxTokens === 'number' && Number.isFinite(options.maxTokens) && options.maxTokens > 0) {
    canonical.maxTokens = Math.round(options.maxTokens);
  } else if (modelDef?.maxTokens) {
    canonical.maxTokens = modelDef.maxTokens;
  }
  if (Array.isArray(options.stop) && options.stop.length) canonical.stop = [...options.stop];
  if (modelDef?.reasoning) {
    // DSH materializes the model's defaultEffort before dispatch; direct
    // adapter callers that omit it get the same default here.
    const effort = typeof options.reasoningEffort === 'string' && options.reasoningEffort
      ? options.reasoningEffort
      : REASONING_INFO.defaultEffort;
    if (effort) canonical.reasoningEffort = effort;
  }
  return canonical;
}

/**
 * DSH LLM adapter for API pool containers. It intentionally has no dependency
 * on DSH packages: DSH registers it through ctx.llm.registerAdapter and calls
 * these duck-typed methods.
 */
export class ApiPoolAdapter {
  constructor(service) {
    this.service = service;
  }

  containerFor(provider) {
    const container = this.service.findProviderContainer(provider);
    if (!container) throw codedError(`API 池提供方当前不可用：${provider}`, 'NO_ADAPTER');
    return container;
  }

  providerInfo(provider) {
    const container = this.service.findProviderContainer(provider);
    return { id: provider, name: container?.name || provider };
  }

  /** Provider-owned retry policy required by DSH's LlmRuntime.prepareRoutes. */
  providerRetryPolicy(_provider) {
    return NO_RETRY_POLICY;
  }

  /** Text-only container models declare no provider-side image pricing. */
  imageRequestPricing(_provider, _model) {
    return undefined;
  }

  /** Preserve normalized image dimensions; the adapter turns images into text placeholders. */
  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes };
  }

  async listModels(provider) {
    const container = this.service.findProviderContainer(provider);
    if (!container) return [];
    return container.models.map((model) => ({
      provider,
      id: model.id,
      name: model.name || model.id,
      description: container.name,
      inputModalities: TEXT_ONLY,
    }));
  }

  resolveModelInfo(provider, model) {
    const container = this.containerFor(provider);
    const modelDef = this.service.findModel(container, model);
    if (!modelDef) throw codedError(`模型「${model}」不在容器 ${container.id} 的模型目录里`, 'UNKNOWN_MODEL');
    return {
      provider,
      id: model,
      name: modelDef.name || model,
      description: container.name,
      inputModalities: TEXT_ONLY,
      context: { contextWindow: modelDef.contextWindow },
      defaultMaxTokens: modelDef.maxTokens,
      ...(modelDef.reasoning ? { reasoning: REASONING_INFO } : {}),
    };
  }

  async resolveModel(provider, model) {
    return this.resolveModelInfo(provider, model);
  }

  async prepareCall(provider, model) {
    const live = this.containerFor(provider);
    const info = this.resolveModelInfo(provider, model);
    // Snapshot the whole generation (container config + resolved credentials)
    // so an edit between prepareCall and dispatch cannot send a new key to an
    // old endpoint or mix capability metadata from two generations.
    const container = structuredClone(live);
    const keys = new Map();
    for (const upstream of live.upstreams) {
      keys.set(upstream.id, await this.service.resolveUpstreamKey(upstream));
    }
    return {
      model: info,
      stream: (options) => this.streamWith(container, options, keys),
    };
  }

  stream(options) {
    let container;
    try {
      container = this.containerFor(options.provider);
    } catch (error) {
      return (async function* failed() {
        const failure = normalizeFailure(error?.failure || error);
        yield { type: 'finish', reason: { kind: 'error', failure } };
      })();
    }
    return this.streamWith(container, options);
  }

  async *streamWith(container, options, keys) {
    const signal = options.signal;
    let canonical;
    let modelDef;
    try {
      modelDef = this.service.findModel(container, options.model);
      if (!modelDef) throw codedError(`模型「${options.model}」不在容器 ${container.id} 的模型目录里`, 'UNKNOWN_MODEL');
      canonical = canonicalFromDsh(options, modelDef);
    } catch (error) {
      yield { type: 'finish', reason: { kind: 'error', failure: normalizeFailure(error?.failure || error) } };
      return;
    }

    let nextIndex = 0;
    let active = null; // { kind: 'text' | 'reasoning', index, text, meta }
    const replayBlocks = [];
    const pendingTools = new Map();
    const toolOrder = [];
    const opaqueThinkings = [];
    let serving = null;
    let usage;
    let finished = false;
    const outgoing = [];

    const closeActive = () => {
      if (!active) return;
      outgoing.push({
        type: 'block-end',
        index: active.index,
        block: active.kind === 'reasoning'
          ? { type: 'reasoning', text: active.text }
          : { type: 'text', text: active.text },
      });
      active = null;
    };
    const startBlock = (kind) => {
      closeActive();
      const index = nextIndex++;
      const meta = kind === 'reasoning' ? { type: 'reasoning', signature: '' } : { type: 'text' };
      replayBlocks.push(meta);
      active = { kind, index, text: '', meta };
      outgoing.push({ type: 'block-start', index, blockType: kind });
    };
    const emitTool = (tool) => {
      if (tool.emitted) return;
      tool.emitted = true;
      closeActive();
      const index = nextIndex++;
      replayBlocks.push({ type: 'tool-call' });
      const args = tool.arguments || '{}';
      outgoing.push({ type: 'block-start', index, blockType: 'tool-call' });
      outgoing.push({ type: 'tool-call-delta', index, id: tool.id, name: tool.name, argumentsDelta: args });
      outgoing.push({
        type: 'block-end',
        index,
        block: { type: 'tool-call', id: tool.id, name: tool.name, arguments: args },
      });
    };

    try {
      for await (const event of streamCanonical(this.service, container, canonical, {
        signal,
        allowThinking: true,
        keys,
      })) {
        if (event.type === 'meta') continue;
        if (event.type === 'upstream') {
          serving = event;
          continue;
        }
        if (event.type === 'opaque-thinking') {
          if (typeof event.data === 'string' && event.data) opaqueThinkings.push({ afterBlock: nextIndex, data: event.data });
          continue;
        }
        if (event.type === 'text-delta') {
          if (!event.text) continue;
          if (active?.kind !== 'text') startBlock('text');
          active.text += event.text;
          outgoing.push({ type: 'text-delta', index: active.index, text: event.text });
        } else if (event.type === 'reasoning-delta') {
          if (!event.text) continue;
          if (active?.kind !== 'reasoning') startBlock('reasoning');
          active.text += event.text;
          outgoing.push({ type: 'reasoning-delta', index: active.index, text: event.text });
        } else if (event.type === 'reasoning-signature') {
          if (active?.kind === 'reasoning' && event.signature) {
            active.meta.signature += event.signature;
          }
        } else if (event.type === 'tool-start') {
          const tool = { id: event.id, name: event.name || '', arguments: '', emitted: false };
          pendingTools.set(event.id, tool);
          toolOrder.push(tool);
        } else if (event.type === 'tool-delta') {
          let tool = pendingTools.get(event.id);
          if (!tool) {
            tool = { id: event.id, name: '', arguments: '', emitted: false };
            pendingTools.set(event.id, tool);
            toolOrder.push(tool);
          }
          tool.arguments += event.argumentsDelta || '';
        } else if (event.type === 'tool-end') {
          const tool = pendingTools.get(event.id);
          if (tool) emitTool(tool);
        } else if (event.type === 'usage') {
          usage = event.usage;
        } else if (event.type === 'finish') {
          closeActive();
          for (const tool of toolOrder) emitTool(tool);
          if (nextIndex === 0) {
            // DSH requires a normal completion with zero content blocks to be
            // classified as EMPTY_RESPONSE so its retry policy can act on it.
            outgoing.push({
              type: 'finish',
              reason: { kind: 'error', failure: { message: '上游返回了空响应', code: 'EMPTY_RESPONSE' } },
            });
          } else {
            if (serving) {
              for (const meta of replayBlocks) {
                if (meta.type !== 'reasoning') continue;
                meta.containerId = serving.containerId;
                meta.upstreamId = serving.upstreamId;
                meta.upstreamModel = serving.upstreamModel;
                meta.protocol = serving.protocol;
              }
              for (const item of opaqueThinkings) {
                item.containerId = serving.containerId;
                item.upstreamId = serving.upstreamId;
                item.upstreamModel = serving.upstreamModel;
                item.protocol = serving.protocol;
              }
            }
            if (usage) outgoing.push({ type: 'usage', usage: { ...usage } });
            const kind = event.reason === 'tool-calls' ? 'tool-calls' : event.reason === 'max-tokens' ? 'max-tokens' : 'stop';
            const response = { containerId: container.id };
            if (serving) {
              response.upstreamId = serving.upstreamId;
              response.upstreamModel = serving.upstreamModel;
              response.protocol = serving.protocol;
            }
            if (opaqueThinkings.length) response.opaqueThinkings = opaqueThinkings;
            outgoing.push({
              type: 'finish',
              reason: { kind },
              replayState: { response, blocks: replayBlocks },
            });
          }
          finished = true;
        } else if (event.type === 'error') {
          closeActive();
          const failure = normalizeFailure(event.failure);
          outgoing.push({
            type: 'finish',
            reason: signal?.aborted || failure.code === 'ABORTED'
              ? { kind: 'aborted', failure }
              : { kind: 'error', failure },
          });
          finished = true;
        }
        while (outgoing.length) yield outgoing.shift();
      }
    } catch (error) {
      closeActive();
      const failure = normalizeFailure(error?.failure || (signal?.aborted ? { message: '请求已取消', code: 'ABORTED' } : error));
      outgoing.push({
        type: 'finish',
        reason: signal?.aborted || failure.code === 'ABORTED'
          ? { kind: 'aborted', failure }
          : { kind: 'error', failure },
      });
      finished = true;
      while (outgoing.length) yield outgoing.shift();
      return;
    }
    if (outgoing.length) {
      while (outgoing.length) yield outgoing.shift();
    }
    if (!finished) {
      const failure = signal?.aborted
        ? { message: '请求已取消', code: 'ABORTED' }
        : { message: '上游流在完成前结束', code: 'STREAM_CLOSED' };
      yield {
        type: 'finish',
        reason: signal?.aborted ? { kind: 'aborted', failure } : { kind: 'error', failure },
      };
    }
  }
}
