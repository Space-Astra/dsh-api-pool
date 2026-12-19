# AGENTS.md

本文件面向在此仓库工作的 AI 编程代理。动手前请先读完；改动涉及协议、安全或 DSH 适配层时，逐条对照「不可破坏的约定」。

## 项目定位

`dsh-api-pool`（中文名「API 容器池」）是 **DeepSeek Harness (DSH)** 的本地 bundle 插件，当前 `engines.dsh` 为 `^0.3.0-rc.4`。它把反代、中转站或特殊 API 基础设施封装成隔离的「容器」：

- 每个容器声明入口协议（`openai-chat` / `anthropic-messages`）、对外模型目录、上游池与路由策略；
- 通过独立本地网关暴露标准 API：`/c/<containerId>/v1/...`，每个容器有独立接入密钥；
- 通过 `ctx.llm.registerAdapter()` 动态注册 `apipool-<containerId>` 模型提供方，让容器模型直接出现在 DSH 模型选择器；
- 负责凭据隔离、上游故障转移、协议转换、thinking 签名回放与流式生命周期管理。

运行时**零第三方依赖**，仅使用 Node 内置模块；测试使用 Node 内置 `node:test`。无需 `npm install` 或构建步骤。

## 常用命令

```powershell
# 全量测试（24 项）
node --test tests/core.test.mjs tests/plugin.test.mjs tests/security.test.mjs

# 客户端静态校验：模块加载、页签注册、zh/en 字典键与重复键
node tests/validate-client.mjs

# 全部 JS 语法检查（PowerShell）
Get-ChildItem -Recurse -Filter *.js | ForEach-Object { node --check $_.FullName }
```

运行环境建议 Node 22+（开发与验证在 Node 24.22 上完成）。不要在仓库内提交 `node_modules`、构建产物或运行日志。

## 目录结构

| 路径 | 职责 |
| --- | --- |
| `index.js` | Host 入口。导出 `name` 与 `inject: ['credentials']`（冷启动等待凭据服务就绪）；`apply(ctx, rawConfig)` 只通过 `ctx.get('credentials')` 读取凭据服务，加载配置与服务、启动本地网关（失败不抛错，降级供 UI 展示）、注册 DSH `llm` 适配器与 `webServer` 管理路由。 |
| `client.js` | 浏览器半边。单文件 `window.__ModuleLoader__.load` 模块，注册到 `plugins.tab`（id `api-pool`）；含列表/编辑器、中英文字典与全部 CSS。 |
| `src/config.js` | 插件行配置归一化、版本常量、Harness 归因 User-Agent。 |
| `src/runtime.js` | `ApiPoolService`：容器 CRUD、校验、凭据引用、写队列、事务回滚、健康/冷却、动态适配器注册、模型发现/探测、公开视图。 |
| `src/engine.js` | 上游请求头/URL/请求体组装、候选池调度、DSH 规范流 `streamCanonical`、本地入口 `serveIngressGeneration`（同协议直通、跨协议、流式模式错配转码）。 |
| `src/dsh-adapter.js` | `ApiPoolAdapter`（duck-typed，实现 DSH `LlmAdapter` 契约）：DSH 请求 ↔ 规范 IR、`prepareCall` 快照、chunk 映射、`replayState`、空响应处理。 |
| `src/protocols/common.js` | 错误模型、HTTP 失败分类、URL 端点构造、usage 转换、数据 URL 等公共工具。 |
| `src/protocols/openai-chat.js` | OpenAI Chat Completions 解析/构造与 JSON/SSE 响应解析。 |
| `src/protocols/anthropic.js` | Anthropic Messages 解析/构造与 JSON/SSE 响应解析（含 signed thinking、`redacted_thinking`、来源校验）。 |
| `src/protocols/ingress.js` | 入口错误格式、规范事件聚合、非流式响应构造、规范事件 → 入口 SSE 编码。 |
| `src/protocols/sse.js` | 极简 SSE 读取器与帧编码。 |
| `src/server.js` | 独立本地 HTTP 网关：容器路由、接入密钥鉴权、`/models`、`/health`（含 DSH 适配器诊断）。 |
| `src/admin.js` | 挂载于 DSH `webServer` 的同源管理 API `/api-pool/api/*`；`auth: 'required'` + 回环 Host + Origin 校验。 |
| `src/admin.js` / `src/http-utils.js` | 管理接口与原始 `node:http` 的 JSON 读取/响应工具。 |
| `src/upstream-http.js` | 基于 `node:http/https` 的上游连接：禁止自动重定向、连接/空闲超时、TLS 校验开关、响应体读取。 |
| `src/store.js` | `state.json` 原子读写（临时文件 + rename）。 |
| `src/util.js` | ID 规则、`credentialRefFor`（元组哈希）、输入校验、常量。 |
| `tests/` | `core.test.mjs`、`plugin.test.mjs`、`security.test.mjs`、`helpers.mjs`（模拟上游、内存凭据、FakeLlm）、`validate-client.mjs`。 |
| `cordis.patch.yml` | bundle patch：插入 `api-pool` 行，默认 `127.0.0.1:17890`、`dataDir: ''`。 |
| `locale/{en,zh}.json` | Plugin Manager 展示用标题与描述。 |

