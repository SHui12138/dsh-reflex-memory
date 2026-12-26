# -*- coding: utf-8 -*-
"""Runtime provider configuration for the Reflex Memory Gateway.

Editable at runtime from the DSH plugin settings page via GET/POST /config.
Non-secret overrides are stored in <config>.json (default <repo>/config/gateway.json,
or XIKE_CONFIG_FILE). API keys are stored separately in <config>.json.secrets.json
with best-effort 0600 / Windows icacls restriction for the current user; for production
we still recommend *_API_KEY_FILE or process environment variables.

API keys are write-only: GET returns apiKey="" and apiKeySet=true/false; POST accepts
apiKey to replace and clearApiKey=true to remove. Keys are never logged or returned.
URL fields only accept http(s), reject embedded credentials and link-local/metadata
addresses; optional XIKE_CONFIG_URL_ALLOW=host1,host2 restricts allowed hosts.
"""
from __future__ import annotations
import getpass
import json
import os
import subprocess
import threading
from typing import Any, Dict, Tuple
from urllib.parse import urlsplit

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONFIG_PATH = os.environ.get("XIKE_CONFIG_FILE") or os.path.join(ROOT, "config", "gateway.json")
_LOCK = threading.Lock()

# field -> env var
ENV_MAP = {
    "bm25": {
        "mode": "XIKE_BM25_MODE", "url": "XIKE_BM25_URL", "timeoutSec": "XIKE_BM25_TIMEOUT",
        "apiKey": "XIKE_BM25_API_KEY",
    },
    "embedding": {
        "mode": "XIKE_EMB_MODE", "url": "XIKE_EMB_URL", "model": "XIKE_EMB_MODEL",
        "queryPrefix": "XIKE_EMB_QUERY_PREFIX", "eosSuffix": "XIKE_EMB_EOS_SUFFIX",
        "healthUrl": "XIKE_EMB_HEALTH_URL", "timeoutSec": "XIKE_EMB_TIMEOUT", "apiKey": "XIKE_EMB_API_KEY",
    },
    "reranker": {
        "mode": "XIKE_RER_MODE", "url": "XIKE_RER_URL", "model": "XIKE_RER_MODEL",
        "healthUrl": "XIKE_RER_HEALTH_URL", "timeoutSec": "XIKE_RER_TIMEOUT", "apiKey": "XIKE_RER_API_KEY",
    },
    "llm": {
        "url": "XIKE_LLM_URL", "model": "XIKE_LLM_MODEL", "apiKey": "XIKE_LLM_API_KEY",
        "reasoningEffort": "XIKE_LLM_REASONING_EFFORT", "maxTokens": "XIKE_LLM_MAX_TOKENS",
    },
}

# Defaults used only for display when env/file do not set a value.
DEFAULTS = {
    "bm25": {"mode": "local", "url": "http://127.0.0.1:8020", "timeoutSec": 30},
    "embedding": {"mode": "local", "url": "http://127.0.0.1:8010", "model": "",
                  "queryPrefix": "Instruct: Retrieve passages that answer the query in Chinese\nQuery: ",
                  "eosSuffix": "<|endoftext|>", "healthUrl": "", "timeoutSec": 60},
    "reranker": {"mode": "local", "url": "http://127.0.0.1:8004", "model": "", "healthUrl": "", "timeoutSec": 120},
    "llm": {"url": "", "model": "", "reasoningEffort": "", "maxTokens": 700},
}

NUMERIC_FIELDS = {"timeoutSec", "maxTokens"}
BOOL_KEYS = {"clearApiKey"}
VALID_MODES = {
    "bm25": {"local", "http", "remote", "cloud", "api"},
    "embedding": {"local", "api", "remote", "cloud", "openai"},
    "reranker": {"local", "api", "remote", "cloud"},
}


def _cast(section: str, field: str, raw: Any):
    if field in NUMERIC_FIELDS:
        try:
            n = int(float(raw))
        except Exception:
            raise ValueError(f"{section}.{field} must be a number")
        if field == "timeoutSec" and not (1 <= n <= 3600):
            raise ValueError(f"{section}.{field} out of range (1..3600)")
        if field == "maxTokens" and not (64 <= n <= 131072):
            raise ValueError(f"{section}.{field} out of range (64..131072)")
        return n
    if field == "mode":
        s = str(raw).strip().lower()
        if s not in VALID_MODES.get(section, set()):
            raise ValueError(f"{section}.mode must be one of {sorted(VALID_MODES.get(section, []))}")
        return s
    if field == "url" or field == "healthUrl":
        s = str(raw).strip()
        if s:
            u = urlsplit(s)
            if u.scheme not in ("http", "https") or not u.hostname:
                raise ValueError(f"{section}.{field} must be an http(s) URL with a host")
            if u.username or u.password:
                raise ValueError(f"{section}.{field} must not contain credentials in the URL")
            host = u.hostname.lower()
            if host.startswith("169.254."):
                raise ValueError(f"{section}.{field} link-local/metadata addresses are not allowed")
            allow = os.environ.get("XIKE_CONFIG_URL_ALLOW", "").strip()
            if allow:
                allowed = {x.strip().lower() for x in allow.split(",") if x.strip()}
                if host not in allowed and u.netloc.lower() not in allowed:
                    raise ValueError(f"{section}.{field} host is not in XIKE_CONFIG_URL_ALLOW")
        return s
    return str(raw)


