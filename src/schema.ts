export const SCHEMA_DDL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA user_version = 1;

CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT UNIQUE NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  ts TEXT NOT NULL,
  actor TEXT NOT NULL CHECK(actor IN ('agent', 'human', 'system')),
  op TEXT NOT NULL CHECK(op IN ('record', 'upsert_confirm', 'verify', 'promote', 'supersede', 'mark_stale', 'archive', 'restore')),
  erratum_id TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  line_sha256 TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS errata (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT UNIQUE NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'stale', 'superseded', 'archived')),
  trust_tier TEXT NOT NULL DEFAULT 'agent_verified' CHECK(trust_tier IN ('agent_verified', 'human_verified')),
  enforcement TEXT NOT NULL DEFAULT 'advisory' CHECK(enforcement IN ('advisory', 'deny')),
  scope_level TEXT NOT NULL DEFAULT 'workspace' CHECK(scope_level IN ('workspace', 'ecosystem', 'global')),
  proposed_scope TEXT NOT NULL DEFAULT 'workspace' CHECK(proposed_scope IN ('workspace', 'ecosystem', 'global')),
  workspace_slug TEXT NOT NULL DEFAULT '',
  fingerprint_hash TEXT,
  error_class TEXT NOT NULL DEFAULT '',
  error_code TEXT NOT NULL DEFAULT '',
  normalized_signature TEXT NOT NULL DEFAULT '',
  raw_excerpt TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  what_failed TEXT NOT NULL,
  root_cause TEXT NOT NULL,
  verified_fix TEXT NOT NULL DEFAULT '',
  verification_evidence TEXT NOT NULL DEFAULT '',
  predicates_json TEXT NOT NULL CHECK(json_valid(predicates_json)),
  command_patterns_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(command_patterns_json)),
  path_globs_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(path_globs_json)),
  context_notes TEXT NOT NULL DEFAULT '',
  invalidators_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(invalidators_json)),
  keywords TEXT NOT NULL DEFAULT '',
  confirm_count INTEGER NOT NULL DEFAULT 1,
  false_positive_count INTEGER NOT NULL DEFAULT 0,
  superseded_by TEXT,
  archived_at TEXT,
  archived_by TEXT,
  archive_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(enforcement != 'deny' OR trust_tier = 'human_verified'),
  CHECK(scope_level = 'workspace' OR trust_tier = 'human_verified')
);

CREATE INDEX IF NOT EXISTS idx_errata_fp ON errata(fingerprint_hash, status) WHERE fingerprint_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_errata_scope ON errata(status, scope_level, workspace_slug);

CREATE TABLE IF NOT EXISTS errata_vectors (
  erratum_id TEXT PRIMARY KEY REFERENCES errata(id),
  embed_model_id TEXT NOT NULL,
  embed_dim INTEGER NOT NULL,
  text_sha256 TEXT NOT NULL,
  vec_int8 BLOB NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vec_model ON errata_vectors(embed_model_id);

CREATE TABLE IF NOT EXISTS errata_runtime_stats (
  erratum_id TEXT PRIMARY KEY,
  match_count INTEGER NOT NULL DEFAULT 0,
  last_matched_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS errata_fts USING fts5(
  title,
  what_failed,
  root_cause,
  normalized_signature,
  keywords,
  content='errata',
  content_rowid='rowid',
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS errata_ai AFTER INSERT ON errata BEGIN
  INSERT INTO errata_fts(rowid, title, what_failed, root_cause, normalized_signature, keywords)
  VALUES (new.rowid, new.title, new.what_failed, new.root_cause, new.normalized_signature, new.keywords);
END;

CREATE TRIGGER IF NOT EXISTS errata_au AFTER UPDATE OF title, what_failed, root_cause, normalized_signature, keywords ON errata BEGIN
  INSERT INTO errata_fts(errata_fts, rowid, title, what_failed, root_cause, normalized_signature, keywords)
  VALUES ('delete', old.rowid, old.title, old.what_failed, old.root_cause, old.normalized_signature, old.keywords);
  INSERT INTO errata_fts(rowid, title, what_failed, root_cause, normalized_signature, keywords)
  VALUES (new.rowid, new.title, new.what_failed, new.root_cause, new.normalized_signature, new.keywords);
END;

CREATE TRIGGER IF NOT EXISTS errata_no_delete BEFORE DELETE ON errata BEGIN
  SELECT RAISE(ABORT, 'ZERO_DELETE_POLICY');
END;

CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events BEGIN
  SELECT RAISE(ABORT, 'ZERO_DELETE_POLICY');
END;

CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events BEGIN
  SELECT RAISE(ABORT, 'APPEND_ONLY_EVENTS');
END;

CREATE TABLE IF NOT EXISTS ephemeral_candidates (
  id TEXT PRIMARY KEY,
  workspace_slug TEXT NOT NULL,
  fingerprint_hash TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  command_norm TEXT NOT NULL DEFAULT '',
  normalized_signature TEXT NOT NULL,
  raw_excerpt TEXT NOT NULL,
  env_json TEXT NOT NULL CHECK(json_valid(env_json)),
  occurrence_count INTEGER NOT NULL DEFAULT 1,
  recovered_later INTEGER NOT NULL DEFAULT 0,
  proposed_scope TEXT NOT NULL DEFAULT 'workspace' CHECK(proposed_scope IN ('workspace', 'ecosystem', 'global')),
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cand_ws_fp ON ephemeral_candidates(workspace_slug, fingerprint_hash);
CREATE INDEX IF NOT EXISTS idx_cand_prune ON ephemeral_candidates(expires_at, recovered_later, last_seen_at);

CREATE TABLE IF NOT EXISTS meta_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;
