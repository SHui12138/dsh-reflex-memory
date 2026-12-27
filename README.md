# Reflex Memory · 反射式记忆

给 DeepSeek Harness（DSH）用的开源反射式记忆：每条真人新输入自动检索旧对话，命中就把带日期的原文片段注入当前上下文；下一条真人输入一到，上一条自动召回被遮蔽，模型可见的上下文里只保留最新一条。附带一个可选的过期事实治理流水线：大模型抽取状态断言、历史取代判官、检索侧过期过滤。

> 状态：v0.1.0，开发中版本。默认只面向本地/可信网络；暴露到公网前请阅读文末「安全与部署」。

## 组成

| 目录 | 作用 |
|---|---|
| `plugin/` | DSH 插件 `dsh-xike-reflex-memory`：检索、注入、遮蔽、独立设置页（含后端配置） |
| `gateway/` | Python FastAPI 记忆网关：BM25 + 向量召回 → RRF 融合 → 可选精排；`/kb/search`、`/kb/upsert`、`/health`、`/config` |
| `bm25/` | 中文 BM25 索引、切块与分词（jieba + rank_bm25） |
| `services/t5_emb_server.py` | 可选的本机查询向量服务（HuggingFace CPU，Qwen3-Embedding 示例） |
| `services/bm25_server.py` | 可选的独立 BM25 HTTP 服务（远端 BM25 模式用） |
| `extractor/` | 大模型事实抽取：把对话块抽成三类状态断言（JSONL） |
| `judge/` | 历史断言判官：给新断言找相关旧断言，判取代/重复/冲突/仍有效 |
| `examples/` | 合成示例数据与环境变量占位模板（不含真实对话） |
| `scripts/migrate_to_sqlite.py`、`scripts/verify_sqlite_store.py`、`scripts/sqlite_schema.sql` | 把块原文/元数据/向量迁入 SQLite 主库、迁移后逐块逐向量校验、表结构 |
| `scripts/scan-secrets.mjs` | 公开前自检扫描脚本 |

## 三项功能各自可本地或云端

DSH 设置页「反射式记忆」里可以直接改下列后端；也可以直接用环境变量或网关的 `/config` 接口。三项互不绑定，不要求跑在同一台机器。

| 功能 | 本地模式 | 云端/远端模式 |
|---|---|---|
| BM25 | `XIKE_BM25_MODE=local`，网关进程内 BM25 | `XIKE_BM25_MODE=http`，`XIKE_BM25_URL=http://host:8020` 调独立服务 |
| Embedding | `XIKE_EMB_MODE=local`，本机向量服务（默认 `http://127.0.0.1:8010`） | `XIKE_EMB_MODE=api`，任意 OpenAI 兼容 `/embeddings`（base URL、模型、API key） |
| 精排（可选） | `XIKE_RER_MODE=local`，本机 llama.cpp 风格 `/v1/rerank` | `XIKE_RER_MODE=api`，远端 rerank API |
| 大模型事实抽取 | 本机 Ollama / llama.cpp / vLLM 的 OpenAI 兼容端点 | 云端 OpenAI 兼容 API |

默认不设任何环境变量时：BM25 local、Embedding local、Reranker local；任一远端/可选下游失败自动降级，BM25 本地兜底仍在。完全不用向量和精排也能只靠 BM25 跑。

## 快速开始

### 1. 网关

```bash
pip install -r requirements.txt
export XIKE_TOKEN="替换成你自己的长随机串"
export XIKE_KB_DIR="./kb"
python -m uvicorn gateway.app:app --host 127.0.0.1 --port 8000
```

首次没有索引时可以用 `/kb/upsert` 灌入合成示例（或你自己的脱敏语料）：

```bash
curl -s -X POST http://127.0.0.1:8000/kb/upsert \
  -H "Authorization: Bearer $XIKE_TOKEN" -H "Content-Type: application/json" \
  -d '{"docs":{"demo-doc":"2026-01-02\n用户: 记忆网关怎么部署？\n助手: 先启动 BM25 服务，再配置 embedding 和精排。\n"}}'
```

