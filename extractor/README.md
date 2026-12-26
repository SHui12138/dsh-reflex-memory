# 大模型事实抽取 `extract_claims.py`

把对话块里值得跟踪时效的“状态型断言”抽出来：数值/版本/规模快照、切换/替换/废弃/启停、计划/待办/期限。输出只是候选断言，不判断真假、不删原文；后续由判官与检索侧决定是否降权或过滤。

## 运行

需要 Python 3.9+，只用标准库。

```bash
export XR_LLM_URL=http://127.0.0.1:11434/v1/chat/completions   # 任意 OpenAI 兼容端点
export XR_LLM_MODEL=YOUR_MODEL
export XR_CHUNKS=./examples/chunks.example.json
export XR_OUT_DIR=./out
python extractor/extract_claims.py
```

输出：

- `out/claims.jsonl`：每行 `{"chunk_id","date","claims":[...]}`
- `out/stats.json`：请求数、token、解析失败、429 次数等

## 后端选择

| 形态 | 怎么填 |
|---|---|
| 本地 Ollama | `XR_LLM_URL=http://127.0.0.1:11434/v1/chat/completions`，`XR_LLM_MODEL=<你本地的模型>` |
| 本地 llama.cpp server / vLLM | 填它的 OpenAI 兼容地址与模型名 |
| 云端 OpenAI 兼容 API | `XR_LLM_BASE_URL` 或 `XR_LLM_URL`，`XR_LLM_API_KEY` 或 `XR_LLM_API_KEY_FILE` |

没有密钥的本地服务不要设 `XR_LLM_API_KEY*`。密钥只从环境变量或你指定的文件读，不写日志、不进仓库。

## 环境变量

见文件头注释：`XR_BATCH`（每批块数）、`XR_CONC`（并发）、`XR_RPM`（限速，遇 429 自动降速）、`XR_LIMIT`、`XR_TIMEOUT`、`XR_MAX_TOKENS`、`XR_SINGLE_MAX_TOKENS`、`XR_CHUNK_CHARS`、`XR_REASONING_EFFORT`。断点续跑：重跑时自动跳过 `claims.jsonl` 里已有的 `chunk_id`；失败块不写，下次重试。

## 已知边界

- 抽取质量取决于模型与提示词；小模型可能漏抽、误抽，建议用你自己的数据抽检。
- 计划/期限类只抽取，本仓库的判官原型默认不自动判旧（时效最强、噪声也最大）。
- 这是中文提示词与中文示例；换语言需自行改 `SYS` 与字段约束。
