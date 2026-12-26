# -*- coding: utf-8 -*-
"""状态断言抽取（LLM fact extraction）。

把对话块里的“状态型断言”抽成 JSONL，供记忆时效/取代判定使用。
后端只要求是 OpenAI 兼容的 /chat/completions：本地 Ollama、llama.cpp server、
vLLM 或任何云端 API 都可以；所有地址、模型名、密钥都从环境变量读，不含任何硬编码。

必填环境变量：
  XR_LLM_URL          完整 chat completions 地址，例如 http://127.0.0.1:11434/v1/chat/completions
  或 XR_LLM_BASE_URL  基础地址（会自动补 /chat/completions），例如 http://127.0.0.1:11434/v1
  XR_LLM_MODEL        模型名，例如 qwen3:8b

可选环境变量：
  XR_LLM_API_KEY      云端 API key（本地无鉴权时不用设）
  XR_LLM_API_KEY_FILE 从文件读 key（比环境变量更适合多行/长 key；优先于 XR_LLM_API_KEY）
  XR_REASONING_EFFORT 若后端支持 reasoning_effort（如 minimal/off），不设则不发该字段
  XR_CHUNKS           输入 chunks.json，默认 ./chunks.json，元素为 {chunk_id,date,text}
  XR_OUT_DIR          输出目录，默认 ./out；写 claims.jsonl、stats.json
  XR_BATCH            每次请求送几块，默认 6
  XR_CONC             并发数，默认 4
  XR_RPM              每分钟请求上限，默认 8（内部自适应降速）
  XR_LIMIT            只跑前 N 块，0 表示不限
  XR_TIMEOUT          单次请求超时秒数，默认 240
  XR_MAX_TOKENS       批量请求 max_tokens，默认 6000
  XR_SINGLE_MAX_TOKENS 单块兜底请求 max_tokens，默认 1200
  XR_CHUNK_CHARS      每块送进模型的字符数上限，默认 400

输出每行：{"chunk_id","date","claims":[{"kind","topic","statement","asserted_status","evidence_quote"}]}
失败/没解析出的块不写，重跑会自动补。
"""
import json
import os
import pathlib
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor
import urllib.error
import urllib.request

URL = os.environ.get("XR_LLM_URL", "").strip()
BASE = os.environ.get("XR_LLM_BASE_URL", "").strip()
if not URL and BASE:
    URL = BASE.rstrip("/") + "/chat/completions"
MODEL = os.environ.get("XR_LLM_MODEL", "").strip()
if not URL:
    raise SystemExit("XR_LLM_URL or XR_LLM_BASE_URL is required")
if not MODEL:
    raise SystemExit("XR_LLM_MODEL is required")


def _load_key():
    if os.environ.get("XR_LLM_API_KEY_FILE"):
        return pathlib.Path(os.environ["XR_LLM_API_KEY_FILE"]).read_text(encoding="utf-8").strip()
    return os.environ.get("XR_LLM_API_KEY", "").strip()


KEY = _load_key()
REASONING_EFFORT = os.environ.get("XR_REASONING_EFFORT", "").strip()
TIMEOUT = float(os.environ.get("XR_TIMEOUT", "240"))
MAX_TOKENS = int(os.environ.get("XR_MAX_TOKENS", "6000"))
SINGLE_MAX_TOKENS = int(os.environ.get("XR_SINGLE_MAX_TOKENS", "1200"))
CHUNK_CHARS = int(os.environ.get("XR_CHUNK_CHARS", "400"))

CHUNKS_PATH = pathlib.Path(os.environ.get("XR_CHUNKS", "chunks.json"))
OUT = pathlib.Path(os.environ.get("XR_OUT_DIR", "out"))
OUT.mkdir(parents=True, exist_ok=True)
JL, ST = OUT / "claims.jsonl", OUT / "stats.json"

BATCH = int(os.environ.get("XR_BATCH", "6"))
CONC = int(os.environ.get("XR_CONC", "4"))
RPM = int(os.environ.get("XR_RPM", "8"))

CHUNKS = json.loads(CHUNKS_PATH.read_text(encoding="utf-8"))

