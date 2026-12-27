"""
Reflex Memory Gateway core.
Pipeline: BM25 ∥ Embedding recall -> RRF(k=60) -> optional Reranker -> top_n.
Each external capability can be local or remote independently:
  - BM25:      XIKE_BM25_MODE=local (in-process) | http (remote BM25 service)
  - Embedding: XIKE_EMB_MODE=local (bundled service) | api (OpenAI-compatible /embeddings)
  - Reranker:  XIKE_RER_MODE=local (llama.cpp style /v1/rerank) | api (remote /rerank)
Any failed optional downstream degrades gracefully; local BM25 remains the fallback.
"""
from __future__ import annotations
import os, sys, json, math, time, urllib.request
from collections import deque
from typing import List, Dict, Optional
from urllib.parse import urlsplit
import numpy as np
import faiss

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "bm25"))
from bm25_core import BM25Index, chunk_dialogue, Chunk, tokenize
from stale_filter import StaleFilter

RRF_K = 60


def _load_secret(prefix: str) -> str:
    """Read API key from <PREFIX>_API_KEY_FILE or <PREFIX>_API_KEY. Never log it."""
    path = os.environ.get(prefix + "_API_KEY_FILE", "").strip()
    if path:
        try:
            with open(path, encoding="utf-8") as f:
                return f.read().strip()
        except OSError:
            return ""
    return os.environ.get(prefix + "_API_KEY", "").strip()


def _origin(url: str) -> str:
    s = urlsplit(url)
    return f"{s.scheme}://{s.netloc}" if s.scheme and s.netloc else url.rstrip("/")


def _join_api(base: str, suffix: str, default_v1: bool = True) -> str:
    b = base.rstrip("/")
    if b.endswith(suffix):
        return b
    path = urlsplit(b).path.rstrip("/")
    if default_v1 and path == "":
        return b + "/v1" + suffix
    return b + suffix


