# -*- coding: utf-8 -*-
"""过期事实过滤（stale filter）：清单加载/校验、三档决策、热重载。
默认关闭；清单缺失或损坏一律退回 raw。
"""
import os, json, hashlib, re, time

CURRENT_MARKERS = ["现在", "目前", "当前", "如今", "仍然", "依然", "仍是", "还"]
HIST_MARKERS = ["那天", "哪天", "当时", "那时", "过去", "以前", "曾经", "之前", "原来", "旧版",
                "上一次", "那次", "记得", "回忆", "发生过", "为什么", "怎么", "如何", "对比", "回顾",
                "什么时候", "到底"]
HIST_PATTERNS = [re.compile(r"到底.{0,12}还是"), re.compile(r"还是.{0,12}还是")]


def _default_path():
    base = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    return os.path.join(base, "kb_filters", "stale-v1.json")


class StaleFilter:
    def __init__(self, path=None):
        self.path = path or os.environ.get("XIKE_STALE_FILTER_PATH") or _default_path()
        self.state = "missing"
        self.version = None
        self.drop = set()
        self.count = 0
        self.sha_ok = False
        self.mtime = None
        self.last_reload = None
        self.last_error = None
        self.reload(force=True)

    def reload(self, force=False):
        try:
            st = os.stat(self.path)
        except FileNotFoundError:
            self.state, self.drop, self.count, self.sha_ok = "missing", set(), 0, False
            self.last_error = "file_not_found"
            return
        except Exception as e:
            self.state, self.last_error = "invalid", repr(e)
            return
        if not force and self.mtime == st.st_mtime:
            return
        try:
            data = json.loads(open(self.path, encoding="utf-8").read())
            ids = [str(d["chunk_id"]) for d in data.get("drop", []) if d.get("chunk_id")]
        except Exception as e:
            self.state, self.sha_ok, self.drop, self.count = "invalid", False, set(), 0
            self.version = None
            self.last_error = repr(e)
            self.mtime = st.st_mtime
            return
        calc = hashlib.sha256("\n".join(sorted(ids)).encode("utf-8")).hexdigest()
        declared = str(data.get("sha256") or "").lower()
        if declared and declared != calc:
            self.state, self.sha_ok = "invalid", False
            self.count, self.drop = 0, set()
            self.version = None
            self.last_error = "sha256_mismatch"
            self.mtime = st.st_mtime
            return
        self.drop = set(ids)
        self.count = len(ids)
        self.version = data.get("version")
        self.sha_ok = True
        self.state = "loaded"
        self.last_error = None
        self.mtime = st.st_mtime
        self.last_reload = time.strftime("%Y-%m-%d %H:%M:%S")

    def maybe_reload(self):
        try:
            st = os.stat(self.path)
        except Exception:
            if self.state != "missing":
                self.reload(force=True)
            return
        if st.st_mtime != self.mtime:
            self.reload(force=True)

    def decide(self, query, date_filter=None, include_stale=False, reason=None):
        """返回 (applied, why)。保守：只有“当前状态词 + 无历史词”才 applied。"""
        self.maybe_reload()
        if self.state != "loaded":
            return False, "filter_" + self.state
        if include_stale or (reason in ("history", "conflict")):
            return False, "bypass_param"
        if date_filter:
            return False, "bypass_date_filter"
        q = query or ""
        if any(p in q for p in HIST_MARKERS) or any(p.search(q) for p in HIST_PATTERNS):
            return False, "bypass_history"
        if not any(m in q for m in CURRENT_MARKERS):
            return False, "no_current_marker"
        return True, "apply"

    def status(self, mode="off"):
        self.maybe_reload()
        return {"mode": mode, "state": self.state, "version": self.version,
                "count": self.count, "sha_ok": self.sha_ok, "path": self.path,
                "last_reload": self.last_reload, "last_error": self.last_error}