只想要纯本地 BM25：`export XIKE_ENABLE_EMB=0 XIKE_ENABLE_RER=0`。接本机向量服务时先起 `services/t5_emb_server.py`（默认 `http://127.0.0.1:8010`），需要对应本地模型目录；也可以把 `XIKE_EMB_MODE=api` 指到任意 OpenAI 兼容 embedding API。参考配置见 `examples/env.example` 与 `examples/gateway.config.example.json`。

### 2. SQLite 主库（可选；推荐单机，或已有 pickle 索引的迁移）

网关默认仍用三件套（`kb/bm25/index.pkl`、`kb/faiss/index.bin`、`kb/faiss/ids.json`）。想把块原文、元数据与向量收进一个本地 SQLite 主库，先用迁移脚本把三件套导进去，再打开存储开关：

```bash
python scripts/migrate_to_sqlite.py --kb ./kb --db ./kb/memory.sqlite3 [--stale ./kb_filters/stale-v1.json]
python scripts/verify_sqlite_store.py --db ./kb/memory.sqlite3 --kb ./kb    # 逐块字段 + 逐条向量 + 计数/顺序/维度；必须 pass=true
export XIKE_MEMORY_STORE=sqlite        # 默认 pickle；回滚＝删掉这行/改回 pickle 重启
# 可选 XIKE_SQLITE_PATH，缺省 <XIKE_KB_DIR>/memory.sqlite3
```

- 表结构见 `scripts/sqlite_schema.sql`：`chunks`（chunk_id / doc_id / date / speaker / text / turn_index / part_index / n_chars / content_sha256）、`chunk_vectors`（float32 BLOB，`ord` 对齐 FAISS 行号）、`meta`、`stale_lists`/`stale_entries`（过期过滤清单快照）、`claims`/`supersede_edges`/`claim_spans`（判官事实层与证据位置表，默认空表、`quality='silver'`）。
- sqlite 模式启动时从库读 `chunks`，用同一 `bm25_core` 口径建内存 BM25；从 BLOB 还原 float32 建 `IndexFlatIP`；**检索口径与 pickle 模式一致**。启动做 `PRAGMA integrity_check`，`/health` 多 `store: "sqlite"` 与 `store_info`（`counts_match`、`loaded_rows`、`vec_dim`、`load_sec`）。
- **sqlite 模式当前是只读主库**：`/kb/upsert` 返回 `{"skipped": true, "reason": "sqlite_store_readonly"}`，`_save` 变成空操作，不写旧三件套；在线增量写入留待后续版本（先走后三件套 `/kb/upsert` + 再迁移，或等下一轮）。旧三件套原样保留，用于迁移与回滚，不参与 sqlite 模式读取。
- 过期过滤（`stale_filter.py` 与 `_search_prefilter`）在 sqlite 模式下不变：仍读 `XIKE_STALE_FILTER_PATH` 指向的 JSON 清单热加载。
- 参考实测（约 6.6k 块 / 1,024 维）：迁移约 8.4 秒，库约 38MB；与 pickle 模式 12 条固定 query 逐字节一致，进程 RSS 约 +6MB，冷启动总起约 +1.6 秒（载入阶段只差约 0.2 秒）。

### 3. DSH 插件

把 `plugin/` 作为本地插件装进 DSH profile（`dependencies` 用 `file:` 指向 `plugin/`，并在 `dsh.profile.bundles` 保留 `dsh-xike-reflex-memory`）。网关默认地址 `http://127.0.0.1:18000/kb/search`（可用 `XIKE_MEMORY_ENDPOINT` 或宿主配置覆盖），凭据文件默认 `~/.dsh/memory-gateway/credential.json`，内容 `{"token":"你的 XIKE_TOKEN"}`（可用 `XIKE_MEMORY_CREDENTIAL` 覆盖）。

