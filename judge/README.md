# 历史断言判官 `adjudicate_history.mjs`

给新抽出的断言找相关的旧现行断言，让模型逐对判断关系：`superseded`（同对象同属性的旧状态被明确替代）、`duplicate`（同义重复）、`conflict`（都声称现行且矛盾）、`still_current`（相关但可同时为真）、`unrelated`。输出保留每条旧断言的前驱与理由，不删除任何原文。

## 运行

需要 Node.js 22+（内置 `fetch`）。

```bash
export JUDGE_API_URL=http://127.0.0.1:11434/v1/chat/completions
export JUDGE_MODEL=YOUR_MODEL
node judge/adjudicate_history.mjs out/claims.jsonl out/adj.jsonl out/state.json
```

参数：`<claims.jsonl> <out.jsonl> [state.json]`。`state.json` 用于断点续跑；没有则从头开始。`out.jsonl` 每行一条新断言的决策：`ADD_AUTO`、`ADD`、`DUPLICATE`、`SUPERSEDE`、`CONFLICT_REVIEW`、`SKIP_PLAN`，带候选旧断言的逐对判词与理由。

## 后端选择

统一走 OpenAI 兼容 `/chat/completions`：

| 形态 | 环境变量 |
|---|---|
| 本地 Ollama / llama.cpp / vLLM（无鉴权） | `JUDGE_API_URL` + `JUDGE_MODEL` |
| 云端或带鉴权的本地服务 | 再设 `JUDGE_API_KEY` 或 `JUDGE_API_KEY_FILE` |

可选：`JUDGE_REASONING_EFFORT`（如 `minimal`/`off`）、`JUDGE_MAX_TOKENS`（默认 700）、`JUDGE_TIMEOUT_MS`（默认 120000）、`JUDGE_TODAY`（写进提示词的日期，默认 UTC 今天）、`JUDGE_RPM`（默认 12）、`MAX_CALLS`、`THRESH`（候选召回阈值 0.55）、`MAXCAND`（4）。遇 429 退避；每日额度类 429 会立即停并存断点。

## 已知边界

- 这是全量历史扫描原型：启发式候选召回 + 逐对判官，不是完美语义推理。早期实验里它仍会过取代（把相关/细化当否定），需要按自己的数据抽检；上线前建议加一层精度门控。
- `plan_or_deadline` 默认只抽不判（`SKIP_PLAN`），因为缺少可靠的到期时间层。
- 同一天的新旧断言判 `superseded` 会降级为 `CONFLICT_REVIEW`，避免日更快照互相取代。
- 提示词为中文场景；换语言需自行改 prompt。
