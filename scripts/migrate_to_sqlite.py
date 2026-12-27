# -*- coding: utf-8 -*-
"""迁移：kb 三件套 → 副机本地 SQLite 主库（WAL）。

用法：
  venv\\Scripts\\python.exe migrate.py --kb kb_copy --db memory.sqlite3 [--stale ../kb_filters/stale-v1.json]
不写任何 kb 文件；只读 kb，写 db。
"""
from __future__ import annotations
import argparse, hashlib, json, os, pathlib, re, sqlite3, sys, time

HERE = pathlib.Path(__file__).resolve().parent
RT = HERE.parent
sys.path.insert(0, str(RT / "bm25"))
import faiss  # noqa: E402
import numpy as np  # noqa: E402
from bm25_core import BM25Index  # noqa: E402

SCHEMA = """
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS chunks(
  chunk_id TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL,
  date TEXT,
  speaker TEXT,
  text TEXT NOT NULL,
  turn_index INTEGER DEFAULT 0,
  part_index INTEGER,                -- ::pK 的 K；单块为 NULL
  n_chars INTEGER NOT NULL,
  content_sha256 TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc_id);
CREATE INDEX IF NOT EXISTS idx_chunks_date ON chunks(date);
CREATE TABLE IF NOT EXISTS chunk_vectors(
  chunk_id TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vec BLOB NOT NULL,                 -- float32 little-endian，原样
  ord INTEGER NOT NULL,              -- 与现役 faiss 行号一致
  FOREIGN KEY(chunk_id) REFERENCES chunks(chunk_id)
);
CREATE INDEX IF NOT EXISTS idx_vec_ord ON chunk_vectors(ord);
CREATE TABLE IF NOT EXISTS stale_lists(
  version TEXT PRIMARY KEY, path TEXT, count INTEGER, sha256 TEXT, loaded_at TEXT
);
CREATE TABLE IF NOT EXISTS stale_entries(
  version TEXT NOT NULL, chunk_id TEXT NOT NULL, n_stale_claims INTEGER,
  PRIMARY KEY(version, chunk_id)
);
CREATE TABLE IF NOT EXISTS claims(
  claim_id TEXT PRIMARY KEY, chunk_id TEXT, date TEXT, topic TEXT,
  statement TEXT, asserted_status TEXT, evidence_quote TEXT,
  source TEXT, quality TEXT DEFAULT 'silver',
  kind TEXT,                 -- number_snapshot / switch_or_reassign / plan_or_deadline
  lifecycle TEXT,            -- active / ended / planned / superseded
  eff_state TEXT,            -- 生效态（判官写；与 lifecycle 分开，便于回滚）
  superseded_by TEXT,        -- 被哪条 claim 取代
  conflict_with TEXT,        -- 冲突 claim（JSON 数组或逗号分隔）
  reason TEXT,               -- 判定理由
  run_id TEXT,               -- 判官批次
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_claims_topic ON claims(topic);
CREATE INDEX IF NOT EXISTS idx_claims_chunk ON claims(chunk_id);
CREATE TABLE IF NOT EXISTS supersede_edges(
  edge_id TEXT PRIMARY KEY, old_claim_id TEXT, new_claim_id TEXT, topic TEXT,
  reason TEXT, source TEXT, quality TEXT DEFAULT 'silver'
);
CREATE TABLE IF NOT EXISTS claim_spans(
  span_id TEXT PRIMARY KEY, claim_id TEXT, chunk_id TEXT,
  start_idx INTEGER, end_idx INTEGER, occurrence INTEGER, quote TEXT,
  quality TEXT DEFAULT 'silver'
);
CREATE INDEX IF NOT EXISTS idx_spans_chunk ON claim_spans(chunk_id);
CREATE VIEW IF NOT EXISTS v_chunk_stale AS
  SELECT c.chunk_id, c.doc_id, c.date, s.version, s.n_stale_claims
  FROM chunks c JOIN stale_entries s ON s.chunk_id = c.chunk_id;
"""


def sha(x: str) -> str:
    return hashlib.sha256(x.encode("utf-8")).hexdigest()


