# CHANGELOG · Reflex Memory

本仓库的变更记录，按时间倒序。只记录实际落地并验证过的公开技术内容；内部主机名、实例数据与私有路径已去除。

---

## 2026-12-27（日）· SQLite 主库（迁移 + 只读读取）与设置页「SQLite 位置」开关

### Added — gateway
- `gateway/memory_core.py`：`XIKE_MEMORY_STORE=sqlite|pickle`（默认 `pickle`，不设即旧行为）。sqlite 模式启动走 `_load_from_sqlite()`：`PRAGMA integrity_check` → 读 `meta` → `chunks JOIN chunk_vectors ORDER BY ord` → 用现 `bm25_core` 口径建内存 BM25 → float32 BLOB 还原 → `faiss.IndexFlatIP(dim).add`；`/health` 新增 `store` 与 `store_info{integrity, meta_*, loaded_rows, vec_dim, counts_match, load_sec}`。`XIKE_SQLITE_PATH` 缺省 `<kb>/memory.sqlite3`。
- sqlite 模式是**只读主库**：`upsert()` 返回 `{skipped:true, reason:"sqlite_store_readonly"}`、`_save()` 空操作（不写 pickle/faiss）；旧三件套只当迁移源与回滚。在线增量写入留待后续。
- 新增 `scripts/migrate_to_sqlite.py`（三件套 → `memory.sqlite3`，WAL、单事务、写后回读校验）、`scripts/verify_sqlite_store.py`（SQLite vs 源三件套逐块字段 / 逐条向量 / 计数 / 顺序 / 维度，不一致退出码 1）、`scripts/sqlite_schema.sql`。
- 表：`chunks(chunk_id PK, doc_id, date, speaker, text, turn_index, part_index, n_chars, content_sha256)`、`chunk_vectors(chunk_id PK, model, dim, vec BLOB float32, ord)`、`meta`、`stale_lists` / `stale_entries` / 视图 `v_chunk_stale`、`claims`（含 kind / lifecycle / eff_state / superseded_by / conflict_with / reason / run_id / updated_at）、`supersede_edges`、`claim_spans`（后三者空表、`quality='silver'`，不接在线）。
- 原有 `stale_filter.py`、`_search_prefilter` 一行不动；过滤仍读 JSON 清单。

### Added — plugin
- 新配置键 `storageLocation`（`local` 默认 / `remote`）与 `remoteUrl`：设置页新增「SQLite 位置」卡；`local` = 网关与 SQLite 主库都在本机（走宿主 `endpoint`）；`remote` = 网关与 SQLite 在另一台机器、走 `remoteUrl`（`/kb/search` 完整 URL）；凭据仍从 `credentialPath` 读。搜索与 `/config` 代理统一经 `resolveGatewayTarget(cfg)`；不会跨机打开 SQLite 文件。

### Verification
- 参考部署（约 6.6k 块，1024 维）：迁移约 8.4s、库约 38MB；`verify_sqlite_store.py` 字段 0 不一致、向量 `max_abs_diff=0.0`、order/dim 0 坏、counts 全等、`pass=true`；`integrity_check=ok`。
- 12 条固定 query 对 pickle 模式逐字节 **12/12** 一致；92 题 top_n=60 gold 命中持平；p50 1202→1201ms、p95 2092→2145ms；RSS 308→314MB；冷启动总起 8.6→10.2s（载入阶段 7.34→7.56s）。
- sqlite 模式已在参考部署切换：`/health store=sqlite`、`counts_match=true`、`loaded_rows=6621`；现行意图查询仍 `stage=pre_rerank`、无 stale；`/kb/upsert` 返回 `sqlite_store_readonly`（预期）。
- 插件测试 **44/44**（含新用例：存储位置 clamp / resolve / 远程请求地址）。

---

## 2026-12-27（日）· 过期过滤前置到 RRF / rerank 之前（pre_rerank）

### Changed
- `gateway/memory_core.py`：当 `filter_mode="enforce"` 且 `stale.decide()` 判为现行意图时，`_search_once` 分流到新的 `_search_prefilter`：
  - BM25 与 embedding 两路**各自召回 → 先剔除过期清单块 → 按阶梯补足活候选**：`target = max(K, top_n)`（K 取 `recall_k1`/`recall_k2`，缺省取 `recall_k`）；不足时 `extra = min(ndrop,20) → 40 → 80 → 160 → min(ndrop,200)` 加深刻度；取尽或到顶仍不足就如实返回不足，不回填 stale。
  - RRF(k=60) 只融合两路剔后的活名单；`feed_width = max(top_n, XIKE_FEED_K, top_n + min(ndrop, 20))`（参考清单 296 条、`top_n=60` 时 80）；精排后取 `top_n`；结果对清单做硬断言，绝不泄漏。
  - `filter` 审计字段纯新增：`stage="pre_rerank"`、`bm25{target,fetched,deleted,live,extra_steps,extra_used}`、`emb{...}`、`fused_live`、`feed_width`、`rerank_fed`、`returned`、`dropped_count`；原 `mode/applied/reason/version/state` 保留。
  - 单路 `route="bm25"|"emb"` 同样走前置逻辑（无精排）。