## 数据流

```text
DSH 对话循环
  └─ ctx.llm.stream/prepareCall
       └─ ApiPoolAdapter（按需快照容器 + 凭据）
            └─ streamCanonical(service, container, canonicalIR)
                 └─ runtime.planCandidates（优先级/轮询、冷却跳过、模型映射 false 过滤）
                      └─ 上游 HTTP（同协议或跨协议转换）

外部客户端
  └─ http://<host>:<port>/c/<containerId>/v1/...
       ├─ 接入密钥鉴权（Authorization: Bearer 或 x-api-key）
       ├─ 同协议且流式模式匹配 → 原始直通（保留原生字段）
       └─ 否则 → 解码 → 规范事件 → 按入口协议编码（SSE/JSON）

浏览器（插件 → API 池页签）
  └─ 同源 fetch /api-pool/api/* → admin.js → ApiPoolService
```

## 不可破坏的约定

### 1. 凭据与隐私

- **原始密钥只存 `ctx.credentials`**（`set/resolve/describe/unset`）；`state.json`、`publicContainer`、`overview`、日志与错误消息中不得出现原始 Key。
- `credentialRefFor(containerId, upstreamId)` 必须是单射：当前实现为 `APIPOOL_CLIENT_<sha256前24位>` / `APIPOOL_UP_<sha256前24位>`，输入为 NUL 分隔元组。**不要**改回下划线拼接（`aa-bb` 客户端会与 `aa/bb` 上游冲突）。
- 接入密钥只在 `createContainer`、`rotateClientKey`、显式 `revealClientKey`（`POST /containers/client-key`）返回。页面文案是「仅本机页面可见、60 秒自动隐藏」，不是「只显示一次」。
- 测试与示例只用合成凭据（`test-*`），绝不提交真实 API Key、Token、`.env`、`.credentials*`、`state.json`、备份目录、本机绝对路径或私有反代地址。`.gitignore` 是第一道防线，但提交前仍须人工/脚本扫描。
- 发现/探测 `resolveDraftKey` 仅在目标协议、Base URL、鉴权方式/头/前缀与已保存上游**完全一致**时复用旧 Key；`clearKey: true` 时不得回退；不得恢复 `apiKeyRef` 回退分支。

### 2. 写操作一致性

- `createContainer` / `updateContainer` / `deleteContainer` / `setFlags` / `rotateClientKey` 必须经 `withMutation` 串行执行（校验 → 凭据 → 落盘 → 内存 → 同步 LLM）。
- `updateContainer` 的凭据变更与 `saveState` 是一个事务：先 `applyCredentialOps` 拍快照并应用，落盘失败必须 `rollbackCredentialOps` 恢复旧值；删除上游的 Key 清理只在保存成功后进行。
- 运行时凭据修改成功后，不得让进行中的 `prepareCall` 混用旧端点与新 Key：`prepareCall` 克隆容器并预解析 `keys` Map，经 `streamCanonical(..., { keys })` 传入。

### 3. 管理面安全

