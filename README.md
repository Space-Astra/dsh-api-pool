# dsh-api-pool · API 容器池

**Container-like API pool plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).**

把各种 OpenAI / Anthropic 反代、中转站或特殊 API 基础设施封装成隔离的「容器」：每个容器拥有独立的协议、鉴权、请求头、模型映射与上游池，对外暴露标准本地 API，并可直接注册为 DSH 对话里的模型提供方。

## English overview

`dsh-api-pool` is a zero-dependency DeepSeek Harness bundle plugin that isolates relays and unusual API setups into containers. Each container declares a standard ingress (`openai-chat` or `anthropic-messages`), an optional custom system-prompt prefix, its exposed model catalog and one or more upstreams. It exposes authenticated local endpoints under `/c/<id>/v1/...`, converts between OpenAI Chat Completions and Anthropic Messages (with raw passthrough when protocols match), and dynamically registers `apipool-<id>` as a DSH model provider—no model-config rewrite required. Upstreams support priority failover or round-robin with cooldown/backoff, custom auth/headers/query/model maps/extra body, per-upstream TLS and timeout settings, and signed Anthropic thinking replay scoped to the originating container/upstream/model. Keys live only in the Harness credential store. Run `node --test tests/core.test.mjs tests/plugin.test.mjs tests/security.test.mjs` (24 tests) and `node tests/validate-client.mjs`; no `npm install` or build step is needed.

---

## 功能特性

- **容器隔离**：每个容器独立配置入口协议、模型目录、上游池、自定义 Headers、查询参数、模型映射、附加请求体、TLS 校验与超时，互不串配置。
- **自定义提示词**：每个容器可配置一段系统提示词前缀，自动注入所有经该容器发出的请求（DSH 模型与外部 API 均生效），也可留空不注入。
- **上游池**：支持优先级故障转移与轮询分流；失败冷却按指数退避（上限 10 分钟），冷却过期自动恢复；卡片展示健康状态与最近错误，可手动「重置健康」。
- **协议转换**：支持 `openai-chat` ⇄ `anthropic-messages`。同协议且流式模式一致时**原样直通**，保留 provider 原生字段（thinking 签名、工具调用、reasoning details 等）；跨协议转换 system、消息、tools / tool results、流式 SSE、usage 与 reasoning 文本。
- **DSH 原生模型接入**：保存后以 `apipool-<容器标识>` 动态注册模型提供方，无需改 `cordis.patch.yml` 的模型配置；模型列表、显示名与推理档位即时更新。
- **标准本地 API**：默认监听 `127.0.0.1:17890`，外部客户端用容器接入密钥访问 OpenAI Chat 或 Anthropic Messages 入口。
- **管理页签**：在 DSH **插件 → API 池** 中完成新建、编辑、启停、模型拉取、`/models` 探测、密钥查看/轮换、DSH 接入开关、删除与健康重置。
- **零第三方运行时依赖**：Host、Client 与测试只使用 Node / 浏览器内置能力，无构建步骤。

## 兼容性

| 项目 | 要求 |
| --- | --- |
| DeepSeek Harness | `^0.3.0-rc.4`（在 `0.3.0-rc.4` 上验证） |
| Node.js | 22+（测试于 24.22） |
| 运行依赖 | 无 |
| 入口协议 / 上游协议 | `openai-chat`（Chat Completions）、`anthropic-messages`（Messages） |

## 安装

本仓库本身就是可安装的 DSH 本地 bundle 包（`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`）。

1. 获取仓库到任意本地目录。
2. 在 DeepSeek Harness 中打开 **插件 / Plugins** 页面，点 **添加插件 / Add plugin**，选择本地目录并填入本仓库根目录路径。
3. 安装后确认已启用 `@local/dsh-api-pool` 及其 `api-pool` 行。默认配置为：

```yaml
- id: api-pool
  name: '@local/dsh-api-pool'
  config:
    host: '127.0.0.1'
    port: 17890
    dataDir: ''
```

4. 打开 **插件 → API 池** 标签页（英文界面为 **API pool**）。

