"""
Reflex Memory · BM25 Chinese retrieval module (pure CPU fallback).
- Chunks date-delimited two-sided dialogue documents, preserving date/speaker/turn metadata.
- jieba tokenizer + rank_bm25 (BM25Plus); index persisted to disk.
- No GPU required; this layer can run standalone even when embedding/reranker are disabled.
- Speaker aliases in SPEAKER_RE and the optional proper-noun dictionary are examples; edit them for your own data.
"""
from __future__ import annotations
import os, re, json, pickle, hashlib
from dataclasses import dataclass, asdict
from typing import List, Dict, Optional
import jieba
from rank_bm25 import BM25Plus

# ---- 数据结构 ----
@dataclass
class Chunk:
    chunk_id: str          # 稳定ID（内容哈希）
    doc_id: str            # 来源文档ID
    date: str              # 日期边界 YYYY-MM-DD（无则空）
    speaker: str           # 说话人/方向（user/assistant/unknown）
    text: str              # 原文片段
    turn_index: int        # 当日对话轮次序号

# ---- 日期与对话解析 ----
DATE_RE = re.compile(r"(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})")
# 常见对话行格式： "用户:" / "助手:" / "user:" / "assistant:" / "[user]" 等；可按自己的语料替换
SPEAKER_RE = re.compile(r"^\s*[\[\(]?\s*(用户|我|user|assistant|助手|ai)\s*[\]\)]?\s*[:：]\s*", re.I)

def _norm_date(m) -> str:
    y, mo, d = m.group(1), int(m.group(2)), int(m.group(3))
    return f"{y}-{mo:02d}-{d:02d}"

def _speaker_of(line: str) -> Optional[str]:
    m = SPEAKER_RE.match(line)
    if not m:
        return None
    s = m.group(1).lower()
    if s in ("用户", "我", "user"):
        return "user"
    if s in ("assistant", "助手", "ai"):
        return "assistant"
    return "unknown"

def chunk_dialogue(text: str, doc_id: str, max_chars: int = 400) -> List[Chunk]:
    """把双向对话文档按日期边界 + 对话轮次切块。
    策略：遇到日期行切换当前日期；每个说话人发言为一个候选块，
    过长的发言按 max_chars 二次切分；保留日期/说话人/轮次元数据。
    """
    chunks: List[Chunk] = []
    cur_date = ""
    turn = 0
    buf_speaker = None
    buf_lines: List[str] = []

    def flush():
        nonlocal buf_lines, buf_speaker, turn
        if not buf_lines:
            return
        content = "\n".join(buf_lines).strip()
        if not content:
            buf_lines = []
            return
        sp = buf_speaker or "unknown"
        # 过长二次切分
        pieces = [content[i:i+max_chars] for i in range(0, len(content), max_chars)] or [content]
        for p in pieces:
            cid = hashlib.sha1(f"{doc_id}|{cur_date}|{turn}|{sp}|{p}".encode("utf-8")).hexdigest()[:16]
            chunks.append(Chunk(cid, doc_id, cur_date, sp, p, turn))
        turn += 1
        buf_lines = []

    for raw in text.splitlines():
        line = raw.rstrip()
        if not line.strip():
            continue
        dm = DATE_RE.search(line)
        # 整行基本是日期标题 → 切换日期边界
        if dm and len(line.strip()) <= 30:
            flush()
            cur_date = _norm_date(dm)
            turn = 0
            continue
        sp = _speaker_of(line)
        if sp is not None:
            flush()
            buf_speaker = sp
            body = SPEAKER_RE.sub("", line, count=1).strip()
            if body:
                buf_lines.append(body)
        else:
            if dm and not cur_date:
                cur_date = _norm_date(dm)
            buf_lines.append(line.strip())
    flush()
    return chunks

# ---- 分词 ----
_STOP = set("的 了 和 是 就 都 而 及 与 着 或 一个 没有 我们 你们 他们 它 这 那 之 也 很 到 说 要 去 你 我 他 她 吗 呢 吧 啊 嗯 ".split())

_CN_DIGIT = {"一": 1, "二": 2, "三": 3, "四": 4, "五": 5,
             "六": 6, "七": 7, "八": 8, "九": 9, "十": 10}
_DATE_RE = re.compile(r"(?<![第\d])([一二三四五六七八九十]{1,3}|\d{1,2})\s*月\s*(\d{1,2}|[一二三四五六七八九十]{1,3})\s*[号日]")


def _cn_to_int(s: str):
    if s.isdigit():
        return int(s)
    if "十" in s:
        a, _, b = s.partition("十")
        tens = _CN_DIGIT.get(a, 1) if a else 1
        ones = _CN_DIGIT.get(b, 0) if b else 0
        return tens * 10 + ones
    return _CN_DIGIT.get(s)


def normalize_dates(text: str) -> str:
    """把「12月6号 / 十二月六日」归一成 #d12-06，建索引与查询必须共用。"""
    def rep(m):
        mo, d = _cn_to_int(m.group(1)), _cn_to_int(m.group(2))
        if mo and d and 1 <= mo <= 12 and 1 <= d <= 31:
            return f" #d{mo:02d}-{d:02d} "
        return m.group(0)
    return _DATE_RE.sub(rep, text)


def char_bigrams(text: str) -> set:
    s = "".join(ch for ch in text if "\u4e00" <= ch <= "\u9fff")
    return {s[i:i + 2] for i in range(len(s) - 1)}


def tokenize(text: str) -> List[str]:
    text = normalize_dates(text)
    toks = [t.strip().lower() for t in jieba.lcut(text) if t.strip()]
    out = []
    for t in toks:
        if t in _STOP:
            continue
        # 单字丢弃（日期 token 除外）
        if len(t) < 2 and not t.startswith("#"):
            continue
        out.append(t)
    return out