- 其他路径一行未改：`off` / `shadow` / 历史或冲突绕过 / `date_filter` / `include_stale` / 清单缺失或损坏仍走原路径与旧口径。

### 行为口径与已知偏差
- **`max(K, top_n)` 地板**：HTTP 默认 `recall_k1=20 / recall_k2=30`，调用方 `top_n=60` 时 20+30 物理上不够，所以 target 至少抬到 `top_n`；`top_n=10` 时仍按 20/30。
- 与旧后置版相比，不是单挪一行：补货深度（每路补到 target 条活候选）和精排宽度（`top_n=60` 时 80）也一起变了；对照要按「前置 + 动态补货」整体看。
- LLM 查询扩展（`bm25_query` 字段只作用 BM25 路）是实验分支，未含在本提交。

### Verification（合成用例实测）
- 两路各自动态补货互不绑定：合成清单把 BM25 头部 30 条标 stale → 补 30（`extra_steps=2`）；embedding 头部 11 条 → 补 20（`extra_steps=1`）；`fused_live=106`、`feed_width=80`、`rerank_fed=80`、返回 60、混入 stale 0。
- 极端：全库块标 stale → 5 步阶梯到顶 `extra_used=200`、返回 0 条、不泄漏、不报错；单路目标 30 取尽 40 条仍返回 30。
- 回归（对照旧后置版，逐字节）：`off` 12/12、`shadow` 12/12、历史绕过 12/12、`date_filter` 12/12、`include_stale` 12/12、默认 off 12/12 一致；清单缺失/损坏两边都退 raw。
- 延迟（同机 117 题、同 `top_n=60`）：旧后置 p50 1508 / p95 3501 / max 3858ms → 前置 1543 / 1807 / 1892ms；尾延迟约减半来自不再「删完不够再按 margin 重跑整条链」。这是**延迟与工程收益**；独立盲评答案层 correct+partial 81→82（基本持平），不是答案质量提升。

---

## 2026-12-26（二）· runtime_config 安全补丁

### Security
- API key 不再写进主配置 `config/gateway.json`，改存独立文件 `config/gateway.json.secrets.json`：
  - 落盘时尽力 `0600`；Windows 另调 `icacls <file> /inheritance:r /grant:r <当前用户>:(R,W)`。
  - `GET /config` 永远只返回 `apiKey=""` + `apiKeySet=true/false`；key 不进日志、不进响应。
  - 旧版 `gateway.json` 里若遗留 `apiKey` 会被**忽略**（不生效），需手动迁到 `*_API_KEY_FILE` 或重新在设置页填一次。
- URL 字段（`url` / `healthUrl`）校验收紧：
  - 仅允许 `http`/`https` 且必须有 host；
  - 拒绝 URL 内嵌账号密码（如 `user:pass@host` 形式）；
  - 拒绝链路本地/元数据地址（`169.254.*`）；
  - 新增可选主机白名单 `XIKE_CONFIG_URL_ALLOW=host1,host2`（按 hostname 或 netloc 匹配）。

### Verification
- `/health` 全绿：BM25 / embedding / reranker / vector_indexed 为 true，三路 mode 为 `local`。
- `GET /config` 200，四段（bm25/embedding/reranker/llm）齐全，`apiKey` 全空、`apiKeySet` 全 `false`。
- **泄密路径实测**：填一个测试用假 key → 主配置 `gateway.json={}`（无 `apiKey`、无假 key 字样），假 key 只出现在 `gateway.json.secrets.json`；`clearApiKey=true` 后 secrets 内假 key 消失。
- **URL 校验实测**：`user:pass@host` → 400、`169.254.*` 元数据地址 → 400、`ftp://` → 400、正常 `http://127.0.0.1:8010` → 200。
- 检索无影响：12 条固定 query 的全量 JSON 与升级前快照逐字节一致。
- 无害字段往返：`llm.maxTokens` 修改后恢复原值均 200，主配置始终无 `apiKey`。

### 已知限制与部署提示
- 私网网段（`10.*` / `172.16–31.*` / `192.168.*`）默认仍可作为 url，以支持本地/局域网 `ip:port` 服务；需要收紧时请设置 `XIKE_CONFIG_URL_ALLOW`。默认只拒绝 URL 内嵌凭据与 `169.254.*`。
- `services/bm25_server.py` 必须设置 `XIKE_BM25_API_KEY`（或 `_FILE`），否则受保护端点一律 503；请只绑 `127.0.0.1`，`/chunks` 会返回全量语料原文。
- `route="bm25"` 单路改走 `BM25Index.search`，排序可能与早期直接 `get_scores` 略有不同；默认 `route="both"` 不受影响。
- `services/t5_emb_server.py` 与 `scripts/start_*.bat` 的目录约定见 README「配置要点」。

---

## 2026-12-26（一）· 网关可插拔化（provider 可 local/api）

