# -*- coding: utf-8 -*-
"""Integration smoke test: in-process local BM25 gateway with synthetic dialogue."""
import os
import shutil
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "gateway"))

try:
    from memory_core import MemoryGateway
except Exception as e:  # optional deps missing
    MemoryGateway = None
    IMPORT_ERROR = e


@unittest.skipIf(MemoryGateway is None, f"gateway deps missing: {IMPORT_ERROR if MemoryGateway is None else ''}")
class GatewayLocalTest(unittest.TestCase):
    def setUp(self):
        self.saved = {k: os.environ.get(k) for k in
                      ("XIKE_EMB_MODE", "XIKE_EMB_URL", "XIKE_RER_MODE", "XIKE_RER_URL",
                       "XIKE_BM25_MODE", "XIKE_STALE_FILTER_MODE")}
        os.environ["XIKE_BM25_MODE"] = "local"
        os.environ["XIKE_EMB_MODE"] = "local"
        os.environ["XIKE_EMB_URL"] = "http://127.0.0.1:9"
        os.environ["XIKE_RER_MODE"] = "local"
        os.environ["XIKE_RER_URL"] = "http://127.0.0.1:9"
        os.environ["XIKE_STALE_FILTER_MODE"] = "off"
        self.kb = tempfile.mkdtemp(prefix="reflex-kb-")
        self.gw = MemoryGateway(self.kb, enable_embedding=False, enable_reranker=False)

    def tearDown(self):
        for k, v in self.saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.kb, ignore_errors=True)

    def test_upsert_and_bm25_search(self):
        doc = "2026-01-02\n用户: 记忆网关怎么部署？\n助手: 先启动 BM25 服务，再配置 embedding 和精排。\n"
        res = self.gw.upsert({"demo-doc": doc})
        self.assertGreaterEqual(res["total_chunks"], 1)
        out = self.gw.search("BM25 embedding", top_n=3, route="both")
        self.assertEqual(out["pipeline"], ["bm25"])
        self.assertTrue(out["results"])
        self.assertIn("BM25", out["results"][0]["text"])
        h = self.gw.health()
        self.assertTrue(h["bm25"])
        self.assertEqual(h["bm25_mode"], "local")
        self.assertEqual(h["chunks"], res["total_chunks"])


if __name__ == "__main__":
    unittest.main()
