CREATE VIEW v_chunk_stale AS
  SELECT c.chunk_id, c.doc_id, c.date, s.version, s.n_stale_claims
  FROM chunks c JOIN stale_entries s ON s.chunk_id = c.chunk_id

CREATE TABLE chunk_vectors(
  chunk_id TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vec BLOB NOT NULL,                 -- float32 little-endian，原样
  ord INTEGER NOT NULL,              -- 与现役 faiss 行号一致
  FOREIGN KEY(chunk_id) REFERENCES chunks(chunk_id)
)

CREATE TABLE chunks(
  chunk_id TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL,
  date TEXT,
  speaker TEXT,
  text TEXT NOT NULL,
  turn_index INTEGER DEFAULT 0,
  part_index INTEGER,                -- ::pK 的 K；单块为 NULL
  n_chars INTEGER NOT NULL,
  content_sha256 TEXT NOT NULL
)

CREATE TABLE claim_spans(
  span_id TEXT PRIMARY KEY, claim_id TEXT, chunk_id TEXT,
  start_idx INTEGER, end_idx INTEGER, occurrence INTEGER, quote TEXT,
  quality TEXT DEFAULT 'silver'
)

CREATE TABLE claims(
  claim_id TEXT PRIMARY KEY, chunk_id TEXT, date TEXT, topic TEXT,
  statement TEXT, asserted_status TEXT, evidence_quote TEXT,
  source TEXT, quality TEXT DEFAULT 'silver'
)

CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT)

CREATE TABLE stale_entries(
  version TEXT NOT NULL, chunk_id TEXT NOT NULL, n_stale_claims INTEGER,
  PRIMARY KEY(version, chunk_id)
)

CREATE TABLE stale_lists(
  version TEXT PRIMARY KEY, path TEXT, count INTEGER, sha256 TEXT, loaded_at TEXT
)

CREATE TABLE supersede_edges(
  edge_id TEXT PRIMARY KEY, old_claim_id TEXT, new_claim_id TEXT, topic TEXT,
  reason TEXT, source TEXT, quality TEXT DEFAULT 'silver'
)

CREATE INDEX idx_chunks_date ON chunks(date)

CREATE INDEX idx_chunks_doc ON chunks(doc_id)

CREATE INDEX idx_claims_chunk ON claims(chunk_id)

CREATE INDEX idx_spans_chunk ON claim_spans(chunk_id)

CREATE INDEX idx_vec_ord ON chunk_vectors(ord)