- `admin.js` 注册路由必须保持 `auth: 'required'`（依赖 DSH 登录/信任栅栏），**不要**改回 `anonymous`。
- `allowAdminRequest` 无条件要求回环 `Host`（`127.0.0.1` / `localhost` / `[::1]`），再校验 `Sec-Fetch-Site`、`Origin` 与 `Host` 同源；这两层不能删。
- 本地网关的 `/c/<id>/v1/*`（含 `/models` 与生成）必须校验容器接入密钥（常数时间比较）；`/health` 与 `/` 不暴露任何密钥。
- **Cordis 服务访问**：插件顶层必须保留 `export const inject = ['credentials']`，且 `apply` 中只能经 `ctx.get('credentials')` 读取凭据服务；不要写 `?? ctx.credentials` 之类的属性回退。冷启动时服务尚未激活会让它返回 `undefined`，直接访问未注入的服务属性会触发 `cannot get property "credentials" without inject`。

### 3.5 自定义提示词（`container.systemPrompt`）

- 持久化字段 `systemPrompt`：`normalizeSystemPrompt` 负责类型校验、CRLF→LF、首尾 trim、长度上限 `MAX_SYSTEM_PROMPT_CHARS = 32768` 与不可见控制字符拒绝；更新容器时 `input.systemPrompt === undefined` 表示保留旧值，空字符串表示清空。`publicContainer` 原样返回该字段（非秘密）。
- 所有出站路径必须在 `src/engine.js` 统一注入，不得只改 DSH 适配器或只改某一种协议：
  - DSH 适配器与跨协议入口：`streamCanonical`、`serveIngressGeneration` 用 `withContainerPrompt(canonical, prompt)` 生成浅拷贝，再用 `bodyForCanonical`；原始 `canonicalRequest` 不改。
  - 同协议原样直通：`applyPromptToRawBody(protocol, bodyObj, prompt)` 在合并 `extraBody`/模型映射之后调用；OpenAI Chat 合并到首个 `system`/`developer` 或最前插入 `system`，Anthropic Messages 合并到 `system` 字符串前或作为首个文本块插入数组并保留原有 `cache_control` 等字段。
- 合并规则：`mergeSystemPrompt(custom, existing)` 返回 `custom`（无原系统提示或原为空时）或 `custom + "\n\n" + existing`；仅空白视为未配置，不注入空 system 消息。
- 修改提示词会影响会话前缀与上游 prompt cache；文档中需说明该取舍。
- 客户端：基础信息面板提供 textarea（`maxLength: 32768`、显示字符计数）；`emptyDraft`、`draftFromContainer`、`buildPayload`、`draftSignature` 必须携带该字段；卡片在 `c.systemPrompt` 非空时显示「自定义提示词」徽标。

### 4. DSH `LlmAdapter` 契约（duck-typed，最容易踩坑）

`ApiPoolAdapter` 不继承 DSH 基类，但必须完整实现以下方法；缺一个都可能在真实 Host 的 `registerAdapter` 中 `TypeError` 并被 `syncLlm` 捕获成 `adapterError`：

- `providerInfo(provider)`
- `providerRetryPolicy(provider)` → 返回 `NO_RETRY_POLICY`（`maxRetries: 0`）；重试/故障转移/冷却由容器引擎负责，避免对限额上游重复重试。
- `imageRequestPricing(provider, model)` → `undefined`
- `imageRequestTarget(provider, model, image)` → `{ width, height, maxImageBytes, imageTargetBytes }`
- `listModels(provider)` / `resolveModel(provider, model)`（`resolveModelInfo` 提供 `provider`、`id`、`name`、`description`、`inputModalities: ['text']`、`context: { contextWindow }`、`defaultMaxTokens`，推理模型附 `reasoning.efforts: low/medium/high/max`（不提供 `off`，部分推理上游无法可靠关闭思考）、`defaultEffort: 'medium'`）
- `prepareCall(provider, model)` → 返回 `{ model: info, stream: (options) => this.streamWith(containerSnapshot, options, keys) }`
- `stream(options)` / `streamWith(...)`

其他 DSH 约束：

- 每次上游模型请求必须带 Harness 归因 `User-Agent`：当前 `src/config.js` 输出 `deepseek-harness/0.3.0-rc.4 (+https://github.com/deepseek-ai/deepseek-harness)`，并在 `DSH_USER_AGENT_SUFFIX` 合法时追加。自定义 Headers 中的 `User-Agent` 必须被忽略。**升级 `engines.dsh` 时同步检查 `HARNESS_ATTRIBUTION_VERSION`**。
- 正常完成但零内容块必须输出 `{ type: 'finish', reason: { kind: 'error', failure: { message: '上游返回了空响应', code: 'EMPTY_RESPONSE' } } }`，不能静默 `stop`。
- `finish.replayState.blocks` 必须与实际发出的内容块一一对应（顺序、数量一致）；`redacted_thinking` 存在 `replayState.response.opaqueThinkings`（`{ afterBlock, data, ...来源 }`），不能塞进 `blocks`。
- 每个块都应以 `block-start` → delta(s) → `block-end` 闭合；`tool-call` 块的 `block-end` 需为完整 `{ type: 'tool-call', id, name, arguments }`，空参数补 `{}`。
- `FakeLlm` 会按真实契约校验适配器方法；新增/修改适配器接口时同步更新 `tests/helpers.mjs` 的校验与测试。

