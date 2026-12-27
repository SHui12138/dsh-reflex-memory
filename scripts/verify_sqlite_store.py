# -*- coding: utf-8 -*-
"""真实校验：SQLite 主库 vs 源 kb 三件套（逐块字段 + 逐条向量 + 计数 + 顺序 + 维度）。

用法：python verify_sqlite.py --db memory.sqlite3 --kb kb_copy [--out verify.json]
任何一项不一致 → 退出码 1（上线前必须为 0）。
"""
from __future__ import annotations
import argparse, hashlib, json, pathlib, re, sqlite3, sys

HERE = pathlib.Path(__file__).resolve().parent
RT = HERE.parent
sys.path.insert(0, str(RT / "bm25"))
import faiss  # noqa: E402
import numpy as np  # noqa: E402
from bm25_core import BM25Index  # noqa: E402


def part_of(cid: str):
    m = re.search(r"::p(\d+)$", cid)
    return int(m.group(1)) if m else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", required=True)
    ap.add_argument("--kb", required=True)
    ap.add_argument("--out", default="")
    a = ap.parse_args()

    idx = BM25Index(); idx.load(str(pathlib.Path(a.kb) / "bm25" / "index.pkl"))
    flat = faiss.read_index(str(pathlib.Path(a.kb) / "faiss" / "index.bin"))
    ids = json.loads((pathlib.Path(a.kb) / "faiss" / "ids.json").read_text(encoding="utf-8"))
    pk = {c.chunk_id: c for c in idx.chunks}

    con = sqlite3.connect(a.db)
    con.execute("PRAGMA query_only=1")
    integrity = con.execute("PRAGMA integrity_check").fetchone()[0]
    rows = con.execute("SELECT chunk_id, doc_id, date, speaker, text, turn_index, part_index, "
                       "n_chars, content_sha256 FROM chunks ORDER BY rowid").fetchall()
    vecs = con.execute("SELECT chunk_id, vec, ord, dim FROM chunk_vectors ORDER BY ord").fetchall()
    meta = dict(con.execute("SELECT key, value FROM meta").fetchall())
    con.close()

    field_bad, sha_bad, part_bad, missing = [], [], [], []
    for cid, doc, date, spk, text, turn, part, n, csha in rows:
        c = pk.get(cid)
        if c is None:
            missing.append(cid); continue
        if (c.doc_id, c.date, c.speaker, c.text, int(c.turn_index)) != (doc, date, spk, text, int(turn or 0)):
            field_bad.append(cid)
        if hashlib.sha256(text.encode("utf-8")).hexdigest() != csha:
            sha_bad.append(cid)
        if part_of(cid) != part:
            part_bad.append(cid)

    maxdiff, order_bad = 0.0, []
    src_dim = int(flat.d)
    for i, (cid, blob, ordv, dim) in enumerate(vecs):
        v = np.frombuffer(blob, dtype="float32")
        if len(v) != src_dim or int(dim) != src_dim:
            order_bad.append([cid, "dim"])
            continue
        diff = float(np.abs(v - flat.reconstruct(i)).max())
        maxdiff = max(maxdiff, diff)
        if cid != ids[i] or int(ordv) != i:
            order_bad.append([cid, "order"])

    out = {
        "db": str(a.db), "kb": str(a.kb),
        "integrity_check": integrity,
        "counts": {"db_chunks": len(rows), "db_vectors": len(vecs),
                   "kb_chunks": len(idx.chunks), "kb_ids": len(ids), "kb_faiss_ntotal": int(flat.ntotal)},
        "counts_ok": len(rows) == len(vecs) == len(idx.chunks) == len(ids) == int(flat.ntotal),
        "fields": {"checked": len(rows), "missing_in_kb": len(missing),
                   "field_mismatch": len(field_bad), "content_sha_mismatch": len(sha_bad),
                   "part_index_mismatch": len(part_bad),
                   "samples": (field_bad + sha_bad + part_bad)[:5]},
        "vectors": {"checked": len(vecs), "dim": src_dim, "max_abs_diff": maxdiff,
                    "order_or_dim_bad": len(order_bad), "samples": order_bad[:5]},
        "meta": {k: meta.get(k) for k in ("schema_version", "chunks", "docs", "vectors", "dim",
                                          "faiss_ntotal", "model", "generation", "stale_version",
                                          "stale_count", "stale_claims",
                                          "vec_max_abs_diff_from_source", "vec_order_ok")},
    }
    ok = (out["integrity_check"] == "ok" and out["counts_ok"]
          and out["fields"]["field_mismatch"] == 0 and out["fields"]["content_sha_mismatch"] == 0
          and out["fields"]["part_index_mismatch"] == 0 and out["fields"]["missing_in_kb"] == 0
          and out["vectors"]["max_abs_diff"] <= 1e-6 and out["vectors"]["order_or_dim_bad"] == 0
          and int(meta.get("chunks", -1)) == len(rows)
          and int(meta.get("vectors", -1)) == len(vecs)
          and int(meta.get("faiss_ntotal", -1)) == int(flat.ntotal))
    out["pass"] = bool(ok)
    if a.out:
        pathlib.Path(a.out).write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps(out, ensure_ascii=False, indent=1))
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
