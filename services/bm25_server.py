# -*- coding: utf-8 -*-
"""Optional standalone BM25 HTTP service for remote BM25 mode.

The gateway can run BM25 in-process (XIKE_BM25_MODE=local, default) or call this
service (XIKE_BM25_MODE=http, XIKE_BM25_URL=http://host:8020).

Endpoints:
  GET  /health  -> {"status":"ok","chunks":N}
  GET  /chunks  -> {"chunks":[{chunk_id,doc_id,date,speaker,text,turn_index},...]}
  POST /search  -> {"query","top_k","date_filter"} -> {"results":[{...,"score","rank"}]}
  POST /upsert  -> {"docs":{doc_id:text},"max_chars":400} -> {"added_chunks","total_chunks"}

Env:
  XIKE_BM25_INDEX       path to index.pkl (default <repo>/kb/bm25/index.pkl)
  XIKE_BM25_API_KEY     REQUIRED Bearer token for /chunks /search /upsert (or XIKE_BM25_API_KEY_FILE)
  XIKE_BM25_PLAIN, XIKE_BM25_K1/K/B/DELTA, XIKE_BM25_DICT   same tuning knobs as gateway

Security:
  /chunks returns the full corpus text. This service refuses protected endpoints with 503
  unless a token is configured. Bind to 127.0.0.1 only; never expose it on 0.0.0.0 without TLS.

Run:
  python -m uvicorn services.bm25_server:app --host 127.0.0.1 --port 8020
"""
from __future__ import annotations
import os, sys, secrets
from dataclasses import asdict
from typing import Dict, Optional
from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "bm25"))
from bm25_core import BM25Index, set_bm25_params  # noqa: E402

if os.environ.get("XIKE_BM25_PLAIN", "0") == "1":
    set_bm25_params(
        k1=float(os.environ.get("XIKE_BM25_K1", "1.5")),
        b=float(os.environ.get("XIKE_BM25_B", "0.5")),
        delta=float(os.environ.get("XIKE_BM25_DELTA", "1.0")),
        plain=True,
    )

INDEX_PATH = os.environ.get("XIKE_BM25_INDEX") or os.path.join(ROOT, "kb", "bm25", "index.pkl")


def _load_token() -> str:
    p = os.environ.get("XIKE_BM25_API_KEY_FILE", "").strip()
    if p:
        try:
            with open(p, encoding="utf-8") as f:
                return f.read().strip()
        except OSError:
            return ""
    return os.environ.get("XIKE_BM25_API_KEY", "").strip()


TOKEN = _load_token()
app = FastAPI(title="Reflex Memory BM25 Service", version="1.0")
idx = BM25Index()
if os.path.exists(INDEX_PATH):
    idx.load(INDEX_PATH)


def auth(authorization: Optional[str]):
    if not TOKEN:
        raise HTTPException(503, "XIKE_BM25_API_KEY not configured; protected endpoints are disabled")
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(401, "missing bearer token")
    if not secrets.compare_digest(authorization[7:], TOKEN):
        raise HTTPException(403, "invalid token")


class SearchReq(BaseModel):
    query: str
    top_k: int = 10
    date_filter: Optional[str] = None


class UpsertReq(BaseModel):
    docs: Dict[str, str]
    max_chars: int = 400


@app.get("/health")
def health():
    return {"status": "ok", "chunks": len(idx.chunks)}


@app.get("/chunks")
def chunks(authorization: Optional[str] = Header(None)):
    auth(authorization)
    return {"chunks": [asdict(c) for c in idx.chunks]}


@app.post("/search")
def search(req: SearchReq, authorization: Optional[str] = Header(None)):
    auth(authorization)
    return {"results": idx.search(req.query, top_k=req.top_k, date_filter=req.date_filter)}


@app.post("/upsert")
def upsert(req: UpsertReq, authorization: Optional[str] = Header(None)):
    auth(authorization)
    n = idx.add_documents(req.docs, max_chars=req.max_chars)
    idx.save(INDEX_PATH)
    return {"added_chunks": n, "total_chunks": len(idx.chunks)}
