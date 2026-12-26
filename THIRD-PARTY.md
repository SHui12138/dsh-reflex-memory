# 第三方依赖与模型说明

本仓库只包含代码、合成示例与文档，**不打包任何模型权重、真实语料或索引**。下列信息用于说明参考实现用到的第三方组件；发布或商用前请以各项目官方仓库/模型卡为准。

## Python 库（直接依赖）

| 包 | 参考版本 | 许可 |
|---|---|---|
| fastapi | 0.168.x | MIT |
| uvicorn | 0.56.x | BSD-3-Clause |
| pydantic | 2.14.x | MIT |
| numpy | 2.5.x | BSD-3-Clause |
| faiss-cpu | 1.16.x | MIT |
| jieba | 0.42.x | MIT |
| rank-bm25 | 0.2.2 | Apache-2.0 |

可选的本机向量服务 `services/t5_emb_server.py` 还需要 `torch`（BSD-3-Clause）、`transformers`（Apache-2.0）以及其传递依赖 `safetensors`（Apache-2.0）、`tokenizers`（Apache-2.0）。再分发时请保留对应版权与许可声明；Apache-2.0 组件按其要求保留 NOTICE（如有）。

## 模型（不随仓库分发）

| 模型 | 用途 | 许可/状态 |
|---|---|---|
| Qwen3-Embedding-0.6B（HuggingFace 格式，1024 维） | 示例的本机查询/文档向量模型 | 按上游模型卡为 Apache-2.0；使用前请再核对官方模型卡。仓库不含权重。 |
| 任意 OpenAI 兼容 embedding 模型 | `XIKE_EMB_MODE=api` 时的远端向量 | 由使用者自选并遵守其许可与条款。 |
| 任意 reranker（如 bge-reranker 系列或远端 rerank API） | 可选精排 | 由使用者自选。参考环境曾试验 `rerank-mini-32m` GGUF，但其来源与许可未确认，**本仓库不包含也不推荐分发该权重**。 |
| llama.cpp `llama-server` | 运行本地 GGUF 精排（可选） | MIT；二进制不随仓库分发，请从官方来源获取。 |
| 任意本地/云端 OpenAI 兼容 LLM | 大模型事实抽取与判官（离线脚本） | 由使用者自选（Ollama、llama.cpp、vLLM 或云端 API）。 |

## 数据

`examples/` 全部是合成示例，不含真实个人对话。使用者自行导入的语料、索引、抽取结果、日志与凭据文件都已被 `.gitignore` 排除，请勿提交。