装好后在 DSH「设置 → 反射式记忆」里可以改：召回条数、召回字数上限、遮蔽开关、超时、最小查询字数、弱结果过滤、调试日志；**「SQLite 位置」开关**（`storageLocation`）：`local`＝网关与其 SQLite 主库都跑在这台机器上（默认，单机最省心）；`remote`＝网关和 SQLite 在另一台机器，在 `remoteUrl` 填那台机器暴露的 `/kb/search` 地址（`http://` 或 `https://`），凭据仍读本机 `credentialPath`。远程是走对方的 HTTP 网关，不会跨机去打开 SQLite 文件（WAL 不适合网络共享）；这正是「DSH 在一台、记忆网关在另一台」的部署方式；以及「后端配置」区的 BM25 / Embedding / 精排 / LLM 抽取四段。后端配置保存后经网关 `/config` 热更新，不用重启。

### 4. 离线事实抽取与判官

见 `extractor/README.md`、`judge/README.md`。两者都只要求 OpenAI 兼容 `/chat/completions`，本地/云端均可；用 `examples/env.example` 里的占位变量配置。注意：这两步是离线/异步流水线，不在 DSH 对话热路径里；不跑它们，反射式记忆也能正常检索注入。

## 配置要点

- **DSH 插件**：`topN`（1–60，默认 3）、`maxChars`（200–16000，默认 1600）、`timeoutMs`、`minQueryChars`、`dropWeak`、`debug`、`enabled`、`retireEnabled`、`storageLocation`（`local` / `remote`）、`remoteUrl`。详见 `plugin/README.md`。
- **网关存储**：`XIKE_MEMORY_STORE`（`pickle` 默认 / `sqlite`）、`XIKE_SQLITE_PATH`（缺省 `<XIKE_KB_DIR>/memory.sqlite3`）。sqlite 模式当前只读，详细见上面「SQLite 主库」。
- **网关 `/config`**：GET 返回四段有效配置（`apiKey` 永远为空，只有 `apiKeySet` 标记）；POST 接收嵌套 patch，写入后热重建客户端。API key 单独存到 `gateway.json.secrets.json`（不是普通配置），并尽力做 0600 / Windows `icacls` 当前用户限制；生产仍推荐用 `*_API_KEY_FILE` 或进程环境变量。网关也支持 `*_API_KEY_FILE` 环境变量。
- **URL 安全**：`/config` 的 URL 字段只接受 `http(s)`，拒绝 URL 内嵌账号密码、拒绝 `169.254.*` 链路本地/元数据地址；可设 `XIKE_CONFIG_URL_ALLOW=host1,host2` 限制允许的主机（带端口则写 `host:port`）。有 Bearer 权限的人能改网关配置，请保护 `XIKE_TOKEN`。
- **独立 BM25 服务**：`XIKE_BM25_API_KEY`（或 `_FILE`）**必须设置**，否则 `/chunks` `/search` `/upsert` 一律 503；只绑 `127.0.0.1`，不要裸暴露到公网。`/chunks` 会返回全量语料原文。
- **目录约定**：`services/t5_emb_server.py` 默认从 `XIKE_RUNTIME_DIR` 或仓库根找 `models/Qwen3-Embedding-0.6B`；`scripts/start_*.bat` 是 Windows 参考脚本，假设它们留在 `scripts/` 下，`venv/`、`token.txt`、`models/`、`kb/` 在仓库根（脚本用 `%~dp0..` 定位根目录）；换布局请改路径或环境变量，不要把 `services/t5_emb_server.py` 挪到根目录还照旧启动。
- **词表与索引**：BM25 的分词专名词典（`PROPER_NOUNS`）与索引必须使用同一份。开源版默认是通用技术词表，可用 `XIKE_BM25_PROPER_NOUNS=词1,词2` 扩展；如果你已有按自定义词表建的索引，请把 `bm25_core.py` 的词表配成同一份或重建索引，否则 doc/query 分词不一致会影响召回。`SPEAKER_RE` 默认只识别通用说话人前缀（用户/助手/user/assistant 等），请按你的数据替换。
- **`route="bm25"` 单路**：为了同时支持本地/远端 BM25，单路改走统一 `BM25Index.search` / 远端 `/search`；与早期直接 `get_scores` 的排序可能略有不同。默认 `route="both"` 的 BM25∥向量→RRF→精排主链不受影响。
- **检索口径**（参考实现）：BM25 top20 ∥ 向量 top30 → RRF(k=60，rank 从 0 起，同分按列表先后 tie-break) → 融合窗口 30 → 精排 feed30 → top_n；精排失败退融合序，向量失败只剩 BM25 且 `degraded=true`。
- **过期过滤生效时（`enforce` + 现行意图，2026-12-27 起前置）**：不再等精排后再剔。BM25 与向量两路各自先召回、剔除清单内块、按阶梯补足活候选：`target = max(K, top_n)`（K 取 `recall_k1` / `recall_k2`，未传时取 `recall_k`），不够就按 `extra = 20 → 40 → 80 → 160 → min(ndrop, 200)` 加深刻度；取尽或到顶仍不足就如实返回不足，**绝不回填过期块**。随后 RRF(k=60) 只融合两路剔后的活名单，`feed_width = max(top_n, XIKE_FEED_K, top_n + min(ndrop, 20))`，精排后取 `top_n`，并对清单做硬断言。响应里的 `filter.stage="pre_rerank"`，另有 `bm25/emb{target,fetched,deleted,live,extra_steps,extra_used}`、`fused_live`、`feed_width`、`rerank_fed`、`dropped_count`、`returned` 等审计字段。`off` / `shadow` / 历史或冲突绕过 / `date_filter` / `include_stale` / 清单缺失或损坏仍走原路径与旧口径。