SYS = (
    "你是“过期事实判官”的断言抽取器。输入是一批对话块（中文），每块有编号 cN、日期、正文。"
    "只抽取“状态型断言”，三类：number_snapshot（数量/版本/规模/阈值）、"
    "switch_or_reassign（切换/替换/改口径/迁移/废弃/启停）、plan_or_deadline（计划/待办/期限）。\n"
    "每条字段：kind、topic（短标签）、statement（≤40字中文事实）、"
    "asserted_status（active/ended/planned）、evidence_quote（原文逐字摘录，≤30字）。\n"
    "每块最多 3 条；没有就写空数组。只输出 JSON 数组，不要解释、不要代码块。"
    '格式：{"c":"c1","claims":[...]}，必须覆盖每个 cN。'
)

_lock = threading.Lock()
_state = {"last": 0.0, "interval": 60.0 / max(1, RPM)}
stats = {"requests": 0, "ok_batches": 0, "parse_fail": 0, "fallback_ok": 0, "c429": 0, "err": 0,
         "prompt_tokens": 0, "completion_tokens": 0, "done_chunks": 0, "claims": 0, "empty_chunks": 0}
t_start = time.time()


def throttle(penalty=False):
    with _lock:
        if penalty:
            _state["interval"] = min(15.0, _state["interval"] * 1.4)
        else:
            _state["interval"] = max(60.0 / max(1, RPM), _state["interval"] * 0.98)
        wait = _state["interval"] - (time.time() - _state["last"])
        if wait > 0:
            time.sleep(wait)
        _state["last"] = time.time()


