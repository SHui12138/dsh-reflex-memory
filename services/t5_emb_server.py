# -*- coding: utf-8 -*-
"""HF CPU 查询向量服务（Qwen3-Embedding-0.6B fp32、last-token pooling、L2 归一）。
端点：GET /health、POST /v1/embeddings
注意：gateway 会在文本尾部追加 <|endoftext|>，本服务会先剥掉，保持编码一致。
启动：python -m uvicorn t5_emb_server:app --host 127.0.0.1 --port 8010
"""
import os
os.environ.setdefault("OMP_NUM_THREADS", "4")
import json, pathlib
from typing import List
import numpy as np
import torch
from fastapi import FastAPI
from pydantic import BaseModel
from transformers import AutoTokenizer, AutoModel

BASE = pathlib.Path(os.environ.get("XIKE_RUNTIME_DIR") or pathlib.Path(__file__).resolve().parents[1])
MODEL_DIR = str(BASE / "models" / "Qwen3-Embedding-0.6B")
EOS = "<|endoftext|>"

tok = AutoTokenizer.from_pretrained(MODEL_DIR, padding_side="left")
model = AutoModel.from_pretrained(MODEL_DIR, dtype=torch.float32).eval()
torch.set_num_threads(4)

app = FastAPI(title="Xike Query Embedding (HF CPU)", version="1.0")


class Req(BaseModel):
    input: List[str]


def pool(o, am):
    if am[:, -1].sum() == am.shape[0]:
        return o[:, -1]
    seq = am.sum(dim=1) - 1
    return o[torch.arange(o.shape[0]), seq]


@app.get("/health")
def health():
    return {"status": "ok", "model": "Qwen3-Embedding-0.6B", "device": "cpu", "dtype": "float32"}


@app.post("/v1/embeddings")
def embeddings(req: Req):
    texts = [t[:-len(EOS)] if t.endswith(EOS) else t for t in req.input]
    with torch.inference_mode():
        inp = tok(texts, padding=True, truncation=True, max_length=1024, return_tensors="pt")
        o = model(**inp)
        v = torch.nn.functional.normalize(pool(o.last_hidden_state, inp["attention_mask"]), p=2, dim=1)
    return {"model": "Qwen3-Embedding-0.6B", "data": [
        {"index": i, "embedding": v[i].tolist()} for i in range(len(texts))]}