### 5. thinking / reasoning 来源隔离

- `streamWith` 记录 `upstream` 事件（`containerId`、`upstreamId`、`upstreamModel`、`protocol`），结束时写入 reasoning block 元数据与 `replayState.response`。
- `canonicalFromDsh` 只对带有完整来源的签名/不透明块附 `signatureSource`。
- `buildAnthropicRequest` 只有来源与当前目标（`targetContainerId`、`targetUpstreamId`、`model`、`protocol: 'anthropic-messages'`）完全一致时才回放 signed thinking / `redacted_thinking`；任一历史 reasoning 无法回放时置 `reasoningHistoryIncomplete = true`，**剥离所有已收集的 thinking 块并关闭本轮 `thinking` 参数**，避免无签名工具续写或跨供应商签名被 Anthropic 拒绝。
- 来源不匹配绝不静默沿用旧签名。
- 推理档位：`low/medium/high/max`；未提供 `reasoningEffort` 时适配器默认按 `medium` 处理；OpenAI Chat 上游发送 `reasoning_effort`，其中 `max` 映射为 `xhigh`（已传入的 `xhigh` 原样透传），`off` 不发送该字段。

### 6. 引擎与协议

- 同协议直通只允许「协议相同且流式模式一致」；仅替换模型（含映射）、合并 `extraBody`、补 Anthropic `max_tokens` 默认值。否则解码后按入口协议重新编码（包括上游对流式请求返回 JSON、或反之）。
- 故障转移只发生在响应头/字节尚未发给客户端之前；一旦提交响应，不得中途换上游。可重试 HTTP 状态：3xx、401/402/403/404/405/408/409/425/429、5xx；400/413/422 不重试且不冷却（仅记录异常状态）。
- 成功清零连续失败；重试类失败冷却按 `cooldownMs * 2^(n-1)`（上限 10 分钟）；冷却过期 `healthFor` 归零并回到可重试状态。
- 背压等待必须用 `waitDrainOrClose(res, signal)`（同时监听 `drain`/`close`/`error`/abort）；**不要**只 `once(res, 'drain')`，客户端断开时永不唤醒。
- 上游 URL 构造见 `protocols/common.js` 的 `upstreamEndpoint`：OpenAI 空路径补 `/v1/chat/completions`；Anthropic 空路径补 `/v1/messages`、末尾 `/v1` 补 `/messages`、完整 `/v1/messages` 原样；`baseUrl` 不允许查询串/片段/内嵌账号密码，查询参数走 `upstream.query`。
- 请求头校验：禁止 `host`、`content-length`、`connection`、`transfer-encoding`、`accept-encoding`、`keep-alive`、`upgrade`、`proxy-connection` 等由容器管理的头；值仅可见 ASCII。
- 支持范围仅 `openai-chat` 与 `anthropic-messages`；不要把 OpenAI Responses / Gemini 等半成品协议暴露到 UI。

### 7. 客户端（`client.js`）

- 模块 id 必须等于包名 `@local/dsh-api-pool`；页签注册在 `plugins.tab`、id `api-pool`、order 35。
- CSS 只允许 `--dsw-alias-*` 主题令牌，不写字面色值；不要 `require('@deepseek-ai/dsh-client-ui-primitives')` 或加载其他 DSH Client 包。按 `plugins.tab` 页面结构自写控件（现有类前缀 `ap-`）。
- 所有可见文案走 `T(key, vars)`；`zh` 与 `en` 字典键必须完全一致。后端错误为中文时，`localizeRemoteMessage` 在英文界面按 `error.<code>` 回退；新增错误码时补两端词条。
- 表单顺序：基础信息 → 上游池 → 对外模型（便于先配上游再拉模型）。校验错误需要滚动并聚焦错误摘要，同时在页脚显示错误；`bad` 通知不自动消失。
- 卡片 DSH 状态由 `dsh.attached && liveProviders.has(container.provider)` 与 `enabled/exposeToDsh` 派生；不要把配置意图当实际在线状态。
- 密钥面板 60 秒自动收起；刷新/新建/取消/编辑时清空 `revealedKey`；`dirty` 比较用 `draftSignature`（忽略 `showAdvanced`）。
- 新增持久化字段时同步修改：`normalizeContainerDraft`/`normalizeUpstream` → `publicContainer`（脱敏）→ `draftFromContainer`/`newUpstream` → `buildPayload`/`serializeUpstreamDraft` → 页面控件与 README。