# ---- 检索口径开关（默认行为；需要时用 set_bm25_params 调整）----
# Optional proper-noun dictionary (active when XIKE_BM25_DICT=1; applied to both docs and queries).
# Add your own domain terms via comma-separated XIKE_BM25_PROPER_NOUNS.
PROPER_NOUNS = ["显存", "精排", "llama", "llama.cpp", "reranker", "rerank",
                "embedding", "BM25", "RRF", "faiss", "token", "instruct", "量化", "记忆库",
                "网关", "重编码", "召回", "粗排", "重排", "子块", "向量", "检索", "分块"]
PROPER_NOUNS += [w.strip() for w in os.environ.get("XIKE_BM25_PROPER_NOUNS", "").split(",") if w.strip()]


def apply_proper_nouns():
    for w in PROPER_NOUNS:
        jieba.add_word(w, freq=200000)


if os.environ.get("XIKE_BM25_DICT", "0") == "1":
    apply_proper_nouns()

BM25_PARAMS = {"k1": 1.5, "b": 0.75, "delta": 1.0, "plain": False}


def set_bm25_params(k1=None, b=None, delta=None, plain=None):
    """切检索口径：plain=True 时去掉覆盖率加成/命中门槛/超长惩罚，且按给定 b 建索引。"""
    if k1 is not None:
        BM25_PARAMS["k1"] = float(k1)
    if b is not None:
        BM25_PARAMS["b"] = float(b)
    if delta is not None:
        BM25_PARAMS["delta"] = float(delta)
    if plain is not None:
        BM25_PARAMS["plain"] = bool(plain)


# ---- 索引 ----
class BM25Index:
    def __init__(self):
        self.chunks: List[Chunk] = []
        self.corpus_tokens: List[List[str]] = []
        self.corpus_sets: List[set] = []
        self.corpus_bigrams: List[set] = []
        self.bm25: Optional[BM25Okapi] = None

    def build(self, chunks: List[Chunk]):
        self.chunks = chunks
        self.corpus_tokens = [tokenize(c.text) for c in chunks]
        self.corpus_sets = [set(t) for t in self.corpus_tokens]
        self.corpus_bigrams = [char_bigrams(normalize_dates(c.text)) for c in chunks]
        self.bm25 = (BM25Plus(self.corpus_tokens, k1=BM25_PARAMS["k1"], b=BM25_PARAMS["b"],
                              delta=BM25_PARAMS["delta"])
                      if self.corpus_tokens else None)

    def add_documents(self, docs: Dict[str, str], max_chars: int = 400):
        new_chunks: List[Chunk] = []
        for doc_id, text in docs.items():
            new_chunks.extend(chunk_dialogue(text, doc_id, max_chars))
        # 去重（按chunk_id）
        existing = {c.chunk_id for c in self.chunks}
        merged = self.chunks + [c for c in new_chunks if c.chunk_id not in existing]
        self.build(merged)
        return len(new_chunks)

    def search(self, query: str, top_k: int = 10, date_filter: Optional[str] = None) -> List[Dict]:
        if not self.bm25:
            return []
        q = tokenize(query)
        qset = set(q)
        n = len(self.chunks)

        if q:
            scores = list(self.bm25.get_scores(q))
        else:
            # 2-gram 兜底：查询被单字规则滤空时启用
            grams = char_bigrams(normalize_dates(query))
            if not grams:
                return []
            qset = grams
            scores = [float(len(grams & bg)) for bg in self.corpus_bigrams]

        ranked = sorted(range(n), key=lambda i: scores[i], reverse=True)
        out = []
        for i in ranked:
            s = scores[i]
            if s <= 0:
                continue
            if q and not BM25_PARAMS["plain"]:
                hits = len(qset & self.corpus_sets[i])
                need = len(qset) if len(qset) <= 2 else max(2, round(len(qset) * 0.6))
                if hits < need:
                    continue
                # 覆盖率加成：分母是查询词总数
                s = s * (0.4 + 0.6 * hits / len(qset))
            elif not q and not BM25_PARAMS["plain"]:
                if s < 2:  # 至少命中两个 bigram
                    continue
            c = self.chunks[i]
            if date_filter and c.date != date_filter:
                continue
            if (not BM25_PARAMS["plain"]) and len(c.text) > 2000:
                s *= 0.5
            out.append({"chunk_id": c.chunk_id, "doc_id": c.doc_id, "date": c.date,
                        "speaker": c.speaker, "text": c.text, "score": float(s),
                        "rank": len(out) + 1})
            if len(out) >= top_k:
                break
        return out

    def save(self, path: str):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            pickle.dump({"chunks": [asdict(c) for c in self.chunks]}, f)

    def load(self, path: str):
        with open(path, "rb") as f:
            data = pickle.load(f)
        self.build([Chunk(**c) for c in data["chunks"]])

if __name__ == "__main__":
    # 自检：构造一段完全虚构的示例对话，以日期为界
    sample = """2026-01-05
用户: 我想在本地部署一个文档检索系统。
助手: 可以用 BM25 加向量检索的混合方案。
用户: 内存只有4GB，够用吗？
助手: 够用，示例配置大约占用1.5GB内存。
2026-01-06
用户: 那就先做检索吧，界面以后再说。
助手: 明白，优先保证检索质量。
"""
    idx = BM25Index()
    n = idx.add_documents({"dialog_001": sample})
    print(f"切块数: {n}, 总块数: {len(idx.chunks)}")
    for q in ["内存够用吗", "检索方案", "优先保证什么"]:
        res = idx.search(q, top_k=2)
        print(f"\n查询: {q}")
        for r in res:
            print(f"  [{r['date']}|{r['speaker']}] score={r['score']:.3f} {r['text'][:40]}")