> 本地目录安装不会复制源码，而是链接当前目录；更新代码后由 DSH 重载/热更新。插件行若显示网关监听失败，见下方「配置」的端口说明。

### 插件行配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `host` | `127.0.0.1` | 本地网关监听主机名或 IP。建议保持回环；改为局域网地址时容器入口仍强制接入密钥，但管理页签只接受本机回环访问。 |
| `port` | `17890` | 0–65535。端口被占用时插件仍保持加载：管理页会显示监听错误，DSH 模型提供方继续工作（不经过本地端口）；改端口并重新加载插件行即可恢复本地网关。 |
| `dataDir` | `''` | 容器状态目录；留空使用 `$DSH_HOME/api-pool`。 |

## 快速上手

1. **新建容器**（插件 → API 池 → 新建容器）。页面顺序为 **基础信息 → 上游池 → 对外模型**：
   - 填名称、容器标识（2–32 位小写字母、数字或连字符；保存后不可改）、入口协议、可选描述与自定义提示词。
   - 在 **上游池** 填上游协议、Base URL、API Key 与鉴权方式；需要时展开高级设置：
     - **自定义 Headers**：JSON 对象，如 `{"X-Relay-Token":"..."}`（值仅可见 ASCII）
     - **查询参数**：JSON 对象，如 `{"api-version":"2026-01-01"}`
     - **模型映射**：`{"对外模型ID":"上游真实模型ID"}`；值写 `false` 表示该上游不承接这个模型
     - **附加请求体**：浅合并进上游请求的 JSON，如 `{"thinking":{"type":"enabled"}}`（核心的 model/messages/stream 字段以容器为准）
     - 连接/空闲超时、`insecureTLS`（仅用于自签证书反代）、是否回传 `reasoning_content`
   - 在 **对外模型** 手填模型 ID、上下文窗口、最大输出与「推理模型」选项；或点 **从上游拉取模型** 读取 `GET /models` 后勾选加入；也可先点上游卡片上的 **探测 /models** 验证地址与 Key。
2. **保存**。已启用且开启「接入 DSH 模型选择器」的容器会立刻出现在对话输入框的模型菜单中，分组名为容器名称；卡片徽标按实时适配器状态显示「已接入 / 待生效 / 仅本地 API」。
3. **外部调用**：用卡片里的本地 API 基址与接入密钥（`显示密钥 / 复制密钥`；展开 60 秒后自动隐藏）。

### 自定义提示词

在新建/编辑容器的 **基础信息 → 自定义提示词（系统提示词前缀）** 中填写，保存后对新请求立即生效：

- 这段文本会合并到系统提示词**最前面**：若请求已有系统提示词，最终为 `自定义提示词 + "\n\n" + 原系统提示词`；若原本没有系统提示词，则直接作为系统提示词。
- **覆盖所有路径**：DSH 模型适配器、跨协议转换，以及 OpenAI Chat / Anthropic Messages 同协议原样直通都会注入；原始请求对象不会被修改。
- OpenAI Chat 入口会写入首个 `system` / `developer` 消息（不存在则在最前插入 `system` 消息）；Anthropic Messages 入口会写入 `system` 字符串前或作为首个文本块插入 `system` 块数组（保留原有 `cache_control` 等字段）。
- 留空或仅空白字符表示不注入；首尾空白会被去掉，换行统一为 LF；最长 **32768 字符**，超长或非法控制字符会被服务端拒绝。
- 自定义提示词属于容器持久化配置的一部分；更新容器时若省略该字段则保留原值。修改提示词会改变会话前缀，可能使上游 prompt cache 失效。

### 接入 DSH 的细节