def _http_json(url: str, payload=None, headers=None, timeout=30):
    data = None
    hdrs = {"Accept": "application/json"}
    if headers:
        hdrs.update(headers)
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        hdrs["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=hdrs, method="POST" if payload is not None else "GET")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)


def _l2(v):
    n = math.sqrt(sum(x * x for x in v)) or 1.0
    return [x / n for x in v]


class EmbeddingClient:
    """Embedding backend.

    local: bundled t5_emb_server / compatible local server (default http://127.0.0.1:8010).
           Legacy mode appends <|endoftext|>; override with XIKE_EMB_EOS_SUFFIX (empty to disable).
    api:   any OpenAI-compatible /embeddings endpoint; set XIKE_EMB_URL (base incl. /v1 or full URL),
           XIKE_EMB_MODEL, XIKE_EMB_API_KEY or XIKE_EMB_API_KEY_FILE.
    Optional: XIKE_EMB_HEALTH_URL, XIKE_EMB_TIMEOUT, XIKE_EMB_QUERY_PREFIX.
    """
    def __init__(self, timeout=None):
        mode = (os.environ.get("XIKE_EMB_MODE") or "local").strip().lower()
        self.mode = "api" if mode in ("api", "remote", "cloud", "openai") else "local"
        base = (os.environ.get("XIKE_EMB_URL") or "http://127.0.0.1:8010").strip()
        self.base = base.rstrip("/")
        self.url = _join_api(self.base, "/embeddings", default_v1=True)
        if self.mode == "local":
            self.health_url = os.environ.get("XIKE_EMB_HEALTH_URL") or (_origin(self.base) + "/health")
            self.eos_suffix = os.environ.get("XIKE_EMB_EOS_SUFFIX", "<|endoftext|>")
        else:
            self.health_url = os.environ.get("XIKE_EMB_HEALTH_URL", "").strip()
            self.eos_suffix = os.environ.get("XIKE_EMB_EOS_SUFFIX", "")
        self.model = os.environ.get("XIKE_EMB_MODEL", "").strip()
        self.api_key = _load_secret("XIKE_EMB")
        # The bundled local service is Qwen3-Embedding; its query-side instruction prefix is part of retrieval parity.
        default_prefix = ("Instruct: Retrieve passages that answer the query in Chinese\nQuery: "
                          if self.mode == "local" else "")
        self.query_prefix = os.environ.get("XIKE_EMB_QUERY_PREFIX", default_prefix)
        self.timeout = timeout or float(os.environ.get("XIKE_EMB_TIMEOUT", "60"))

    def _headers(self):
        return {"Authorization": "Bearer " + self.api_key} if self.api_key else {}

    def healthy(self):
        if not self.url:
            return False
        if not self.health_url:
            # Remote API: configured is treated as available; actual call errors degrade naturally.
            return True
        try:
            return _http_json(self.health_url, timeout=5).get("status") == "ok"
        except Exception:
            return False

    def encode_query(self, text: str) -> np.ndarray:
        return self.encode([self.query_prefix + text])

    def encode(self, texts: List[str]) -> np.ndarray:
        payload = {"input": [t + self.eos_suffix for t in texts]}
        if self.model:
            payload["model"] = self.model
        data = _http_json(self.url, payload, self._headers(), self.timeout)
        items = sorted(data.get("data", []), key=lambda d: d.get("index", 0))
        vecs = [_l2(d["embedding"]) for d in items]
        return np.asarray(vecs, dtype="float32")


class RerankerClient:
    """Reranker backend: local llama.cpp /v1/rerank or remote rerank API."""
    def __init__(self, timeout=None):
        mode = (os.environ.get("XIKE_RER_MODE") or "local").strip().lower()
        self.mode = "api" if mode in ("api", "remote", "cloud") else "local"
        base = (os.environ.get("XIKE_RER_URL") or "http://127.0.0.1:8004").strip()
        self.base = base.rstrip("/")
        self.url = _join_api(self.base, "/rerank", default_v1=True)
        if self.mode == "local":
            self.health_url = os.environ.get("XIKE_RER_HEALTH_URL") or (_origin(self.base) + "/health")
        else:
            self.health_url = os.environ.get("XIKE_RER_HEALTH_URL", "").strip()
        self.model = os.environ.get("XIKE_RER_MODEL", "").strip()
        self.api_key = _load_secret("XIKE_RER")
        self.timeout = timeout or float(os.environ.get("XIKE_RER_TIMEOUT", "120"))

    def _headers(self):
        return {"Authorization": "Bearer " + self.api_key} if self.api_key else {}

    def healthy(self):
        if not self.url:
            return False
        if not self.health_url:
            return True
        try:
            return _http_json(self.health_url, timeout=5).get("status") == "ok"
        except Exception:
            return False

    def rerank(self, query, docs: List[str], batch: int = 8) -> List[float]:
        scores = [0.0] * len(docs)
        for start in range(0, len(docs), batch):
            part = docs[start:start + batch]
            payload = {"query": query, "documents": part, "top_n": len(part)}
            if self.model:
                payload["model"] = self.model
            data = _http_json(self.url, payload, self._headers(), self.timeout)
            for pos, it in enumerate(data.get("results", data.get("data", []))):
                idx = start + it.get("index", pos)
                if 0 <= idx < len(scores):
                    scores[idx] = it.get("relevance_score", it.get("score", 0.0))
        return scores


class RemoteBM25:
    """Client for an optional standalone BM25 HTTP service.

    Protocol (reference implementation: services/bm25_server.py):
      GET  /health   -> {"status":"ok"}
      GET  /chunks   -> {"chunks":[{chunk_id,doc_id,date,speaker,text,turn_index},...]}
      POST /search   -> {"query","top_k","date_filter"} -> {"results":[{chunk_id,...,"score","rank"}]}
      POST /upsert   -> {"docs":{doc_id:text},"max_chars":400} -> {"added_chunks","total_chunks"}
    Auth: optional Bearer token from XIKE_BM25_API_KEY / XIKE_BM25_API_KEY_FILE.
    """
    def __init__(self, base_url: str, timeout: float = 30):
        self.base = base_url.rstrip("/")
        self.timeout = timeout
        self.api_key = _load_secret("XIKE_BM25")
        self.chunks: List[Chunk] = []
        self._reload_chunks()

    def _headers(self):
        return {"Authorization": "Bearer " + self.api_key} if self.api_key else {}

    def healthy(self):
        try:
            return _http_json(self.base + "/health", headers=self._headers(), timeout=5).get("status") == "ok"
        except Exception:
            return False

    def _reload_chunks(self):
        try:
            data = _http_json(self.base + "/chunks", headers=self._headers(), timeout=self.timeout)
            items = data.get("chunks", []) if isinstance(data, dict) else data
            chunks = []
            for it in items:
                chunks.append(Chunk(chunk_id=str(it["chunk_id"]), doc_id=str(it.get("doc_id", "")),
                                    date=str(it.get("date", "")), speaker=str(it.get("speaker", "unknown")),
                                    text=str(it.get("text", "")), turn_index=int(it.get("turn_index", 0))))
            self.chunks = chunks
        except Exception:
            self.chunks = []

    def search(self, query: str, top_k: int = 10, date_filter: Optional[str] = None) -> List[Dict]:
        payload = {"query": query, "top_k": top_k}
        if date_filter:
            payload["date_filter"] = date_filter
        data = _http_json(self.base + "/search", payload, self._headers(), self.timeout)
        return data.get("results", [])

    def add_documents(self, docs: Dict[str, str], max_chars: int = 400):
        data = _http_json(self.base + "/upsert", {"docs": docs, "max_chars": max_chars}, self._headers(), self.timeout)
        self._reload_chunks()
        return int(data.get("added_chunks", 0))

def rrf_fuse(rank_lists: List[List[str]], k=RRF_K) -> List[str]:
    """Reciprocal Rank Fusion：rank 从 0 起；同分时列表顺序靠前的名次优先。

    score=Σ1/(k+rank[0..])；tie-break 依次比较第 1 个列表名次、第 2 个列表名次。
    """
    agg: Dict[str, float] = {}
    ranks: Dict[str, List[int]] = {}
    for li, rl in enumerate(rank_lists):
        for rank, cid in enumerate(rl):
            agg[cid] = agg.get(cid, 0.0) + 1.0 / (k + rank)
            r = ranks.setdefault(cid, [999] * len(rank_lists))
            r[li] = rank
    order = sorted(ranks.keys(), key=lambda c: (-round(agg[c], 15), tuple(ranks[c])))
    return order

class MemoryGateway:
    def __init__(self, kb_dir, enable_embedding=True, enable_reranker=True):
        self.kb_dir = kb_dir
        self.store = (os.environ.get("XIKE_MEMORY_STORE", "pickle") or "pickle").strip().lower()
        self.sqlite_path = os.environ.get("XIKE_SQLITE_PATH", "") or os.path.join(kb_dir, "memory.sqlite3")
        self.store_info = {}
        self.enable_embedding = enable_embedding
        self.enable_reranker = enable_reranker
        bmode = (os.environ.get("XIKE_BM25_MODE") or "local").strip().lower()
        if bmode in ("http", "remote", "cloud", "api"):
            self.bm25_mode = "http"
            self.bm25 = RemoteBM25(os.environ.get("XIKE_BM25_URL", "http://127.0.0.1:8020"),
                                   timeout=float(os.environ.get("XIKE_BM25_TIMEOUT", "30")))
        else:
            self.bm25_mode = "local"
            self.bm25 = BM25Index()
        self.stale = StaleFilter()
        self.emb = EmbeddingClient()
        self.rer = RerankerClient()
        self.faiss_index = None
        self.faiss_ids: List[str] = []
        self.chunk_map: Dict[str, Chunk] = {}
        self.dim = int(os.environ.get("XIKE_EMB_DIM", "1024") or 1024)
        self.recent = deque(maxlen=200)
        self.zero_streak = 0
        self.monitor_path = os.path.join(os.path.dirname(kb_dir), "logs", "search_monitor.jsonl")
        os.makedirs(kb_dir, exist_ok=True)
        self._load()

    def _bm25_path(self): return os.path.join(self.kb_dir, "bm25", "index.pkl")
    def _faiss_path(self): return os.path.join(self.kb_dir, "faiss", "index.bin")
    def _ids_path(self): return os.path.join(self.kb_dir, "faiss", "ids.json")

    def _load(self):
        if self.store == "sqlite":
            return self._load_from_sqlite()
        if self.bm25_mode == "local" and os.path.exists(self._bm25_path()):
            self.bm25.load(self._bm25_path())
        self.chunk_map = {c.chunk_id: c for c in self.bm25.chunks}
        if os.path.exists(self._faiss_path()) and os.path.exists(self._ids_path()):
            self.faiss_index = faiss.read_index(self._faiss_path())
            self.dim = int(self.faiss_index.d)
            self.faiss_ids = json.load(open(self._ids_path(), encoding="utf-8"))

    def _load_from_sqlite(self):
        """从 SQLite 主库载入：chunks → 现口径建 BM25；BLOB → float32 → IndexFlatIP。"""
        import sqlite3
        import numpy as np
        t0 = time.time()
        con = sqlite3.connect(self.sqlite_path)
        try:
            con.execute("PRAGMA busy_timeout=5000")
            con.execute("PRAGMA query_only=1")
            integ = con.execute("PRAGMA integrity_check").fetchone()[0]
            if integ != "ok":
                raise RuntimeError("sqlite integrity_check failed: %s" % integ)
            meta = {k: v for k, v in con.execute("SELECT key, value FROM meta")}
            rows = con.execute(
                "SELECT c.chunk_id, c.doc_id, c.date, c.speaker, c.text, c.turn_index, v.vec, v.ord "
                "FROM chunks c JOIN chunk_vectors v ON v.chunk_id = c.chunk_id ORDER BY v.ord").fetchall()
        finally:
            con.close()
        chunks, vecs, ids = [], [], []
        for cid, doc, date, spk, text, turn, blob, ordv in rows:
            chunks.append(Chunk(chunk_id=cid, doc_id=doc, date=date or "", speaker=spk or "unknown",
                                text=text, turn_index=int(turn or 0)))
            ids.append(cid)
            vecs.append(np.frombuffer(blob, dtype="float32"))
        if not chunks:
            raise RuntimeError("sqlite store empty: %s" % self.sqlite_path)
        dim = int(len(vecs[0]))
        self.dim = dim
        self.bm25 = BM25Index()
        self.bm25.build(chunks)
        self.chunk_map = {c.chunk_id: c for c in chunks}
        M = np.vstack(vecs).astype("float32")
        self.faiss_index = faiss.IndexFlatIP(dim)
        self.faiss_index.add(np.ascontiguousarray(M))
        self.faiss_ids = ids
        self.store_info = {
            "integrity": "ok",
            "meta_chunks": int(meta.get("chunks", 0) or 0),
            "meta_vectors": int(meta.get("vectors", 0) or 0),
            "meta_faiss_ntotal": int(meta.get("faiss_ntotal", 0) or 0),
            "meta_docs": int(meta.get("docs", 0) or 0),
            "generation": meta.get("generation"),
            "created_at_meta": meta.get("created_at"),
            "stale_version": meta.get("stale_version"),
            "vec_dim": dim, "loaded_rows": len(rows),
            "counts_match": (int(meta.get("chunks", 0)) == len(rows) == int(meta.get("vectors", 0))
                             == int(meta.get("faiss_ntotal", 0))),
            "load_sec": round(time.time() - t0, 2),
        }

    def _save(self):
        if self.store == "sqlite":
            # SQLite 是唯一真相源；本轮不做在线写，避免出现"内存改了但库里没改"
            return
        if self.bm25_mode == "local":
            self.bm25.save(self._bm25_path())
        if self.faiss_index is not None:
            os.makedirs(os.path.dirname(self._faiss_path()), exist_ok=True)
            faiss.write_index(self.faiss_index, self._faiss_path())
            json.dump(self.faiss_ids, open(self._ids_path(), "w", encoding="utf-8"))

    def reconfigure(self):
        """Rebuild provider clients from current environment (called after runtime config update)."""
        bmode = (os.environ.get("XIKE_BM25_MODE") or "local").strip().lower()
        if bmode in ("http", "remote", "cloud", "api"):
            self.bm25_mode = "http"
            self.bm25 = RemoteBM25(os.environ.get("XIKE_BM25_URL", "http://127.0.0.1:8020"),
                                   timeout=float(os.environ.get("XIKE_BM25_TIMEOUT", "30")))
        else:
            self.bm25_mode = "local"
            idx = BM25Index()
            if os.path.exists(self._bm25_path()):
                idx.load(self._bm25_path())
            self.bm25 = idx
        self.chunk_map = {c.chunk_id: c for c in self.bm25.chunks}
        self.emb = EmbeddingClient()
        self.rer = RerankerClient()
        return {"bm25_mode": self.bm25_mode, "embedding_mode": self.emb.mode, "reranker_mode": self.rer.mode}

    def upsert(self, docs: Dict[str, str]):
        if self.store == "sqlite":
            return {"skipped": True, "reason": "sqlite_store_readonly",
                    "note": "本轮只读；增量/替换走离线迁移脚本，不在线写库"}
        n = self.bm25.add_documents(docs)
        self.chunk_map = {c.chunk_id: c for c in self.bm25.chunks}
        # 重建向量索引（小库全量重建，简单可靠）
        if self.enable_embedding and self.emb.healthy() and self.bm25.chunks:
            texts = [c.text for c in self.bm25.chunks]
            vecs = self.emb.encode(texts)
            self.dim = int(vecs.shape[1])
            self.faiss_index = faiss.IndexFlatIP(self.dim)
            self.faiss_index.add(vecs)
            self.faiss_ids = [c.chunk_id for c in self.bm25.chunks]
        self._save()
        return {"added_chunks": n, "total_chunks": len(self.bm25.chunks),
                "vector_indexed": self.faiss_index is not None}

    def _finish(self, out, fmode, applied, why, top_n):
        """按档位处理：off 不变；shadow 只记录；enforce 过滤+截断。"""
        if fmode == "off":
            return out, None
        base = {"mode": fmode, "applied": bool(applied), "reason": why,
                "version": self.stale.version, "state": self.stale.state}
        if not applied:
            return out, base
        logp = os.path.join(os.path.dirname(self.kb_dir), "logs", "stale_filter.jsonl")
        if fmode == "shadow":
            would = [x["chunk_id"] for x in out if x["chunk_id"] in self.stale.drop]
            info = {**base, "would_drop": would, "would_drop_count": len(would)}
            try:
                os.makedirs(os.path.dirname(logp), exist_ok=True)
                with open(logp, "a", encoding="utf-8") as f:
                    f.write(json.dumps({"t": int(time.time()), "mode": "shadow",
                                        "n": len(would), "ids": would}, ensure_ascii=False) + "\n")
            except Exception:
                pass
            return out, info
        kept, dropped = [], []
        for x in out:
            if x["chunk_id"] in self.stale.drop:
                dropped.append(x["chunk_id"]); continue
            kept.append(x)
        kept = kept[:top_n]
        info = {**base, "dropped": dropped, "dropped_count": len(dropped), "returned": len(kept)}
        try:
            os.makedirs(os.path.dirname(logp), exist_ok=True)
            with open(logp, "a", encoding="utf-8") as f:
                f.write(json.dumps({"t": int(time.time()), "mode": "enforce", "n": len(dropped),
                                    "ids": dropped, "returned": len(kept)}, ensure_ascii=False) + "\n")
        except Exception:
            pass
        return kept, info

    def search(self, query, top_n=10, recall_k=100, fuse_k=60, date_filter=None, recall_k1=None, recall_k2=None, route="both", filter_mode=None, include_stale=False, filter_reason=None):
        """入口：enforce 时按清单规模扩宽候选；补不满 top_n 时升一档重取（有上限）。"""
        kw = dict(recall_k=recall_k, fuse_k=fuse_k, date_filter=date_filter,
                  recall_k1=recall_k1, recall_k2=recall_k2, route=route,
                  filter_mode=filter_mode, include_stale=include_stale,
                  filter_reason=filter_reason)
        fmode = (filter_mode or os.environ.get("XIKE_STALE_FILTER_MODE", "off")).lower()
        applied = (fmode == "enforce") and bool(self.stale.decide(query, date_filter, include_stale, filter_reason)[0])
        ndrop = len(self.stale.drop)
        m0 = min(ndrop, 20)
        if not applied:
            margins = [0]
        else:
            margins = [m0] if m0 >= 40 else [m0, min(ndrop, 40)]
        resp = None
        for i, m in enumerate(margins):
            resp = self._search_once(query, top_n=top_n, margin=m, **kw)
            finfo = resp.get("filter") or {}
            # 只有「真的删了 + 没补满 + 还有下一档」才重取，常态只跑一遍
            if not (len(resp["results"]) < top_n and finfo.get("dropped_count") and i + 1 < len(margins)):
                break
        # 监控只按最终结果记一次（避免重取重复计数）
        if route not in ("bm25", "emb"):
            terms = set(tokenize(query))
            matched = resp.get("matched", 0)
            if terms:
                rec = {"t": int(time.time()), "matched": matched, "weak": matched == 0}
                self.recent.append(rec)
                self.zero_streak = self.zero_streak + 1 if matched == 0 else 0
                try:
                    with open(self.monitor_path, "a", encoding="utf-8") as f:
                        f.write(json.dumps(rec, ensure_ascii=False) + "\n")
                except Exception:
                    pass
        return resp

    def _search_once(self, query, top_n=10, recall_k=100, fuse_k=60, date_filter=None, recall_k1=None, recall_k2=None, route="both", filter_mode=None, include_stale=False, filter_reason=None, margin=0):
        # ---- 前置过滤分支（仅 enforce 且 decide()==applied）----
        _fm = (filter_mode or os.environ.get("XIKE_STALE_FILTER_MODE", "off")).lower()
        if _fm not in ("off", "shadow", "enforce"):
            _fm = "off"
        if _fm == "enforce":
            _ok, _why = self.stale.decide(query, date_filter, include_stale, filter_reason)
            if _ok:
                return self._search_prefilter(query, top_n=top_n, date_filter=date_filter,
                                              k1=(recall_k1 or recall_k), k2=(recall_k2 or recall_k),
                                              route=route, fwhy=_why)

        k1 = recall_k1 or recall_k
        k2 = recall_k2 or recall_k
        fmode = (filter_mode or os.environ.get("XIKE_STALE_FILTER_MODE", "off")).lower()
        if fmode not in ("off", "shadow", "enforce"):
            fmode = "off"
        applied, fwhy = (False, "off") if fmode == "off" else self.stale.decide(query, date_filter, include_stale, filter_reason)
        margin = max(int(margin or 0), 0)

        if route == "bm25":
            out = []
            try:
                bm = self.bm25.search(query, top_k=top_n + margin, date_filter=date_filter)
            except Exception:
                bm = []
            for r in bm:
                out.append({"chunk_id": r["chunk_id"], "doc_id": r.get("doc_id", ""), "date": r.get("date", ""),
                            "speaker": r.get("speaker", "unknown"), "text": r.get("text", "")})
                if len(out) >= top_n + margin:
                    break
            out, finfo = self._finish(out, fmode, applied, fwhy, top_n)
            terms = set(tokenize(query))
            matched = sum(1 for x in out if terms and any(t in x["text"] for t in terms))
            resp = {"results": out, "pipeline": ["bm25"], "degraded": False,
                    "matched": matched, "weak": bool(terms and matched == 0)}
            if finfo is not None:
                resp["filter"] = finfo
            return resp
        if route == "emb":
            out = []
            if self.faiss_index is not None:
                try:
                    qv = self.emb.encode_query(query)
                    D, I = self.faiss_index.search(qv, top_n + margin)
                    for i in I[0]:
                        if i < 0:
                            continue
                        c = self.chunk_map.get(self.faiss_ids[i])
                        if c is None:
                            continue
                        out.append({"chunk_id": c.chunk_id, "doc_id": c.doc_id, "date": c.date,
                                    "speaker": c.speaker, "text": c.text})
                except Exception:
                    out = []
            out, finfo = self._finish(out, fmode, applied, fwhy, top_n)
            terms = set(tokenize(query))
            matched = sum(1 for x in out if terms and any(t in x["text"] for t in terms))
            resp = {"results": out, "pipeline": ["embedding"],
                    "degraded": bool(self.enable_embedding and self.faiss_index is None),
                    "matched": matched, "weak": bool(terms and matched == 0)}
            if finfo is not None:
                resp["filter"] = finfo
            return resp

        # 精排关闭时 fuse_k 只决定切多长；小于 top_n 会截短出口，强制抬平
        fuse_k = max(fuse_k, top_n) + margin
        mode = []
        # 1) BM25 召回（保底，永远执行）
        bm = self.bm25.search(query, top_k=k1 + margin, date_filter=date_filter)
        bm_ids = [r["chunk_id"] for r in bm]
        mode.append("bm25")
        # 2) Embedding 召回（可降级）
        emb_ids = []
        if self.enable_embedding and self.faiss_index is not None and self.emb.healthy():
            try:
                qv = self.emb.encode_query(query)
                D, I = self.faiss_index.search(qv, min(k2 + margin, len(self.faiss_ids)))
                emb_ids = [self.faiss_ids[i] for i in I[0] if i >= 0 and self.faiss_ids[i] in self.chunk_map]
                if date_filter:
                    emb_ids = [c for c in emb_ids if self.chunk_map[c].date == date_filter]
                mode.append("embedding")
            except Exception:
                pass
        # 3) RRF 融合
        fused = rrf_fuse([bm_ids, emb_ids], k=RRF_K) if emb_ids else bm_ids
        if emb_ids: mode.append("rrf")
        cand = fused[:fuse_k]
        # 4) Reranker 精排（可降级）
        if self.enable_reranker and cand and self.rer.healthy():
            try:
                _feed_k = int(os.environ.get("XIKE_FEED_K", "0") or 0)
                feed = cand[:(max(_feed_k or top_n, top_n + margin))]  # 默认 feed=top_n；XIKE_FEED_K 可抬到固定宽度
                docs = [self.chunk_map[c].text for c in feed]
                scores = self.rer.rerank(query, docs)
                order = sorted(range(len(feed)), key=lambda i: scores[i], reverse=True)
                cand = [feed[i] for i in order]
                mode.append("reranker")
            except Exception as e:
                print("[rerank-error]", repr(e), file=sys.stderr)
        out = []
        for cid in cand:
            c = self.chunk_map[cid]
            out.append({"chunk_id": cid, "doc_id": c.doc_id, "date": c.date,
                        "speaker": c.speaker, "text": c.text})
            if len(out) >= top_n + margin:
                break
        out, finfo = self._finish(out, fmode, applied, fwhy, top_n)
        # matched 口径：本轮结果中，正文按分词与查询有交集的条数（不是整串子串匹配）。
        # weak=true 表示一条都没命中，即检索空转；停用词查询分词为空时不判空转。
        terms = set(tokenize(query))
        matched = sum(1 for x in out if terms and any(t in x["text"] for t in terms))
        resp = {"results": out, "pipeline": mode,
                "degraded": ((self.enable_embedding and "embedding" not in mode) or
                             (self.enable_reranker and "reranker" not in mode)),
                "matched": matched,
                "weak": bool(terms and matched == 0)}
        if finfo is not None:
            resp["filter"] = finfo
        return resp

    # ================= 前置过滤（stale 在 RRF 之前剔除，两路各自动态补足） =================
    @staticmethod
    def _row(c):
        return {"chunk_id": c.chunk_id, "doc_id": c.doc_id, "date": c.date,
                "speaker": c.speaker, "text": c.text}

    def _ladder(self, target, ndrop):
        """补取阶梯：target+20 → +40 → +80 → +160，封顶 min(ndrop,200)。"""
        cap = min(int(ndrop), 200)
        depths = []
        for extra in (min(ndrop, 20), 40, 80, 160, cap):
            e = min(int(extra), cap)
            d = target + e
            if not depths or d > depths[-1]:
                depths.append(d)
        if depths[-1] < target + cap:
            depths.append(target + cap)
        return depths

    def _live_from(self, ranked, target, ladder):
        """按阶梯走一遍：返回 (live_ids, fetched, deleted, steps, extra_used)。"""
        live, deleted = [], 0
        fetched = 0
        steps = 0
        for depth in ladder:
            steps += 1
            chunk = ranked[fetched:depth]
            fetched = min(depth, len(ranked))
            for cid in chunk:
                if cid in self.stale.drop:
                    deleted += 1
                    continue
                live.append(cid)
                if len(live) >= target:
                    return live, fetched, deleted, steps, max(0, fetched - target)
            if fetched >= len(ranked):
                break
        return live, fetched, deleted, steps, max(0, fetched - target)

    def _search_prefilter(self, query, top_n=10, date_filter=None, k1=100, k2=100, route="both", fwhy="apply"):
        # 目标 K 至少不低于 top_n：否则 K1+K2 < top_n 时物理上不可能凑满（写进报告作为一处偏差）
        k1 = max(int(k1), int(top_n))
        k2 = max(int(k2), int(top_n))
        ndrop = len(self.stale.drop)
        info = {"mode": "enforce", "applied": True, "reason": fwhy,
                "version": self.stale.version, "state": self.stale.state,
                "stage": "pre_rerank"}
        dropped_all = set()

        if route in ("bm25", "emb"):
            target = k1 if route == "bm25" else k2
            ladder = self._ladder(target, ndrop)
            if route == "bm25":
                ranked = [r["chunk_id"] for r in
                          self.bm25.search(query, top_k=min(len(self.bm25.chunks), target + min(ndrop, 200)),
                                           date_filter=date_filter)]
            else:
                ranked = []
                if self.faiss_index is not None:
                    try:
                        qv = self.emb.encode_query(query)
                        D, I = self.faiss_index.search(qv, min(target + min(ndrop, 200), len(self.faiss_ids)))
                        ranked = [self.faiss_ids[i] for i in I[0] if i >= 0 and self.faiss_ids[i] in self.chunk_map]
                        if date_filter:
                            ranked = [c for c in ranked if self.chunk_map[c].date == date_filter]
                    except Exception:
                        ranked = []
            live, fetched, deleted, steps, extra_used = self._live_from(ranked, target, ladder)
            out = [self._row(self.chunk_map[c]) for c in live[:top_n]]
            dropped_all |= (set(ranked[:fetched]) & self.stale.drop)
            info[route] = {"target": target, "depth": fetched, "fetched": fetched, "deleted": deleted,
                           "live": len(live), "extra_steps": steps, "extra_used": extra_used}
            info.update({"dropped": sorted(dropped_all), "dropped_count": len(dropped_all),
                         "returned": len(out), "rerank_fed": 0})
            terms = set(tokenize(query))
            matched = sum(1 for x in out if terms and any(t in x["text"] for t in terms))
            assert not (self.stale.drop & {r["chunk_id"] for r in out}), "stale leaked in single route"
            resp = {"results": out, "pipeline": ["bm25"] if route == "bm25" else ["embedding"],
                    "degraded": False if route == "bm25" else bool(self.enable_embedding and self.faiss_index is None),
                    "matched": matched, "weak": bool(terms and matched == 0), "filter": info}
            return resp

        mode = []
        # 1) BM25：一次评分，按阶梯补
        ladder1 = self._ladder(k1, ndrop)
        ladder2 = self._ladder(k2, ndrop)
        bm_ranked = [r["chunk_id"] for r in
                     self.bm25.search(query, top_k=min(len(self.bm25.chunks), k1 + min(ndrop, 200)),
                                      date_filter=date_filter)]
        bm_live, bm_fetch, bm_del, bm_steps, bm_extra = self._live_from(bm_ranked, k1, ladder1)
        mode.append("bm25")
        # 2) Embedding：查询向量只编码一次，FAISS 一次深搜，不再 encode
        emb_ranked = []
        if self.enable_embedding and self.faiss_index is not None and self.emb.healthy():
            try:
                qv = self.emb.encode_query(query)
                D, I = self.faiss_index.search(qv, min(k2 + min(ndrop, 200), len(self.faiss_ids)))
                emb_ranked = [self.faiss_ids[i] for i in I[0] if i >= 0 and self.faiss_ids[i] in self.chunk_map]
                if date_filter:
                    emb_ranked = [c for c in emb_ranked if self.chunk_map[c].date == date_filter]
                mode.append("embedding")
            except Exception:
                emb_ranked = []
        emb_live, emb_fetch, emb_del, emb_steps, emb_extra = self._live_from(emb_ranked, k2, ladder2) if emb_ranked else ([], 0, 0, 0, 0)
        # 3) RRF：只融合两边剔后的活名单
        fused = rrf_fuse([bm_live, emb_live], k=RRF_K) if emb_live else list(bm_live)
        if emb_live:
            mode.append("rrf")
        feed_width = max(int(top_n), int(os.environ.get("XIKE_FEED_K", "0") or 0), int(top_n) + min(ndrop, 20))
        feed = fused[:feed_width]
        # 4) 精排
        if self.enable_reranker and feed and self.rer.healthy():
            try:
                docs = [self.chunk_map[c].text for c in feed]
                scores = self.rer.rerank(query, docs)
                order = sorted(range(len(feed)), key=lambda i: scores[i], reverse=True)
                feed = [feed[i] for i in order]
                mode.append("reranker")
            except Exception as e:
                print("[rerank-error]", repr(e), file=sys.stderr)
        out = [self._row(self.chunk_map[c]) for c in feed[:top_n]]
        leaked = self.stale.drop & {r["chunk_id"] for r in out}
        if leaked:  # 硬断言：enforce+applied 路径不允许 stale 出现在结果里
            print("[prefilter-assert] leaked=%d" % len(leaked), file=sys.stderr)
            out = [r for r in out if r["chunk_id"] not in self.stale.drop]
        assert not leaked, "stale leaked into prefilter results"
        dropped_all |= (set(bm_ranked[:bm_fetch]) & self.stale.drop)
        dropped_all |= (set(emb_ranked[:emb_fetch]) & self.stale.drop)
        info.update({
            "bm25": {"target": k1, "depth": bm_fetch, "fetched": bm_fetch, "deleted": bm_del,
                     "live": len(bm_live), "extra_steps": bm_steps, "extra_used": bm_extra},
            "emb": {"target": k2, "depth": emb_fetch, "fetched": emb_fetch, "deleted": emb_del,
                    "live": len(emb_live), "extra_steps": emb_steps, "extra_used": emb_extra},
            "fused_live": len(fused), "feed_width": feed_width, "rerank_fed": len(feed),
            "dropped": sorted(dropped_all), "dropped_count": len(dropped_all), "returned": len(out),
            "dropped_count_note": "两路去重后的 distinct stale 条数（旧的 dropped 数组口径同此）",
        })
        terms = set(tokenize(query))
        matched = sum(1 for x in out if terms and any(t in x["text"] for t in terms))
        resp = {"results": out, "pipeline": mode,
                "degraded": ((self.enable_embedding and "embedding" not in mode) or
                             (self.enable_reranker and "reranker" not in mode)),
                "matched": matched, "weak": bool(terms and matched == 0), "filter": info}
        return resp

    def health(self):
        n = len(self.recent)
        zeros = sum(1 for x in self.recent if x["matched"] == 0)
        bm25_ok = True if self.bm25_mode == "local" else self.bm25.healthy()
        return {"bm25": bm25_ok, "chunks": len(self.bm25.chunks),
                "store": self.store, "store_info": self.store_info,
                "bm25_mode": self.bm25_mode,
                "embedding": self.enable_embedding and self.emb.healthy(),
                "embedding_mode": self.emb.mode,
                "reranker": self.enable_reranker and self.rer.healthy(),
                "reranker_mode": self.rer.mode,
                "vector_indexed": self.faiss_index is not None,
                "monitor": {"recent": n, "zero": zeros,
                            "zero_rate": round(zeros / n, 3) if n else 0.0,
                            "zero_streak": self.zero_streak,
                            "alert": self.zero_streak >= 10},
                "filter": self.stale.status(os.environ.get("XIKE_STALE_FILTER_MODE", "off").lower())}