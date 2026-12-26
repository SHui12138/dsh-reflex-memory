# Gateway tests

```bash
pip install -r requirements.txt
python -m unittest discover -s tests -p "test_*.py" -v
```

- `test_runtime_config.py`: pure standard library; checks API-key masking, separate secret file, URL validation/allowlist.
- `test_gateway_local.py`: needs gateway deps (`numpy`, `faiss-cpu`, `jieba`, `rank-bm25`, `fastapi` not required for this test); builds an in-memory/temp KB with synthetic dialogue and checks local BM25 search/health. Embedding/reranker are disabled for this smoke test.

Tests never touch real `kb/`, `config/`, `token.txt`, or network services.