- 提供方 ID：`apipool-<容器标识>`；只在容器「已启用 + 接入 DSH」且适配器注册成功时在线。
- 模型统一按纯文本输入声明；上下文窗口与默认最大输出取自模型配置。
- 打开「推理模型」后，DSH 提供 `low / medium / high / max` 档位，默认 `medium`（不提供 `off`，部分推理上游无法可靠关闭思考；直接调用适配器且省略档位时也会落回 `medium`）：
  - **OpenAI Chat 上游**：发送 `reasoning_effort`，其中 `max` 映射为 `xhigh`（`xhigh` 原样透传）；响应中的 `reasoning_content` / `reasoning` 转为 DSH 思考内容。除官方 `api.openai.com` 外默认在后续请求回传 `reasoning_content`（可关闭）。
  - **Anthropic Messages 上游**：按档位映射思考预算启用 Extended Thinking；DSH 会话通过 `replayState` 保存 thinking 签名与 `redacted_thinking` 不透明块，同来源续写时原样回传。
- DSH 请求由容器引擎直接发往上游，不经过本地 HTTP 端口的接入密钥校验；因此页面轮换接入密钥不会打断 DSH 会话。
- 插件在 Cordis 中声明 `inject: ['credentials']`，冷启动时等待凭据服务就绪后再挂载（仅通过 `ctx.get('credentials')` 读取），避免开机顺序竞争导致 `cannot get property "credentials" without inject`。
- 适配器实现了完整的 DSH `LlmAdapter` 契约：`providerInfo`、`providerRetryPolicy`（返回零重试策略，故障转移由容器池负责）、`imageRequestPricing`、`imageRequestTarget`、`listModels`、`resolveModel`、`prepareCall`、`stream`。`prepareCall` 会快照整代容器配置与解析后的凭据。
- 正常完成但零内容块的空响应归类为 `EMPTY_RESPONSE`，交给 DSH 处理，不会静默结束回合。
- 发往所有上游的请求都带 Harness 归因 `User-Agent`：
  `deepseek-harness/0.3.0-rc.4 (+https://github.com/deepseek-ai/deepseek-harness)`；若环境变量 `DSH_USER_AGENT_SUFFIX` 是合法的 RFC 9110 product token 则追加。自定义 Headers 中的 `User-Agent` 会被忽略。

## 外部 API

容器入口：

```text
http://127.0.0.1:17890/c/<容器标识>/v1/...
```

- 鉴权：`Authorization: Bearer <容器接入密钥>` 或 `x-api-key: <容器接入密钥>`。
- `GET /c/<id>/v1/models`：按容器入口协议返回模型目录（OpenAI `{object:'list',data:[...]}` 或 Anthropic `{data:[...],has_more:false,...}`）。
- `POST /c/<id>/v1/chat/completions`：入口协议为 `openai-chat` 时可用。
- `POST /c/<id>/v1/messages`：入口协议为 `anthropic-messages` 时可用。
- `GET /health`（网关根路径，无需接入密钥）：返回版本、运行时长、容器摘要与 `dsh: { attached, providers, adapterError }` 适配器诊断，不包含密钥。

OpenAI Chat 入口：

```bash
curl http://127.0.0.1:17890/c/deepseek-main/v1/chat/completions \
  -H "Authorization: Bearer <容器接入密钥>" \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek-chat","stream":true,"messages":[{"role":"user","content":"你好"}]}'
```

Anthropic Messages 入口：

```bash
curl http://127.0.0.1:17890/c/claude-pool/v1/messages \
  -H "x-api-key: <容器接入密钥>" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{"model":"claude-sonnet","max_tokens":1024,"stream":true,"messages":[{"role":"user","content":"你好"}]}'
```

`model` 必须属于该容器声明的模型目录；上游真实模型名由上游的「模型映射」决定。

## 协议与隔离行为

| 场景 | 行为 |
| --- | --- |
| 本地入口协议 = 上游协议且流式模式一致 | **原样直通**：只替换 `model`（按映射）、合并 `extraBody`、补 Anthropic `max_tokens` 默认值；保留原生 thinking 签名、工具调用、reasoning details 等字段。 |
| OpenAI Chat 入口 → Anthropic Messages 上游 | 转换 system、多轮消息、tools / tool_result、流式与非流式响应、usage、reasoning 文本；Anthropic thinking 转为 `reasoning_content` 输出。 |
| Anthropic Messages 入口 → OpenAI Chat 上游 | 反向转换：`thinking` / `tool_use` / `tool_result` 与纯文本 / `reasoning_content` / `tool_calls` 互转。 |
| 上游忽略流式模式 | 请求流式却返回 JSON（或请求非流式却返回 SSE）时，按上游实际格式解码，再按客户端请求的模式重新编码，不会把 JSON 当 SSE 返回。 |
| DSH 模型适配器 | 用规范 IR 直接调用上游，不依赖入口协议；文本输入；thinking 签名 / `redacted_thinking` 通过 `replayState` 按块回放。 |