def part_index(cid: str):
    m = re.search(r"::p(\d+)$", cid)
    return int(m.group(1)) if m else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--kb", required=True)
    ap.add_argument("--db", required=True)
    ap.add_argument("--stale", default=str(RT / "kb_filters" / "stale-v1.json"))
    ap.add_argument("--model", default="Qwen3-Embedding-0.6B")
    a = ap.parse_args()
    kb = pathlib.Path(a.kb)
    dbp = pathlib.Path(a.db)
    t0 = time.time()

    idx = BM25Index()
    idx.load(str(kb / "bm25" / "index.pkl"))
    chunks = idx.chunks
    flat = faiss.read_index(str(kb / "faiss" / "index.bin"))
    ids = json.loads((kb / "faiss" / "ids.json").read_text(encoding="utf-8"))
    assert len(ids) == len(chunks) == flat.ntotal, (len(ids), len(chunks), flat.ntotal)
    assert [c.chunk_id for c in chunks] == ids, "pkl 顺序与 ids.json 顺序不一致"
    t_load = time.time() - t0

    if dbp.exists():
        dbp.unlink()
    con = sqlite3.connect(str(dbp))
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    con.execute("PRAGMA busy_timeout=5000")
    con.executescript(SCHEMA)

    t1 = time.time()
    rows = [(c.chunk_id, c.doc_id, c.date, c.speaker, c.text, int(c.turn_index),
             part_index(c.chunk_id), len(c.text), sha(c.text)) for c in chunks]
    vecs = []
    for i, cid in enumerate(ids):
        v = np.ascontiguousarray(flat.reconstruct(i).astype("float32"))
        vecs.append((cid, a.model, int(flat.d), v.tobytes(order="C"), i))
    with con:  # 单事务
        con.executemany("INSERT INTO chunks VALUES(?,?,?,?,?,?,?,?,?)", rows)
        con.executemany("INSERT INTO chunk_vectors VALUES(?,?,?,?,?)", vecs)

    # 清单：现役仍走 JSON 热加载，这里只落一份快照用于 join / 审计
    stale_meta = {}
    sp = pathlib.Path(a.stale)
    if sp.exists():
        st = json.loads(sp.read_text(encoding="utf-8"))
        with con:
            con.execute("INSERT OR REPLACE INTO stale_lists VALUES(?,?,?,?,?)",
                        (st.get("version"), str(sp), len(st.get("drop", [])), st.get("sha256"),
                         time.strftime("%Y-%m-%d %H:%M:%S")))
            con.executemany("INSERT OR REPLACE INTO stale_entries VALUES(?,?,?)",
                            [(st.get("version"), d["chunk_id"], d.get("n_stale_claims", 0))
                             for d in st.get("drop", [])])
        stale_meta = {"version": st.get("version"), "count": len(st.get("drop", [])),
                      "claims": sum(int(d.get("n_stale_claims") or 0) for d in st.get("drop", []))}

    meta = {
        "schema_version": "1",
        "chunks": len(rows), "docs": len({c.doc_id for c in chunks}),
        "vectors": len(vecs), "dim": int(flat.d), "faiss_ntotal": int(flat.ntotal),
        "model": a.model, "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "generation": "1", "source_kb": str(kb),
        "stale_version": stale_meta.get("version"), "stale_count": stale_meta.get("count"),
        "stale_claims": stale_meta.get("claims"),
    }
    with con:
        con.executemany("INSERT OR REPLACE INTO meta VALUES(?,?)",
                        [(k, json.dumps(v, ensure_ascii=False) if not isinstance(v, (str, int, float)) else str(v))
                         for k, v in meta.items()])
    # 真自检：从库里回读向量，与源 flat 逐条比（不是拿源跟自己比）
    maxdiff, order_ok = 0.0, True
    for i, (cid, blob, ordv, dim) in enumerate(con.execute(
            "SELECT chunk_id, vec, ord, dim FROM chunk_vectors ORDER BY ord")):
        v = np.frombuffer(blob, dtype="float32")
        src = flat.reconstruct(i)
        maxdiff = max(maxdiff, float(np.abs(v - src).max()))
        if cid != ids[i] or int(ordv) != i or int(dim) != int(flat.d):
            order_ok = False
    meta["vec_max_abs_diff_from_source"] = maxdiff
    meta["vec_order_ok"] = 1 if order_ok else 0
    with con:
        con.executemany("INSERT OR REPLACE INTO meta VALUES(?,?)",
                        [("vec_max_abs_diff_from_source", str(maxdiff)),
                         ("vec_order_ok", "1" if order_ok else "0")])
    integ = con.execute("PRAGMA integrity_check").fetchone()[0]
    n_chunks = con.execute("SELECT count(*) FROM chunks").fetchone()[0]
    n_vec = con.execute("SELECT count(*) FROM chunk_vectors").fetchone()[0]
    con.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    con.close()
    t_total = time.time() - t0
    print(json.dumps({"db": str(dbp), "db_bytes": dbp.stat().st_size,
                      "load_sec": round(t_load, 2), "write_sec": round(time.time() - t1, 2),
                      "total_sec": round(t_total, 2), "chunks": n_chunks, "vectors": n_vec,
                      "integrity_check": integ, "meta": meta}, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