def call(messages, max_tokens=MAX_TOKENS):
    headers = {"Content-Type": "application/json"}
    if KEY:
        headers["Authorization"] = "Bearer " + KEY
    for attempt in range(5):
        throttle()
        body = {"model": MODEL, "messages": messages, "temperature": 0.0, "max_tokens": max_tokens}
        if REASONING_EFFORT:
            body["reasoning_effort"] = REASONING_EFFORT
        req = urllib.request.Request(URL, data=json.dumps(body).encode("utf-8"), headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
                raw = resp.read()
        except urllib.error.HTTPError as e:
            if e.code == 429:
                stats["c429"] += 1
                throttle(penalty=True)
                time.sleep(10 * (attempt + 1))
                continue
            stats["err"] += 1
            if e.code in (401, 403):
                raise RuntimeError("AUTH_ERR_%d" % e.code)
            time.sleep(3 * (attempt + 1))
            continue
        except Exception:
            stats["err"] += 1
            time.sleep(5 * (attempt + 1))
            continue
        try:
            j = json.loads(raw.decode("utf-8"))
            with _lock:
                stats["requests"] += 1
                u = j.get("usage") or {}
                stats["prompt_tokens"] += u.get("prompt_tokens", 0)
                stats["completion_tokens"] += u.get("completion_tokens", 0)
            return j["choices"][0]["message"]["content"]
        except Exception:
            stats["err"] += 1
            time.sleep(3 * (attempt + 1))
            continue
    return None


def parse_arr(text):
    if not text:
        return None
    t = re.sub(r"^```(json)?|```$", "", text.strip(), flags=re.M).strip()
    i, j = t.find("["), t.rfind("]")
    if i < 0:
        return None
    frag = t[i:j + 1] if j > i else t[i:]
    if not frag.rstrip().endswith("]"):
        frag = frag.rstrip().rstrip(",")
        frag += "]"
    try:
        v = json.loads(frag)
        return v if isinstance(v, list) else None
    except Exception:
        try:
            v = json.loads(re.sub(r",\s*([}\]])", r"\1", frag))
            return v if isinstance(v, list) else None
        except Exception:
            return None


def norm_claims(raw):
    out = []
    for c in (raw or [])[:3]:
        if not isinstance(c, dict):
            continue
        out.append({"kind": c.get("kind"), "topic": str(c.get("topic") or "")[:20],
                    "statement": str(c.get("statement") or "")[:80],
                    "asserted_status": c.get("asserted_status"),
                    "evidence_quote": str(c.get("evidence_quote") or "")[:60]})
    return out


def run_single(ch):
    user = "只处理这一个块：\n[c1] 日期 %s\n%s" % (ch["date"], ch["text"][:CHUNK_CHARS])
    txt = call([{"role": "system", "content": SYS}, {"role": "user", "content": user}], max_tokens=SINGLE_MAX_TOKENS)
    arr = parse_arr(txt)
    if not arr:
        return None
    for it in arr:
        if isinstance(it, dict) and it.get("c") == "c1":
            stats["fallback_ok"] += 1
            return norm_claims(it.get("claims"))
    return None


def run_batch(batch):
    lines, idx = [], {}
    for i, ch in enumerate(batch, 1):
        k = "c%d" % i
        idx[k] = ch
        lines.append("[%s] 日期 %s\n%s" % (k, ch["date"], ch["text"][:CHUNK_CHARS]))
    user = "请对下列 %d 个块抽取状态型断言：\n\n%s" % (len(batch), "\n\n".join(lines))
    msgs = [{"role": "system", "content": SYS}, {"role": "user", "content": user}]
    arr = parse_arr(call(msgs))
    if arr is None:
        stats["parse_fail"] += 1
        arr = parse_arr(call(msgs + [{"role": "user", "content": "只输出 JSON 数组，不要解释。"}]))
    got = {}
    if arr:
        for it in arr:
            if isinstance(it, dict) and isinstance(it.get("c"), str):
                got[it["c"]] = it.get("claims") or []
    out, need = [], []
    for k, ch in idx.items():
        if k in got:
            out.append((ch, norm_claims(got[k])))
        else:
            need.append(ch)
    for ch in need:
        out.append((ch, run_single(ch)))
    return out


def main():
    done = set()
    if JL.exists():
        good = []
        for line in JL.read_text(encoding="utf-8").splitlines():
            try:
                r = json.loads(line)
                if r.get("claims") is not None:
                    done.add(r["chunk_id"])
                    good.append(line)
            except Exception:
                pass
        JL.write_text("\n".join(good) + ("\n" if good else ""), encoding="utf-8")
    todo = [c for c in CHUNKS if c["chunk_id"] not in done]
    lim = int(os.environ.get("XR_LIMIT", "0") or 0)
    if lim:
        todo = todo[:lim]
    print("total %d | done %d | todo %d | batch %d conc %d rpm %d" % (
        len(CHUNKS), len(done), len(todo), BATCH, CONC, RPM), flush=True)

    batches = [todo[i:i + BATCH] for i in range(0, len(todo), BATCH)]
    lock_w = threading.Lock()

    def work(b):
        try:
            res = run_batch(b)
        except RuntimeError as e:
            print("FATAL", e, flush=True)
            os._exit(3)
        with lock_w:
            with JL.open("a", encoding="utf-8") as f:
                for ch, claims in res:
                    if claims is None:
                        continue
                    f.write(json.dumps({"chunk_id": ch["chunk_id"], "date": ch["date"], "claims": claims},
                                       ensure_ascii=False) + "\n")
                    stats["done_chunks"] += 1
                    stats["claims"] += len(claims)
                    stats["empty_chunks"] += 1 if claims == [] else 0
            stats["ok_batches"] += 1
            n = stats["done_chunks"]
            if n % 120 < BATCH:
                el = time.time() - t_start
                rate = n / el * 60 if el > 5 else 0
                eta = (len(todo) - n) / rate if rate > 0 else -1
                print("done %d/%d | %.0f/min | eta %.0fmin | req %d 429 %d pf %d | tok %d/%d" % (
                    n, len(todo), rate, eta if eta > 0 else -1, stats["requests"], stats["c429"],
                    stats["parse_fail"], stats["prompt_tokens"], stats["completion_tokens"]), flush=True)
                ST.write_text(json.dumps({**stats, "elapsed_sec": round(el, 1), "rate_per_min": round(rate, 1)},
                                         ensure_ascii=False, indent=1), encoding="utf-8")

    with ThreadPoolExecutor(max_workers=CONC) as ex:
        list(ex.map(work, batches))
    ST.write_text(json.dumps({**stats, "elapsed_sec": round(time.time() - t_start, 1)}, ensure_ascii=False, indent=1), encoding="utf-8")
    print("FINISHED", json.dumps(stats, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