### Added
- `gateway/runtime_config.py`：运行时配置读写，落盘 `config/gateway.json`（或 `XIKE_CONFIG_FILE`），保存后热重建 client，不用重启。
- `GET /config` / `POST /config`（均需 Bearer）：读取生效配置 / 部分更新并持久化；字段白名单 + 枚举校验 + 数值范围校验（`timeoutSec 1–3600`、`maxTokens 64–131072`）。
- `services/bm25_server.py`：可选独立 BM25 HTTP 服务参考实现（默认 8020，不启动不影响网关）。
- `/health` 新增 `bm25_mode` / `embedding_mode` / `reranker_mode`（`local` | `api`）。
- 环境变量新增（节选）：
  - BM25：`XIKE_BM25_MODE`/`XIKE_BM25_URL`/`XIKE_BM25_TIMEOUT`
  - Embedding：`XIKE_EMB_MODE`/`XIKE_EMB_URL`/`XIKE_EMB_MODEL`/`XIKE_EMB_QUERY_PREFIX`/`XIKE_EMB_EOS_SUFFIX`/`XIKE_EMB_HEALTH_URL`/`XIKE_EMB_TIMEOUT`
  - Reranker：`XIKE_RER_MODE`/`XIKE_RER_URL`/`XIKE_RER_MODEL`/`XIKE_RER_HEALTH_URL`/`XIKE_RER_TIMEOUT`
  - LLM（供设置页预留）：`XIKE_LLM_URL`/`MODEL`/`REASONING_EFFORT`/`MAX_TOKENS`
  - 其他：`XIKE_CONFIG_FILE`、`XIKE_BM25_PROPER_NOUNS`、`XIKE_INSTANCE`、`XIKE_PROBE_QUERY`、`*_API_KEY` / `*_API_KEY_FILE`

### Changed
- `gateway/memory_core.py`：BM25 可 `local`（进程内）或 `http`（远端服务）；Embedding 可 `local`（本机向量服务，保持 query 前缀与 `<|endoftext|>`）或 `api`（OpenAI 兼容 `/embeddings`）；Reranker 可 `local`（llama.cpp 风格 `/v1/rerank`）或 `api`。新增 `reconfigure()`。
- `gateway/app.py`：启动时先 `apply_file()` 再建 `MemoryGateway`；`/health` 的实例名与探针改为 `XIKE_INSTANCE` / `XIKE_PROBE_QUERY`（不设探针词时只判「有块」）。
- `bm25/bm25_core.py`：默认专名词表改为通用技术词，可用 `XIKE_BM25_PROPER_NOUNS` 扩展；打分逻辑未动。
- `route="bm25"` 单路：由 `get_scores` 直排改为走 `BM25Index.search`（默认 `route=both` 不受影响）。

### Compatibility
- 不设任何新环境变量、不放 `config/gateway.json` 时：三路都 `local`，沿用 `XIKE_EMB_URL`/`XIKE_RER_URL`，query 前缀与 EOS 与原实现一致，检索主链（BM25 top20 ∥ emb top30 → RRF k=60 → feed30 → 精排）不变。
- 响应为**纯新增**：`/health` 多三个 mode 字段；`/config` 为新端点。`results/matched/weak/degraded/pipeline` 与过滤审计字段语义不变。

### Verification
- `/health` 全绿，三个 mode 字段均为 `local`；`GET /config` 200，四段齐全，embedding 段的 query 前缀/EOS 与参考口径一致，`llm` 段待填。
- `/kb/search` 结果不变：12 条固定 query 全量 JSON 与升级前逐字节一致；过滤行为不变（历史/冲突 query 仍 `bypass_history`，当前意图 query 仍 `applied`）。
- 参考环境延迟：p50 约 1.0s / max 约 1.35s，pipeline 四段齐。

### 关于专名词表
- 开源默认词表 23 个通用技术词，可用 `XIKE_BM25_PROPER_NOUNS` 扩展；已有自定义词表部署可继续使用自己的词表。
- 用 21 条查询对比通用词表与扩展词表，BM25 top10 逐位一致；差异只出现在自定义专名的切分上。
- **新建索引必须与建库时使用同一份词表**，否则 doc/query 分词不一致会影响召回。

---

## 2026-12-26 · 开源整理
- 测试样例与自检对话全部改为通用合成内容（用户/助手、牛肉面/街角面馆等），不含任何真实对话、个人称呼或具体店名。
- `bm25/bm25_core.py` 的 `SPEAKER_RE` 默认只识别通用说话人前缀（用户/助手/user/assistant 等），可按自己的数据替换。
- 清除了 `__pycache__` 与 `.pyc`，仓库只保留源码、文档、合成示例与脱敏配置模板。

---

## 附：两轮共同的验收口径

| 项 | 口径 |
|---|---|
| 服务 | 默认 `127.0.0.1:8000`，Bearer 鉴权；示例下游 `8010`（查询向量）/`8004`（精排） |
| 检索链 | BM25 top20 ∥ embedding top30 → RRF(k=60，rank 从 0，同分按列表先后) → feed30 → 精排 → top_n |
| 回归 | 12 条固定 query 全量 JSON 逐字节比对 |
| 回滚 | 更新前备份被替换的源码文件，恢复后重启即可 |