## 过期事实治理（可选）

- `extractor/extract_claims.py`：把对话块抽成 `number_snapshot` / `switch_or_reassign` / `plan_or_deadline` 三类状态断言，带原文引文；断点续跑。
- `judge/adjudicate_history.mjs`：启发式找候选旧断言，再让 LLM 逐对判 `superseded` / `duplicate` / `conflict` / `unrelated` / `still_current`；保留旧断言的前驱与理由，不删除原文；`plan_or_deadline` 默认只抽不判。
- `gateway/stale_filter.py`：可选过滤钩子（`off` / `shadow` / `enforce`）。`enforce` 且查询是现行意图时，过滤发生在 **RRF 与精排之前（pre_rerank）**：BM25 与向量两路各自剔掉清单块并动态补足活候选（`target=max(K, top_n)`，阶梯补货封顶 `min(ndrop,200)`），RRF 只融合活名单，精排后取 `top_n`；清单缺失/损坏自动退 raw；只对带当前状态词、不带历史/冲突词的查询生效。`shadow` 只记录 `would_drop` 不改结果；`off` 原样。默认 `off`，需要显式配置 `XIKE_STALE_FILTER_MODE` 和清单路径。更细的口径见上面「检索口径」条。

## 安全与部署

- 仓库只含代码、合成示例与脱敏文档，**不含**任何真实对话、日记、索引、模型权重、token、cookie、账号或私网地址。
- 网关与 BM25 服务默认只应监听 `127.0.0.1`；跨机访问请走自己的隧道/反向代理并加 TLS。`/health` 不需要鉴权，不要把它暴露给不可信网络。
- 推送前运行 `node scripts/scan-secrets.mjs`，应为 `clean`；再加一遍你自己的真实敏感词清单核对。
- 模型与第三方库许可见 `THIRD-PARTY.md`。仓库不打包模型权重；`rerank-mini-32m` 的许可尚未确认，本仓库不包含、也不默认推荐该权重，请自行选择许可清晰的 reranker。

## 测试

```bash
# DSH 插件（Node >= 22，自包含 mock，不请求真实网关）
cd plugin && node test/run-all.mjs
```

网关的纯函数/接口测试在 `tests/`，可按 `tests/README.md`（或各文件头部注释）在你自己的环境运行；需要先装好 `requirements.txt` 并启动对应服务。

## 许可证

MIT（见 `LICENSE`；最终以仓库根许可证文件为准）。
