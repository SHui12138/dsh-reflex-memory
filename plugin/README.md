# dsh-xike-reflex-memory

DeepSeek Harness (DSH) 的反射式记忆插件：每条真人新输入自动查一次外部记忆网关，命中就注入一条带日期的旧对话片段；下一条真人输入到来时，上一条自动召回被空 `system/message` 墓碑遮掉，模型可见的上下文里只留最新一条，不会每轮累加。

- 只认 `source.kind === 'user'` 的真人消息；排程、插件自注、工具结果不触发。
- 注入用专用 `source.kind = 'xike-reflex-memory'`，不冒充 `runtime-context` / `xike-mood-inject` 等其它插件。
- 整块装填：按网关返回顺序取，装不下就整块跳过，不截半句；`maxChars` 计的是整条注入文本（含说明头、`<recall>` 与 `<item>` 标签）的字符数。
- 新召回写入前先把上一条写墓碑；原文仍留在会话日志里，只是模型不可见。
- 自带独立设置页（设置 → 反射式记忆），可调 `topN`、`maxChars`、遮蔽开关、超时等，保存即热生效。
- 失败开放：网关超时、断线、凭据缺失都只是本轮不注入，不影响正常对话。

## 安装

要求：Node.js >= 22，DSH `>=0.3.0-rc.1 <0.4.0-0`，以及一个可访问的反射式记忆网关（本仓库的 `gateway/` 或你自己的兼容实现）。

把本目录作为 DSH profile 的本地插件安装（例如通过 profile 的 `dependencies` 加 `file:` 依赖，并在 `dsh.profile.bundles` 里保留 `dsh-xike-reflex-memory`）。宿主层配置在 `cordis.patch.yml`，用户保存的设置落在 `$DSH_HOME/xike-reflex-memory/config.json`（默认 `~/.dsh/...`）。

## 配置

| 键 | 默认 | 范围/说明 |
|---|---|---|
| `enabled` | `true` | 总开关；关掉后不检索、不注入、不退旧 |
| `retireEnabled` | `true` | 遮蔽开关；新的真人输入一到就把上一条召回遮掉 |
| `topN` | `3` | 1–60，最多带几段旧对话，同时作为网关 `top_n` |
| `maxChars` | `1600` | 200–16000，整条注入文本字符上限（含说明头与标签） |
| `timeoutMs` | `2500` | 500–10000，网关超时预算 |
| `minQueryChars` | `4` | 2–20，太短的消息不查网关（旧召回仍退） |
| `dropWeak` | `true` | 网关标 `weak` 或 `matched=0` 时当没命中 |
| `debug` | `false` | 只影响日志详细度；不记 token、查询原文、召回正文 |
| `storageLocation` | `local` | **SQLite 位置开关**：`local` = 记忆网关和它的 SQLite 主库都在这台机器上（单机默认）；`remote` = 网关与 SQLite 在另一台机器，插件经 HTTP 访问它 |
| `remoteUrl` | 空 | `remote` 时填远程网关的 `/kb/search` 完整 URL（`http`/`https`）；空则退回宿主层 `endpoint`。凭据仍读 `credentialPath` |

> 远程是「网关和它本机的 SQLite 在另一台机器」，不是跨机打开 SQLite 文件（WAL 不适合网络共享）。`storageLocation=local` 时 `remoteUrl` 被忽略，走宿主层 `endpoint`。

宿主层还接受两个不暴露给浏览器的键：

- `endpoint`：网关 `/kb/search` 地址，默认 `http://127.0.0.1:18000/kb/search`，可用环境变量 `XIKE_MEMORY_ENDPOINT` 覆盖默认值。
- `credentialPath`：存 `{"token":"..."}` 的 JSON 文件路径，默认 `~/.dsh/memory-gateway/credential.json`（由 `homedir()` 拼出），可用环境变量 `XIKE_MEMORY_CREDENTIAL` 覆盖。token 只读进内存与请求头，不写日志、不进设置页响应。

请求形状：`POST endpoint`，`Authorization: Bearer <token>`，body 为 `{"query":"...","top_n":N}`；返回 `results: [{date, speaker, text, ...}]`、`matched`、`weak`、`degraded`。插件只依赖这个最小形状，不绑定具体网关实现。

## 设置页

第一屏：召回条数 `topN`、召回字数上限 `maxChars`、遮蔽开关 `retireEnabled`；下面一张「SQLite 位置」卡：选本地还是远程，选远程时填远程记忆网关地址；顶部显示「最近一次召回」状态（时间、turn/step、耗时、命中条数、装入块数/字数、退旧结果、原因）。高级区：总开关、超时预算、最小查询字数、过滤弱结果、调试日志。保存后立即热生效，不需要重启。

下方「后端配置（经网关热更新）」区把设置页的读取/保存经插件路由 `/dsh-xike-reflex-memory/backends` 转发到记忆网关的 `GET/POST /config`：BM25（local/http、服务地址、超时、key）、Embedding（local/api、地址、模型、查询前缀、EOS 尾缀、健康检查、超时、key）、精排 Reranker（local/api、地址、模型、超时、key）、LLM 事实抽取（OpenAI 兼容地址、模型、reasoning_effort、max_tokens、key）。API key 只写不读，留空表示不改；保存后网关热重建客户端。旧网关没有 `/config` 时这一区会提示升级，不影响上面的插件设置与正常检索。

## 退旧

`agent/request` 在 `next()` 之前把待退的旧召回用空 `system/message` 墓碑替换（`surfaceOp: replace`），只遮模型可见视图，不物理删除日志事件。遮蔽发生在打开的 step 内部，不在 `pre-step` 写 `system/message`。

## 测试

```bash
node test/run-all.mjs
# 或 npm test
```

测试全部用 mock 的会话/宿主/网关，不请求真实网关、不读真实 `~/.dsh` 配置；临时文件只落在插件目录 `.tmp-test/` 下。

## 已知边界

- 依赖 DSH 0.3 的 `agent/pre-step`、`agent/request` 与 `system/message` 遮蔽接口；宿主大版本升级后需回归。
- `agent/request` 在部分宿主版本里可能被标记弃用，接口变化时需同步更新。
- 只做检索与注入；过期事实的抽取、取代判定、过滤是网关/离线流水线的事，插件不判断真假。
- 不保证网关返回的片段一定相关；是否过滤弱结果、给多大预算由使用者和网关侧策略决定。