def _secrets_path(path: str = None) -> str:
    return (path or CONFIG_PATH) + ".secrets.json"


def _harden_file(p: str):
    try:
        os.chmod(p, 0o600)
    except Exception:
        pass
    if os.name == "nt":
        try:
            user = os.environ.get("USERNAME") or getpass.getuser()
            subprocess.run(["icacls", p, "/inheritance:r", "/grant:r", f"{user}:(R,W)"],
                           check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except Exception:
            pass


def _read_file(path: str = None) -> Dict[str, Dict[str, Any]]:
    p = path or CONFIG_PATH
    try:
        with open(p, encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict):
            return {}
        out = {}
        for sec, fields in ENV_MAP.items():
            val = data.get(sec)
            if isinstance(val, dict):
                out[sec] = {k: v for k, v in val.items() if k in fields and k != "apiKey"}
        return out
    except FileNotFoundError:
        return {}
    except Exception:
        return {}


def _read_secrets(path: str = None) -> Dict[str, Dict[str, str]]:
    try:
        with open(_secrets_path(path), encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict):
            return {}
        out = {}
        for sec in ENV_MAP:
            val = data.get(sec)
            if isinstance(val, dict) and isinstance(val.get("apiKey"), str) and val["apiKey"]:
                out[sec] = {"apiKey": val["apiKey"]}
        return out
    except Exception:
        return {}


def _write_file(data: Dict[str, Dict[str, Any]], path: str = None):
    p = path or CONFIG_PATH
    os.makedirs(os.path.dirname(p), exist_ok=True)
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    _harden_file(tmp)
    os.replace(tmp, p)
    _harden_file(p)


def apply_file(path: str = None) -> Dict[str, Dict[str, Any]]:
    """Apply saved overrides to os.environ. Call before creating MemoryGateway."""
    data = _read_file(path)
    for sec, fields in data.items():
        for field, val in fields.items():
            env = ENV_MAP[sec][field]
            if val is not None:
                os.environ[env] = str(val)
    for sec, fields in _read_secrets(path).items():
        for field, val in fields.items():
            os.environ[ENV_MAP[sec][field]] = val
    return data


def _effective_value(section: str, field: str):
    env = ENV_MAP[section][field]
    if env in os.environ:
        raw = os.environ[env]
        if raw != "" or field not in ("mode", "url", "timeoutSec", "maxTokens"):
            try:
                return _cast(section, field, raw)
            except ValueError:
                pass
    return DEFAULTS.get(section, {}).get(field, "")


def public_config() -> Dict[str, Dict[str, Any]]:
    """Effective config for UI; API keys are replaced by apiKeySet flags."""
    out = {}
    for sec, fields in ENV_MAP.items():
        item = {}
        for field in fields:
            if field == "apiKey":
                continue
            item[field] = _effective_value(sec, field)
        key_env = ENV_MAP[sec]["apiKey"]
        key_file_env = key_env + "_FILE"
        item["apiKey"] = ""
        item["apiKeySet"] = bool(os.environ.get(key_env) or os.environ.get(key_file_env))
        if sec == "embedding" and item.get("mode") != "local":
            # API mode defaults: no local EOS suffix / query prefix unless explicitly configured.
            if "XIKE_EMB_QUERY_PREFIX" not in os.environ:
                item["queryPrefix"] = ""
            if "XIKE_EMB_EOS_SUFFIX" not in os.environ:
                item["eosSuffix"] = ""
        out[sec] = item
    return out


def update_config(patch: Dict[str, Any], path: str = None) -> Dict[str, Dict[str, Any]]:
    """Validate + persist a partial nested patch, update os.environ, return public config."""
    if not isinstance(patch, dict):
        raise ValueError("config patch must be a JSON object")
    with _LOCK:
        stored = _read_file(path)
        secrets = _read_secrets(path)
        for sec, changes in patch.items():
            if sec not in ENV_MAP or not isinstance(changes, dict):
                continue
            allowed = ENV_MAP[sec]
            for field, raw in changes.items():
                if field == "apiKeySet" or field == "apiKeyFileSet":
                    continue
                if field == "clearApiKey":
                    if raw is True:
                        env = allowed["apiKey"]
                        os.environ.pop(env, None)
                        os.environ.pop(env + "_FILE", None)
                        secrets.pop(sec, None)
                    continue
                if field not in allowed:
                    continue
                if field == "apiKey":
                    if isinstance(raw, str) and raw.strip():
                        key = raw.strip()
                        os.environ[allowed["apiKey"]] = key
                        os.environ.pop(allowed["apiKey"] + "_FILE", None)
                        secrets.setdefault(sec, {})["apiKey"] = key
                    continue
                if raw is None:
                    continue
                val = _cast(sec, field, raw)
                os.environ[allowed[field]] = str(val)
                stored.setdefault(sec, {})[field] = val
        _write_file(stored, path)
        _write_file(secrets, _secrets_path(path))
        return public_config()
