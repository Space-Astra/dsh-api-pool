/* API 容器池 — Plugins page tab (hand-written Client module for DeepSeek Harness). */
window.__ModuleLoader__.load({
  id: '@local/dsh-api-pool',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef, useCallback } = React;

    const NS = 'dsh-api-pool';
    const API = '/api-pool/api';
    const ID_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;
    const PROTOCOLS = ['openai-chat', 'anthropic-messages'];
    const AUTH_MODES = ['auto', 'bearer', 'x-api-key', 'api-key', 'custom', 'none'];
    const STRATEGIES = ['priority', 'round-robin'];

    const zh = {
      'tab.title': 'API 池',
      'page.title': 'API 容器池',
      'page.subtitle': '把反代、自定义鉴权、请求头、协议差异和模型映射封装进一个个隔离的容器：对外暴露标准本地 API，并可直接在对话的模型选择器中使用。',
      'action.refresh': '刷新',
      'action.refreshing': '读取中…',
      'action.new': '新建容器',
      'action.save': '保存容器',
      'action.saving': '保存中…',
      'action.cancel': '取消',
      'action.back': '← 返回列表',
      'action.edit': '编辑',
      'action.delete': '删除',
      'action.deleteConfirm': '确认删除',
      'action.rotate': '轮换密钥',
      'action.rotateConfirm': '确认轮换',
      'action.copyBase': '复制基址',
      'action.copyKey': '复制密钥',
      'action.copy': '复制',
      'action.dismiss': '知道了',
      'action.addModel': '添加模型',
      'action.addUpstream': '添加上游',
      'action.remove': '移除',
      'action.discover': '从上游拉取模型',
      'action.discovering': '正在探测 /models…',
      'action.addSelected': '添加所选模型',
      'action.probe': '探测 /models',
      'action.probing': '探测中…',
      'action.advancedShow': '展开高级设置',
      'action.advancedHide': '收起高级设置',
      'state.loading': '正在读取 API 池状态…',
      'state.error': '读取失败',
      'state.retry': '重试',
      'state.emptyTitle': '还没有 API 容器',
      'state.emptyHint': '每个容器隔离一套反代或特殊 API 设置。创建后，它会得到一个本地标准 API，以及一个直接出现在 DSH 模型选择器里的提供方。',
      'state.step1': '新建容器，填写上游 Base URL、协议和 API Key',
      'state.step2': '手填模型 ID，或点「从上游拉取模型」',
      'state.step3': '保存后在对话模型选择器里选择该容器分组；外部客户端用本地 API 基址和容器接入密钥访问',
      'gateway.title': '本地网关',
      'gateway.running': '运行中',
      'gateway.stopped': '未监听',
      'gateway.stoppedHint': '本地网关未监听，但 DSH 模型提供方仍可直接工作。请修改插件配置里的 host / port，再在插件页重新加载。',
      'gateway.dshAttached': 'DSH 模型适配器已连接',
      'gateway.dshDetached': 'DSH 模型适配器未连接（llm 服务不可用）',
      'gateway.providers': '已接入提供方',
      'gateway.adapterError': '模型提供方注册异常：{msg}',
      'notice.copied': '已复制{label}',
      'notice.copyFailed': '复制失败，请手动选择复制',
      'notice.saved': '容器已保存',
      'notice.created': '容器已创建，接入密钥已生成，可在卡片中查看或复制',
      'notice.deleted': '容器已删除，其模型提供方与关联密钥已清理',
      'notice.rotated': '接入密钥已轮换，旧密钥立即失效',
      'notice.healthReset': '已重置该容器的上游健康状态',
      'notice.enabled': '容器已启用',
      'notice.disabled': '容器已停用',
      'notice.dshOn': '已接入 DSH 模型选择器',
      'notice.dshOff': '已从 DSH 模型选择器移除（本地 API 仍可用）',
      'notice.revealed': '已读取接入密钥，请勿在公共场合展示',
      'notice.copiedKey': '接入密钥已复制',
      'notice.refreshDone': '已刷新',
      'protocol.openai-chat': 'OpenAI Chat',
      'protocol.anthropic-messages': 'Anthropic Messages',
      'badge.reasoning': '推理',
      'badge.dshOn': '已接入 DSH',
      'badge.dshOff': '仅本地 API',
      'badge.dshPending': '待生效',
      'badge.disabled': '已停用',
      'badge.systemPrompt': '自定义提示词',
      'badge.keyMissing': '缺少密钥',
      'badge.keySaved': '密钥已保存',
      'badge.keyClearing': '保存后清除',
      'badge.keyUnset': '未设置密钥',
      'badge.keyNotNeeded': '无需鉴权',
      'card.models': '对外模型',
      'card.upstreams': '上游池',
      'card.localBase': '本地 API 基址',
      'card.provider': 'DSH 提供方 ID：{id}',
      'card.providerOff': '未接入 DSH 模型选择器，可在右侧开关开启',
      'card.keyTitle': '接入密钥（仅本机页面可见）',
      'card.keyHint': '外部客户端调用本地 API 时，用 Authorization: Bearer <密钥> 或 x-api-key: <密钥>。展开 60 秒后自动隐藏。',
      'card.modelCount': '{n} 个对外模型',
      'card.dshLive': 'DSH 模型选择器可用',
      'card.dshNotLive': '尚未在 DSH 中生效（检查顶部的适配器状态）',
      'card.dshDisabled': '容器已停用；提供方已移除',
      'card.health.idle': '未使用',
      'card.health.ok': '正常',
      'card.health.cooldown': '冷却中',
      'card.health.error': '异常',
      'card.health.ready': '可重试',
      'card.copyBaseLabel': '本地 API 基址',
      'card.copyKeyLabel': '接入密钥',
      'card.copyEndpointLabel': '完整端点',
      'card.modelsEmpty': '没有模型',
      'card.showKey': '显示密钥',
      'action.hideKey': '隐藏密钥',
      'action.resetHealth': '重置健康',
      'action.resetHealthHint': '清除该容器上游的冷却与错误计数',
      'confirm.deleteText': '删除容器「{name}」？它在 DSH 模型选择器中的提供方和已保存的密钥会一并清理，且不可恢复。',
      'confirm.rotateText': '轮换「{name}」的接入密钥？旧的本地 API 密钥会立即失效，DSH 模型选择器中的调用不受影响。',
      'confirm.discardText': '有未保存的修改，返回列表会丢弃它们。',
      'action.discard': '放弃修改',
      'action.keepEditing': '继续编辑',
      'form.createTitle': '新建 API 容器',
      'form.editTitle': '编辑容器：{name}',
      'form.basic': '基础信息',
      'form.name': '容器名称',
      'form.namePh': '例如：DeepSeek 主线路 / Claude 反代 A',
      'form.id': '容器标识',
      'form.idPh': '例如 deepseek-main',
      'form.idHint': '2–32 位小写字母、数字或连字符；用于本地路径 /c/<标识>/ 与 DSH 提供方 ID apipool-<标识>。保存后不可修改。',
      'form.protocol': '入口协议（对外 API 形状）',
      'form.protocolHint': '决定本地 API 的接口形状与外部客户端调用方式。DSH 模型选择器会自动适配，不受这里影响。',
      'form.description': '描述（可选）',
      'form.descriptionPh': '备注这条线路的用途、额度或注意事项',
      'form.systemPrompt': '自定义提示词（系统提示词前缀）',
      'form.systemPromptPh': '例如：你是一个严谨的代码审查助手，回答先给结论……\n留空则不注入。',
      'form.systemPromptHint': '每次经此容器发出的请求（DSH 模型与外部 API）都会把这段文本合并到系统提示词最前面；留空不注入。最长 32768 字符，修改后新请求立即生效。',
      'form.enable': '启用容器',
      'form.enableHint': '关闭后本地 API 与 DSH 模型提供方都暂停',
      'form.exposeDsh': '接入 DSH 模型选择器',
      'form.exposeHint': '保存后以 apipool-<标识> 注册为 DSH 模型提供方',
      'form.models': '对外模型',
      'form.modelsHint': '这里是容器对外声明的模型 ID；上游真实模型名可在上游的「模型映射」里覆盖。',
      'form.modelId': '模型 ID',
      'form.modelName': '显示名称（可选）',
      'form.modelNamePh': '留空则显示模型 ID',
      'form.contextWindow': '上下文窗口',
      'form.maxTokens': '最大输出 tokens',
      'form.modelReasoning': '推理模型',
      'form.modelReasoningHint': '在 DSH 中提供 low/medium/high/max 档位（默认 medium），并允许上游返回推理内容',
      'form.modelAdd': '添加模型',
      'form.modelRemove': '移除此模型',
      'form.notFilled': '未填地址',
      'form.discoverTitle': '拉取上游模型目录',
      'form.discoverFrom': '探测上游',
      'form.discoverHint': '向该上游的 GET /models 发请求。已保存密钥的上游只有在协议、Base URL 与鉴权设置都未改动且输入框留空时，才会复用已保存的密钥；改过目标或新上游请重新填写 API Key（仅本次探测使用，不会因探测而保存）。',
      'form.discoverEmpty': '上游没有返回可用模型',
      'form.discoverAllExisting': '上游返回的 {n} 个模型都已在当前目录中',
      'form.discoverFailed': '拉取失败：{msg}',
      'form.discoverFound': '找到 {n} 个模型，勾选要加入容器目录的模型',
      'form.discoverAdded': '已添加所选模型',
      'form.discoverSelectAll': '全选 / 取消全选',
      'form.pool': '上游池',
      'form.poolHint': '同一容器下可放多个上游：按优先级时主上游失败才切换；轮询时在健康上游间轮流分配。',
      'form.strategy': '调度策略',
      'form.strategy.priority': '优先级故障转移（priority）',
      'form.strategy.round-robin': '轮询分流（round-robin）',
      'form.cooldown': '失败冷却（毫秒）',
      'form.cooldownHint': '重试类错误（401/403/429/5xx、网络错误等）触发冷却，期间优先跳过该上游；连续失败会指数退避，最长 10 分钟。填 0 关闭冷却。',
      'form.maxAttempts': '单次最多尝试上游数',
      'form.maxAttemptsHint': '一次请求最多尝试几个上游（1–10）；健康上游优先，只有它们失败时才动用冷却中的上游。',
      'form.upstreamN': '上游 {n}',
      'form.upstreamName': '名称',
      'form.upstreamNamePh': '例如：主反代 / 备用号 1',
      'form.upstreamProtocol': '上游协议',
      'form.baseUrl': 'Base URL',
      'form.baseUrlPhOpenAI': 'https://relay.example.com/v1',
      'form.baseUrlPhAnthropic': 'https://relay.example.com（可带 /v1）',
      'form.baseUrlHintOpenAI': 'OpenAI Chat：容器会请求 {base}/chat/completions 与 {base}/models；根域名会自动补 /v1。',
      'form.baseUrlHintAnthropic': 'Anthropic Messages：容器会请求 {base}/v1/messages（若 Base URL 已以 /v1 结尾则补 /messages）；可填完整 /v1/messages 地址。',
      'form.authMode': '鉴权方式',
      'auth.auto': '自动（OpenAI 用 Bearer，Anthropic 用 x-api-key）',
      'auth.bearer': 'Authorization: Bearer',
      'auth.x-api-key': 'x-api-key',
      'auth.api-key': 'api-key（如 Azure）',
      'auth.custom': '自定义请求头',
      'auth.none': '无鉴权',
      'auth.noneHint': '该上游不会收到鉴权头；如果它其实需要密钥，请把鉴权方式改回来。',
      'form.authHeader': '鉴权头名称',
      'form.authHeaderPh': '例如 x-api-key',
      'form.authPrefix': '值前缀',
      'form.authPrefixPh': '例如 Bearer （带空格）',
      'form.apiKey': 'API Key',
      'form.apiKeySavedPh': '已保存（留空保持不变）',
      'form.apiKeyClearingPh': '保存后将清除密钥',
      'form.apiKeyPh': 'sk-...',
      'form.apiKeyHint': '密钥只写入 Harness 凭据库，不保存在容器状态文件里，也不会在页面回显。',
      'form.apiKeyWillClearHint': '已勾选清除：保存后删除已存密钥；探测与拉取模型不会回退使用旧密钥。',
      'form.clearKey': '清除已保存的密钥',
      'form.probeTitle': '探测结果',
      'form.probeOk': '连接成功：{ms} ms，/models 返回 {n} 个模型',
      'form.probeFail': '探测失败：{msg}',
      'form.advancedShow': '高级设置（Headers / 查询参数 / 模型映射 / 附加请求体 / TLS / 超时）',
      'form.advancedHide': '收起高级设置',
      'form.headers': '自定义 Headers（JSON 对象）',
      'form.headersPh': '{\n  "X-Relay-Token": "..."\n}',
      'form.headersHint': '只允许可见 ASCII 值；Host、Content-Length、Connection、Accept-Encoding 等由容器管理。鉴权头由上面的鉴权方式填写，同名会被覆盖。',
      'form.query': '查询参数（JSON 对象）',
      'form.queryPh': '{\n  "api-version": "2026-01-01"\n}',
      'form.queryHint': '附加到推理与 /models 请求的 URL 上，例如 Azure 的 api-version。',
      'form.modelMap': '模型映射（JSON 对象）',
      'form.modelMapPh': '{\n  "对外模型A": "上游真实模型" \n}',
      'form.modelMapHint': '键是容器对外模型 ID，值是上游实际模型 ID；值写 false 表示该上游不承接此模型。未列出的模型按原名透传。',
      'form.extraBody': '附加请求体（JSON 对象）',
      'form.extraBodyPh': '{\n  "thinking": { "type": "enabled" }\n}',
      'form.extraBodyHint': '浅合并进上游请求体，用于非标准开关（如思维链参数、top_p 等）；模型、消息、流式等核心字段以容器为准。',
      'form.insecureTLS': '跳过 TLS 证书校验（insecureTLS）',
      'form.insecureTLSHint': '仅用于自签证书的本地或可信反代；会降低传输安全性。',
      'form.echoReasoning': '在后续请求回传 reasoning_content',
      'form.echoReasoningHint': 'DeepSeek 等推理模型续写工具调用时需要；官方 api.openai.com 会自动关闭。',
      'form.connectTimeout': '连接超时（ms）',
      'form.idleTimeout': '空闲超时（ms）',
      'form.timeoutHint': '连接超时：等待响应头上限 1–120 秒；空闲超时：流式响应两段数据间或非流式读取的最长静默 1–3600 秒。',
      'form.removeUpstream': '移除此上游',
      'form.removeModel': '移除此模型',
      'form.footerHint': '保存后立即生效：新请求走新配置，进行中的流不受影响。',
      'form.noUpstreams': '至少保留一个上游',
      'validate.id': '容器标识需为 2–32 位小写字母、数字或连字符，且以字母或数字开头',
      'validate.name': '请填写容器名称（最多 80 字）',
      'validate.models': '至少添加一个模型，且每个模型的 ID 非空、不重复',
      'validate.modelNumber': '模型「{id}」的上下文窗口需 ≥256，最大输出需 ≥1 且不超过上下文窗口',
      'validate.upstreams': '至少保留一个上游',
      'validate.baseUrl': '上游「{name}」的 Base URL 必须以 http:// 或 https:// 开头，且不能带查询参数、片段或账号密码',
      'validate.auth': '上游「{name}」使用自定义鉴权时必须填写鉴权头名称',
      'validate.json': '上游「{name}」的「{field}」不是合法的 JSON 对象',
      'validate.number': '上游「{name}」的「{field}」不是有效整数',
      'validate.pool': '失败冷却与最多尝试次数必须是非负/正整数',
      'validate.systemPrompt': '自定义提示词不能超过 32768 个字符',
      'error.generic': '操作失败，请查看容器状态或服务日志',
      'error.NOT_FOUND': '找不到对应资源',
      'error.INVALID_INPUT': '输入无效，请检查填写内容',
      'error.INVALID_REQUEST': '请求无效',
      'error.ALREADY_EXISTS': '容器标识已存在',
      'error.CREDENTIALS_UNAVAILABLE': 'Harness 凭据服务不可用',
      'error.MISSING_CREDENTIAL': '缺少 API Key，请填写密钥或把鉴权方式改为「无」',
      'error.NETWORK': '无法连接 Host，请确认应用仍在运行',
      'error.BODY_TOO_LARGE': '请求体过大',
      'error.AUTH': '上游鉴权失败',
      'error.SERVER': '上游或服务返回错误',
      'error.GATEWAY_BIND': '本地网关无法绑定配置的 host / port；请修改插件配置后重新加载。',
      'error.RATE_LIMIT': '上游触发限流或过载',
      'error.TIMEOUT': '上游响应超时',
      'error.TRANSPORT': '无法连接上游',
      'error.QUOTA': '上游额度不足',
      'error.CONTEXT_WINDOW_EXCEEDED': '上下文超过上游窗口限制',
      'error.HTTP_404': '上游接口或模型不存在',
    };

    const en = {
      'tab.title': 'API pool',
      'page.title': 'API container pool',
      'page.subtitle': 'Wrap relays, custom auth, headers, protocol differences and model mappings into isolated containers. Each exposes a standard local API and can appear directly in the chat model picker.',
      'action.refresh': 'Refresh',
      'action.refreshing': 'Loading…',
      'action.new': 'New container',
      'action.save': 'Save container',
      'action.saving': 'Saving…',
      'action.cancel': 'Cancel',
      'action.back': '← Back to list',
      'action.edit': 'Edit',
      'action.delete': 'Delete',
      'action.deleteConfirm': 'Confirm delete',
      'action.rotate': 'Rotate key',
      'action.rotateConfirm': 'Confirm rotate',
      'action.copyBase': 'Copy base URL',
      'action.copyKey': 'Copy key',
      'action.copy': 'Copy',
      'action.dismiss': 'Dismiss',
      'action.addModel': 'Add model',
      'action.addUpstream': 'Add upstream',
      'action.remove': 'Remove',
      'action.discover': 'Fetch models from upstream',
      'action.discovering': 'Probing /models…',
      'action.addSelected': 'Add selected models',
      'action.probe': 'Probe /models',
      'action.probing': 'Probing…',
      'action.advancedShow': 'Show advanced settings',
      'action.advancedHide': 'Hide advanced settings',
      'state.loading': 'Loading API pool state…',
      'state.error': 'Failed to load',
      'state.retry': 'Retry',
      'state.emptyTitle': 'No API containers yet',
      'state.emptyHint': 'Each container isolates one relay or unusual API setup. It gets a standard local API and a provider that appears directly in the DSH model picker.',
      'state.step1': 'Create a container with an upstream base URL, protocol and API key',
      'state.step2': 'Enter model IDs or fetch them from the upstream',
      'state.step3': 'Save and pick the container group in the chat model picker; external clients use the local base URL and container key',
      'gateway.title': 'Local gateway',
      'gateway.running': 'Running',
      'gateway.stopped': 'Not listening',
      'gateway.stoppedHint': 'The local gateway is not listening, but DSH model providers still work directly. Change host / port in the plugin config and reload the row.',
      'gateway.dshAttached': 'DSH model adapter connected',
      'gateway.dshDetached': 'DSH model adapter not connected (llm service unavailable)',
      'gateway.providers': 'Attached providers',
      'gateway.adapterError': 'Provider registration error: {msg}',
      'notice.copied': 'Copied {label}',
      'notice.copyFailed': 'Copy failed; select and copy manually',
      'notice.saved': 'Container saved',
      'notice.created': 'Container created; its access key is ready to view or copy on the card',
      'notice.deleted': 'Container deleted; its model provider and stored keys were cleaned up',
      'notice.rotated': 'Access key rotated; the old key is now invalid',
      'notice.healthReset': 'Upstream health was reset for this container',
      'notice.enabled': 'Container enabled',
      'notice.disabled': 'Container disabled',
      'notice.dshOn': 'Added to the DSH model picker',
      'notice.dshOff': 'Removed from the DSH model picker (local API remains available)',
      'notice.revealed': 'Access key loaded; do not show it in public',
      'notice.copiedKey': 'Access key copied',
      'notice.refreshDone': 'Refreshed',
      'protocol.openai-chat': 'OpenAI Chat',
      'protocol.anthropic-messages': 'Anthropic Messages',
      'badge.reasoning': 'Reasoning',
      'badge.dshOn': 'DSH attached',
      'badge.dshOff': 'Local API only',
      'badge.dshPending': 'Pending',
      'badge.disabled': 'Disabled',
      'badge.systemPrompt': 'Custom prompt',
      'badge.keyMissing': 'Key missing',
      'badge.keySaved': 'Key saved',
      'badge.keyClearing': 'Will clear on save',
      'badge.keyUnset': 'No key set',
      'badge.keyNotNeeded': 'No auth needed',
      'card.models': 'Models',
      'card.upstreams': 'Upstream pool',
      'card.localBase': 'Local API base URL',
      'card.provider': 'DSH provider ID: {id}',
      'card.providerOff': 'Not attached to the DSH model picker; use the switch to enable',
      'card.keyTitle': 'Access key (visible only in this local page)',
      'card.keyHint': 'External clients call the local API with Authorization: Bearer <key> or x-api-key: <key>. Hides automatically after 60 seconds.',
      'card.modelCount': '{n} exposed models',
      'card.dshLive': 'Available in the DSH model picker',
      'card.dshNotLive': 'Not active in DSH yet (check the adapter status at the top)',
      'card.dshDisabled': 'Container is disabled; provider removed',
      'card.health.idle': 'Idle',
      'card.health.ok': 'Healthy',
      'card.health.cooldown': 'Cooling down',
      'card.health.error': 'Error',
      'card.health.ready': 'Ready',
      'card.copyBaseLabel': 'local API base URL',
      'card.copyKeyLabel': 'access key',
      'card.copyEndpointLabel': 'full endpoint',
      'card.modelsEmpty': 'No models',
      'card.showKey': 'Show key',
      'action.hideKey': 'Hide key',
      'action.resetHealth': 'Reset health',
      'action.resetHealthHint': 'Clear cooldown and failure counters for this container',
      'confirm.deleteText': 'Delete container "{name}"? Its DSH model provider and stored keys will be removed. This cannot be undone.',
      'confirm.rotateText': 'Rotate the access key of "{name}"? Existing local API keys stop working immediately; DSH model picker calls are unaffected.',
      'confirm.discardText': 'There are unsaved changes. Returning to the list discards them.',
      'action.discard': 'Discard changes',
      'action.keepEditing': 'Keep editing',
      'form.createTitle': 'New API container',
      'form.editTitle': 'Edit container: {name}',
      'form.basic': 'Basics',
      'form.name': 'Container name',
      'form.namePh': 'e.g. DeepSeek primary / Claude relay A',
      'form.id': 'Container ID',
      'form.idPh': 'e.g. deepseek-main',
      'form.idHint': '2–32 lowercase letters, digits or hyphens; used for /c/<id>/ and the DSH provider ID apipool-<id>. It cannot be changed later.',
      'form.protocol': 'Ingress protocol (external API shape)',
      'form.protocolHint': 'Sets the local API shape and how external clients call it. The DSH model picker adapts automatically either way.',
      'form.description': 'Description (optional)',
      'form.descriptionPh': 'Notes about this route, quota or caveats',
      'form.systemPrompt': 'Custom prompt (system prompt prefix)',
      'form.systemPromptPh': 'e.g. You are a strict code review assistant; lead with the conclusion…\nLeave blank to inject nothing.',
      'form.systemPromptHint': 'Every request through this container (DSH models and external API) gets this text merged in front of its system prompt; blank injects nothing. Up to 32768 characters; applies to new requests immediately after saving.',
      'form.enable': 'Enable container',
      'form.enableHint': 'When off, both the local API and the DSH provider pause',
      'form.exposeDsh': 'Attach to DSH model picker',
      'form.exposeHint': 'Registers apipool-<id> as a DSH model provider on save',
      'form.models': 'Exposed models',
      'form.modelsHint': 'Model IDs advertised by this container. Override the real upstream model name in the upstream model map.',
      'form.modelId': 'Model ID',
      'form.modelName': 'Display name (optional)',
      'form.modelNamePh': 'Defaults to model ID',
      'form.contextWindow': 'Context window',
      'form.maxTokens': 'Max output tokens',
      'form.modelReasoning': 'Reasoning model',
      'form.modelReasoningHint': 'Offers low/medium/high/max in DSH (default medium) and accepts upstream reasoning content',
      'form.modelAdd': 'Add model',
      'form.modelRemove': 'Remove this model',
      'form.notFilled': 'No base URL',
      'form.discoverTitle': 'Fetch upstream model catalog',
      'form.discoverFrom': 'Probe upstream',
      'form.discoverHint': 'Requests GET /models on the upstream. A saved key is reused only when the protocol, base URL and auth settings still match the stored upstream and the key input is blank; if you changed the target or use a new upstream, enter an API key (used for this probe only, not saved by probing).',
      'form.discoverEmpty': 'The upstream returned no usable models',
      'form.discoverAllExisting': 'All {n} models returned by the upstream are already in the catalog',
      'form.discoverFailed': 'Fetch failed: {msg}',
      'form.discoverFound': '{n} models found; tick the ones to add to this container',
      'form.discoverAdded': 'Selected models added',
      'form.discoverSelectAll': 'Select all / clear',
      'form.pool': 'Upstream pool',
      'form.poolHint': 'Multiple upstreams per container: priority failover uses the next one only after a failure; round-robin spreads requests across healthy upstreams.',
      'form.strategy': 'Scheduling strategy',
      'form.strategy.priority': 'Priority failover (priority)',
      'form.strategy.round-robin': 'Round-robin (round-robin)',
      'form.cooldown': 'Failure cooldown (ms)',
      'form.cooldownHint': 'Retryable errors (401/403/429/5xx, network errors) trigger cooldown and skip the upstream; repeated failures back off exponentially up to 10 minutes. 0 disables cooldown.',
      'form.maxAttempts': 'Max upstreams per request',
      'form.maxAttemptsHint': 'How many upstreams one request tries (1–10); healthy ones go first and cooling ones are used only after those fail.',
      'form.upstreamN': 'Upstream {n}',
      'form.upstreamName': 'Name',
      'form.upstreamNamePh': 'e.g. Primary relay / backup account',
      'form.upstreamProtocol': 'Upstream protocol',
      'form.baseUrl': 'Base URL',
      'form.baseUrlPhOpenAI': 'https://relay.example.com/v1',
      'form.baseUrlPhAnthropic': 'https://relay.example.com (optionally /v1)',
      'form.baseUrlHintOpenAI': 'OpenAI Chat: calls {base}/chat/completions and {base}/models; a bare host gets /v1.',
      'form.baseUrlHintAnthropic': 'Anthropic Messages: calls {base}/v1/messages (or {base}/messages when the base ends in /v1); a full /v1/messages URL also works.',
      'form.authMode': 'Authentication',
      'auth.auto': 'Auto (Bearer for OpenAI, x-api-key for Anthropic)',
      'auth.bearer': 'Authorization: Bearer',
      'auth.x-api-key': 'x-api-key',
      'auth.api-key': 'api-key (e.g. Azure)',
      'auth.custom': 'Custom header',
      'auth.none': 'No authentication',
      'auth.noneHint': 'No auth header will be sent; if the upstream turns out to need a key, switch authentication back.',
      'form.authHeader': 'Auth header name',
      'form.authHeaderPh': 'e.g. x-api-key',
      'form.authPrefix': 'Value prefix',
      'form.authPrefixPh': 'e.g. "Bearer " (with trailing space)',
      'form.apiKey': 'API key',
      'form.apiKeySavedPh': 'Saved (leave blank to keep)',
      'form.apiKeyClearingPh': 'Key will be cleared on save',
      'form.apiKeyPh': 'sk-...',
      'form.apiKeyHint': 'Keys go to the Harness credential store, never into the container state file, and are never echoed back.',
      'form.apiKeyWillClearHint': 'Clear is ticked: saving removes the stored key, and probes/model discovery will not fall back to it.',
      'form.clearKey': 'Clear the saved key',
      'form.probeTitle': 'Probe result',
      'form.probeOk': 'Connected: {ms} ms, /models returned {n} models',
      'form.probeFail': 'Probe failed: {msg}',
      'form.advancedShow': 'Advanced (Headers / query / model map / extra body / TLS / timeouts)',
      'form.advancedHide': 'Hide advanced settings',
      'form.headers': 'Custom Headers (JSON object)',
      'form.headersPh': '{\n  "X-Relay-Token": "..."\n}',
      'form.headersHint': 'Printable ASCII values only; Host, Content-Length, Connection and Accept-Encoding are managed by the pool. Fill the auth header above; same-name entries are overridden.',
      'form.query': 'Query parameters (JSON object)',
      'form.queryPh': '{\n  "api-version": "2026-01-01"\n}',
      'form.queryHint': 'Appended to inference and /models URLs, e.g. Azure api-version.',
      'form.modelMap': 'Model map (JSON object)',
      'form.modelMapPh': '{\n  "exposed-model": "real-upstream-model"\n}',
      'form.modelMapHint': 'Key is the exposed model ID; value is the real upstream ID. Use false to exclude this upstream for that model. Unlisted models pass through unchanged.',
      'form.extraBody': 'Extra request body (JSON object)',
      'form.extraBodyPh': '{\n  "thinking": { "type": "enabled" }\n}',
      'form.extraBodyHint': 'Shallow-merged into the upstream request for nonstandard switches (reasoning flags, top_p, ...); core model, messages and stream fields are authoritative.',
      'form.insecureTLS': 'Skip TLS certificate verification (insecureTLS)',
      'form.insecureTLSHint': 'Only for self-signed local or trusted relays; lowers transport security.',
      'form.echoReasoning': 'Echo reasoning_content on later requests',
      'form.echoReasoningHint': 'Needed by DeepSeek-style reasoning models when continuing after tool calls; api.openai.com disables it automatically.',
      'form.connectTimeout': 'Connect timeout (ms)',
      'form.idleTimeout': 'Idle timeout (ms)',
      'form.timeoutHint': 'Connect timeout waits for response headers (1–120 s); idle timeout bounds silence between stream chunks or while reading a non-stream body (1–3600 s).',
      'form.removeUpstream': 'Remove this upstream',
      'form.removeModel': 'Remove this model',
      'form.footerHint': 'Takes effect immediately on save: new requests use the new settings; in-flight streams keep theirs.',
      'form.noUpstreams': 'Keep at least one upstream',
      'validate.id': 'Container ID must be 2–32 lowercase letters, digits or hyphens, starting with a letter or digit',
      'validate.name': 'Enter a container name (up to 80 characters)',
      'validate.models': 'Add at least one model; each model ID must be present and unique',
      'validate.modelNumber': 'Model "{id}" needs a context window ≥256 and max output ≥1, no larger than the context window',
      'validate.upstreams': 'Keep at least one upstream',
      'validate.baseUrl': 'Upstream "{name}" needs an http:// or https:// Base URL without query, fragment or embedded credentials',
      'validate.auth': 'Upstream "{name}" needs a header name for custom authentication',
      'validate.json': 'Upstream "{name}" field "{field}" is not a valid JSON object',
      'validate.number': 'Upstream "{name}" field "{field}" is not a valid integer',
      'validate.pool': 'Cooldown and max attempts must be valid integers',
      'validate.systemPrompt': 'Custom prompt cannot exceed 32768 characters',
      'error.generic': 'Operation failed; check container status or service logs',
      'error.NOT_FOUND': 'The requested resource was not found',
      'error.INVALID_INPUT': 'Some fields are invalid; check the form',
      'error.INVALID_REQUEST': 'The request is invalid',
      'error.ALREADY_EXISTS': 'A container with this ID already exists',
      'error.CREDENTIALS_UNAVAILABLE': 'The Harness credential service is unavailable',
      'error.MISSING_CREDENTIAL': 'An API key is missing; enter one or choose no authentication',
      'error.NETWORK': 'Cannot reach the Host; confirm the app is running',
      'error.BODY_TOO_LARGE': 'Request body is too large',
      'error.AUTH': 'Upstream authentication failed',
      'error.SERVER': 'The upstream or service returned an error',
      'error.GATEWAY_BIND': 'The local gateway could not bind the configured host / port; update the plugin config and reload.',
      'error.RATE_LIMIT': 'The upstream is rate limiting or overloaded',
      'error.TIMEOUT': 'The upstream timed out',
      'error.TRANSPORT': 'Could not connect to the upstream',
      'error.QUOTA': 'The upstream quota is exhausted',
      'error.CONTEXT_WINDOW_EXCEEDED': 'The request exceeds the upstream context window',
      'error.HTTP_404': 'The upstream endpoint or model was not found',
    };

    let translate = (key) => zh[key] || key;
    function T(key, vars) {
      let text;
      try {
        text = translate(key);
      } catch {
        text = '';
      }
      if (!text) text = zh[key] || en[key] || key;
      text = String(text);
      if (vars) {
        text = text.replace(/\{(\w+)\}/g, (match, name) => (vars[name] === undefined ? match : String(vars[name])));
      }
      return text;
    }

    /** Localize backend diagnostics for English readers while keeping Chinese messages intact in zh. */
    function localizeRemoteMessage(message, code) {
      const raw = String(message || '');
      const isEnglish = translate('tab.title') === 'API pool';
      if (isEnglish && /[\u3400-\u9fff]/u.test(raw)) {
        if (code) {
          const key = `error.${code}`;
          const localized = T(key);
          if (localized && localized !== key) return localized;
        }
        return T('error.generic');
      }
      return raw || T('error.generic');
    }

    async function apiRequest(path, payload) {
      let response;
      try {
        response = await fetch(`${API}${path}`, {
          method: payload === undefined ? 'GET' : 'POST',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: payload === undefined ? {} : { 'content-type': 'application/json' },
          body: payload === undefined ? undefined : JSON.stringify(payload),
        });
      } catch {
        const error = new Error(T('state.error'));
        error.code = 'NETWORK';
        throw error;
      }
      let data = {};
      try {
        data = await response.json();
      } catch {
        data = {};
      }
      if (!response.ok || data.ok === false) {
        const error = new Error(localizeRemoteMessage(data.message || data.error || `HTTP ${response.status}`, data.error));
        error.code = data.error || `HTTP_${response.status}`;
        error.status = response.status;
        throw error;
      }
      return data;
    }

    async function copyText(text, label) {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text);
          return { ok: true, label };
        }
      } catch {
        // fall through to the selection fallback
      }
      try {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(area);
        return { ok: Boolean(ok), label };
      } catch {
        return { ok: false, label };
      }
    }

    function protocolLabel(protocol) {
      return T(`protocol.${protocol}`);
    }

    function shortNumber(value) {
      const n = Number(value);
      if (!Number.isFinite(n)) return '';
      if (n >= 1000000) return `${(n / 1000000).toFixed(n % 1000000 === 0 ? 0 : 1)}M`;
      if (n >= 1000) return `${(n / 1000).toFixed(n % 1000 === 0 ? 0 : 1)}K`;
      return String(n);
    }

    function hostOf(url) {
      try {
        const u = new URL(url);
        return `${u.host}${u.pathname === '/' ? '' : u.pathname}`;
      } catch {
        return url || '';
      }
    }

    function formatTime(value) {
      if (!value) return '';
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return '';
      return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }

    function parseJsonObjectText(text, labelKey, upstreamName) {
      const raw = String(text ?? '').trim();
      if (!raw) return {};
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error(T('validate.json', { name: upstreamName, field: T(labelKey) }));
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(T('validate.json', { name: upstreamName, field: T(labelKey) }));
      }
      return parsed;
    }

    function newModel() {
      return { id: '', name: '', contextWindow: '128000', maxTokens: '8192', reasoning: false };
    }

    function nextUpstreamId(upstreams) {
      const used = new Set(upstreams.map((u) => u.id));
      let n = upstreams.length + 1;
      while (used.has(`u${n}`)) n += 1;
      return `u${n}`;
    }

    function newUpstream(index, upstreams) {
      return {
        id: nextUpstreamId(upstreams || []),
        name: T('form.upstreamN', { n: index + 1 }),
        protocol: 'openai-chat',
        baseUrl: '',
        authMode: 'auto',
        authHeader: 'x-api-key',
        authPrefix: 'Bearer ',
        apiKey: '',
        clearKey: false,
        hasKey: false,
        headersText: '{}',
        queryText: '{}',
        modelMapText: '{}',
        extraBodyText: '{}',
        insecureTLS: false,
        echoReasoning: true,
        maxTokensField: 'auto',
        connectTimeoutMs: '20000',
        timeoutMs: '300000',
        showAdvanced: false,
      };
    }

    function emptyDraft(containers) {
      const used = new Set((containers || []).map((c) => c.id));
      let poolNumber = 1;
      while (used.has(`pool-${poolNumber}`)) poolNumber += 1;
      const base = { models: [newModel()], upstreams: [] };
      base.upstreams.push(newUpstream(0, []));
      return {
        id: `pool-${poolNumber}`,
        idTouched: false,
        name: '',
        description: '',
        systemPrompt: '',
        protocol: 'openai-chat',
        enabled: true,
        exposeToDsh: true,
        models: base.models,
        pool: { strategy: 'priority', cooldownMs: '60000', maxAttempts: '3' },
        upstreams: base.upstreams,
      };
    }

    function draftFromContainer(container) {
      return {
        id: container.id,
        idTouched: true,
        name: container.name || '',
        description: container.description || '',
        systemPrompt: container.systemPrompt || '',
        protocol: container.protocol,
        enabled: container.enabled !== false,
        exposeToDsh: container.exposeToDsh !== false,
        models: (container.models || []).map((model) => ({
          id: model.id,
          name: model.name || '',
          contextWindow: String(model.contextWindow ?? 128000),
          maxTokens: String(model.maxTokens ?? 8192),
          reasoning: model.reasoning === true,
        })),
        pool: {
          strategy: container.pool?.strategy || 'priority',
          cooldownMs: String(container.pool?.cooldownMs ?? 60000),
          maxAttempts: String(container.pool?.maxAttempts ?? 3),
        },
        upstreams: (container.upstreams || []).map((upstream) => ({
          id: upstream.id,
          name: upstream.name || '',
          protocol: upstream.protocol,
          baseUrl: upstream.baseUrl || '',
          authMode: upstream.authMode || 'auto',
          authHeader: upstream.authHeader || 'x-api-key',
          authPrefix: upstream.authPrefix ?? 'Bearer ',
          apiKey: '',
          clearKey: false,
          hasKey: upstream.hasKey === true,
          headersText: JSON.stringify(upstream.headers || {}, null, 2),
          queryText: JSON.stringify(upstream.query || {}, null, 2),
          modelMapText: JSON.stringify(upstream.modelMap || {}, null, 2),
          extraBodyText: JSON.stringify(upstream.extraBody || {}, null, 2),
          insecureTLS: upstream.insecureTLS === true,
          echoReasoning: upstream.echoReasoning !== false,
          maxTokensField: upstream.maxTokensField || 'auto',
          connectTimeoutMs: String(upstream.connectTimeoutMs ?? 20000),
          timeoutMs: String(upstream.timeoutMs ?? 300000),
          showAdvanced: Object.keys(upstream.headers || {}).length > 0
            || Object.keys(upstream.query || {}).length > 0
            || Object.keys(upstream.modelMap || {}).length > 0
            || Object.keys(upstream.extraBody || {}).length > 0
            || upstream.insecureTLS === true,
        })),
      };
    }

    /** Unsaved-change signature that ignores purely visual folds such as showAdvanced. */
    function draftSignature(draft) {
      return JSON.stringify({
        ...draft,
        upstreams: (draft.upstreams || []).map(({ showAdvanced, ...rest }) => rest),
      });
    }

    function buildPayload(draft) {
      const id = String(draft.id || '').trim().toLowerCase();
      if (!ID_RE.test(id)) throw new Error(T('validate.id'));
      const name = String(draft.name || '').trim();
      if (!name || name.length > 80) throw new Error(T('validate.name'));
      if (!Array.isArray(draft.models) || draft.models.length === 0) throw new Error(T('validate.models'));
      const seenModels = new Set();
      const models = draft.models.map((model) => {
        const mid = String(model.id || '').trim();
        if (!mid || seenModels.has(mid)) throw new Error(T('validate.models'));
        seenModels.add(mid);
        const contextWindow = Number(model.contextWindow);
        const maxTokens = Number(model.maxTokens);
        if (!Number.isInteger(contextWindow) || !Number.isInteger(maxTokens) || contextWindow < 256 || maxTokens < 1 || maxTokens > contextWindow) {
          throw new Error(T('validate.modelNumber', { id: mid }));
        }
        return {
          id: mid,
          name: String(model.name || '').trim() || mid,
          contextWindow,
          maxTokens,
          reasoning: model.reasoning === true,
        };
      });
      if (!Array.isArray(draft.upstreams) || draft.upstreams.length === 0) throw new Error(T('validate.upstreams'));
      const upstreams = draft.upstreams.map((upstream, index) => {
        const label = String(upstream.name || '').trim() || T('form.upstreamN', { n: index + 1 });
        const baseUrl = String(upstream.baseUrl || '').trim();
        let parsed;
        try {
          parsed = new URL(baseUrl);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('scheme');
          if (parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error('parts');
        } catch {
          throw new Error(T('validate.baseUrl', { name: label }));
        }
        if (upstream.authMode === 'custom' && !String(upstream.authHeader || '').trim()) {
          throw new Error(T('validate.auth', { name: label }));
        }
        const connectTimeoutMs = Number(upstream.connectTimeoutMs);
        const timeoutMs = Number(upstream.timeoutMs);
        const cooldownMs = Number(draft.pool.cooldownMs);
        const maxAttempts = Number(draft.pool.maxAttempts);
        if (!Number.isInteger(cooldownMs) || cooldownMs < 0 || !Number.isInteger(maxAttempts) || maxAttempts < 1) {
          throw new Error(T('validate.pool'));
        }
        if (!Number.isInteger(connectTimeoutMs) || connectTimeoutMs < 1000 || connectTimeoutMs > 120000) {
          throw new Error(T('validate.number', { name: label, field: T('form.connectTimeout') }));
        }
        if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 3600000) {
          throw new Error(T('validate.number', { name: label, field: T('form.idleTimeout') }));
        }
        const out = {
          id: upstream.id,
          name: String(upstream.name || '').trim() || T('form.upstreamN', { n: index + 1 }),
          protocol: upstream.protocol,
          baseUrl,
          authMode: upstream.authMode,
          authHeader: String(upstream.authHeader || '').trim(),
          authPrefix: String(upstream.authPrefix ?? ''),
          headers: parseJsonObjectText(upstream.headersText, 'form.headers', label),
          query: parseJsonObjectText(upstream.queryText, 'form.query', label),
          modelMap: parseJsonObjectText(upstream.modelMapText, 'form.modelMap', label),
          extraBody: parseJsonObjectText(upstream.extraBodyText, 'form.extraBody', label),
          insecureTLS: upstream.insecureTLS === true,
          echoReasoning: upstream.echoReasoning !== false,
          maxTokensField: upstream.maxTokensField || 'auto',
          connectTimeoutMs,
          timeoutMs,
        };
        const key = String(upstream.apiKey || '').trim();
        if (key) out.apiKey = key;
        else if (upstream.clearKey && upstream.hasKey) out.clearKey = true;
        return out;
      });
      const systemPrompt = String(draft.systemPrompt || '').replace(/\r\n?/g, '\n').trim();
      if (systemPrompt.length > 32768) throw new Error(T('validate.systemPrompt'));
      return {
        id,
        name,
        description: String(draft.description || '').trim(),
        systemPrompt,
        protocol: draft.protocol,
        enabled: draft.enabled !== false,
        exposeToDsh: draft.exposeToDsh !== false,
        models,
        pool: { strategy: draft.pool.strategy, cooldownMs: Number(draft.pool.cooldownMs), maxAttempts: Number(draft.pool.maxAttempts) },
        upstreams,
      };
    }

    // ---- small UI primitives ---------------------------------------------

    function Button(props) {
      const className = `ap-btn${props.variant ? ` ap-btn--${props.variant}` : ''}${props.small ? ' ap-btn--small' : ''}${props.className ? ` ${props.className}` : ''}`;
      return h('button', {
        type: 'button',
        className,
        onClick: props.onClick,
        disabled: props.disabled === true,
        autoFocus: props.autoFocus === true,
        title: props.title || undefined,
        'aria-label': props.ariaLabel || undefined,
      }, props.children);
    }

    function Switch(props) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': props.value ? 'true' : 'false',
        'aria-label': props.label || '',
        className: 'ap-switch',
        disabled: props.disabled === true,
        onClick: () => {
          if (!props.disabled && props.onChange) props.onChange(!props.value);
        },
      });
    }

    function Field(props) {
      const Tag = props.plain ? 'div' : 'label';
      return h(Tag, { className: `ap-field${props.wide ? ' ap-field--wide' : ''}${props.className ? ` ${props.className}` : ''}` },
        props.label ? h('span', { className: 'ap-label' }, props.label) : null,
        props.children,
        props.hint ? h('span', { className: 'ap-hint' }, props.hint) : null,
      );
    }

    function Badge(props) {
      return h('span', { className: `ap-badge${props.kind ? ` ap-badge--${props.kind}` : ''}`, title: props.title || undefined }, props.children);
    }

    function Empty(props) {
      return h('div', { className: 'ap-empty' },
        h('div', { className: 'ap-empty-title' }, props.title),
        props.hint ? h('p', { className: 'ap-empty-hint' }, props.hint) : null,
        props.children || null,
      );
    }

    function Notice(props) {
      if (!props.notice) return null;
      return h('div', { className: `ap-notice${props.notice.kind === 'bad' ? ' ap-notice--bad' : ''}${props.sticky ? ' ap-notice--sticky' : ''}`, role: 'status', 'aria-live': 'polite' },
        h('span', { className: 'ap-notice-text' }, props.notice.text),
        props.onDismiss ? h('button', { type: 'button', className: 'ap-notice-close', onClick: props.onDismiss, 'aria-label': T('action.dismiss') }, '×') : null,
      );
    }

    function HealthBadge(props) {
      const health = props.health || { state: 'idle' };
      const [now, setNow] = useState(Date.now());
      useEffect(() => {
        if (health.state !== 'cooldown' || !(health.cooldownUntil > Date.now())) return undefined;
        const timer = setInterval(() => {
          const current = Date.now();
          setNow(current);
          if (current >= health.cooldownUntil) clearInterval(timer);
        }, 1000);
        return () => clearInterval(timer);
      }, [health.state, health.cooldownUntil]);
      let state = health.state || 'idle';
      if (state === 'cooldown' && !(health.cooldownUntil > now)) state = 'ready';
      else if (state === 'idle' && health.lastErrorCode) state = 'ready';
      const kind = state === 'ok' ? 'ok' : state === 'cooldown' ? 'warn' : state === 'error' ? 'bad' : 'idle';
      const label = T(`card.health.${state}`);
      let detail = label;
      if (state === 'cooldown' && health.cooldownUntil > now) {
        const seconds = Math.max(1, Math.ceil((health.cooldownUntil - now) / 1000));
        detail = `${label} ${seconds}s`;
      } else if (health.lastStatus) {
        detail = `${label} ${health.lastStatus}`;
      }
      if (health.lastLatencyMs) detail += ` · ${health.lastLatencyMs}ms`;
      return h('span', {
        className: `ap-health ap-health--${kind}`,
        title: health.lastError ? localizeRemoteMessage(health.lastError, health.lastErrorCode) : detail,
      },
        h('span', { className: 'ap-dot', 'aria-hidden': 'true' }),
        detail,
      );
    }

    function KeyPanel(props) {
      if (!props.keyInfo) return null;
      return h('div', { className: 'ap-keypanel' },
        h('div', { className: 'ap-keypanel-head' },
          h('strong', null, T('card.keyTitle')),
          h('button', { type: 'button', className: 'ap-iconbtn', onClick: props.onClose, 'aria-label': T('action.dismiss') }, '×'),
        ),
        h('div', { className: 'ap-keyrow' },
          h('code', { className: 'ap-keycode' }, props.keyInfo.key),
          h(Button, { small: true, variant: 'primary', onClick: () => props.onCopy(props.keyInfo.key) }, T('action.copyKey')),
        ),
        h('div', { className: 'ap-hint' }, T('card.keyHint')),
      );
    }

    // ---- list page -------------------------------------------------------

    function ContainerCard(props) {
      const c = props.container;
      const [confirm, setConfirm] = useState(null);
      const busy = props.busyId === c.id;
      const enabled = c.enabled !== false;
      const expose = c.exposeToDsh !== false;
      const live = props.dshLive === true;
      const dshBadge = live
        ? h(Badge, { kind: 'ok' }, T('badge.dshOn'))
        : expose && enabled
          ? h(Badge, { kind: 'warn' }, T('badge.dshPending'))
          : h(Badge, { kind: 'idle' }, T('badge.dshOff'));
      const healthIssue = c.upstreams.some((u) => u.health && (u.health.state === 'cooldown' || u.health.state === 'error' || u.health.lastErrorCode));
      return h('article', { className: `ap-card ap-containercard${c.enabled === false ? ' ap-containercard--off' : ''}` },
        h('div', { className: 'ap-card-head' },
          h('div', { className: 'ap-card-titleblock' },
            h('div', { className: 'ap-card-titleline' },
              h('h3', { className: 'ap-card-title' }, c.name),
              h(Badge, { kind: 'info' }, protocolLabel(c.protocol)),
              !enabled ? h(Badge, { kind: 'idle' }, T('badge.disabled')) : null,
              dshBadge,
              c.systemPrompt ? h(Badge, { kind: 'idle', title: c.systemPrompt.slice(0, 600) }, T('badge.systemPrompt')) : null,
            ),
            h('div', { className: 'ap-card-subline' }, h('code', { className: 'ap-code-inline' }, c.id)),
            c.description ? h('p', { className: 'ap-card-desc' }, c.description) : null,
          ),
          h('div', { className: 'ap-card-switches' },
            h('div', { className: 'ap-switchpair' },
              h('span', { className: 'ap-switchlabel' }, T('form.enable')),
              h(Switch, { value: c.enabled !== false, label: T('form.enable'), disabled: busy, onChange: (value) => props.onFlag(c, { enabled: value }) }),
            ),
            h('div', { className: 'ap-switchpair' },
              h('span', { className: 'ap-switchlabel' }, T('form.exposeDsh')),
              h(Switch, { value: c.exposeToDsh !== false, label: T('form.exposeDsh'), disabled: busy, onChange: (value) => props.onFlag(c, { exposeToDsh: value }) }),
            ),
          ),
        ),
        expose && enabled
          ? h('div', { className: 'ap-infoline' },
              h('span', { className: 'ap-infoline-k' }, T('card.provider', { id: c.provider })),
              h('span', { className: 'ap-infoline-sep' }, '·'),
              h('span', null, live ? T('card.dshLive') : T('card.dshNotLive')),
              h('span', { className: 'ap-infoline-sep' }, '·'),
              h('span', null, T('card.modelCount', { n: c.models.length })),
            )
          : h('div', { className: 'ap-infoline ap-infoline--muted' }, expose && !enabled ? T('card.dshDisabled') : T('card.providerOff')),
        props.revealedKey ? h(KeyPanel, { keyInfo: props.revealedKey, onCopy: (value) => props.onCopy(value, T('card.copyKeyLabel')), onClose: props.onCloseKey }) : null,
        h('div', { className: 'ap-basebox' },
          h('div', { className: 'ap-basebox-main' },
            h('span', { className: 'ap-basebox-k' }, T('card.localBase')),
            h('code', { className: 'ap-basebox-url' }, c.baseUrls.base),
          ),
          h('div', { className: 'ap-basebox-actions' },
            h(Button, { small: true, onClick: () => props.onCopy(c.baseUrls.base, T('card.copyBaseLabel')) }, T('action.copyBase')),
            h(Button, { small: true, onClick: () => props.onCopy(c.baseUrls.endpoint, T('card.copyEndpointLabel')) }, T('card.copyEndpointLabel')),
          ),
        ),
        h('div', { className: 'ap-subsection' },
          h('div', { className: 'ap-subhead' }, h('span', null, T('card.models')), h('span', { className: 'ap-count' }, String(c.models.length))),
          h('div', { className: 'ap-chips' },
            c.models.length === 0
              ? h('span', { className: 'ap-hint' }, T('card.modelsEmpty'))
              : c.models.map((model) => h('span', { key: model.id, className: 'ap-chip', title: `${model.name || model.id} · ${shortNumber(model.contextWindow)} ctx / ${shortNumber(model.maxTokens)} out` },
                  h('span', { className: 'ap-chip-name' }, model.name && model.name !== model.id ? `${model.name} (${model.id})` : model.id),
                  model.reasoning ? h('span', { className: 'ap-chip-tag' }, T('badge.reasoning')) : null,
                  h('span', { className: 'ap-chip-meta' }, `${shortNumber(model.contextWindow)} / ${shortNumber(model.maxTokens)}`),
                )),
          ),
        ),
        h('div', { className: 'ap-subsection' },
          h('div', { className: 'ap-subhead' }, h('span', null, T('card.upstreams')), h('span', { className: 'ap-count' }, `${c.upstreams.length} · ${T(`form.strategy.${c.pool.strategy}`)}`)),
          h('div', { className: 'ap-uplist' },
            c.upstreams.map((u) => h('div', { key: u.id, className: 'ap-uprow' },
              h('div', { className: 'ap-uprow-main' },
                h('div', { className: 'ap-uprow-title' },
                  h('strong', { className: 'ap-uprow-name' }, u.name || u.id),
                  h(Badge, { kind: 'idle' }, protocolLabel(u.protocol)),
                  u.authMode === 'none'
                    ? h(Badge, { kind: 'idle' }, T('badge.keyNotNeeded'))
                    : u.hasKey ? null : h(Badge, { kind: 'warn' }, T('badge.keyMissing')),
                ),
                h('div', { className: 'ap-uprow-url', title: u.baseUrl }, hostOf(u.baseUrl)),
                u.health?.lastError
                  ? h('div', { className: 'ap-uprow-error', tabIndex: 0, title: u.health.lastError },
                      `${u.health.lastErrorCode || ''}${u.health.lastErrorCode ? ' · ' : ''}${localizeRemoteMessage(u.health.lastError, u.health.lastErrorCode)}`)
                  : null,
              ),
              h('div', { className: 'ap-uprow-health' },
                h(HealthBadge, { health: u.health }),
                u.health.lastUsedAt ? h('span', { className: 'ap-uprow-time' }, formatTime(u.health.lastUsedAt)) : null,
              ),
            )),
          ),
        ),
        confirm?.type === 'delete'
          ? h('div', { className: 'ap-confirm ap-confirm--danger', role: 'alertdialog', 'aria-label': T('action.deleteConfirm'), onKeyDown: (e) => { if (e.key === 'Escape') setConfirm(null); } },
              h('span', { className: 'ap-confirm-text' }, T('confirm.deleteText', { name: c.name })),
              h('div', { className: 'ap-confirm-actions' },
                h(Button, { variant: 'danger', small: true, autoFocus: true, disabled: busy, onClick: async () => { await setConfirm(null); await props.onDelete(c); } }, T('action.deleteConfirm')),
                h(Button, { small: true, disabled: busy, onClick: () => setConfirm(null) }, T('action.cancel')),
              ),
            )
          : confirm?.type === 'rotate'
            ? h('div', { className: 'ap-confirm ap-confirm--warn', role: 'alertdialog', 'aria-label': T('action.rotateConfirm'), onKeyDown: (e) => { if (e.key === 'Escape') setConfirm(null); } },
                h('span', { className: 'ap-confirm-text' }, T('confirm.rotateText', { name: c.name })),
                h('div', { className: 'ap-confirm-actions' },
                  h(Button, { variant: 'primary', small: true, autoFocus: true, disabled: busy, onClick: async () => { await setConfirm(null); await props.onRotate(c); } }, T('action.rotateConfirm')),
                  h(Button, { small: true, disabled: busy, onClick: () => setConfirm(null) }, T('action.cancel')),
                ),
              )
            : null,
        h('div', { className: 'ap-card-actions' },
          h(Button, { variant: 'primary', small: true, disabled: busy, onClick: () => props.onEdit(c) }, T('action.edit')),
          h(Button, { small: true, disabled: busy, onClick: () => props.onRevealKey(c) }, props.revealedKey ? T('action.hideKey') : T('card.showKey')),
          h(Button, { small: true, disabled: busy, onClick: () => props.onCopyKey(c) }, T('action.copyKey')),
          h(Button, { small: true, disabled: busy, onClick: () => setConfirm({ type: 'rotate' }) }, T('action.rotate')),
          healthIssue ? h(Button, { small: true, disabled: busy, title: T('action.resetHealthHint'), onClick: () => props.onResetHealth(c) }, T('action.resetHealth')) : null,
          h('span', { className: 'ap-action-spacer' }),
          h(Button, { variant: 'danger', small: true, disabled: busy, onClick: () => setConfirm({ type: 'delete' }) }, T('action.delete')),
        ),
      );
    }

    function ListView(props) {
      const data = props.data;
      const containers = data?.containers || [];
      const dsh = data?.dsh || {};
      const gateway = data?.gateway || {};
      const liveProviders = new Set((dsh.providers || []).map((p) => p.id));
      const body = !data
        ? props.loading
          ? h(Empty, { title: T('state.loading') })
          : h(Empty, { title: T('state.error'), hint: props.error },
              h('div', { style: { marginTop: '10px' } }, h(Button, { variant: 'primary', onClick: props.onRefresh }, T('state.retry'))))
        : h(React.Fragment, null,
            h('div', { className: 'ap-gateway' },
              h('div', { className: 'ap-gateway-main' },
                h('div', { className: 'ap-gateway-title' },
                  h('span', { className: `ap-dot ${gateway.listening ? 'ap-dot--ok' : 'ap-dot--bad'}` }),
                  h('strong', null, T('gateway.title')),
                  h('span', { className: 'ap-gateway-state' }, gateway.listening ? T('gateway.running') : T('gateway.stopped')),
                ),
                gateway.listening
                  ? h('div', { className: 'ap-gateway-urlrow' },
                      h('code', { className: 'ap-gateway-url' }, gateway.origin),
                      h(Button, { small: true, onClick: () => props.onCopy(gateway.origin, T('gateway.title')) }, T('action.copy')),
                    )
                  : h('div', { className: 'ap-warnbox' },
                      h('div', null, localizeRemoteMessage(gateway.error || T('gateway.stopped'), 'GATEWAY_BIND')),
                      h('div', { className: 'ap-warnbox-hint' }, T('gateway.stoppedHint')),
                    ),
              ),
              h('div', { className: 'ap-gateway-meta' },
                h('div', { className: `ap-meta-line${dsh.attached ? ' ap-meta-line--ok' : ''}` },
                  h('span', { className: `ap-dot ${dsh.attached ? 'ap-dot--ok' : 'ap-dot--warn'}` }),
                  dsh.attached ? T('gateway.dshAttached') : T('gateway.dshDetached'),
                ),
                h('div', { className: 'ap-meta-line' }, `${T('gateway.providers')}: ${(dsh.providers || []).length}`, h('span', { className: 'ap-muted' }, ` · v${data?.version || ''}`)),
                dsh.adapterError ? h('div', { className: 'ap-warnbox' }, T('gateway.adapterError', { msg: localizeRemoteMessage(dsh.adapterError, 'SERVER') })) : null,
              ),
            ),
            containers.length === 0
              ? h('div', { className: 'ap-empty ap-empty--onboard' },
                  h('div', { className: 'ap-empty-title' }, T('state.emptyTitle')),
                  h('p', { className: 'ap-empty-hint' }, T('state.emptyHint')),
                  h('ol', { className: 'ap-steps' },
                    h('li', null, T('state.step1')),
                    h('li', null, T('state.step2')),
                    h('li', null, T('state.step3')),
                  ),
                  h(Button, { variant: 'primary', onClick: props.onNew }, T('action.new')),
                )
              : h('div', { className: 'ap-list' },
                  containers.map((container) => h(ContainerCard, {
                    key: container.id,
                    container,
                    dshLive: dsh.attached === true && liveProviders.has(container.provider),
                    busyId: props.busyId,
                    revealedKey: props.revealedKey && props.revealedKey.id === container.id ? props.revealedKey : null,
                    onEdit: props.onEdit,
                    onFlag: props.onFlag,
                    onCopy: props.onCopy,
                    onCopyKey: props.onCopyKey,
                    onRevealKey: props.onRevealKey,
                    onRotate: props.onRotate,
                    onDelete: props.onDelete,
                    onResetHealth: props.onResetHealth,
                    onCloseKey: props.onCloseKey,
                  })),
                ),
          );
      return h('section', { className: 'ap-section' },
        h('div', { className: 'ap-heading-row' },
          h('div', { className: 'ap-heading-text' },
            h('h2', { className: 'ap-heading' }, T('page.title')),
            h('p', { className: 'ap-sub' }, T('page.subtitle')),
          ),
          h('div', { className: 'ap-heading-actions' },
            h(Button, { onClick: props.onRefresh, disabled: props.loading }, props.loading ? T('action.refreshing') : T('action.refresh')),
            h(Button, { variant: 'primary', onClick: props.onNew }, T('action.new')),
          ),
        ),
        h(Notice, { notice: props.notice, sticky: true, onDismiss: props.onDismissNotice }),
        body,
        props.error && data ? h('div', { className: 'ap-warnbox' }, `${T('state.error')}: ${props.error}`) : null,
      );
    }

    // ---- editor page -----------------------------------------------------

    function EditorView(props) {
      const [draft, setDraft] = useState(props.initialDraft);
      const [saving, setSaving] = useState(false);
      const [error, setError] = useState('');
      const [formNotice, setFormNotice] = useState(null);
      const [discoverOpen, setDiscoverOpen] = useState(false);
      const [discoverIndex, setDiscoverIndex] = useState(0);
      const [discoverState, setDiscoverState] = useState(null); // {loading, ok, models, selected, message}
      const [probeState, setProbeState] = useState({}); // upstream id -> {loading, ok, message, models}
      const [discardConfirm, setDiscardConfirm] = useState(false);
      const mounted = useRef(true);
      const errorRef = useRef(null);
      const initialSnapshot = useRef(draftSignature(props.initialDraft));
      const dirty = draftSignature(draft) !== initialSnapshot.current;
      useEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
      }, []);
      useEffect(() => {
        if (error && errorRef.current) {
          errorRef.current.scrollIntoView({ block: 'center', behavior: 'smooth' });
          errorRef.current.focus({ preventScroll: true });
        }
      }, [error]);

      const notify = (kind, text) => {
        setFormNotice({ kind, text });
        if (kind === 'ok') setTimeout(() => { if (mounted.current) setFormNotice((cur) => (cur && cur.text === text ? null : cur)); }, 3500);
      };
      const clearError = () => { if (error) setError(''); };

      const setField = (patch) => {
        clearError();
        setDraft((prev) => ({ ...prev, ...patch }));
      };
      const updateModel = (index, patch) => {
        clearError();
        setDraft((prev) => ({ ...prev, models: prev.models.map((m, i) => (i === index ? { ...m, ...patch } : m)) }));
      };
      const addModel = () => {
        setDraft((prev) => ({ ...prev, models: [...prev.models, newModel()] }));
      };
      const removeModel = (index) => {
        setDraft((prev) => ({ ...prev, models: prev.models.filter((_, i) => i !== index) }));
      };
      const updateUpstream = (index, patch) => {
        clearError();
        setDraft((prev) => ({
          ...prev,
          upstreams: prev.upstreams.map((u, i) => (i === index ? { ...u, ...patch } : u)),
        }));
      };
      const addUpstream = () => {
        clearError();
        setDraft((prev) => ({ ...prev, upstreams: [...prev.upstreams, newUpstream(prev.upstreams.length, prev.upstreams)] }));
      };
      const removeUpstream = (index) => {
        clearError();
        setDraft((prev) => (prev.upstreams.length <= 1 ? prev : { ...prev, upstreams: prev.upstreams.filter((_, i) => i !== index) }));
      };

      const serializeUpstreamDraft = (upstream) => {
        const payload = {
          id: upstream.id,
          name: upstream.name,
          protocol: upstream.protocol,
          baseUrl: String(upstream.baseUrl || '').trim(),
          authMode: upstream.authMode,
          authHeader: upstream.authHeader,
          authPrefix: upstream.authPrefix,
          headers: parseJsonObjectText(upstream.headersText, 'form.headers', upstream.name || upstream.id),
          query: parseJsonObjectText(upstream.queryText, 'form.query', upstream.name || upstream.id),
          modelMap: parseJsonObjectText(upstream.modelMapText, 'form.modelMap', upstream.name || upstream.id),
          extraBody: parseJsonObjectText(upstream.extraBodyText, 'form.extraBody', upstream.name || upstream.id),
          insecureTLS: upstream.insecureTLS === true,
          echoReasoning: upstream.echoReasoning !== false,
          maxTokensField: upstream.maxTokensField || 'auto',
          connectTimeoutMs: Number(upstream.connectTimeoutMs),
          timeoutMs: Number(upstream.timeoutMs),
        };
        if (String(upstream.apiKey || '').trim()) payload.apiKey = String(upstream.apiKey).trim();
        else if (upstream.clearKey && upstream.hasKey) payload.clearKey = true;
        if (props.mode === 'edit') {
          payload.containerId = draft.id;
          payload.upstreamId = upstream.id;
        }
        return payload;
      };

      const probeUpstream = async (index) => {
        const upstream = draft.upstreams[index];
        setProbeState((prev) => ({ ...prev, [upstream.id]: { loading: true, ok: false, message: '' } }));
        try {
          const payload = serializeUpstreamDraft(upstream);
          const data = await apiRequest('/test-upstream', payload);
          const result = data.results?.[0];
          setProbeState((prev) => ({
            ...prev,
            [upstream.id]: {
              loading: false,
              ok: result?.ok === true,
              message: result?.ok
                ? T('form.probeOk', { ms: result.latencyMs ?? 0, n: result.count ?? 0 })
                : T('form.probeFail', { msg: localizeRemoteMessage(result?.message || data.message || 'unknown error', result?.error || data.error) }),
              models: result?.models || [],
            },
          }));
        } catch (err) {
          setProbeState((prev) => ({ ...prev, [upstream.id]: { loading: false, ok: false, message: T('form.probeFail', { msg: err.message }) } }));
        }
      };

      const runDiscover = async () => {
        const upstream = draft.upstreams[discoverIndex] || draft.upstreams[0];
        if (!upstream) return;
        setDiscoverOpen(true);
        setDiscoverState({ loading: true, ok: false, models: [], selected: {}, message: '' });
        try {
          const payload = serializeUpstreamDraft(upstream);
          const data = await apiRequest('/discover-models', payload);
          if (!data.ok) {
            setDiscoverState({ loading: false, ok: false, models: [], selected: {}, message: T('form.discoverFailed', { msg: localizeRemoteMessage(data.message || data.error || 'unknown error', data.error) }) });
            return;
          }
          const seen = new Set(draft.models.map((m) => String(m.id || '').trim()).filter(Boolean));
          const allModels = (data.models || []).filter((m) => m && m.id);
          const fresh = allModels.filter((m) => !seen.has(m.id));
          const selected = {};
          fresh.forEach((m) => { selected[m.id] = true; });
          setDiscoverState({
            loading: false,
            ok: true,
            models: fresh,
            selected,
            message: fresh.length > 0
              ? T('form.discoverFound', { n: fresh.length })
              : allModels.length > 0 ? T('form.discoverAllExisting', { n: allModels.length }) : T('form.discoverEmpty'),
          });
        } catch (err) {
          setDiscoverState({ loading: false, ok: false, models: [], selected: {}, message: T('form.discoverFailed', { msg: err.message }) });
        }
      };

      const addDiscovered = () => {
        if (!discoverState?.models) return;
        const chosen = discoverState.models.filter((m) => discoverState.selected[m.id]);
        if (chosen.length === 0) return;
        setDraft((prev) => {
          const existing = new Set(prev.models.map((m) => String(m.id || '').trim()));
          const additions = chosen.filter((m) => !existing.has(m.id)).map((m) => ({
            id: m.id,
            name: m.name || '',
            contextWindow: String(m.contextWindow || 128000),
            maxTokens: String(Math.min(m.maxTokens || 8192, m.contextWindow || 128000)),
            reasoning: false,
          }));
          const keep = prev.models.filter((m) => String(m.id || '').trim() !== '' || prev.models.length === 1 && additions.length === 0);
          const next = [...keep, ...additions];
          return { ...prev, models: next.length ? next : additions };
        });
        notify('ok', T('form.discoverAdded') || T('notice.saved'));
        setDiscoverOpen(false);
        setDiscoverState(null);
      };

      const requestCancel = () => {
        if (saving) return;
        if (!dirty) {
          props.onCancel();
          return;
        }
        setDiscardConfirm(true);
      };

      const submit = async () => {
        setError('');
        let payload;
        try {
          payload = buildPayload(draft);
        } catch (err) {
          setError(err.message);
          return;
        }
        setSaving(true);
        try {
          const data = props.mode === 'edit'
            ? await apiRequest('/containers/update', payload)
            : await apiRequest('/containers/create', payload);
          if (mounted.current) await props.onSaved(data, payload.id);
        } catch (err) {
          if (mounted.current) setError(err.message);
        } finally {
          if (mounted.current) setSaving(false);
        }
      };

      const selectedDiscoverCount = discoverState?.models?.filter((m) => discoverState.selected[m.id]).length || 0;
      const updateDiscoverSelection = (id, checked) => {
        setDiscoverState((prev) => (prev ? { ...prev, selected: { ...prev.selected, [id]: checked } } : prev));
      };
      const toggleAllDiscover = () => {
        setDiscoverState((prev) => {
          if (!prev) return prev;
          const allSelected = prev.models.every((m) => prev.selected[m.id]);
          const next = {};
          prev.models.forEach((m) => { next[m.id] = !allSelected; });
          return { ...prev, selected: next };
        });
      };

      return h('section', { className: 'ap-section ap-editor' },
        h('div', { className: 'ap-heading-row' },
          h('div', { className: 'ap-heading-text' },
            h(Button, { small: true, onClick: requestCancel, disabled: saving }, T('action.back')),
            h('h2', { className: 'ap-heading ap-editor-title' }, props.mode === 'edit' ? T('form.editTitle', { name: props.containerName || draft.id }) : T('form.createTitle')),
          ),
        ),
        h(Notice, { notice: formNotice, onDismiss: () => setFormNotice(null) }),
        error ? h('div', { ref: errorRef, className: 'ap-errorbox', role: 'alert', tabIndex: -1 }, error) : null,

        h('div', { className: 'ap-panel' },
          h('h3', { className: 'ap-panel-title' }, T('form.basic')),
          h('div', { className: 'ap-grid ap-grid--2' },
            h(Field, { label: T('form.name') },
              h('input', {
                className: 'ap-input',
                type: 'text',
                value: draft.name,
                maxLength: 80,
                placeholder: T('form.namePh'),
                onChange: (e) => {
                  const value = e.target.value;
                  const patch = { name: value };
                  if (props.mode === 'create' && !draft.idTouched) {
                    const slug = value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
                    if (slug) patch.id = slug;
                  }
                  setField(patch);
                },
              }),
            ),
            h(Field, { label: T('form.id'), hint: props.mode === 'edit' ? T('card.provider', { id: `apipool-${draft.id}` }) : T('form.idHint') },
              h('input', {
                className: 'ap-input ap-mono',
                type: 'text',
                value: draft.id,
                disabled: props.mode === 'edit',
                maxLength: 32,
                placeholder: T('form.idPh'),
                autoCapitalize: 'none',
                spellCheck: false,
                onChange: (e) => setField({ id: e.target.value.toLowerCase(), idTouched: true }),
              }),
            ),
            h(Field, { label: T('form.protocol'), hint: T('form.protocolHint') },
              h('select', { className: 'ap-input', value: draft.protocol, onChange: (e) => setField({ protocol: e.target.value }) },
                PROTOCOLS.map((p) => h('option', { key: p, value: p }, `${protocolLabel(p)} — ${p === 'openai-chat' ? '/v1/chat/completions' : '/v1/messages'}`)),
              ),
            ),
            h(Field, { label: T('form.description') },
              h('input', {
                className: 'ap-input',
                type: 'text',
                value: draft.description,
                maxLength: 500,
                placeholder: T('form.descriptionPh'),
                onChange: (e) => setField({ description: e.target.value }),
              }),
            ),
            h(Field, {
              label: T('form.systemPrompt'),
              wide: true,
              hint: `${T('form.systemPromptHint')} (${String(draft.systemPrompt || '').length}/32768)`,
            },
              h('textarea', {
                className: 'ap-input ap-textarea ap-prompt',
                rows: 4,
                maxLength: 32768,
                value: draft.systemPrompt || '',
                placeholder: T('form.systemPromptPh'),
                spellCheck: false,
                onChange: (e) => setField({ systemPrompt: e.target.value }),
              }),
            ),
          ),
          h('div', { className: 'ap-toggle-row' },
            h('div', { className: 'ap-toggle-item' },
              h(Switch, { value: draft.enabled, label: T('form.enable'), onChange: (value) => setField({ enabled: value }) }),
              h('div', null, h('div', { className: 'ap-toggle-title' }, T('form.enable')), h('div', { className: 'ap-hint' }, T('form.enableHint'))),
            ),
            h('div', { className: 'ap-toggle-item' },
              h(Switch, { value: draft.exposeToDsh, label: T('form.exposeDsh'), onChange: (value) => setField({ exposeToDsh: value }) }),
              h('div', null, h('div', { className: 'ap-toggle-title' }, T('form.exposeDsh')), h('div', { className: 'ap-hint' }, T('form.exposeHint'))),
            ),
          ),
        ),

        h('div', { className: 'ap-panel' },
          h('div', { className: 'ap-panel-head' },
            h('div', null,
              h('h3', { className: 'ap-panel-title' }, T('form.pool')),
              h('p', { className: 'ap-hint ap-panel-hint' }, T('form.poolHint')),
            ),
            h(Button, { small: true, variant: 'primary', onClick: addUpstream }, T('action.addUpstream')),
          ),
          h('div', { className: 'ap-grid ap-grid--3 ap-poolgrid' },
            h(Field, { label: T('form.strategy') },
              h('select', { className: 'ap-input', value: draft.pool.strategy, onChange: (e) => setField({ pool: { ...draft.pool, strategy: e.target.value } }) },
                STRATEGIES.map((s) => h('option', { key: s, value: s }, T(`form.strategy.${s}`))),
              ),
            ),
            h(Field, { label: T('form.cooldown'), hint: T('form.cooldownHint') },
              h('input', { className: 'ap-input', type: 'number', min: 0, step: 1000, value: draft.pool.cooldownMs, onChange: (e) => setField({ pool: { ...draft.pool, cooldownMs: e.target.value } }) }),
            ),
            h(Field, { label: T('form.maxAttempts'), hint: T('form.maxAttemptsHint') },
              h('input', { className: 'ap-input', type: 'number', min: 1, max: 10, step: 1, value: draft.pool.maxAttempts, onChange: (e) => setField({ pool: { ...draft.pool, maxAttempts: e.target.value } }) }),
            ),
          ),
          h('div', { className: 'ap-upstreams' },
            draft.upstreams.map((upstream, index) => {
              const probe = probeState[upstream.id];
              return h('div', { key: upstream.id, className: 'ap-upcard' },
                h('div', { className: 'ap-upcard-head' },
                  h('div', { className: 'ap-upcard-titleline' },
                    h('strong', null, T('form.upstreamN', { n: index + 1 })),
                    h('span', { className: 'ap-badge ap-badge--idle ap-mono' }, upstream.id),
                    upstream.authMode === 'none'
                      ? h(Badge, { kind: 'idle' }, T('badge.keyNotNeeded'))
                      : upstream.hasKey && upstream.clearKey
                        ? h(Badge, { kind: 'warn' }, T('badge.keyClearing'))
                        : upstream.hasKey
                          ? h(Badge, { kind: 'ok' }, T('badge.keySaved'))
                          : h(Badge, { kind: 'idle' }, T('badge.keyUnset')),
                  ),
                  h('button', {
                    type: 'button',
                    className: 'ap-iconbtn',
                    title: draft.upstreams.length <= 1 ? T('form.noUpstreams') : T('form.removeUpstream'),
                    'aria-label': T('form.removeUpstream'),
                    disabled: draft.upstreams.length <= 1,
                    onClick: () => removeUpstream(index),
                  }, '×'),
                ),
                h('div', { className: 'ap-grid ap-grid--2' },
                  h(Field, { label: T('form.upstreamName') },
                    h('input', { className: 'ap-input', type: 'text', value: upstream.name, placeholder: T('form.upstreamNamePh'), onChange: (e) => updateUpstream(index, { name: e.target.value }) }),
                  ),
                  h(Field, { label: T('form.upstreamProtocol') },
                    h('select', { className: 'ap-input', value: upstream.protocol, onChange: (e) => updateUpstream(index, { protocol: e.target.value }) },
                      PROTOCOLS.map((p) => h('option', { key: p, value: p }, protocolLabel(p))),
                    ),
                  ),
                  h(Field, {
                    label: T('form.baseUrl'),
                    wide: true,
                    hint: T(upstream.protocol === 'anthropic-messages' ? 'form.baseUrlHintAnthropic' : 'form.baseUrlHintOpenAI', {
                      base: upstream.protocol === 'anthropic-messages' ? 'https://relay.example.com' : 'https://relay.example.com/v1',
                    }),
                  },
                    h('input', {
                      className: 'ap-input ap-mono',
                      type: 'url',
                      value: upstream.baseUrl,
                      placeholder: T(upstream.protocol === 'anthropic-messages' ? 'form.baseUrlPhAnthropic' : 'form.baseUrlPhOpenAI'),
                      autoCapitalize: 'none',
                      spellCheck: false,
                      onChange: (e) => updateUpstream(index, { baseUrl: e.target.value }),
                    }),
                  ),
                  h(Field, { label: T('form.authMode') },
                    h('select', { className: 'ap-input', value: upstream.authMode, onChange: (e) => updateUpstream(index, { authMode: e.target.value }) },
                      AUTH_MODES.map((mode) => h('option', { key: mode, value: mode }, T(`auth.${mode}`))),
                    ),
                  ),
                  upstream.authMode === 'custom' ? h('div', { className: 'ap-grid ap-grid--2 ap-span2' },
                    h(Field, { label: T('form.authHeader') },
                      h('input', { className: 'ap-input ap-mono', type: 'text', value: upstream.authHeader, placeholder: T('form.authHeaderPh'), onChange: (e) => updateUpstream(index, { authHeader: e.target.value }) }),
                    ),
                    h(Field, { label: T('form.authPrefix') },
                      h('input', { className: 'ap-input ap-mono', type: 'text', value: upstream.authPrefix, placeholder: T('form.authPrefixPh'), onChange: (e) => updateUpstream(index, { authPrefix: e.target.value }) }),
                    ),
                  ) : null,
                  upstream.authMode === 'none' ? h('div', { className: 'ap-hint ap-span2' }, T('auth.noneHint')) : h(Field, {
                    label: T('form.apiKey'),
                    wide: true,
                    plain: true,
                    hint: upstream.hasKey && upstream.clearKey ? T('form.apiKeyWillClearHint') : T('form.apiKeyHint'),
                  },
                    h('div', { className: 'ap-keyinputrow' },
                      h('input', {
                        className: 'ap-input ap-mono ap-grow',
                        type: 'password',
                        autoComplete: 'new-password',
                        value: upstream.apiKey,
                        disabled: upstream.clearKey && upstream.hasKey,
                        placeholder: upstream.hasKey
                          ? (upstream.clearKey ? T('form.apiKeyClearingPh') : T('form.apiKeySavedPh'))
                          : T('form.apiKeyPh'),
                        onChange: (e) => updateUpstream(index, { apiKey: e.target.value, clearKey: false }),
                      }),
                      upstream.hasKey ? h('label', { className: 'ap-check ap-noshrink' },
                        h('input', {
                          type: 'checkbox',
                          checked: upstream.clearKey,
                          onChange: (e) => updateUpstream(index, { clearKey: e.target.checked, apiKey: e.target.checked ? '' : upstream.apiKey }),
                        }),
                        h('span', null, T('form.clearKey')),
                      ) : null,
                    ),
                  ),
                  h('div', { className: 'ap-upactions ap-span2' },
                    h(Button, { small: true, onClick: () => probeUpstream(index), disabled: probe?.loading === true }, probe?.loading ? T('action.probing') : T('action.probe')),
                    h(Button, { small: true, onClick: () => updateUpstream(index, { showAdvanced: !upstream.showAdvanced }) }, upstream.showAdvanced ? T('action.advancedHide') : T('action.advancedShow')),
                  ),
                  probe && !probe.loading && probe.message ? h('div', { className: probe.ok ? 'ap-okbox ap-span2' : 'ap-warnbox ap-span2', role: 'status' }, probe.message) : null,
                  probe && probe.ok && probe.models?.length > 0 && upstream.showAdvanced ? h('div', { className: 'ap-hint ap-span2' },
                    probe.models.slice(0, 8).map((m) => m.id).join(', ') + (probe.models.length > 8 ? ' …' : ''),
                  ) : null,
                  upstream.showAdvanced ? h('div', { className: 'ap-advanced ap-span2' },
                    h('div', { className: 'ap-grid ap-grid--2' },
                      h(Field, { label: T('form.headers'), hint: T('form.headersHint') },
                        h('textarea', { className: 'ap-input ap-textarea ap-mono', rows: 4, value: upstream.headersText, spellCheck: false, placeholder: T('form.headersPh'), onChange: (e) => updateUpstream(index, { headersText: e.target.value }) }),
                      ),
                      h(Field, { label: T('form.query'), hint: T('form.queryHint') },
                        h('textarea', { className: 'ap-input ap-textarea ap-mono', rows: 4, value: upstream.queryText, spellCheck: false, placeholder: T('form.queryPh'), onChange: (e) => updateUpstream(index, { queryText: e.target.value }) }),
                      ),
                      h(Field, { label: T('form.modelMap'), hint: T('form.modelMapHint') },
                        h('textarea', { className: 'ap-input ap-textarea ap-mono', rows: 4, value: upstream.modelMapText, spellCheck: false, placeholder: T('form.modelMapPh'), onChange: (e) => updateUpstream(index, { modelMapText: e.target.value }) }),
                      ),
                      h(Field, { label: T('form.extraBody'), hint: T('form.extraBodyHint') },
                        h('textarea', { className: 'ap-input ap-textarea ap-mono', rows: 4, value: upstream.extraBodyText, spellCheck: false, placeholder: T('form.extraBodyPh'), onChange: (e) => updateUpstream(index, { extraBodyText: e.target.value }) }),
                      ),
                    ),
                    h('div', { className: 'ap-grid ap-grid--2 ap-topgap' },
                      h(Field, { label: T('form.connectTimeout'), hint: T('form.timeoutHint') },
                        h('input', { className: 'ap-input', type: 'number', min: 1000, max: 120000, step: 1000, value: upstream.connectTimeoutMs, onChange: (e) => updateUpstream(index, { connectTimeoutMs: e.target.value }) }),
                      ),
                      h(Field, { label: T('form.idleTimeout') },
                        h('input', { className: 'ap-input', type: 'number', min: 1000, max: 3600000, step: 1000, value: upstream.timeoutMs, onChange: (e) => updateUpstream(index, { timeoutMs: e.target.value }) }),
                      ),
                    ),
                    h('div', { className: 'ap-toggle-row ap-topgap' },
                      h('div', { className: 'ap-toggle-item' },
                        h(Switch, { value: upstream.insecureTLS, label: T('form.insecureTLS'), onChange: (value) => updateUpstream(index, { insecureTLS: value }) }),
                        h('div', null, h('div', { className: 'ap-toggle-title' }, T('form.insecureTLS')), h('div', { className: 'ap-hint' }, T('form.insecureTLSHint'))),
                      ),
                      h('div', { className: 'ap-toggle-item' },
                        h(Switch, { value: upstream.echoReasoning, label: T('form.echoReasoning'), onChange: (value) => updateUpstream(index, { echoReasoning: value }) }),
                        h('div', null, h('div', { className: 'ap-toggle-title' }, T('form.echoReasoning')), h('div', { className: 'ap-hint' }, T('form.echoReasoningHint'))),
                      ),
                    ),
                  ) : null,
                ),
              );
            }),
          ),
        ),

        h('div', { className: 'ap-panel' },
          h('div', { className: 'ap-panel-head' },
            h('div', null,
              h('h3', { className: 'ap-panel-title' }, T('form.models')),
              h('p', { className: 'ap-hint ap-panel-hint' }, T('form.modelsHint')),
            ),
            h('div', { className: 'ap-panel-actions' },
              h(Button, { small: true, onClick: () => { setDiscoverOpen((v) => !v); if (!discoverOpen) setDiscoverState(null); } }, discoverOpen ? T('action.cancel') : T('action.discover')),
              h(Button, { small: true, variant: 'primary', onClick: addModel }, T('action.addModel')),
            ),
          ),
          draft.models.length === 0 ? h('div', { className: 'ap-hint ap-gap' }, T('validate.models')) : null,
          h('div', { className: 'ap-modelrows' },
            draft.models.map((model, index) => h('div', { key: index, className: 'ap-modelrow' },
              h('div', { className: 'ap-modeltop' },
                h('span', { className: 'ap-modelnum' }, `#${index + 1}`),
                h('button', { type: 'button', className: 'ap-iconbtn', title: T('form.removeModel'), 'aria-label': T('form.removeModel'), onClick: () => removeModel(index) }, '×'),
              ),
              h('div', { className: 'ap-modelgrid' },
                h(Field, { label: T('form.modelId'), wide: true },
                  h('input', {
                    className: 'ap-input ap-mono',
                    type: 'text',
                    value: model.id,
                    placeholder: 'deepseek-chat / gpt-5 / claude-sonnet-4-6',
                    autoCapitalize: 'none',
                    spellCheck: false,
                    onChange: (e) => updateModel(index, { id: e.target.value }),
                  }),
                ),
                h(Field, { label: T('form.contextWindow') },
                  h('input', { className: 'ap-input', type: 'number', min: 256, step: 1, value: model.contextWindow, onChange: (e) => updateModel(index, { contextWindow: e.target.value }) }),
                ),
                h(Field, { label: T('form.maxTokens') },
                  h('input', { className: 'ap-input', type: 'number', min: 1, step: 1, value: model.maxTokens, onChange: (e) => updateModel(index, { maxTokens: e.target.value }) }),
                ),
                h(Field, { label: T('form.modelName') },
                  h('input', { className: 'ap-input', type: 'text', value: model.name, placeholder: T('form.modelNamePh'), onChange: (e) => updateModel(index, { name: e.target.value }) }),
                ),
                h('div', { className: 'ap-field ap-reasoning-field' },
                  h('div', { className: 'ap-switchpair' },
                    h(Switch, { value: model.reasoning, label: T('form.modelReasoning'), onChange: (value) => updateModel(index, { reasoning: value }) }),
                    h('span', { className: 'ap-switchlabel' }, T('form.modelReasoning')),
                  ),
                  h('span', { className: 'ap-hint' }, T('form.modelReasoningHint')),
                ),
              ),
            )),
          ),
          discoverOpen ? h('div', { className: 'ap-discovery' },
            h('div', { className: 'ap-discovery-head' },
              h('strong', null, T('form.discoverTitle')),
              h('button', { type: 'button', className: 'ap-iconbtn', onClick: () => { setDiscoverOpen(false); setDiscoverState(null); }, 'aria-label': T('action.cancel') }, '×'),
            ),
            h('div', { className: 'ap-discoverbar' },
              h('label', { className: 'ap-field ap-grow' },
                h('span', { className: 'ap-label' }, T('form.discoverFrom')),
                h('select', { className: 'ap-input', value: discoverIndex, onChange: (e) => { setDiscoverIndex(Number(e.target.value)); setDiscoverState(null); } },
                  draft.upstreams.map((u, i) => h('option', { key: u.id, value: i }, `#${i + 1} ${u.name || u.id} — ${protocolLabel(u.protocol)} — ${hostOf(u.baseUrl) || T('form.notFilled')}`)),
                ),
              ),
              h(Button, { variant: 'primary', onClick: runDiscover, disabled: discoverState?.loading === true }, discoverState?.loading ? T('action.discovering') : T('action.discover')),
            ),
            h('p', { className: 'ap-hint' }, T('form.discoverHint')),
            discoverState ? h('div', { className: 'ap-discoverresult' },
              discoverState.loading ? h('div', { className: 'ap-hint' }, T('action.discovering')) : null,
              !discoverState.loading && discoverState.message ? h('div', { className: discoverState.ok ? 'ap-hint' : 'ap-warnbox' }, discoverState.message) : null,
              discoverState.ok && discoverState.models.length > 0 ? h('div', null,
                h('div', { className: 'ap-discoverlist' },
                  discoverState.models.map((m) => h('label', { key: m.id, className: 'ap-discoveritem' },
                    h('input', { type: 'checkbox', checked: discoverState.selected[m.id] === true, onChange: (e) => updateDiscoverSelection(m.id, e.target.checked) }),
                    h('span', { className: 'ap-mono' }, m.id),
                    m.name && m.name !== m.id ? h('span', { className: 'ap-muted' }, m.name) : null,
                    m.contextWindow ? h('span', { className: 'ap-muted ap-discoverctx' }, `${shortNumber(m.contextWindow)} ctx`) : null,
                  )),
                ),
                h('div', { className: 'ap-discovery-actions' },
                  h(Button, { small: true, onClick: toggleAllDiscover }, T('form.discoverSelectAll')),
                  h(Button, { small: true, variant: 'primary', disabled: selectedDiscoverCount === 0, onClick: addDiscovered }, `${T('action.addSelected')} (${selectedDiscoverCount})`),
                ),
              ) : null,
            ) : null,
          ) : null,
        ),

        discardConfirm ? h('div', { className: 'ap-confirm ap-confirm--warn', role: 'alertdialog', 'aria-label': T('confirm.discardText'), onKeyDown: (e) => { if (e.key === 'Escape') setDiscardConfirm(false); } },
          h('span', { className: 'ap-confirm-text' }, T('confirm.discardText')),
          h('div', { className: 'ap-confirm-actions' },
            h(Button, { variant: 'danger', small: true, autoFocus: true, onClick: props.onCancel }, T('action.discard')),
            h(Button, { small: true, onClick: () => setDiscardConfirm(false) }, T('action.keepEditing')),
          ),
        ) : null,
        h('div', { className: 'ap-editor-footer' },
          error ? h('span', { className: 'ap-hint ap-footer-error' }, error) : h('span', { className: 'ap-hint' }, T('form.footerHint')),
          h('div', { className: 'ap-editor-footer-actions' },
            h(Button, { onClick: requestCancel, disabled: saving }, T('action.cancel')),
            h(Button, { variant: 'primary', onClick: submit, disabled: saving }, saving ? T('action.saving') : T('action.save')),
          ),
        ),
      );
    }

    // ---- root tab component ---------------------------------------------

    function ApiPoolTab() {
      const [overview, setOverview] = useState({ loading: true, error: '', data: null });
      const [view, setView] = useState({ kind: 'list' });
      const [notice, setNotice] = useState(null);
      const [busyId, setBusyId] = useState('');
      const [revealedKey, setRevealedKey] = useState(null);
      const noticeTimer = useRef(null);

      const notify = useCallback((kind, text) => {
        setNotice({ kind, text });
        if (noticeTimer.current) clearTimeout(noticeTimer.current);
        noticeTimer.current = null;
        if (kind === 'ok') {
          noticeTimer.current = setTimeout(() => setNotice(null), 4500);
        }
      }, []);
      useEffect(() => () => { if (noticeTimer.current) clearTimeout(noticeTimer.current); }, []);

      const loadOverview = useCallback(async (showNotice, silent = false) => {
        if (!silent) setOverview((prev) => ({ ...prev, loading: true, error: '' }));
        try {
          const data = await apiRequest('/overview');
          setOverview({ loading: false, error: '', data });
          if (showNotice) notify('ok', T('notice.refreshDone'));
        } catch (err) {
          if (!silent) setOverview((prev) => ({ loading: false, error: err.message, data: prev.data }));
        }
      }, [notify]);
      useEffect(() => { loadOverview(false); }, [loadOverview]);
      useEffect(() => {
        if (!revealedKey) return undefined;
        const timer = setTimeout(() => setRevealedKey(null), 60000);
        return () => clearTimeout(timer);
      }, [revealedKey]);
      useEffect(() => {
        if (view.kind !== 'list' || !overview.data) return undefined;
        const timer = setInterval(() => {
          if (typeof document === 'undefined' || document.visibilityState !== 'hidden') loadOverview(false, true);
        }, 10000);
        return () => clearInterval(timer);
      }, [view.kind, overview.data, loadOverview]);

      const handleCopy = useCallback(async (text, label) => {
        const result = await copyText(text, label);
        notify(result.ok ? 'ok' : 'bad', result.ok ? T('notice.copied', { label }) : T('notice.copyFailed'));
      }, [notify]);

      const onNew = () => {
        setNotice(null);
        setRevealedKey(null);
        setView({ kind: 'edit', mode: 'create', initialDraft: emptyDraft(overview.data?.containers || []) });
      };
      const onEdit = (container) => {
        setNotice(null);
        setRevealedKey(null);
        setView({ kind: 'edit', mode: 'edit', containerName: container.name, initialDraft: draftFromContainer(container) });
      };
      const onCancel = () => {
        setRevealedKey(null);
        setView({ kind: 'list' });
      };
      const onSaved = async (data, id) => {
        setView({ kind: 'list' });
        if (data.clientKey) {
          setRevealedKey({ id, key: data.clientKey });
          notify('ok', T('notice.created'));
        } else {
          setRevealedKey(null);
          notify('ok', T('notice.saved'));
        }
        await loadOverview(false);
      };
      const onFlag = async (container, patch) => {
        setBusyId(container.id);
        try {
          await apiRequest('/containers/flags', { id: container.id, ...patch });
          if (patch.enabled !== undefined) notify('ok', T(patch.enabled ? 'notice.enabled' : 'notice.disabled'));
          else if (patch.exposeToDsh !== undefined) notify('ok', T(patch.exposeToDsh ? 'notice.dshOn' : 'notice.dshOff'));
          await loadOverview(false);
        } catch (err) {
          notify('bad', err.message);
        } finally {
          setBusyId('');
        }
      };
      const onCopyKey = async (container) => {
        setBusyId(container.id);
        try {
          const data = await apiRequest('/containers/client-key', { id: container.id });
          const result = await copyText(data.clientKey, T('card.copyKeyLabel'));
          notify(result.ok ? 'ok' : 'bad', result.ok ? T('notice.copiedKey') : T('notice.copyFailed'));
        } catch (err) {
          notify('bad', err.message);
        } finally {
          setBusyId('');
        }
      };
      const onRevealKey = async (container) => {
        if (revealedKey && revealedKey.id === container.id) {
          setRevealedKey(null);
          return;
        }
        setBusyId(container.id);
        try {
          const data = await apiRequest('/containers/client-key', { id: container.id });
          setRevealedKey({ id: container.id, key: data.clientKey });
        } catch (err) {
          notify('bad', err.message);
        } finally {
          setBusyId('');
        }
      };
      const onRotate = async (container) => {
        setBusyId(container.id);
        try {
          const data = await apiRequest('/containers/rotate-key', { id: container.id });
          setRevealedKey({ id: container.id, key: data.clientKey });
          notify('ok', T('notice.rotated'));
          await loadOverview(false);
        } catch (err) {
          notify('bad', err.message);
        } finally {
          setBusyId('');
        }
      };
      const onDelete = async (container) => {
        setBusyId(container.id);
        try {
          await apiRequest('/containers/delete', { id: container.id });
          if (revealedKey && revealedKey.id === container.id) setRevealedKey(null);
          notify('ok', T('notice.deleted'));
          await loadOverview(false);
        } catch (err) {
          notify('bad', err.message);
        } finally {
          setBusyId('');
        }
      };
      const onResetHealth = async (container) => {
        setBusyId(container.id);
        try {
          await apiRequest('/reset-health', { containerId: container.id });
          notify('ok', T('notice.healthReset'));
          await loadOverview(false);
        } catch (err) {
          notify('bad', err.message);
        } finally {
          setBusyId('');
        }
      };
      const handleRefresh = () => {
        setRevealedKey(null);
        loadOverview(true);
      };

      return h(React.Fragment, null,
        h('style', null, CSS),
        h('div', { className: 'ap-tabroot' },
          view.kind === 'edit'
            ? h(EditorView, {
                key: view.mode === 'edit' ? `edit-${view.initialDraft.id}` : 'create',
                mode: view.mode,
                containerName: view.containerName,
                initialDraft: view.initialDraft,
                onCancel,
                onSaved,
              })
            : h(ListView, {
                data: overview.data,
                loading: overview.loading,
                error: overview.error,
                notice,
                revealedKey,
                busyId,
                onRefresh: handleRefresh,
                onDismissNotice: () => setNotice(null),
                onNew,
                onEdit,
                onFlag,
                onCopy: handleCopy,
                onCopyKey,
                onRevealKey,
                onRotate,
                onDelete,
                onResetHealth,
                onCloseKey: () => setRevealedKey(null),
              }),
        ),
      );
    }

    // ---- styles (theme tokens only) --------------------------------------

    const CSS = [
      '.ap-tabroot{display:flex;flex-direction:column;min-width:0;color:var(--dsw-alias-label-primary)}',
      '.ap-section{display:flex;flex-direction:column;gap:14px;font-size:13px;line-height:1.45;min-width:0}',
      '.ap-heading-row{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}',
      '.ap-heading-text{min-width:0;display:flex;flex-direction:column;gap:6px}',
      '.ap-heading{font-size:15px;font-weight:600;margin:0}',
      '.ap-editor-title{margin-top:2px}',
      '.ap-sub{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;max-width:700px}',
      '.ap-heading-actions{display:flex;align-items:center;gap:8px;flex:none;flex-wrap:wrap}',
      '.ap-btn{appearance:none;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border-radius:6px;padding:5px 10px;font:inherit;font-size:12px;line-height:1.4;cursor:pointer;white-space:nowrap}',
      '.ap-btn:hover:not(:disabled){border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2)}',
      '.ap-btn:disabled{opacity:.5;cursor:default}',
      '.ap-btn--small{padding:3px 8px;font-size:11.5px}',
      '.ap-btn--primary{color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}',
      '.ap-btn--danger{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}',
      '.ap-btn:focus-visible,.ap-switch:focus-visible,.ap-input:focus-visible,.ap-iconbtn:focus-visible,.ap-notice-close:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
      '.ap-notice{display:flex;align-items:center;gap:10px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);border-radius:6px;padding:6px 10px;font-size:12px;color:var(--dsw-alias-state-success-primary)}',
      '.ap-notice--sticky{position:sticky;top:0;z-index:4}',
      '.ap-notice--bad{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}',
      '.ap-notice-text{flex:1;min-width:0;overflow-wrap:anywhere}',
      '.ap-notice-close,.ap-iconbtn{appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;width:22px;height:22px;border-radius:5px;font-size:15px;line-height:1;display:inline-flex;align-items:center;justify-content:center;flex:none;padding:0}',
      '.ap-notice-close:hover,.ap-iconbtn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.ap-iconbtn:disabled{opacity:.35;cursor:default}',
      '.ap-gateway{display:flex;gap:16px;justify-content:space-between;flex-wrap:wrap;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);padding:10px 12px}',
      '.ap-gateway-main{min-width:220px;flex:1;display:flex;flex-direction:column;gap:5px}',
      '.ap-gateway-title{display:flex;align-items:center;gap:7px;font-size:12.5px}',
      '.ap-gateway-state{color:var(--dsw-alias-label-secondary);font-size:11.5px}',
      '.ap-gateway-urlrow{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.ap-gateway-url,.ap-basebox-url,.ap-keycode{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11.5px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:5px;padding:3px 7px;overflow-wrap:anywhere;min-width:0}',
      '.ap-gateway-meta{display:flex;flex-direction:column;gap:4px;align-items:flex-end;text-align:right;min-width:180px}',
      '.ap-meta-line{display:flex;align-items:center;gap:6px;font-size:11.5px;color:var(--dsw-alias-label-secondary);flex-wrap:wrap;justify-content:flex-end}',
      '.ap-meta-line--ok{color:var(--dsw-alias-state-success-primary)}',
      '.ap-muted{color:var(--dsw-alias-label-secondary)}',
      '.ap-dot{width:7px;height:7px;border-radius:50%;display:inline-block;flex:none;background:var(--dsw-alias-state-idle-primary)}',
      '.ap-dot--ok{background:var(--dsw-alias-state-success-primary)}',
      '.ap-dot--warn{background:var(--dsw-alias-state-warn-primary)}',
      '.ap-dot--bad{background:var(--dsw-alias-state-error-primary)}',
      '.ap-list{display:flex;flex-direction:column;gap:12px}',
      '.ap-card{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);padding:12px;display:flex;flex-direction:column;gap:10px;min-width:0}',
      '.ap-containercard--off{opacity:.82}',
      '.ap-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}',
      '.ap-card-titleblock{min-width:0;flex:1;display:flex;flex-direction:column;gap:3px}',
      '.ap-card-titleline{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.ap-card-title{font-size:14px;font-weight:600;margin:0;overflow-wrap:anywhere}',
      '.ap-card-subline{display:flex;gap:6px;align-items:center;flex-wrap:wrap}',
      '.ap-card-desc{margin:2px 0 0;color:var(--dsw-alias-label-secondary);font-size:12px;overflow-wrap:anywhere}',
      '.ap-code-inline{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;color:var(--dsw-alias-label-secondary)}',
      '.ap-card-switches{display:flex;gap:10px 16px;flex-wrap:wrap;align-items:center;justify-content:flex-end}',
      '.ap-switchpair{display:flex;align-items:center;gap:7px;min-height:22px}',
      '.ap-switchlabel{font-size:11.5px;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.ap-switch{position:relative;width:32px;height:18px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);cursor:pointer;padding:0;flex:none}',
      '.ap-switch::after{content:"";position:absolute;top:1px;left:1px;width:14px;height:14px;border-radius:50%;background:var(--dsw-alias-label-secondary);transition:transform .12s ease}',
      '.ap-switch[aria-checked="true"]{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}',
      '.ap-switch[aria-checked="true"]::after{transform:translateX(14px);background:var(--dsw-alias-bg-base)}',
      '.ap-switch:disabled{opacity:.45;cursor:default}',
      '.ap-badge{display:inline-flex;align-items:center;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;padding:0 7px;font-size:10.5px;line-height:17px;color:var(--dsw-alias-label-secondary);white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis}',
      '.ap-badge--ok{color:var(--dsw-alias-state-success-primary);border-color:currentColor}',
      '.ap-badge--warn{color:var(--dsw-alias-state-warn-primary);border-color:currentColor}',
      '.ap-badge--bad{color:var(--dsw-alias-state-error-primary);border-color:currentColor}',
      '.ap-badge--info{color:var(--dsw-alias-brand-primary);border-color:currentColor}',
      '.ap-badge--idle{color:var(--dsw-alias-label-secondary)}',
      '.ap-infoline{font-size:11.5px;color:var(--dsw-alias-label-secondary);display:flex;gap:6px;flex-wrap:wrap;align-items:center}',
      '.ap-infoline--muted{color:var(--dsw-alias-label-secondary)}',
      '.ap-infoline-k{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--dsw-alias-label-primary)}',
      '.ap-infoline-sep{opacity:.5}',
      '.ap-basebox{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);border-radius:6px;padding:7px 9px}',
      '.ap-basebox-main{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;flex:1}',
      '.ap-basebox-k{font-size:11px;color:var(--dsw-alias-label-secondary);flex:none}',
      '.ap-basebox-url{background:var(--dsw-alias-bg-base)}',
      '.ap-basebox-actions{display:flex;gap:6px;flex-wrap:wrap;flex:none}',
      '.ap-subsection{display:flex;flex-direction:column;gap:5px;min-width:0}',
      '.ap-subhead{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary)}',
      '.ap-count{font-weight:400;color:var(--dsw-alias-label-secondary);font-size:11px}',
      '.ap-chips{display:flex;gap:5px;flex-wrap:wrap}',
      '.ap-chip{display:inline-flex;align-items:center;gap:5px;border:1px solid var(--dsw-alias-border-l1);border-radius:5px;background:var(--dsw-alias-bg-base);padding:2px 6px;font-size:11px;max-width:100%;min-width:0}',
      '.ap-chip-name{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}',
      '.ap-chip-tag{font-size:10px;color:var(--dsw-alias-brand-primary);border:1px solid var(--dsw-alias-brand-primary);border-radius:999px;padding:0 5px;line-height:15px;flex:none}',
      '.ap-chip-meta{font-size:10px;color:var(--dsw-alias-label-secondary);flex:none}',
      '.ap-uplist{display:flex;flex-direction:column;gap:4px}',
      '.ap-uprow{display:flex;align-items:center;justify-content:space-between;gap:8px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:5px 8px;background:var(--dsw-alias-bg-base);min-width:0;flex-wrap:wrap}',
      '.ap-uprow-main{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1}',
      '.ap-uprow-title{display:flex;align-items:center;gap:5px;flex-wrap:wrap;font-size:11.5px}',
      '.ap-uprow-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:220px}',
      '.ap-uprow-url{font-size:10.5px;color:var(--dsw-alias-label-secondary);font-family:ui-monospace,SFMono-Regular,Consolas,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.ap-uprow-error{font-size:10.5px;color:var(--dsw-alias-state-error-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%;outline:none}',
      '.ap-uprow-error:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px;border-radius:3px}',
      '.ap-uprow-health{display:flex;align-items:center;gap:7px;flex:none;flex-wrap:wrap;justify-content:flex-end}',
      '.ap-uprow-time{font-size:10px;color:var(--dsw-alias-label-secondary)}',
      '.ap-health{display:inline-flex;align-items:center;gap:4px;font-size:10.5px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;padding:0 6px;line-height:17px;white-space:nowrap}',
      '.ap-health--ok{color:var(--dsw-alias-state-success-primary)}',
      '.ap-health--warn{color:var(--dsw-alias-state-warn-primary)}',
      '.ap-health--bad{color:var(--dsw-alias-state-error-primary)}',
      '.ap-health--idle{color:var(--dsw-alias-label-secondary)}',
      '.ap-card-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding-top:2px}',
      '.ap-action-spacer{flex:1}',
      '.ap-keypanel{border:1px solid var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-layer-2);border-radius:6px;padding:8px 9px;display:flex;flex-direction:column;gap:6px}',
      '.ap-keypanel-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px}',
      '.ap-keyrow{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.ap-keycode{flex:1;min-width:180px;background:var(--dsw-alias-bg-base)}',
      '.ap-confirm{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);border-radius:6px;padding:8px 9px;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
      '.ap-confirm--danger{border-color:var(--dsw-alias-state-error-primary)}',
      '.ap-confirm--warn{border-color:var(--dsw-alias-state-warn-primary)}',
      '.ap-confirm-text{font-size:12px;flex:1;min-width:200px;overflow-wrap:anywhere}',
      '.ap-confirm-actions{display:flex;gap:6px;flex:none;flex-wrap:wrap}',
      '.ap-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:7px;padding:28px 16px;text-align:center;color:var(--dsw-alias-label-secondary);border:1px dashed var(--dsw-alias-border-l1);border-radius:8px}',
      '.ap-empty--onboard{padding:28px 20px;gap:9px}',
      '.ap-empty-title{color:var(--dsw-alias-label-primary);font-size:13.5px;font-weight:600}',
      '.ap-empty-hint{font-size:12px;max-width:560px;margin:0}',
      '.ap-steps{text-align:left;margin:2px 0 8px;padding-left:20px;font-size:12px;display:flex;flex-direction:column;gap:3px;color:var(--dsw-alias-label-secondary)}',
      '.ap-warnbox{border:1px solid var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary);border-radius:6px;padding:6px 8px;font-size:11.5px;overflow-wrap:anywhere;background:var(--dsw-alias-bg-layer-2)}',
      '.ap-warnbox-hint{margin-top:3px;font-size:11px;opacity:.9}',
      '.ap-errorbox{border:1px solid var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-bg-layer-2);border-radius:6px;padding:7px 9px;font-size:12px;overflow-wrap:anywhere}',
      '.ap-okbox{border:1px solid var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary);background:var(--dsw-alias-bg-layer-2);border-radius:6px;padding:6px 8px;font-size:11.5px;overflow-wrap:anywhere}',
      '.ap-panel{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);padding:12px;display:flex;flex-direction:column;gap:10px;min-width:0}',
      '.ap-panel-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;flex-wrap:wrap}',
      '.ap-panel-title{font-size:13px;font-weight:600;margin:0}',
      '.ap-panel-hint{margin:2px 0 0;max-width:640px}',
      '.ap-panel-actions{display:flex;gap:6px;flex-wrap:wrap}',
      '.ap-grid{display:grid;gap:9px 12px;min-width:0}',
      '.ap-grid--2{grid-template-columns:repeat(2,minmax(0,1fr))}',
      '.ap-grid--3{grid-template-columns:repeat(3,minmax(0,1fr))}',
      '.ap-field{display:flex;flex-direction:column;gap:4px;min-width:0}',
      '.ap-field--wide{grid-column:1/-1}',
      '.ap-span2{grid-column:1/-1}',
      '.ap-label{font-size:11.5px;color:var(--dsw-alias-label-secondary);font-weight:600}',
      '.ap-hint{font-size:11px;color:var(--dsw-alias-label-secondary);line-height:1.45;overflow-wrap:anywhere}',
      '.ap-footer-error{color:var(--dsw-alias-state-error-primary);font-weight:600;flex:1;min-width:200px}',
      '.ap-input{box-sizing:border-box;width:100%;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);border-radius:6px;padding:5px 8px;font:inherit;font-size:12px;line-height:1.45;outline:none;min-width:0}',
      '.ap-input:focus{border-color:var(--dsw-alias-brand-primary)}',
      '.ap-input:disabled{opacity:.6}',
      '.ap-textarea{width:100%;resize:vertical;line-height:1.5}',
      '.ap-prompt{min-height:88px}',
      '.ap-mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11.5px}',
      '.ap-grow{flex:1;min-width:120px}',
      '.ap-noshrink{flex:none}',
      '.ap-gap{margin:0}',
      '.ap-topgap{margin-top:8px}',
      '.ap-toggle-row{display:flex;gap:10px 18px;flex-wrap:wrap;padding-top:2px}',
      '.ap-toggle-item{display:flex;align-items:flex-start;gap:8px;min-width:220px;flex:1}',
      '.ap-toggle-item>.ap-switch{margin-top:2px}',
      '.ap-toggle-title{font-size:12px;font-weight:600}',
      '.ap-modelrows{display:flex;flex-direction:column;gap:8px}',
      '.ap-modelrow{border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:var(--dsw-alias-bg-base);padding:8px;display:flex;flex-direction:column;gap:6px}',
      '.ap-modeltop{display:flex;align-items:center;justify-content:space-between;gap:8px}',
      '.ap-modelnum{font-size:10.5px;color:var(--dsw-alias-label-secondary);font-weight:600}',
      '.ap-modelgrid{display:grid;grid-template-columns:minmax(0,1.6fr) repeat(2,minmax(0,0.8fr)) minmax(0,1.2fr);gap:8px 10px;align-items:start}',
      '.ap-modelgrid .ap-field--wide{grid-column:auto}',
      '.ap-reasoning-field{grid-column:1/-1;display:flex;flex-direction:column;gap:3px}',
      '.ap-discovery{border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:var(--dsw-alias-bg-layer-2);padding:9px;display:flex;flex-direction:column;gap:7px}',
      '.ap-discovery-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px}',
      '.ap-discoverbar{display:flex;align-items:flex-end;gap:8px;flex-wrap:wrap}',
      '.ap-discoverresult{display:flex;flex-direction:column;gap:6px}',
      '.ap-discoverlist{max-height:190px;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:5px;background:var(--dsw-alias-bg-base);padding:4px;display:flex;flex-direction:column;gap:1px}',
      '.ap-discoveritem{display:flex;align-items:center;gap:6px;padding:3px 4px;border-radius:4px;font-size:11.5px;cursor:pointer;min-width:0}',
      '.ap-discoveritem:hover{background:var(--dsw-alias-bg-layer-2)}',
      '.ap-discoveritem>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.ap-discoverctx{margin-left:auto;flex:none}',
      '.ap-discovery-actions{display:flex;justify-content:flex-end;gap:6px;flex-wrap:wrap}',
      '.ap-poolgrid{align-items:start}',
      '.ap-upstreams{display:flex;flex-direction:column;gap:10px}',
      '.ap-upcard{border:1px solid var(--dsw-alias-border-l1);border-radius:7px;background:var(--dsw-alias-bg-base);padding:10px;display:flex;flex-direction:column;gap:9px}',
      '.ap-upcard-head{display:flex;align-items:center;justify-content:space-between;gap:8px}',
      '.ap-upcard-titleline{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12.5px}',
      '.ap-keyinputrow{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.ap-check{display:inline-flex;align-items:center;gap:5px;font-size:11px;color:var(--dsw-alias-label-secondary);cursor:pointer;white-space:nowrap}',
      '.ap-upactions{display:flex;gap:6px;flex-wrap:wrap;align-items:center}',
      '.ap-advanced{border-top:1px solid var(--dsw-alias-border-l1);padding-top:9px;display:flex;flex-direction:column;gap:2px}',
      '.ap-editor-footer{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:4px 0 2px}',
      '.ap-editor-footer-actions{display:flex;gap:8px;flex:none;flex-wrap:wrap}',
      '@media (max-width:760px){.ap-grid--2,.ap-grid--3,.ap-modelgrid{grid-template-columns:1fr}.ap-modelgrid .ap-field--wide{grid-column:auto}.ap-reasoning-field{grid-column:auto}.ap-gateway-meta{align-items:flex-start;text-align:left}.ap-meta-line{justify-content:flex-start}.ap-card-switches{justify-content:flex-start}.ap-editor-footer{align-items:stretch}.ap-editor-footer-actions{justify-content:flex-end}}',
    ].join('');

    return {
      name: '@local/dsh-api-pool',
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'api-pool: dictionaries');
        translate = ctx.locale.bind(NS);
        ctx.slots.inject('plugins.tab', () => ctx.slots.register({
          name: 'plugins.tab',
          id: 'api-pool',
          order: 35,
          label: () => T('tab.title'),
          locale: NS,
        }, ApiPoolTab));
      },
    };
  },
});