### 上游池调度

- **priority**（默认）：按配置顺序优先健康上游；失败后尝试后续上游。
- **round-robin**：在健康上游间轮流分配，每次请求推进轮转计数。
- 单次最多尝试上游数可配（1–10）；健康上游优先，只有全部失败时才动用冷却中的上游；模型映射为 `false` 的上游直接跳过。
- 可重试：连接失败/超时/传输错误，HTTP 3xx、401、402、403、404、405、408、409、425、429、5xx。不可重试：400、413、422（仅记录异常，不冷却、不切换）。
- 失败冷却：`cooldownMs × 2^(连续失败次数-1)`，上限 10 分钟；成功后清零；冷却过期后自动恢复。
- **只在响应头或任何字节提交给客户端之前故障转移**；提交后不透明重试。同协议直通流被上游中途切断时，客户端看到截断的流，容器记录失败。

## 安全模型

- **本地网关鉴权**：所有 `/c/<id>/v1/*` 路由（含 `/models` 与生成）强制校验容器接入密钥（常数时间比较）。`/health`、`/` 不暴露密钥。
- **管理接口**：挂载在 DSH Web 服务器的 `/api-pool/api/*`，使用 `auth: 'required'`（沿用 DSH 自身登录/信任栅栏），并额外强制 `Host` 为回环地址（`127.0.0.1` / `localhost` / `[::1]`）、`Origin` 与 `Host` 同源。仅本机已登录的 DSH 页面可管理；不接受远程 / LAN 管理。
- **密钥存储**：接入密钥与上游 API Key 只写入 DSH 凭据库（`ctx.credentials`），`state.json` 仅保存引用。引用名按「容器 ID + 客户端/上游 ID」的 NUL 分隔元组做 SHA-256，格式为 `APIPOOL_CLIENT_<24位>` / `APIPOOL_UP_<24位>`，不同容器/上游间不会碰撞。
- **页面密钥展示**：已保存的上游 Key 永不回显；接入密钥在卡片上按需点「显示密钥 / 复制密钥」通过本机同源管理接口读取，60 秒自动隐藏，刷新/新建/取消/编辑时收起。
- **探测 / 拉取的 Key 复用**：只有协议、Base URL 与鉴权配置（方式/头/前缀）与已保存上游完全一致时才复用已存 Key；改过目标或新建上游必须重新填写一次性 Key。`clearKey: true` 不回退旧 Key。
- **写入一致性**：创建/更新/删除/开关/轮换串行执行；更新容器时凭据修改与 `saveState` 事务化，落盘失败恢复旧 Key；删除上游的 Key 清理仅在保存成功后执行。
- **流式生命周期**：客户端背压时断开不会悬挂：等待 drain 同时监听 `drain` / `close` / `error` / abort。
- **prepareCall 代际快照**：准备后的编辑不会让旧端点收到新 Key，也不会混用两代模型元数据。
- **Anthropic reasoning 来源隔离**：thinking 签名与 `redacted_thinking` 只在同一「容器 + 上游 + 上游模型」回放；历史中存在无法回放的 reasoning 时剥离全部 thinking 块并关闭该轮 Extended Thinking，避免发送无效签名。

## 已知限制