## 代码风格与约定

- ESM（`type: module`）；使用 `node:` 前缀内置模块；运行时零依赖。
- 源码注释、测试名称与 UI 主要用中文；协议字段、函数名、日志标识用英文。
- 新逻辑优先拆到已有模块职责内，不为单测导出内部实现碎片；公共纯函数（如协议解析/构造）可导出。
- 空白、2 空格缩进、单引号、分号；保持 `node --check` 通过。
- 每个 bug 修复都补回归测试；涉及安全的测试放在 `tests/security.test.mjs`，协议/适配器在 `core.test.mjs`，入口/管理面在 `plugin.test.mjs`。
- 修改公开行为、配置字段或限制时同步更新 `README.md`；修改架构/契约时同步更新本文件。

## 测试策略

- **无外网依赖**：模拟上游在 `tests/helpers.mjs`（`createMockOpenAI` / `createMockAnthropic`）与 `security.test.mjs` 的本地 `http` 服务中；凭据用 `MemoryCredentials`；`FakeLlm` 模拟 DSH `ctx.llm` 并强制契约检查。
- 覆盖重点：冷启动 `credentials` 注入与安全读取、自定义提示词全路径（OpenAI/Anthropic 同协议、跨协议、DSH 适配器、空白不注入、归一化/校验/更新保留）、推理档位逐档映射（含缺省 medium 与 max→xhigh）、thinking 签名/`redacted_thinking`/混合历史、空响应、归因 UA、池故障转移/轮询/冷却/健康重置、凭据引用单射、Key 防外带、并发写入、保存失败回滚、`prepareCall` 快照、流式模式错配、背压断开、端口占用降级、管理接口守卫与错误边界。
- 测试不得依赖宿主环境中的真实 DSH profile、网络、真实 API Key 或固定端口（一律 `listen(0)` 动态端口与临时目录）。
- 真实 DSH GUI/DOM 的视觉、焦点与 `auth: 'required'` 会话放行无法由单测替代；发布前若环境允许，安装到测试 profile 手动验收页签与一次真实模型调用。

## 提交与发布检查

1. 运行「常用命令」中全部测试与校验，必须全绿。
2. 扫描敏感内容：真实 Key/Token 形态、用户主目录/本机盘符绝对路径、邮箱、用户名、私有域名、`.env`/`state.json`/备份文件。测试只用 `test-*` 合成值。
3. `git status` 确认只包含预期文件；`git diff` 复核无调试残留。
4. 公开仓库只包含本插件目录；宿主 profile（`cordis.patch.yml`、凭据、`api-pool/state.json`、OAuth 凭证）与任何本地反代配置都留在仓库之外。
5. 提交信息用祈使句概述变更；发布标签/Release 前更新 `package.json.version` 并核对 `engines.dsh` 与 `HARNESS_ATTRIBUTION_VERSION`。

## 已知边界

- 不支持 OpenAI Responses / Gemini / Bedrock 协议；DSH 侧模型按纯文本输入声明，图片转文本占位符。
- 跨协议不转发 `response_format`、`logprobs`、`top_p` 等原生字段（可用 `extraBody` 固定补充）。
- 无上游 HTTP 代理设置；`insecureTLS` 仅用于自签证书反代。
- `HARNESS_ATTRIBUTION_VERSION` 目前为静态值，升级 DSH 版本需人工同步。
- 跨协议入口 → Anthropic 上游不开启 Extended Thinking；DSH 适配器路径在来源匹配时可回放签名。
- 发现/探测复用已存上游 Key 仅限同目标；编辑地址/协议后需重新输入 Key。

## License

MIT。提交贡献即表示同意以 MIT 许可发布。
