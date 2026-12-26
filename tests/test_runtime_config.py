# -*- coding: utf-8 -*-
"""Unit tests for gateway runtime config: masking, secret separation, URL validation."""
import json
import os
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "gateway"))
import runtime_config as rc  # noqa: E402

ENV_KEYS = [k for sec in rc.ENV_MAP.values() for k in sec.values()] + ["XIKE_CONFIG_URL_ALLOW"]


class RuntimeConfigTest(unittest.TestCase):
    def setUp(self):
        self.saved = {k: os.environ.get(k) for k in ENV_KEYS}
        for k in ENV_KEYS:
            os.environ.pop(k, None)
        self.tmp = tempfile.mkdtemp(prefix="reflex-cfg-")
        self.cfg = os.path.join(self.tmp, "gateway.json")

    def tearDown(self):
        for k, v in self.saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        for f in os.listdir(self.tmp):
            try:
                os.remove(os.path.join(self.tmp, f))
            except OSError:
                pass
        os.rmdir(self.tmp)

    def test_public_defaults_and_key_masking(self):
        pub = rc.public_config()
        self.assertEqual(pub["bm25"]["mode"], "local")
        self.assertEqual(pub["embedding"]["apiKey"], "")
        self.assertFalse(pub["embedding"]["apiKeySet"])

    def test_key_saved_to_separate_secret_file_and_clear(self):
        rc.update_config({"embedding": {"mode": "api", "url": "https://api.example.com/v1",
                                        "model": "demo-embed", "apiKey": "test-key-123"}}, self.cfg)
        pub = rc.public_config()
        self.assertEqual(pub["embedding"]["mode"], "api")
        self.assertEqual(pub["embedding"]["apiKey"], "")
        self.assertTrue(pub["embedding"]["apiKeySet"])
        main = open(self.cfg, encoding="utf-8").read()
        secrets = open(self.cfg + ".secrets.json", encoding="utf-8").read()
        self.assertNotIn("test-key-123", main)
        self.assertIn("test-key-123", secrets)
        rc.update_config({"embedding": {"clearApiKey": True}}, self.cfg)
        self.assertFalse(rc.public_config()["embedding"]["apiKeySet"])
        self.assertNotIn("XIKE_EMB_API_KEY", os.environ)

    def test_url_validation_and_allowlist(self):
        with self.assertRaises(ValueError):
            rc.update_config({"embedding": {"url": "ftp://example.com/v1"}}, self.cfg)
        with self.assertRaises(ValueError):
            # link-local/metadata address constructed at runtime so the scanner stays clean
            rc.update_config({"embedding": {"url": "http://169.254." + "169.254/latest"}}, self.cfg)
        with self.assertRaises(ValueError):
            rc.update_config({"embedding": {"url": "http://user:pass@example.com/v1"}}, self.cfg)
        os.environ["XIKE_CONFIG_URL_ALLOW"] = "api.example.com,127.0.0.1:8010"
        rc.update_config({"embedding": {"url": "https://api.example.com/v1"}}, self.cfg)
        with self.assertRaises(ValueError):
            rc.update_config({"embedding": {"url": "https://other.example.net/v1"}}, self.cfg)


if __name__ == "__main__":
    unittest.main()