- 仅支持 `openai-chat`、`anthropic-messages`；不支持 OpenAI Responses、Gemini、Bedrock 等协议。
- DSH 侧模型按纯文本输入声明，图片转文本占位符；外部 API 跨协议图片仅支持 base64 / data URL，远程图片 URL 发往 Anthropic 上游会被拒绝。
- 跨协议转换覆盖核心字段（system、messages、tools / tool calls / tool results、流式、usage、reasoning 文本、temperature、max_tokens、stop、tool_choice）；不转发 `response_format`、`logprobs`、`top_p` 等原生字段，可用上游的「附加请求体」固定补充。
- 跨协议的 OpenAI Chat 入口 → Anthropic 上游默认不开启 Extended Thinking；需要 Anthropic thinking 时用 Anthropic 入口直通，或在 DSH 中使用容器模型（同来源签名回放可用）。
- 无上游 HTTP 代理配置；`insecureTLS` 仅用于自签证书反代，会降低传输安全性。
- 新建上游后若先「探测 /models」再保存，探测用的 Key 不会自动保存，保存仍需填在输入框中。
- 对 Anthropic 上游启用推理时，适配器可能把上游 `max_tokens` 调整到大于所选思考预算的值，请给推理模型留足最大输出配置。
- DSH 归因 `User-Agent` 中的版本号当前静态对应 `0.3.0-rc.4`；升级 DSH 时需同步检查 `src/config.js` 的 `HARNESS_ATTRIBUTION_VERSION` 与 `package.json.engines.dsh`。
- 管理页签只接受回环 Host；如果通过非回环地址访问 DSH Web，管理页签会拒绝请求（本地网关容器入口仍可用接入密钥访问）。

## 开发与测试

无第三方依赖，无构建步骤：

```powershell
node --test tests/core.test.mjs tests/plugin.test.mjs tests/security.test.mjs
node tests/validate-client.mjs
```

- **24 项自动化测试**：冷启动 `credentials` 注入与安全读取、自定义提示词（OpenAI / Anthropic 同协议直通、跨协议、DSH 适配器、空白不注入、归一化/校验/更新保留）、同协议直通、跨协议互转、DSH 适配器、推理档位逐档映射（缺省 `medium`、`max` → `xhigh`）、thinking 签名与 `redacted_thinking` 回放/跨来源/混合历史隔离、空响应 `EMPTY_RESPONSE`、Harness 归因 UA、优先级故障转移、轮询、冷却与健康重置、模型过滤、凭据引用单射、凭据轮换/保留/清除与失败回滚、并发写入串行化、`prepareCall` 代际快照、持久化、发现/探测 Key 防外带、管理接口守卫、流式模式错配转码、背压断开、端口占用降级与边界错误。
- `tests/validate-client.mjs`：校验客户端模块加载、`plugins.tab#api-pool` 注册、页签标签、`zh`/`en` 字典键一致与重复键。
- 测试全部使用模拟 DSH Host、内存凭据与本地模拟上游，不访问外网、不依赖真实 Key 或固定端口。

> 免责声明：自动化测试基于模拟 Host 与模拟上游。真实 DSH 界面中的页签渲染、点击交互、焦点/滚动细节，以及 `auth: 'required'` 在真实 DSH 会话下的放行，需安装到 DSH 后手动验收；真实上游的协议差异也可能存在本仓库未覆盖的边界情况。

更详细的架构、不可破坏的约定与给 AI 编程代理的修改指南见 [`AGENTS.md`](AGENTS.md)。

## 仓库结构

```text
index.js            Host 入口（apply）
client.js           Web Client 页签（Plugins → API 池）
src/                网关、运行时、协议转换、DSH 适配器、管理接口、存储
tests/              24 项自动化测试与客户端校验
locale/             Plugin Manager 中英文标题与描述
cordis.patch.yml    默认插件行（127.0.0.1:17890）
icon.svg            插件图标
AGENTS.md           给 AI 编程代理的仓库指南
```

## 参与贡献与安全披露

- 欢迎 Issue / PR。修改前请阅读 [`AGENTS.md`](AGENTS.md)，并确保测试与客户端校验全绿、未引入真实密钥或个人配置。
- 请勿在 Issue、日志或截图中粘贴真实 API Key、OAuth 凭据或私有反代地址；测试请使用 `test-*` 合成值。
- 如发现安全问题，请优先通过 GitHub 仓库的私密漏洞报告（Security → Report a vulnerability）联系维护者，而不是直接公开利用细节。

## License

[MIT](LICENSE)
