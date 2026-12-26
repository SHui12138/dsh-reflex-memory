"""
Reflex Memory Gateway HTTP API.
FastAPI + Bearer token auth. Binds to 127.0.0.1 by default; expose it only through your own tunnel/reverse proxy if remote access is needed.
Endpoints: /health /kb/upsert /kb/search
Start: python -m uvicorn gateway.app:app --host 127.0.0.1 --port 8000
"""
import os, sys, secrets
from typing import Any, Dict, Optional, List
from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel

sys.path.insert(0, os.path.dirname(__file__))
from memory_core import MemoryGateway
import runtime_config

KB_DIR = os.environ.get("XIKE_KB_DIR", os.path.join(os.path.dirname(__file__), "..", "kb"))
TOKEN = os.environ.get("XIKE_TOKEN", "")  # 由启动脚本注入；空则拒绝所有请求
ENABLE_EMB = os.environ.get("XIKE_ENABLE_EMB", "1") == "1"
ENABLE_RER = os.environ.get("XIKE_ENABLE_RER", "1") == "1"

# 检索口径：XIKE_BM25_PLAIN=1 时切到简化口径（b=0.5、无覆盖率加成/门槛/超长惩罚）
from bm25_core import set_bm25_params
if os.environ.get("XIKE_BM25_PLAIN", "0") == "1":
    set_bm25_params(
        k1=float(os.environ.get("XIKE_BM25_K1", "1.5")),
        b=float(os.environ.get("XIKE_BM25_B", "0.5")),
        delta=float(os.environ.get("XIKE_BM25_DELTA", "1.0")),
        plain=True,
    )

app = FastAPI(title="Reflex Memory Gateway", version="1.0")
runtime_config.apply_file()
gw = MemoryGateway(KB_DIR, enable_embedding=ENABLE_EMB, enable_reranker=ENABLE_RER)

def auth(authorization: Optional[str]):
    if not TOKEN:
        raise HTTPException(503, "service token not configured")
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(401, "missing bearer token")
    if not secrets.compare_digest(authorization[7:], TOKEN):
        raise HTTPException(403, "invalid token")

class UpsertReq(BaseModel):
    docs: Dict[str, str]   # {doc_id: 对话文档全文}

class SearchReq(BaseModel):
    query: str
    top_n: int = 10
    recall_k1: int = 20    # BM25 召回（T2-d 基线口径）
    recall_k2: int = 30    # 向量召回（T2-d 基线口径）
    fuse_k: int = 30      # RRF 融合后送精排的宽度（T2-d 基线口径）
    recall_k: Optional[int] = None  # 兼容旧调用：给了就同时覆盖 k1/k2
    date_filter: Optional[str] = None
    route: str = "both"   # bm25 | emb | both
    filter_mode: Optional[str] = None   # off | shadow | enforce（缺省用服务端配置）
    include_stale: bool = False         # true = 本请求不过滤
    filter_reason: Optional[str] = None # history | conflict | manual

@app.get("/health")
def health():
    h = {"status": "ok", "instance": os.environ.get("XIKE_INSTANCE", "memory-gateway"), **gw.health()}
    # Optional retrieval probe: set XIKE_PROBE_QUERY to a word expected in your corpus.
    try:
        pq = os.environ.get("XIKE_PROBE_QUERY", "")
        probe = gw.bm25.search(pq, top_k=1) if pq else []
        h["probe_ok"] = bool(probe and pq in probe[0]["text"]) if pq else h.get("chunks", 0) > 0
        h["probe_top"] = probe[0]["chunk_id"] if probe else None
    except Exception:
        h["probe_ok"] = False
        h["probe_top"] = None
    return h

@app.post("/kb/upsert")
def upsert(req: UpsertReq, authorization: Optional[str] = Header(None)):
    auth(authorization)
    return gw.upsert(req.docs)

@app.post("/kb/search")
def search(req: SearchReq, authorization: Optional[str] = Header(None)):
    auth(authorization)
    return gw.search(req.query, top_n=req.top_n, fuse_k=req.fuse_k,
                     date_filter=req.date_filter,
                     recall_k1=req.recall_k1, recall_k2=req.recall_k2,
                     recall_k=req.recall_k, route=req.route,
                     filter_mode=req.filter_mode, include_stale=req.include_stale,
                     filter_reason=req.filter_reason)


@app.get("/config")
def get_config(authorization: Optional[str] = Header(None)):
    """Effective provider config for the DSH settings page; API keys are never returned."""
    auth(authorization)
    return {"ok": True, "config": runtime_config.public_config()}


@app.post("/config")
def post_config(patch: Dict[str, Any], authorization: Optional[str] = Header(None)):
    """Patch provider config at runtime, persist it, rebuild provider clients."""
    auth(authorization)
    try:
        cfg = runtime_config.update_config(patch)
        modes = gw.reconfigure()
    except ValueError as e:
        raise HTTPException(400, str(e))
    return {"ok": True, "config": cfg, "modes": modes}